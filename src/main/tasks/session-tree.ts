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
  tokensBefore?: number;
  label?: string;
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

interface AssistantBucket {
  texts: string[];
  entryIds: string[];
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
  const labels = new Map<string, { at: number; label: string | null }>();
  const assistantByUser = new Map<string, AssistantBucket>();
  const userListedIndex = new Map<string, number>();

  const stack: { node: RawNode; listedParent: number; ownerUser: string | null }[] = [];
  for (let i = tree.length - 1; i >= 0; i--) {
    const root = tree[i];
    if (isRawNode(root)) stack.push({ node: root, listedParent: -1, ownerUser: null });
  }
  while (stack.length > 0) {
    const { node, listedParent, ownerUser } = stack.pop() as {
      node: RawNode;
      listedParent: number;
      ownerUser: string | null;
    };
    const id = node.entry["id"];
    const parentId = node.entry["parentId"];
    if (typeof id === "string") parentOf.set(id, typeof parentId === "string" ? parentId : null);
    let nextParent = listedParent;
    let nextOwner = ownerUser;
    const shown = typeof id === "string" ? displayOf(node.entry) : null;
    if (typeof id === "string" && shown !== null) {
      const index = listed.length;
      listed.push({ entryId: id, ...shown, parent: listedParent, children: [] });
      if (listedParent >= 0) (listed[listedParent] as ListedNode).children.push(index);
      nextParent = index;
      if (shown.kind === "user") {
        userListedIndex.set(id, index);
        nextOwner = id;
      }
    }
    if (typeof id === "string" && nextOwner !== null) {
      const answer = assistantEntryText(node.entry);
      if (answer !== null) {
        const bucket = assistantByUser.get(nextOwner);
        if (bucket === undefined) assistantByUser.set(nextOwner, { texts: [answer], entryIds: [id] });
        else {
          bucket.texts.push(answer);
          bucket.entryIds.push(id);
        }
      }
    }
    if (node.entry["type"] === "label") {
      const target = node.entry["targetId"];
      const label = node.entry["label"];
      if (typeof target === "string") {
        const at = typeof node.entry["timestamp"] === "string" ? Date.parse(node.entry["timestamp"]) : Number.NaN;
        const previous = labels.get(target);
        const stamp = Number.isNaN(at) ? 0 : at;
        if (previous === undefined || stamp >= previous.at)
          labels.set(target, {
            at: stamp,
            label: typeof label === "string" && label.trim() !== "" ? label.trim() : null,
          });
      }
    }
    for (let i = node.children.length - 1; i >= 0; i--) {
      const child = node.children[i];
      if (isRawNode(child)) {
        stack.push({
          node: child,
          listedParent: nextParent,
          ownerUser: shown?.kind === "user" ? (typeof id === "string" ? id : ownerUser) : nextOwner,
        });
      }
    }
  }

  // 每个用户节点后面插入一个合并后的 AI Output。线性对话里它就是 user → AI → user；
  // 用户有多个分支时 AI Output 成为分叉点，下一层的用户 / 压缩点直接挂在它下面。
  const aiOldIndex = new Map<number, number>();
  for (const [userEntryId, userIndex] of userListedIndex) {
    if (!assistantByUser.has(userEntryId)) continue;
    aiOldIndex.set(userIndex, userIndex);
  }
  const oldToNew = new Map<number, number>();
  const merged: ListedNode[] = [];
  const aiNewIndex = new Map<number, number>();
  for (let oldIndex = 0; oldIndex < listed.length; oldIndex += 1) {
    const old = listed[oldIndex] as ListedNode;
    const parentOld = old.parent;
    let parent = parentOld >= 0 ? (oldToNew.get(parentOld) ?? -1) : -1;
    if (parentOld >= 0 && aiNewIndex.has(parentOld)) parent = aiNewIndex.get(parentOld) as number;
    const index = merged.length;
    oldToNew.set(oldIndex, index);
    merged.push({ ...old, parent });
    if (old.kind === "user" && aiOldIndex.has(oldIndex)) {
      const bucket = assistantByUser.get(old.entryId) as AssistantBucket;
      const fullText = bucket.texts.join("\n\n");
      let label: string | null = null;
      let labelAt = -1;
      for (const entryId of bucket.entryIds) {
        const candidate = labels.get(entryId);
        if (candidate?.label !== null && candidate !== undefined && candidate.at >= labelAt) {
          label = candidate.label;
          labelAt = candidate.at;
        }
      }
      const aiIndex = merged.length;
      aiNewIndex.set(oldIndex, aiIndex);
      const firstEntryId = bucket.entryIds[0];
      const lastEntryId = bucket.entryIds[bucket.entryIds.length - 1];
      merged.push({
        entryId: lastEntryId as string,
        kind: "assistant",
        text: previewText(fullText),
        fullText,
        ...(firstEntryId === undefined ? {} : { firstEntryId }),
        ...(lastEntryId === undefined ? {} : { lastEntryId }),
        ...(label === null ? {} : { label }),
        parent: index,
        children: [],
      });
    }
  }

  const children: number[][] = merged.map(() => []);
  for (let index = 0; index < merged.length; index += 1) {
    const parent = (merged[index] as ListedNode).parent;
    if (parent >= 0) (children[parent] as number[]).push(index);
  }
  for (let index = 0; index < merged.length; index += 1) (merged[index] as ListedNode).children = children[index] ?? [];

  const onBranch = new Set<string>();
  for (let id = leafId; id !== null && !onBranch.has(id); id = parentOf.get(id) ?? null) onBranch.add(id);

  const indents: number[] = [];
  return merged.map((item, index) => {
    const parent = item.parent >= 0 ? (merged[item.parent] as ListedNode) : null;
    const indent = parent === null ? 0 : (indents[item.parent] as number) + (parent.children.length > 1 ? 1 : 0);
    indents[index] = indent;
    const here = onBranch.has(item.entryId);
    const label = labels.get(item.entryId)?.label ?? item.label ?? null;
    return {
      entryId: item.entryId,
      kind: item.kind,
      text: item.text,
      ...(item.fullText === undefined ? {} : { fullText: item.fullText }),
      ...(item.firstEntryId === undefined ? {} : { firstEntryId: item.firstEntryId }),
      ...(item.lastEntryId === undefined ? {} : { lastEntryId: item.lastEntryId }),
      ...(item.tokensBefore === undefined ? {} : { tokensBefore: item.tokensBefore }),
      ...(label === null ? {} : { label }),
      parent: parent === null ? null : parent.entryId,
      indent,
      onCurrentBranch: here,
      current: here && !item.children.some((child) => onBranch.has((merged[child] as ListedNode).entryId)),
    };
  });
}
