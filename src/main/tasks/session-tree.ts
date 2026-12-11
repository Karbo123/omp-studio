// 会话树的原始节点 → 会话树面板用的节点列表（纯函数）。
// omp 的树节点是 `{ entry, children }`，entry 是会话文件里的一行（model_change、message、compaction…）；
// 面板列用户消息、按区间合并后的 AI Output（只取正常文本，忽略 thinking / tool call）、压缩点和分支摘要（分隔 / 摘要节点），
// 并把 label 条目打在对应节点上。
import type { SessionTreeNode, SessionTreeNodeKind } from "../../shared/ipc.ts";

const MAX_TEXT_CHARS = 200;

interface RawNode {
  entry: Record<string, unknown>;
  children: RawNode[];
}

interface ListedNode {
  entryId: string;
  kind: SessionTreeNodeKind;
  text: string;
  fullText?: string;
  firstEntryId?: string;
  lastEntryId?: string;
  /** 合并 AI Output 覆盖的所有会话条目（助手消息、工具调用 / 结果）；活跃态和跨会话对齐都看它。 */
  entryIds?: string[];
  tokensBefore?: number;
  parent: number;
  children: number[];
}

function isRawNode(value: unknown): value is RawNode {
  return (
    typeof value === "object" &&
    value !== null &&
    "entry" in value &&
    typeof value.entry === "object" &&
    value.entry !== null &&
    "children" in value &&
    Array.isArray(value.children)
  );
}

function textBlocks(entry: Record<string, unknown>): string | null {
  if (entry["type"] !== "message") return null;
  const message = entry["message"];
  if (typeof message !== "object" || message === null) return null;
  const content = (message as Record<string, unknown>)["content"];
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block: unknown) =>
      typeof block === "object" &&
      block !== null &&
      (block as Record<string, unknown>)["type"] === "text" &&
      typeof (block as Record<string, unknown>)["text"] === "string"
        ? [(block as Record<string, string>)["text"] as string]
        : [],
    )
    .join("\n");
}

/** 用户消息的完整文字（不是 omp 注入的 attribution=agent 消息）；不是用户消息返回 null。 */
/** 用户消息的完整正文（不含 agent 注入的 attribution 消息）；不是用户消息返回 null。 */
export function userEntryFullText(entry: Record<string, unknown>): string | null {
  if (entry["type"] !== "message") return null;
  const message = entry["message"];
  if (typeof message !== "object" || message === null) return null;
  const fields = message as Record<string, unknown>;
  if (fields["role"] !== "user" || fields["attribution"] === "agent") return null;
  return textBlocks(entry) ?? "";
}

/** 用户消息的第一行预览；不是用户消息返回 null。 */
export function userEntryText(entry: Record<string, unknown>): string | null {
  const full = userEntryFullText(entry);
  if (full === null) return null;
  const firstLine = full.split("\n").find((line) => line.trim() !== "") ?? "";
  const line = firstLine.trim();
  return line.length > MAX_TEXT_CHARS ? `${line.slice(0, MAX_TEXT_CHARS)}…` : line;
}

/** 助手消息的正常文本回答：只看 text 块，thinking / toolCall / toolResult 都不算；没有文字返回 null。 */
function assistantEntryText(entry: Record<string, unknown>): string | null {
  if (entry["type"] !== "message") return null;
  const message = entry["message"];
  if (typeof message !== "object" || message === null) return null;
  if ((message as Record<string, unknown>)["role"] !== "assistant") return null;
  const text = textBlocks(entry)?.trim() ?? "";
  return text === "" ? null : text;
}

/** 预览文字：取第一个非空行，截断到 200 字；完整文字另放 fullText。 */
function previewText(full: string): string {
  const line =
    full
      .split("\n")
      .find((candidate) => candidate.trim() !== "")
      ?.trim() ?? "";
  return line.length > MAX_TEXT_CHARS ? `${line.slice(0, MAX_TEXT_CHARS)}…` : line;
}

