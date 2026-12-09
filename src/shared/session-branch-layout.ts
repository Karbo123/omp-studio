// 会话树的分支图布局（纯计算，渲染进程和单测共用；图形只画用户消息，压缩点 / 分支摘要在列表模式里看）。
// 一列一轮（会话文件顺序），一条分支一条 lane：第一个孩子接在父节点的 lane 上，其余孩子各开一条新 lane，
// 所以主线是一条直线，分叉是往下斜出去的直线（和 git 的提交图一个读法）。收起一个分叉点 = 隐藏它的全部子孙，
// 剩下的节点重新排 x（时间轴不留空），lane 不回收（同一份数据每次画出来都一样）。
import type { SessionTreeNode } from "./ipc.ts";

/** 节点在画布上的矩形（React Flow 的 node 尺寸）。 */
export const branchNodeWidth = 148;
export const branchNodeHeight = 44;
/** 相邻两轮的水平间距（比节点宽，留出连线的直线段）。 */
export const branchStepX = 172;
/** 相邻两条 lane 的垂直间距。 */
export const branchLaneHeight = 74;
/** 画布四周留白。 */
export const branchPad = 14;
/** 圆圈旁的摘要最多几个字：中文按 1 个字、其他按半个字算。 */
const branchSummaryWidth = 5;
/** 这个码位往上（CJK、全角标点）按一个"字"算，其余按半个。 */
const wideCharFrom = 0x2e80;

export interface SessionBranchNode {
  entryId: string;
  /** 第几条用户消息（1 起，按会话文件顺序，收起分支也不变）：画在圆圈里。 */
  turn: number;
  /** 圆圈旁的摘要，超长截断加 "…"；只有图片的消息为空串（界面自己换成本地化文案）。 */
  summary: string;
  /** 消息全文 / 标签，做 title。 */
  text: string;
  label: string | null;
  lane: number;
  /** 节点左上角（React Flow 的 position）。 */
  x: number;
  y: number;
  onCurrentBranch: boolean;
  current: boolean;
  /** 用户消息子分支数：> 1 才是分叉点，能收起。 */
  branches: number;
  /** 这个分叉点收起了（子孙都没画）。 */
  collapsed: boolean;
  /** 因为这里收起而没画的节点数。 */
  hidden: number;
}

export interface SessionBranchEdge {
  source: string;
  target: string;
  /** 目标节点的 lane：连线按分支上色。 */
  lane: number;
  /** 两段都在当前分支上。 */
  onCurrentBranch: boolean;
}

export interface SessionBranchLayout {
  nodes: SessionBranchNode[];
  edges: SessionBranchEdge[];
  /** 画布内容大小（留白算在内）。 */
  width: number;
  height: number;
  /** 画出来的节点数 / 会话里的用户消息总数。 */
  visible: number;
  total: number;
}

/** 最近的上一条用户消息（和列表里的 parent 一样跳过压缩点、分支摘要，并防环）；找不到为 null。 */
function userParent(node: SessionTreeNode, byId: ReadonlyMap<string, SessionTreeNode>): string | null {
  const seen = new Set<string>();
  let parent = node.parent;
  while (parent !== null && !seen.has(parent)) {
    seen.add(parent);
    const ancestor = byId.get(parent);
    if (ancestor === undefined) return null;
    if (ancestor.kind === "user") return ancestor.entryId;
    parent = ancestor.parent;
  }
  return null;
}

/** 消息 → 节点上的摘要：空白折成一个空格，超过 `width` 个字截断加 "…"。 */
export function sessionBranchSummary(text: string, width = branchSummaryWidth): string {
  const flat = text.replace(/\s+/g, " ").trim();
  let used = 0;
  let end = 0;
  for (const char of flat) {
    const size = (char.codePointAt(0) ?? 0) >= wideCharFrom ? 1 : 0.5;
    if (used + size > width) return `${flat.slice(0, end)}…`;
    used += size;
    end += char.length;
  }
  return flat;
}

/**
 * 会话树 → 分支图。`collapsed` 里是收起的分叉点（entryId）；只认有多个用户消息子分支的节点，别的忽略。
 * 节点顺序 = 会话文件顺序（先序），和列表一致。
 */
