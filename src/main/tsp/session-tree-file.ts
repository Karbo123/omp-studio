// TSP 任务的会话树：只读 omp 的会话文件（jsonl，每行一个条目，`id` / `parentId` 串成树；见 omp 的 session.md），不写它。
// 叶子（当前位置）= 文件里最后一个消息 / compaction / 标签 / 分支摘要；model_change、session_exit 等元数据可能追加在消息之后，
// 不能拿它们当叶子。omp 往文件里追加的每个消息都挂在当时的叶子下面（实测 omp 18.12.5）。
// 例外：`/tree` 在进程内移动叶子，移动本身不写文件，下一个新条目出现之前文件看不出来；`LeafOverride` 就是给这段空档用的
// （studio 自己发起的回溯会记下来，见 TspRunner.rewindTo）。
import path from "node:path";
import type { PreCompactionNode, SessionTreeNode } from "../../shared/ipc.ts";
import { isRecord } from "../../shared/type-guards.ts";
import { buildSessionTree, userEntryFullText, userEntryText } from "../tasks/session-tree.ts";
import {
  feedSessionText,
  SessionReaderCache,
  type SessionEntryConsumer,
  type SessionFileEntry,
} from "./session-file-reader.ts";

export interface SessionEntry {
  id: string;
  parentId: string | null;
  raw: Record<string, unknown>;
}

/** 文件里叶子被 `/tree` 移到了别处、但还没有新条目的那段空档：文件最后一个条目还是 `afterEntryId` 时，叶子算 `leafId`。 */
export interface LeafOverride {
  afterEntryId: string;
  leafId: string | null;
}

/**
 * 按文件顺序接收记录、给出树的条目。第一行 `title`、第二行 `session` 是文件头，没有 parentId、不是树的一部分，跳过。
 * 坏行后面还有内容说明文件坏了（`entries()` 抛错，不悄悄丢掉）；写到一半的最后一行跳过。
 * 树、回溯、标签只读用户消息、压缩点、分支摘要、标签条目的内容：其余条目（助手消息、工具结果，会话文件的大头）
 * 只留 type / id / parentId（助手消息再留 `message.role`，回答上的分叉要认它），缓存住的条目不占几十 MB。
 */
class SessionEntriesAccumulator implements SessionEntryConsumer {
  #entries: SessionEntry[] = [];
  /** 刚读到一行坏行：后面再有内容就是文件坏了。 */
  #pendingInvalid = false;
  #corrupt = false;