/** 摘要预览：去掉 omp 固定的开头（"User explored another conversation branch…" / "Exploration summary:"）、Markdown 标题和列表符号，取第一句有内容的话。 */
function summaryPreview(summary: string): string {
  const body = summary
    .replace(/^\s*User explored another conversation branch, then returned here\.\s*/, "")
    .replace(/^\s*Exploration summary:\s*/, "");
  const lines = body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const content = lines.find((line) => !line.startsWith("#")) ?? lines[0] ?? "";
  const line = content.replace(/^#{1,6}\s*/, "").replace(/^[-*]\s+(\[[ x]\]\s+)?/, "");
  return line.length > MAX_TEXT_CHARS ? `${line.slice(0, MAX_TEXT_CHARS)}…` : line;
}

/** 条目 → 面板里的节点种类和文字；不直接显示的条目（助手消息、model_change、label…）返回 null。 */
function displayOf(
  entry: Record<string, unknown>,
): Pick<ListedNode, "kind" | "text" | "fullText" | "tokensBefore"> | null {
  const userFull = userEntryFullText(entry);
  if (userFull !== null) return { kind: "user", text: previewText(userFull), fullText: userFull };
  if (entry["type"] === "compaction") {
    const tokens = entry["tokensBefore"];
    return {
      kind: "compaction",
      text: "",
      ...(typeof tokens === "number" && Number.isFinite(tokens) ? { tokensBefore: tokens } : {}),
    };
  }
  if (entry["type"] === "branch_summary") {
    const summary = entry["summary"];
    return { kind: "branch_summary", text: typeof summary === "string" ? summaryPreview(summary) : "" };
  }
  return null;
}

interface AssistantSegment {
  /** `listed` 里的下标；后续助手消息 / 工具结果并进来。 */
  index: number;
  texts: string[];
}

interface LabelRecord {
  at: number | null;
  order: number;
  label: string | null;
}

/** 同一个目标的标签记录哪个更新：有真实时间戳的优先；同时间（或都没有）时后来出现的赢。 */
function isNewerLabel(next: LabelRecord, current: LabelRecord | undefined): boolean {
  if (current === undefined) return true;
  if (next.at !== null) {
    if (current.at === null) return true;
    if (next.at !== current.at) return next.at > current.at;
  } else if (current.at !== null) {
    return false;
  }
  return next.order >= current.order;
}

/**
 * 先序（兄弟按会话文件里的先后）展开用户消息、合并后的 AI Output、压缩点和分支摘要。
 * AI Output 以相邻两次 User Input 为界，把区间内所有助手正常文本拼起来；tool call / thinking 不计。
 * 缩进只在"父节点有不止一个子节点"时加一级，一条直线的对话全部在第 0 级。
 * `label` 条目（`targetId` + `label`，空 = 清除）打在对应节点上：同一个目标多次打标签，时间最晚的算（时间相同按遍历顺序）。
 */
export function buildSessionTree(tree: readonly unknown[], leafId: string | null): SessionTreeNode[] {
  const parentOf = new Map<string, string | null>();
  const listed: ListedNode[] = [];
  const labels = new Map<string, LabelRecord>();
  let labelOrder = 0;

  interface Frame {
    node: RawNode;
    listedParent: number;
    /** 当前线性路径上正在合并的 AI Output；分叉、用户消息、压缩点之后为 null。 */
    segment: AssistantSegment | null;
    /** 这一轮里第一条助手文本之前出现的消息条目（工具调用 / 结果），并进随后创建的 AI Output。 */
    pending: string[];
  }

  const stack: Frame[] = [];
  for (let i = tree.length - 1; i >= 0; i--) {
    const root = tree[i];
    if (isRawNode(root)) stack.push({ node: root, listedParent: -1, segment: null, pending: [] });
  }
  while (stack.length > 0) {
    const { node, listedParent, segment, pending } = stack.pop() as Frame;
    const id = node.entry["id"];
    const parentId = node.entry["parentId"];
    if (typeof id === "string") parentOf.set(id, typeof parentId === "string" ? parentId : null);
    let nextParent = listedParent;
    let nextSegment = segment;
    let nextPending = pending;
    const shown = typeof id === "string" ? displayOf(node.entry) : null;
    if (typeof id === "string" && shown !== null) {
      const index = listed.length;
      listed.push({ entryId: id, ...shown, parent: listedParent, children: [] });
      if (listedParent >= 0) (listed[listedParent] as ListedNode).children.push(index);
      nextParent = index;
      // 用户消息、压缩点、分支摘要都结束上一段 AI Output。
      nextSegment = null;
      nextPending = [];
    }
    const answer = typeof id === "string" ? assistantEntryText(node.entry) : null;
    if (typeof id === "string" && answer !== null) {
      if (nextSegment === null) {
        const index = listed.length;
        listed.push({
          entryId: id,
          kind: "assistant",
          text: previewText(answer),
          fullText: answer,
          firstEntryId: id,
          lastEntryId: id,
          entryIds: [...nextPending, id],
          parent: listedParent,
          children: [],
        });
        nextParent = index;
        nextSegment = { index, texts: [answer] };
      } else {
        const target = listed[nextSegment.index] as ListedNode;
        nextSegment.texts.push(answer);
        const fullText = nextSegment.texts.join("\n\n");
        target.entryId = id;
        target.lastEntryId = id;
        target.text = previewText(fullText);
        target.fullText = fullText;
        target.entryIds?.push(id);
        nextParent = nextSegment.index;
      }
      nextPending = [];
    } else if (typeof id === "string" && shown === null && node.entry["type"] === "message") {
      if (nextSegment !== null) {
        // 工具调用 / 工具结果也在这一轮 AI Output 里；活跃态要能看到停在它们上面的叶子。
        (listed[nextSegment.index] as ListedNode).entryIds?.push(id);
      } else {
        nextPending = [...nextPending, id];
      }
    }
    if (node.entry["type"] === "label") {
      labelOrder += 1;
      const target = node.entry["targetId"];
      const label = node.entry["label"];
      if (typeof target === "string") {
        const parsed = typeof node.entry["timestamp"] === "string" ? Date.parse(node.entry["timestamp"]) : Number.NaN;
        const record: LabelRecord = {
          at: Number.isNaN(parsed) ? null : parsed,
          order: labelOrder,
          label: typeof label === "string" && label.trim() !== "" ? label.trim() : null,
        };
        if (isNewerLabel(record, labels.get(target))) labels.set(target, record);
      }
    }
    // 一个节点有多个孩子 = 这里分叉（retry、/tree 回溯出的第二条回答）：每条分支各自一段 AI Output，
    // 不能把兄弟分支的回答揉进同一个节点。
    const childSegment = node.children.length > 1 ? null : nextSegment;
    const childPending = node.children.length > 1 ? [] : nextPending;
    for (let i = node.children.length - 1; i >= 0; i--) {
      const child = node.children[i];
      if (isRawNode(child))
        stack.push({ node: child, listedParent: nextParent, segment: childSegment, pending: childPending });
    }
  }

  const merged = listed;
  const children: number[][] = merged.map(() => []);
  for (let index = 0; index < merged.length; index += 1) {
    const parent = (merged[index] as ListedNode).parent;
    if (parent >= 0) (children[parent] as number[]).push(index);
  }
  for (let index = 0; index < merged.length; index += 1) (merged[index] as ListedNode).children = children[index] ?? [];

  const onBranch = new Set<string>();
  for (let id = leafId; id !== null && !onBranch.has(id); id = parentOf.get(id) ?? null) onBranch.add(id);
  // 合并节点只要任意一条所属条目在当前分支上，它就在；停在工具调用 / 工具结果上的叶子也算。
  const itemOnBranch = merged.map((item) => (item.entryIds ?? [item.entryId]).some((id) => onBranch.has(id)));

  const indents: number[] = [];
  return merged.map((item, index) => {
    const parent = item.parent >= 0 ? (merged[item.parent] as ListedNode) : null;
    const indent = parent === null ? 0 : (indents[item.parent] as number) + (parent.children.length > 1 ? 1 : 0);
    indents[index] = indent;
    let labelRecord: LabelRecord | undefined;
    for (const entryId of item.entryIds ?? [item.entryId]) {
      const candidate = labels.get(entryId);
      if (candidate !== undefined && isNewerLabel(candidate, labelRecord)) labelRecord = candidate;
    }
    const label = labelRecord?.label ?? null;
    return {
      entryId: item.entryId,
      kind: item.kind,
      text: item.text,
      ...(item.fullText === undefined ? {} : { fullText: item.fullText }),
      ...(item.firstEntryId === undefined ? {} : { firstEntryId: item.firstEntryId }),
      ...(item.lastEntryId === undefined ? {} : { lastEntryId: item.lastEntryId }),
      ...(item.entryIds === undefined || item.entryIds.length <= 1 ? {} : { entryIds: item.entryIds }),
      ...(item.tokensBefore === undefined ? {} : { tokensBefore: item.tokensBefore }),
      ...(label === null ? {} : { label }),
      parent: parent === null ? null : parent.entryId,
      indent,
      onCurrentBranch: itemOnBranch[index] === true,
      current: itemOnBranch[index] === true && !item.children.some((child) => itemOnBranch[child] === true),
    };
  });
}