export function layoutSessionBranch(
  nodes: readonly SessionTreeNode[],
  collapsed: ReadonlySet<string> = new Set(),
): SessionBranchLayout {
  const byId = new Map(nodes.map((node) => [node.entryId, node]));
  const children = new Map<string | null, string[]>();
  const parentOf = new Map<string, string | null>();
  const turnOf = new Map<string, number>();
  const total = nodes.filter((node) => node.kind === "user").length;

  for (const node of nodes) {
    if (node.kind !== "user") continue;
    turnOf.set(node.entryId, turnOf.size + 1);
    const parent = userParent(node, byId);
    parentOf.set(node.entryId, parent);
    const siblings = children.get(parent);
    if (siblings === undefined) children.set(parent, [node.entryId]);
    else siblings.push(node.entryId);
  }

  // 收起：分叉点的全部子孙（用户消息）不画，记下每个分叉点藏了几个。
  const hidden = new Set<string>();
  const hiddenBy = new Map<string, number>();
  for (const node of nodes) {
    if (node.kind !== "user" || !collapsed.has(node.entryId)) continue;
    const direct = children.get(node.entryId) ?? [];
    if (direct.length < 2) continue;
    const stack = [...direct];
    let count = 0;
    while (stack.length > 0) {
      const id = stack.pop() as string;
      if (hidden.has(id)) continue;
      hidden.add(id);
      count += 1;
      stack.push(...(children.get(id) ?? []));
    }
    hiddenBy.set(node.entryId, count);
  }

  // 主线（当前分支）的孩子排第一，接在父节点的 lane 上：被放弃的分支往外侧让，图的读法和面板的高亮一致。
  const mainChild = new Map<string | null, string | undefined>();
  for (const [parent, ids] of children)
    mainChild.set(parent, ids.find((id) => byId.get(id)?.onCurrentBranch) ?? ids[0]);

  const lanes = new Map<string, number>();
  const drawn: SessionBranchNode[] = [];
  let nextLane = 1;
  for (const node of nodes) {
    if (node.kind !== "user" || hidden.has(node.entryId)) continue;
    const parent = parentOf.get(node.entryId) ?? null;
    const first = mainChild.get(parent) === node.entryId;
    // 第一个孩子接父节点的 lane（主线是直线）；同一分叉点后面的孩子、或另一个根，各开一条新 lane。
    const lane = parent === null ? (first ? 0 : nextLane++) : first ? (lanes.get(parent) ?? 0) : nextLane++;
    lanes.set(node.entryId, lane);
    const index = drawn.length;
    drawn.push({
      entryId: node.entryId,
      turn: turnOf.get(node.entryId) ?? index + 1,
      summary: sessionBranchSummary(node.text),
      text: node.text,
      label: node.label ?? null,
      lane,
      x: branchPad + index * branchStepX,
      y: branchPad + lane * branchLaneHeight,
      onCurrentBranch: node.onCurrentBranch,
      current: node.current,
      branches: (children.get(node.entryId) ?? []).length,
      collapsed: hiddenBy.has(node.entryId),
      hidden: hiddenBy.get(node.entryId) ?? 0,
    });
  }

  const drawnById = new Map(drawn.map((node) => [node.entryId, node]));
  const edges: SessionBranchEdge[] = [];
  for (const node of drawn) {
    const parent = parentOf.get(node.entryId) ?? null;
    const ancestor = parent === null ? undefined : drawnById.get(parent);
    if (ancestor === undefined) continue;
    edges.push({
      source: ancestor.entryId,
      target: node.entryId,
      lane: node.lane,
      onCurrentBranch: node.onCurrentBranch && ancestor.onCurrentBranch,
    });
  }

  const width = drawn.length === 0 ? 0 : branchPad * 2 + (drawn.length - 1) * branchStepX + branchNodeWidth;
  const laneCount = drawn.reduce((max, node) => Math.max(max, node.lane), 0);
  const height = drawn.length === 0 ? 0 : branchPad * 2 + laneCount * branchLaneHeight + branchNodeHeight;
  return { nodes: drawn, edges, width, height, visible: drawn.length, total };
}