  entry(raw: SessionFileEntry): void {
    if (this.#pendingInvalid) this.#corrupt = true;
    const type = raw["type"];
    if (type === "session" || type === "title") return;
    const id = raw["id"];
    if (typeof id !== "string") return;
    const parentId = typeof raw["parentId"] === "string" ? raw["parentId"] : null;
    const kept =
      type === "compaction" || type === "branch_summary" || type === "label" || userEntryText(raw) !== null
        ? raw
        : isAssistantMessage(raw)
          ? {
              type,
              id,
              parentId,
              ...(typeof raw["timestamp"] === "string" ? { timestamp: raw["timestamp"] } : {}),
              // 只留正常文本块：toolCall / toolResult / thinking 不进 AI Output 节点，也不占大块内存。
              message: { role: "assistant", content: assistantTextBlocks(raw) },
            }
          : { type, id, parentId };
    this.#entries.push({ id, parentId, raw: kept });
  }

  invalid(): void {
    if (this.#pendingInvalid) this.#corrupt = true;
    this.#pendingInvalid = true;
  }

  reset(): void {
    this.#entries = [];
    this.#pendingInvalid = false;
    this.#corrupt = false;
  }

  /** 到目前为止的条目（一份拷贝，之后的追加不影响它）。 */
  entries(): SessionEntry[] {
    if (this.#corrupt) throw new Error("session file has a line that is not valid JSON before its end");
    return this.#entries.slice();
  }
}

/** 会话文件内容 → 条目（按文件顺序），规则见 SessionEntriesAccumulator。 */
export function parseSessionEntries(text: string): SessionEntry[] {
  const accumulator = new SessionEntriesAccumulator();
  feedSessionText(text, [accumulator]);
  return accumulator.entries();
}

interface LinkedNode {
  entry: Record<string, unknown>;
  children: LinkedNode[];
}

/** 条目 → `{entry, children}` 嵌套（和 rpc 的 get_tree 同一形状，直接用 buildSessionTree）。没有父的和父不在文件里的当根。 */
function linkEntries(entries: readonly SessionEntry[]): LinkedNode[] {
  const nodes = new Map<string, LinkedNode>();
  for (const entry of entries) nodes.set(entry.id, { entry: entry.raw, children: [] });
  const roots: LinkedNode[] = [];
  for (const entry of entries) {
    const node = nodes.get(entry.id) as LinkedNode;
    const parent = entry.parentId !== null && entry.parentId !== entry.id ? nodes.get(entry.parentId) : undefined;
    (parent ? parent.children : roots).push(node);
  }
  return roots;
}

/**
 * 文件的叶子：最后一个消息 / compaction / 标签 / 分支摘要（有 `override` 且文件还没往下长时用它）。
 * model_change、session_exit 等元数据可能追加在消息之后且没有消息父链；直接拿文件最后一条会让整条会话树都变成“不在当前分支”。
 */
export function fileLeafId(entries: readonly SessionEntry[], override?: LeafOverride | null): string | null {
  const last = entries[entries.length - 1];
  if (last === undefined) return null;
  if (override && override.afterEntryId === last.id) return override.leafId;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index] as SessionEntry;
    const type = entry.raw["type"];
    if (type === "message" || type === "compaction" || type === "label" || type === "branch_summary") return entry.id;
  }
  return null;
}

/** 条目 → 会话树面板的节点（先序展开的用户消息）。 */
export function buildTreeFromEntries(
  entries: readonly SessionEntry[],
  override?: LeafOverride | null,
): SessionTreeNode[] {
  return buildSessionTree(linkEntries(entries), fileLeafId(entries, override));
}

/**
 * 树面板、回溯、标签反复读同一个会话文件：缓存增量读取器，只读新追加的完整行，分块读不长时间占住主进程。
 * 和任务 runner 的用量读取器（session-files.ts）分开、不被占住：条目留着用户消息的整条内容，只留最近查过的几个文件。
 */
const entryReaders = new SessionReaderCache(() => ({ entries: new SessionEntriesAccumulator() }));

/** 读会话文件的条目（只读）。文件还不存在（第一条回复之后才落盘）时为空。 */
export async function readSessionEntries(file: string): Promise<SessionEntry[]> {
  return (await entryReaders.read(file)).entries.entries();
}

/** 回溯目标：一条用户消息（完整文字、父条目）和回溯时文件最后一个条目（LeafOverride 的 afterEntryId）。 */
export interface RewindTarget {
  parentId: string | null;
  text: string;
  lastEntryId: string | null;
}

/** 条目 id → 回溯目标；不是用户消息（或不存在）为 null。文字不截断。 */
export function findUserEntry(entries: readonly SessionEntry[], entryId: string): RewindTarget | null {
  const entry = entries.find((candidate) => candidate.id === entryId);
  if (entry === undefined || userEntryText(entry.raw) === null) return null;
  return {
    parentId: entry.parentId,
    text: fullUserText(entry.raw),
    lastEntryId: entries[entries.length - 1]?.id ?? null,
  };
}

/** 回答的分叉点（"从这里分叉"在回答上，TaskPool.forkTask 的 `after-answer`）。 */
export interface AnswerTarget {
  /** 回答的条目 id：这一轮（到下一条用户消息之前）最后一条助手消息。omp 的 `/tree` 里 activate 它，叶子移到它本身、输入框不预填。 */
  entryId: string;
  /**
   * 从回答到文件最后一个条目之间没有别的消息（只有 session_exit 这类标记，或回答本身就是最后一个条目）：
   * `--fork` 起的新进程叶子就是文件最后一个条目，对话已经停在这条回答，不用再移动（选当前叶子 omp 也什么都不做）。
   */
  atFileLeaf: boolean;
  /** 文件最后一个条目（LeafOverride 的 afterEntryId）。 */
  lastEntryId: string | null;
}

function isAssistantMessage(raw: Record<string, unknown>): boolean {
  return raw["type"] === "message" && isRecord(raw["message"]) && raw["message"]["role"] === "assistant";
}

/** 助手消息里的正常文本块（去掉 thinking / toolCall 等）；没有文本时为空数组。 */
function assistantTextBlocks(raw: Record<string, unknown>): { type: "text"; text: string }[] {
  const message = raw["message"];
  if (!isRecord(message)) return [];
  const content = message["content"];
  if (typeof content === "string") return content === "" ? [] : [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block: unknown) =>
    isRecord(block) && block["type"] === "text" && typeof block["text"] === "string"
      ? [{ type: "text" as const, text: block["text"] }]
      : [],
  );
}

