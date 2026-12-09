// 项目会话图（Chat Graph）的布局：纯计算，渲染进程和单测共用。只画用户消息轮次，压缩点 / 分支摘要投影到最近的用户祖先。
// 读法同 git 提交图：一条会话 / 一条分支一条 lane（Y），轮次沿时间向右推进（X）；当前选中任务所在会话在 lane 0，
// 分叉向下方的新 lane 生长。收起一个分叉点 = 隐藏它的全部子孙（含跨会话子分支），X 按画出来的轮次重排。
import type { ProjectChatGraphNode, ProjectChatGraphSession, ProjectChatGraphView } from "./ipc.ts";
import { sessionBranchSummary } from "./session-branch-layout.ts";

/** 节点矩形（React Flow 的 node 尺寸）。 */
export const projectGraphNodeWidth = 176;
export const projectGraphNodeHeight = 46;
/** 相邻两轮的水平间距（比节点宽，留出连线的直线段）。 */
export const projectGraphStepX = 200;
/** 相邻两条 lane 的垂直间距。 */
export const projectGraphLaneHeight = 74;
/** 画布四周留白。 */
export const projectGraphPad = 16;

export interface ProjectChatGraphLayoutNode {
  nodeKey: string;
  sessionId: string;
  taskId: ProjectChatGraphNode["taskId"];
  entryId: string;
  /** 会话内第几条用户消息（1 起；收起分支也不变）。 */
  turn: number;
  /** 圆圈旁的摘要（中文 5 字 / 英文 10 字符，复用会话树的分支摘要口径）。 */
  summary: string;
  /** 完整的第一行文字（悬停提示）。 */
  text: string;
  label: string | null;
  /** 会话最后一轮的结果（颜色点 / 状态）。 */
  status: ProjectChatGraphNode["lastTurn"];
  /** 当前分支上的最后一个用户节点。 */
  current: boolean;
  onCurrentBranch: boolean;
  /** 所有子节点数（同会话分叉 + 跨会话子分支）；> 1 才能收起。 */
  branches: number;
  /** 这个分叉点收起了（子孙都没画）。 */
  collapsed: boolean;
  /** 因为这里收起而没画的节点数。 */
  hidden: number;
  /** 跨会话分叉子会话的第一轮（它的父节点在另一个会话里）。 */
  crossSession: boolean;
  lane: number;
  /** 节点左上角（React Flow 的 position）。 */
  x: number;
  y: number;
}

export interface ProjectChatGraphLayoutEdge {
  source: string;
  target: string;
  /** 目标节点的 lane：连线按分支上色。 */
  lane: number;
  crossSession: boolean;
  /** 两段都在当前分支上。 */
  onCurrentBranch: boolean;
}

export interface ProjectChatGraphLayout {
  nodes: ProjectChatGraphLayoutNode[];
  edges: ProjectChatGraphLayoutEdge[];
  /** 画布内容大小（留白算在内）。 */
  width: number;
  height: number;
  /** 画出来的节点数 / 图里的节点总数。 */
  visible: number;
  total: number;
}

/** 会话的父会话 id；`parentId` 可能指向不在这张图里的会话。 */
function sessionOrder(sessions: readonly ProjectChatGraphSession[]): ProjectChatGraphSession[] {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const ordered: ProjectChatGraphSession[] = [];
  const seen = new Set<string>();
  const visit = (session: ProjectChatGraphSession): void => {
    if (seen.has(session.id)) return;
    seen.add(session.id);
    ordered.push(session);
    for (const child of sessions) if (child.parentId === session.id) visit(child);
  };
  for (const session of sessions) if (session.parentId === null || !byId.has(session.parentId)) visit(session);
  for (const session of sessions) visit(session);
  return ordered;
}

/**
 * 图 → 布局。`collapsed` 里是收起的节点 nodeKey（只有 `branches > 1` 的节点有效，别的忽略）。
 * 节点顺序 = 图里的顺序（会话索引顺序 + 会话文件顺序）；`currentSessionId` 决定 lane 0。
 */