/** 从 `leafId` 沿 parentId 走到根的条目（叶子在前）；`leafId` 为 null 或不在文件里时为空。 */
function branchFrom(byId: ReadonlyMap<string, SessionEntry>, leafId: string | null): SessionEntry[] {
  const branch: SessionEntry[] = [];
  const seen = new Set<string>();
  let entry = leafId === null ? undefined : byId.get(leafId);
  while (entry !== undefined && !seen.has(entry.id)) {
    seen.add(entry.id);
    branch.push(entry);
    entry = entry.parentId === null ? undefined : byId.get(entry.parentId);
  }
  return branch;
}

/**
 * 用户消息 `userEntryId` 在当前分支（叶子按 `override` 算）上的回答；它不在当前分支上、不是用户消息、这一轮还没有助手消息时为 null。
 * omp 注入的 `attribution:"agent"` 用户消息不算下一轮（树面板也不列它们）。
 */
export function findAnswerEntry(
  entries: readonly SessionEntry[],
  userEntryId: string,
  override?: LeafOverride | null,
): AnswerTarget | null {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const branch = branchFrom(byId, fileLeafId(entries, override)).toReversed();
  const start = branch.findIndex((entry) => entry.id === userEntryId);
  if (start < 0 || userEntryText((branch[start] as SessionEntry).raw) === null) return null;
  let answer: string | null = null;
  for (const entry of branch.slice(start + 1)) {
    if (userEntryText(entry.raw) !== null) break;
    if (isAssistantMessage(entry.raw)) answer = entry.id;
  }
  if (answer === null) return null;
  const lastEntryId = entries[entries.length - 1]?.id ?? null;
  let atFileLeaf = false;
  for (const entry of branchFrom(byId, lastEntryId)) {
    if (entry.id === answer) {
      atFileLeaf = true;
      break;
    }
    if (entry.raw["type"] === "message") break;
  }
  return { entryId: answer, atFileLeaf, lastEntryId };
}

/** 条目里的时间戳（毫秒）；没有或解析不出来为 null。 */
function entryTimestamp(raw: Record<string, unknown>): number | null {
  const value = raw["timestamp"];
  if (typeof value !== "string") return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

/** 压缩前历史里的一条：用户消息、正常 AI 文本回复、压缩点或分支摘要；其它条目（工具结果、标签等）返回 null。 */
function preCompactionNodeOf(entry: SessionEntry): PreCompactionNode | null {
  const raw = entry.raw;
  const type = raw["type"];
  const timestamp = entryTimestamp(raw);
  if (type === "message") {
    const user = userEntryFullText(raw);
    if (user !== null) return user.trim() === "" ? null : { entryId: entry.id, kind: "user", text: user, timestamp };
    const text = assistantTextBlocks(raw)
      .map((block) => block.text)
      .join("\n\n")
      .trim();
    return text === "" ? null : { entryId: entry.id, kind: "assistant", text, timestamp };
  }
  if (type === "compaction" || type === "branch_summary") {
    const summary = typeof raw["summary"] === "string" ? raw["summary"] : raw["shortSummary"];
    const tokensBefore = typeof raw["tokensBefore"] === "number" ? raw["tokensBefore"] : undefined;
    return {
      entryId: entry.id,
      kind: type,
      text: typeof summary === "string" ? summary : "",
      timestamp,
      ...(tokensBefore === undefined ? {} : { tokensBefore }),
    };
  }
  return null;
}

/**
 * 当前分支上最后一次压缩之前的历史（getPreCompactionHistory 的数据）。
 *
 * 精确边界：`firstKeptEntryId` 之前的节点全要（用户消息 + 正常 AI 文本回复 + 更早的压缩点 / 分支摘要）；
 * `[firstKeptEntryId, 本次压缩)` 区间只要用户消息——omp 在 `--resume` 之后会重画保留的 AI 回复，
 * 但不会再画那些轮次的用户卡片，所以补在这里，且跳过该区间的 AI 回复以免重复。
 * 本次压缩点排在最后，作为"以上是压缩前历史"的分隔。没有压缩过返回空数组。
 */
export function preCompactionEntries(
  entries: readonly SessionEntry[],
  override?: LeafOverride | null,
): PreCompactionNode[] {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const branch = branchFrom(byId, fileLeafId(entries, override)).toReversed();
  let latest = -1;
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    if ((branch[index] as SessionEntry).raw["type"] === "compaction") {
      latest = index;
      break;
    }
  }
  if (latest < 0) return [];
  const compaction = branch[latest] as SessionEntry;
  const kept = compaction.raw["firstKeptEntryId"];
  const keptIndex = typeof kept === "string" ? branch.findIndex((entry) => entry.id === kept) : -1;
  const cut = keptIndex < 0 ? latest : keptIndex;
  const nodes: PreCompactionNode[] = [];
  for (const entry of branch.slice(0, cut)) {
    const node = preCompactionNodeOf(entry);
    if (node === null) continue;
    // 文档要求每一轮合并成一条 AI 文本：同一轮里连续多条助手文本（工具调用之间分开存的）拼成一条，
    // 用户消息是轮次边界，遇到它就不再合并。
    const previous = nodes.at(-1);
    if (node.kind === "assistant" && previous?.kind === "assistant") {
      previous.text = previous.text === "" ? node.text : `${previous.text}\n\n${node.text}`;
      continue;
    }
    nodes.push(node);
  }
  if (keptIndex >= 0) {
    for (const entry of branch.slice(keptIndex, latest)) {
      const text = userEntryFullText(entry.raw);
      if (text === null || text.trim() === "") continue;
      nodes.push({ entryId: entry.id, kind: "user", text, timestamp: entryTimestamp(entry.raw), kept: true });
    }
  }
  const marker = preCompactionNodeOf(compaction);
  if (marker !== null) nodes.push(marker);
  return nodes;
}

/** 条目 id 是不是面板里能打标签的节点：用户消息、压缩点、分支摘要（助手消息等面板不显示，标签也看不到）。 */
export function isLabellableEntry(entries: readonly SessionEntry[], entryId: string): boolean {
  const entry = entries.find((candidate) => candidate.id === entryId);
  if (entry === undefined) return false;
  const type = entry.raw["type"];
  return (
    type === "compaction" ||
    type === "branch_summary" ||
    userEntryText(entry.raw) !== null ||
    isAssistantMessage(entry.raw)
  );
}

/** 用户消息的完整文字（文本块用换行连起来）；回溯后放进 studio 输入框的就是它。 */
function fullUserText(entry: Record<string, unknown>): string {
  const message = entry["message"];
  if (!isRecord(message)) return "";
  const content = message["content"];
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block: unknown) =>
      isRecord(block) && block["type"] === "text" && typeof block["text"] === "string" ? [block["text"]] : [],
    )
    .join("\n");
}