export function layoutProjectChatGraph(
  graph: ProjectChatGraphView,
  collapsed: ReadonlySet<string> = new Set(),
): ProjectChatGraphLayout {
  const items = graph.nodes;
  const byKey = new Map(graph.nodes.map((node) => [node.nodeKey, node]));
  const sessionById = new Map(graph.sessions.map((session) => [session.id, session]));
  const currentSessionId = graph.currentSessionId ?? null;

  // 当前会话到根的链：这条链上的会话优先占 lane 0。
  const currentChain = new Set<string>();
  for (let id = currentSessionId; id !== null && !currentChain.has(id);) {
    currentChain.add(id);
    id = sessionById.get(id)?.parentId ?? null;
  }

  const children = new Map<string, string[]>();
  const parentOf = new Map<string, string>();
  const addChild = (parent: string, child: string): void => {
    if (parent === child) return;
    const siblings = children.get(parent);
    if (siblings === undefined) children.set(parent, [child]);
    else if (!siblings.includes(child)) siblings.push(child);
    if (!parentOf.has(child)) parentOf.set(child, parent);
  };

  for (const node of items) {
    if (node.parentEntryId !== null) addChild(`${node.sessionId}:${node.parentEntryId}`, node.nodeKey);
  }
  for (const node of items) {
    if (node.crossSessionFrom === null) continue;
    const parentSessionId = sessionById.get(node.sessionId)?.parentId ?? null;
    if (parentSessionId !== null) addChild(`${parentSessionId}:${node.crossSessionFrom}`, node.nodeKey);
  }

  // 收起：分叉点的全部子孙不画；记下每个分叉点藏了几个（只数它自己藏出来的节点）。
  const hidden = new Set<string>();
  const hiddenBy = new Map<string, number>();
  for (const node of items) {
    if (!collapsed.has(node.nodeKey)) continue;
    const direct = children.get(node.nodeKey) ?? [];
    if (direct.length < 2) continue;
    const stack = [...direct];
    let count = 0;
    while (stack.length > 0) {
      const key = stack.pop() as string;
      if (hidden.has(key)) continue;
      hidden.add(key);
      count += 1;
      stack.push(...(children.get(key) ?? []));
    }
    hiddenBy.set(node.nodeKey, count);
  }

  /** 主孩子：当前会话的跨会话子分支 > 当前链上的孩子 > 当前分支上的孩子 > 第一个。 */
  const mainChild = new Map<string, string | undefined>();
  for (const [parent, ids] of children) {
    const chosen =
      ids.find((key) => byKey.get(key)?.sessionId === currentSessionId) ??
      ids.find((key) => currentChain.has(byKey.get(key)?.sessionId ?? "")) ??
      ids.find((key) => byKey.get(key)?.onCurrentBranch === true) ??
      ids[0];
    mainChild.set(parent, chosen);
  }

  // lane：从根往下走，主孩子接父节点的 lane，其余孩子各开一条新 lane。
  const lanes = new Map<string, number>();
  let nextLane = 0;
  const place = (key: string, lane: number): void => {
    if (lanes.has(key)) return;
    lanes.set(key, lane);
    const ids = (children.get(key) ?? []).filter((child) => !hidden.has(child));
    ids.forEach((child, index) => place(child, index === 0 ? lane : nextLane++));
  };

  const roots = graph.nodes.filter((node) => !parentOf.has(node.nodeKey) && !hidden.has(node.nodeKey));
  // 当前链的根排前面，确保它拿到 lane 0；其余根各占一条新 lane。
  const orderedRoots = [
    ...roots.filter((node) => currentChain.has(node.sessionId)),
    ...roots.filter((node) => !currentChain.has(node.sessionId)),
  ];
  for (const node of orderedRoots) place(node.nodeKey, nextLane++);
  // 环（理论上不会有）：还没 place 的节点各给一条 lane，至少画得出来。
  for (const node of items) {
    if (hidden.has(node.nodeKey) || lanes.has(node.nodeKey)) continue;
    place(node.nodeKey, nextLane++);
  }

  // X：每个会话从自己的起点开始，父节点右边一列；同一次分叉的兄弟节点在同一列（不同 lane），
  // 这样从分叉点画到兄弟分支的线不会穿过中间那条分支的节点。子会话接在父会话分叉点右边一列。
  const orderedSessions = sessionOrder(graph.sessions);
  const visibleBySession = new Map<string, ProjectChatGraphNode[]>();
  const columnOf = new Map<string, number>();
  for (const node of items) {
    if (hidden.has(node.nodeKey)) continue;
    const visible = visibleBySession.get(node.sessionId) ?? [];
    visible.push(node);
    visibleBySession.set(node.sessionId, visible);
    const parentKey = node.parentEntryId === null ? null : `${node.sessionId}:${node.parentEntryId}`;
    columnOf.set(node.nodeKey, parentKey === null ? 0 : (columnOf.get(parentKey) ?? -1) + 1);
  }
  const startX = new Map(orderedSessions.map((session) => [session.id, projectGraphPad]));
  const xOf = (node: ProjectChatGraphNode): number =>
    (startX.get(node.sessionId) ?? projectGraphPad) + (columnOf.get(node.nodeKey) ?? 0) * projectGraphStepX;
  for (const session of orderedSessions) {
    const first = visibleBySession.get(session.id)?.[0];
    if (first === undefined) continue;
    if (session.parentId === null || first.crossSessionFrom === null) continue;
    const source = byKey.get(`${session.parentId}:${first.crossSessionFrom}`);
    if (source === undefined || hidden.has(source.nodeKey)) continue;
    startX.set(session.id, xOf(source) + projectGraphStepX);
  }

  const turnOf = new Map<string, number>();
  const perSessionTurn = new Map<string, number>();
  for (const node of items) {
    const turn = (perSessionTurn.get(node.sessionId) ?? 0) + 1;
    perSessionTurn.set(node.sessionId, turn);
    turnOf.set(node.nodeKey, turn);
  }

  const drawn: ProjectChatGraphLayoutNode[] = [];
  for (const node of items) {
    if (hidden.has(node.nodeKey)) continue;
    const lane = lanes.get(node.nodeKey) ?? 0;
    drawn.push({
      nodeKey: node.nodeKey,
      sessionId: node.sessionId,
      taskId: node.taskId,
      entryId: node.entryId,
      turn: turnOf.get(node.nodeKey) ?? drawn.length + 1,
      summary: sessionBranchSummary(node.text),
      text: node.text,
      label: node.label,
      status: node.lastTurn,
      current: node.current,
      onCurrentBranch: node.onCurrentBranch,
      branches: (children.get(node.nodeKey) ?? []).length,
      collapsed: hiddenBy.has(node.nodeKey),
      hidden: hiddenBy.get(node.nodeKey) ?? 0,
      crossSession: node.crossSessionFrom !== null,
      lane,
      x: xOf(node),
      y: projectGraphPad + lane * projectGraphLaneHeight,
    });
  }

  const drawnByKey = new Map(drawn.map((node) => [node.nodeKey, node]));
  const edges: ProjectChatGraphLayoutEdge[] = [];
  for (const node of items) {
    if (hidden.has(node.nodeKey)) continue;
    const target = drawnByKey.get(node.nodeKey);
    if (target === undefined) continue;
    const parentKey = parentOf.get(node.nodeKey);
    if (parentKey !== undefined) {
      const source = drawnByKey.get(parentKey);
      if (source !== undefined)
        edges.push({
          source: parentKey,
          target: node.nodeKey,
          lane: target.lane,
          crossSession: node.crossSessionFrom !== null,
          onCurrentBranch: source.onCurrentBranch && target.onCurrentBranch,
        });
    }
  }

  const maxLane = drawn.reduce((max, node) => Math.max(max, node.lane), 0);
  const maxX = drawn.reduce((max, node) => Math.max(max, node.x), 0);
  const width = drawn.length === 0 ? 0 : maxX + projectGraphNodeWidth + projectGraphPad;
  const height =
    drawn.length === 0 ? 0 : projectGraphPad * 2 + maxLane * projectGraphLaneHeight + projectGraphNodeHeight;
  return { nodes: drawn, edges, width, height, visible: drawn.length, total: graph.nodes.length };
}