// ───── 分叉：新会话文件（docs/architecture/session-tree.md）─────
// omp 的 `--fork` 整份复制父会话文件（含被放弃的分支），起出来的新会话在会话树 / 会话图里都带着那些废弃分支。
// 这里在起进程之前先按 `root → 分叉点` 的单链写一份新文件，再用 `--resume` 启动：新进程内存里没有任何旁支，
// 原父会话文件一个字节不碰。omp 的分叉头字段（parentSession / forkTrigger / forkedAt / branchOf /
// providerPromptCacheKey）照它自己的消息级分叉实测格式写（omp 19.4.8）。

/** omp 18.12+ 会话文件第一行是定宽标题槽（实测 255 字节 + 换行 = 256）；裁剪时按原行宽度补齐，不改变格式。 */
export interface ForkPruneOptions {
  /** 新会话 id（小写 UUID）。 */
  newId: string;
  /** 原会话文件路径：写进新会话头的 parentSession（omp 的消息级分叉就是这么写的）。 */
  sourceFile: string;
  /** 分叉点条目 id（新文件的最后一个条目）；null = 分叉点在第一条消息之前，只保留标题槽和会话头。 */
  leafId: string | null;
  /** 当前时间（ISO 8601）：标题槽 updatedAt 和新会话头 timestamp。 */
  now: string;
}

export interface PrunedSessionFile {
  /** 新会话文件的完整文本（每行一个 JSON，末尾带换行）。 */
  text: string;
  /** 保留的条目数（不含标题槽和会话头）。 */
  entries: number;
}

interface RawLine {
  id: string;
  parentId: string | null;
  line: string;
  value: Record<string, unknown>;
}

/**
 * 会话文件文本 → 线性裁剪后的新会话文件文本：只留 `root → leafId` 这一条父链（模型切换、自定义条目这些
 * 挂在链上的非消息条目也要留，实测 omp 会把消息挂在 `model_usage` 下面），丢掉所有旁支。
 * 链上每一条都按原样输出，只把断链时第一条的 parentId 置空。
 */
export function pruneSessionForFork(sourceText: string, options: ForkPruneOptions): PrunedSessionFile {
  let slot: { value: Record<string, unknown>; bytes: number } | null = null;
  let header: Record<string, unknown> | null = null;
  const entries: RawLine[] = [];
  const rawLines = sourceText.split("\n");
  let lastContentIndex = -1;
  for (let index = 0; index < rawLines.length; index += 1) {
    if ((rawLines[index] as string).trim() !== "") lastContentIndex = index;
  }
  for (let index = 0; index < rawLines.length; index += 1) {
    const trimmed = (rawLines[index] as string).trim();
    if (trimmed === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      // 和 parseSessionEntries 同一容错：只跳过写到一半的最后一行，中间的坏行说明文件坏了。
      if (index === lastContentIndex) break;
      throw new Error("session file has a line that is not valid JSON");
    }
    if (!isRecord(value)) throw new Error("session file has a line that is not a JSON object");
    const type = value["type"];
    if (header === null && type === "title") {
      // 旧版文件没有标题槽；有就只认第一条（omp 也是只读第一行）。
      slot ??= { value, bytes: Buffer.byteLength(trimmed, "utf8") };
      continue;
    }
    if (header === null) {
      if (type !== "session") throw new Error("session file does not start with a session header");
      header = value;
      continue;
    }
    const id = value["id"];
    if (typeof id !== "string") continue;
    entries.push({
      id,
      parentId: typeof value["parentId"] === "string" ? value["parentId"] : null,
      line: trimmed,
      value,
    });
  }
  if (header === null) throw new Error("session file does not start with a session header");
  const sourceId = header["id"];
  if (typeof sourceId !== "string" || sourceId === "") throw new Error("session header has no id");

  const byId = new Map(entries.map((entry) => [entry.id, entry] as const));
  if (options.leafId !== null && !byId.has(options.leafId)) throw new Error("the fork point is not in this session");
  // 从分叉点沿 parentId 走到根：这条链就是新会话的全部历史。
  const keep = new Set<string>();
  for (let current = options.leafId; current !== null && !keep.has(current);) {
    const entry = byId.get(current);
    if (entry === undefined) break;
    keep.add(current);
    current = entry.parentId;
  }
  const kept = entries.filter((entry) => keep.has(entry.id));
  const root = kept[0];
  const body = kept.map((entry) =>
    entry === root && entry.parentId !== null && !keep.has(entry.parentId)
      ? // 断链（父条目不在文件里）：把链头接到 null，别让新文件一开头就指向不存在的条目。
        JSON.stringify({ ...entry.value, parentId: null })
      : entry.line,
  );

  // label 条目挂在打标当时的文件叶子上，不一定是 `root → leafId` 这条链上的条目：直接按 keep 过滤会丢掉
  // 分叉点之前给早期节点打的标签。按 buildSessionTree 的口径（时间戳晚者胜、同时间文件靠后者胜）算出每个
  // 目标的最终状态，把不在链上的最终 label 重接到链尾：新文件仍是一条闭合的单链，omp 和会话树都能恢复标签。
  const finalLabels = new Map<string, { entry: RawLine; label: string | null; at: number; order: number }>();
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index] as RawLine;
    if (entry.value["type"] !== "label") continue;
    const target = entry.value["targetId"];
    if (typeof target !== "string" || !keep.has(target)) continue;
    const raw = entry.value["label"];
    const time = typeof entry.value["timestamp"] === "string" ? Date.parse(entry.value["timestamp"]) : Number.NaN;
    const at = Number.isNaN(time) ? 0 : time;
    const previous = finalLabels.get(target);
    if (previous === undefined || at >= previous.at) {
      finalLabels.set(target, {
        entry,
        label: typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null,
        at,
        order: index,
      });
    }
  }
  let tailId = kept.at(-1)?.id ?? null;
  for (const record of [...finalLabels.values()].sort((left, right) => left.order - right.order)) {
    if (keep.has(record.entry.id)) continue;
    // 空标签只在链上还留着更早的非空标签时需要：它负责把那个标签清掉。否则追加一个清除条目没有意义。
    const clearsKeptLabel =
      record.label === null &&
      kept.some(
        (entry) =>
          entry.value["type"] === "label" &&
          entry.value["targetId"] === record.entry.value["targetId"] &&
          typeof entry.value["label"] === "string" &&
          entry.value["label"].trim() !== "",
      );
    if (record.label === null && !clearsKeptLabel) continue;
    body.push(JSON.stringify({ ...record.entry.value, parentId: tailId }));
    tailId = record.entry.id;
  }

  const lines = [
    ...(slot === null ? [] : [rebuildTitleSlot(slot.value, slot.bytes, options.now)]),
    JSON.stringify({
      ...header,
      id: options.newId,
      timestamp: options.now,
      parentSession: options.sourceFile,
      forkTrigger: "edit",
      branchOf: sourceId,
      providerPromptCacheKey:
        typeof header["providerPromptCacheKey"] === "string" ? header["providerPromptCacheKey"] : sourceId,
      ...(options.leafId === null ? {} : { forkedAt: options.leafId }),
    }),
    ...body,
  ];
  return { text: `${lines.join("\n")}\n`, entries: body.length };
}

/** 重建标题槽：保留标题与来源，更新时间换成 now；只有原本就有 pad 或确实需要补齐宽度时才写 pad。 */
function rebuildTitleSlot(value: Record<string, unknown>, bytes: number, now: string): string {
  const hasPad = "pad" in value;
  const base: Record<string, unknown> = { ...value, updatedAt: now, ...(hasPad ? { pad: "" } : {}) };
  const pad = Math.max(0, bytes - Buffer.byteLength(JSON.stringify(base), "utf8"));
  if (!hasPad && pad === 0) return JSON.stringify(base);
  return JSON.stringify({ ...base, pad: " ".repeat(pad) });
}

/** 新会话文件路径：和原父文件同目录、同 omp 命名（`<YYYY-MM-DDTHH-MM-SS-SSSZ>_<id>.jsonl`）。 */
export function forkSessionFilePath(sourceFile: string, id: string, now: Date): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  return path.join(path.dirname(sourceFile), `${stamp}_${id}.jsonl`);
}
