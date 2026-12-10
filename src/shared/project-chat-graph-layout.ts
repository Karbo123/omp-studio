// 项目会话图（Chat Graph）的布局：纯计算，渲染进程和单测共用。
// 宏观上一条连续分支 = 一段 S 形阶跃 + 一条水平尾段；轮次只画在尾段的水平线上，分叉子曲线从父曲线某个轮次刻度的精确坐标出发。
// 读法：当前选中任务所在会话在 lane 0，分叉向下方的新 lane 生长；同会话的分叉和跨会话子会话都各自起一条子曲线。
// 收起一个分叉点 = 隐藏它的全部子孙（含跨会话子分支），曲线和刻度按剩下的轮次重排。
import type { ProjectChatGraphNode, ProjectChatGraphView } from "./ipc.ts";
import { sessionBranchSummary } from "./session-branch-layout.ts";

/** 画布四周留白。 */
export const projectGraphPad = 16;
/** 相邻两条 lane 的垂直间距。 */
export const projectGraphLaneHeight = 74;
/** 曲线拖拽后的最小水平跨度（弧长不会小于它）。 */
export const projectGraphMinCurveLength = 100;
/** 根曲线首尾轮次到端点的内边距。 */
const projectGraphCurveEndPad = 12;
/** 子曲线起点到第 1 个轮次的最小引导弧长，避免和父曲线分叉点刻度重叠。 */
export const projectGraphCurveLead = 24;
/** 弧长查找表的分段数（65 个采样点）。 */
const projectGraphCurveSamples = 64;

export interface ProjectChatGraphPoint {
  x: number;
  y: number;
}

export interface ProjectChatGraphCurveAdjustment {
  /** 根曲线起点水平偏移（子曲线起点固定吸附父曲线）。 */
  startDx?: number;
  /** 根曲线起点垂直偏移。 */
  startDy?: number;
  /** 终点水平偏移（拖拽改变显示长度）。 */
  endDx?: number;
  /** 终点垂直偏移（拖拽改变终点高度）。 */
  endDy?: number;
}

export type ProjectChatGraphAdjustments = Readonly<Record<string, ProjectChatGraphCurveAdjustment>>;

export interface ProjectChatGraphCubicSample {
  t: number;
  point: ProjectChatGraphPoint;
  /** 从起点到这里的累计弧长。 */
  distance: number;
}

export interface ProjectChatGraphCubic {
  p0: ProjectChatGraphPoint;
  c1: ProjectChatGraphPoint;
  c2: ProjectChatGraphPoint;
  p1: ProjectChatGraphPoint;
  /** 曲线总弧长。 */
  length: number;
  /** 65 个采样点（含首尾），供弧长参数化用。 */
  samples: readonly ProjectChatGraphCubicSample[];
}

export interface ProjectChatGraphCurveTick {
  nodeKey: string;
  /** 刻度中心（画布坐标）。 */
  point: ProjectChatGraphPoint;
  /** 单位切向量。 */
  tangent: ProjectChatGraphPoint;
  /** 单位法向量（切向量逆时针 90°）。 */
  normal: ProjectChatGraphPoint;
  /** 归一化弧长参数 0..1。 */
  u: number;
}

export interface ProjectChatGraphCurve {
  /** 曲线起点节点 key（也是曲线 id）。 */
  id: string;
  sessionId: string;
  /** 几何 lane（用于标题/锚点垂直位置），不决定颜色。 */
  lane: number;
  startNodeKey: string;
  nodeKeys: string[];
  /** 父曲线；根曲线为 null。 */
  parentCurveId: string | null;
  /** 子曲线吸附在父曲线的哪个轮次上。 */
  anchorNodeKey: string | null;
  crossSession: boolean;
  /** 曲线上的消息都在当前生效的会话路径上：实线；否则是已切走的历史分支：虚线。 */
  active: boolean;
  /** 会话颜色索引：同一个 session 的所有曲线共用，不同 session 分开。 */
  colorIndex: number;
  p0: ProjectChatGraphPoint;
  p1: ProjectChatGraphPoint;
  c1: ProjectChatGraphPoint;
  c2: ProjectChatGraphPoint;
  /** 实际弧长（阶跃段 + 水平段）。 */
  length: number;
  /** 阶跃结束、水平段开始的 x；根曲线 / 同 lane 曲线等于 p0.x。 */
  flatStartX: number;
  /** 弧长采样点，供卡片避让等屏幕几何计算。 */
  samples: readonly ProjectChatGraphCubicSample[];
  /** 阶跃结束后沿水平段显示的会话标题（已截断）。 */
  title: string;
  /** 完整标题，放 `<title>` 里。 */
  titleFull: string;
  titleX: number;
  titleY: number;
  /** 估算标题宽度，用来把 fitView 的边界算进去。 */
  titleWidth: number;
  ticks: ProjectChatGraphCurveTick[];
}

export interface ProjectChatGraphLayoutNode {
  nodeKey: string;
  sessionId: string;
  taskId: ProjectChatGraphNode["taskId"];
  entryId: string;
  /** 这条用户消息的时间戳（毫秒）；没有为 null。 */
  timestamp: number | null;
  /** 会话内第几条用户消息（1 起；收起分支也不变）。 */
  turn: number;
  /** 这条轮次在所属曲线里的序号（1 起）。 */
  turnIndex: number;
  /** 圆圈旁的摘要（中文 5 字 / 英文 10 字符，复用会话树的分支摘要口径）。 */
  summary: string;
  /** 完整文字（悬停提示 / 消息卡片）。 */
  text: string;
  label: string | null;
  /** 会话最后一轮的结果（颜色点 / 状态）。 */
  status: ProjectChatGraphNode["lastTurn"];
  /** 当前分支上最后一个用户节点。 */
  current: boolean;
  /** 这一轮已有助手回复，可以「分叉（回复后）」。 */
  hasReply: boolean;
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
  /** 所属曲线 id。 */
  curveId: string;
  /** 刻度中心（画布坐标）。 */
  x: number;
  y: number;
}

export interface ProjectChatGraphLayout {
  nodes: ProjectChatGraphLayoutNode[];
  curves: ProjectChatGraphCurve[];
  /** 画布内容大小（留白算在内）。 */
  width: number;
  height: number;
  /** 画出来的节点数 / 图里的节点总数。 */
  visible: number;
  total: number;
}

/** 初始水平跨度：轮次越多越长，但亚线性，100+ 轮也不会拉出超长链条。 */
export function projectGraphCurveWidth(turns: number): number {
  return Math.min(640, Math.max(120, 80 + 28 * Math.sqrt(Math.max(1, turns))));
}

/** 分叉阶跃的横向宽度：半段 tanh 结束后剩下的水平段用来放刻度和标题。 */
export function projectGraphCurveStepWidth(span: number): number {
  return Math.min(160, Math.max(48, span * 0.42));
}

/** 鼠标附近刻度的平滑高度包络：0..1，中心 1，按水平距离向两侧高斯衰减。 */
export function projectGraphTickEnvelope(horizontalDistance: number, sigma: number): number {
  if (!Number.isFinite(horizontalDistance) || sigma <= 0) return 0;
  return Math.exp(-0.5 * (horizontalDistance / sigma) ** 2);
}

export interface ProjectGraphCurveGeometry {
  c1: ProjectChatGraphPoint;
  c2: ProjectChatGraphPoint;
  flatStartX: number;
  length: number;
  samples: readonly ProjectChatGraphCubicSample[];
}

/**
 * 一条分支的几何：先一段以约 60° 切出的半段 tanh 阶跃到目标 lane，再保持水平到终点。
 * 根曲线 / 同 lane 曲线没有阶跃，整条都是水平线。
 */
export function buildProjectGraphCurveGeometry(
  p0: ProjectChatGraphPoint,
  p1: ProjectChatGraphPoint,
): ProjectGraphCurveGeometry {
  const span = p1.x - p0.x;
  const samples: ProjectChatGraphCubicSample[] = [];
  let distance = 0;
  let previous = p0;
  const push = (t: number, point: ProjectChatGraphPoint): void => {
    if (samples.length > 0) distance += Math.hypot(point.x - previous.x, point.y - previous.y);
    samples.push({ t, point, distance });
    previous = point;
  };
  const horizontal = (): ProjectGraphCurveGeometry => {
    const c1 = { x: p0.x + span / 3, y: p0.y };
    const c2 = { x: p0.x + (span * 2) / 3, y: p0.y };
    for (let index = 0; index <= projectGraphCurveSamples; index += 1) {
      const t = index / projectGraphCurveSamples;
      push(t, { x: p0.x + span * t, y: p0.y });
    }
    return { c1, c2, flatStartX: p0.x, length: distance, samples };
  };
  if (p0.y === p1.y || span <= 0) return horizontal();

  const stepWidth = projectGraphCurveStepWidth(span);
  const stepEnd = { x: p0.x + stepWidth, y: p1.y };
  // 只取 tanh 第一象限：在分叉点以约 60° 直接切出，随后收敛为水平。
  // c1 沿固定斜率 sqrt(3) 放在起点切线方向；无论跨度/高度差如何，起点角度都不变。
  const direction = Math.sign(p1.y - p0.y);
  const tangentLength = Math.min(stepWidth * 0.5, Math.abs(p1.y - p0.y) / Math.sqrt(3));
  const c1 = {
    x: p0.x + Math.max(0.001, tangentLength),
    y: p0.y + direction * Math.max(0.001, tangentLength) * Math.sqrt(3),
  };
  const c2 = { x: stepEnd.x - stepWidth * 0.36, y: p1.y };
  const step: ProjectChatGraphCubic = { p0, c1, c2, p1: stepEnd, length: 0, samples: [] };
  const stepSamples = 32;
  for (let index = 0; index <= stepSamples; index += 1) {
    const t = index / stepSamples;
    push(t * 0.66, index === 0 ? p0 : index === stepSamples ? stepEnd : cubicPoint(step, t));
  }
  for (let index = 1; index <= 16; index += 1) {
    const t = index / 16;
    push(0.66 + t * 0.34, { x: stepEnd.x + (p1.x - stepEnd.x) * t, y: p1.y });
  }
  return { c1, c2, flatStartX: stepEnd.x, length: distance, samples };
}

function cubicPoint(curve: ProjectChatGraphCubic, t: number): ProjectChatGraphPoint {
  const mt = 1 - t;
  const a = mt * mt * mt;
  const b = 3 * mt * mt * t;
  const c = 3 * mt * t * t;
  const d = t * t * t;
  return {
    x: a * curve.p0.x + b * curve.c1.x + c * curve.c2.x + d * curve.p1.x,
    y: a * curve.p0.y + b * curve.c1.y + c * curve.c2.y + d * curve.p1.y,
  };
}

/** 弧长 s 处的点（按 LUT 线性插值）。 */
export function projectGraphPointAtLength(curve: ProjectChatGraphCubic, s: number): ProjectChatGraphPoint {
  const distance = Math.min(curve.length, Math.max(0, s));
  let lo = 0;
  let hi = curve.samples.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (curve.samples[mid]!.distance < distance) lo = mid + 1;
    else hi = mid;
  }
  const index = Math.max(1, lo);
  const before = curve.samples[index - 1]!;
  const after = curve.samples[index]!;
  const span = after.distance - before.distance;
  const t = span === 0 ? 0 : (distance - before.distance) / span;
  return {
    x: before.point.x + (after.point.x - before.point.x) * t,
    y: before.point.y + (after.point.y - before.point.y) * t,
  };
}

/** SVG path：S 形阶跃 + 水平尾段；根曲线的阶跃宽度为 0。 */
export function projectGraphCurvePath(curve: ProjectChatGraphCurve): string {
  if (curve.flatStartX <= curve.p0.x + 0.001) return `M ${curve.p0.x} ${curve.p0.y} L ${curve.p1.x} ${curve.p1.y}`;
  return `M ${curve.p0.x} ${curve.p0.y} C ${curve.c1.x} ${curve.c1.y} ${curve.c2.x} ${curve.c2.y} ${curve.flatStartX} ${curve.p1.y} L ${curve.p1.x} ${curve.p1.y}`;
}

/**
 * 图 → 曲线布局。`collapsed` 里是收起的节点 nodeKey（只有 `branches > 1` 的节点有效）。
 * `adjustments` 是用户拖拽后的视图状态（按曲线 id 存，只影响显示，不写会话文件）。
 */
export function layoutProjectChatGraph(
  graph: ProjectChatGraphView,
  collapsed: ReadonlySet<string> = new Set(),
  adjustments: ProjectChatGraphAdjustments = {},
): ProjectChatGraphLayout {
  const items = graph.nodes;
  const byKey = new Map(graph.nodes.map((node) => [node.nodeKey, node]));
  const sessionById = new Map(graph.sessions.map((session) => [session.id, session]));
  const currentSessionId = graph.currentSessionId ?? null;
  // 颜色只按 session 分：同一会话的所有分支（含被 tree 切走的旧分支）同色。
  const colorBySession = new Map<string, number>();
  for (const session of graph.sessions) {
    if (!colorBySession.has(session.id)) colorBySession.set(session.id, colorBySession.size);
  }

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

  // 主孩子：当前分支上的同会话孩子 > 第一个同会话孩子；跨会话孩子永远另起一条曲线。
  const continuation = new Map<string, string | undefined>();
  for (const [parent, ids] of children) {
    const sameSession = ids.filter((key) => !hidden.has(key) && byKey.get(key)?.crossSessionFrom === null);
    continuation.set(parent, sameSession.find((key) => byKey.get(key)?.onCurrentBranch === true) ?? sameSession[0]);
  }

  // lane：主孩子接父节点的 lane，其余孩子各开一条新 lane。
  const lanes = new Map<string, number>();
  let nextLane = 0;
  const place = (key: string, lane: number): void => {
    if (lanes.has(key)) return;
    lanes.set(key, lane);
    const ids = (children.get(key) ?? []).filter((child) => !hidden.has(child));
    const main = continuation.get(key);
    if (main !== undefined) place(main, lane);
    for (const child of ids) if (child !== main) place(child, nextLane++);
  };

  const visibleItems = items.filter((node) => !hidden.has(node.nodeKey));
  const roots = visibleItems.filter((node) => !parentOf.has(node.nodeKey));
  const orderedRoots = [
    ...roots.filter((node) => currentChain.has(node.sessionId)),
    ...roots.filter((node) => !currentChain.has(node.sessionId)),
  ];
  for (const node of orderedRoots) place(node.nodeKey, nextLane++);
  for (const node of visibleItems) if (!lanes.has(node.nodeKey)) place(node.nodeKey, nextLane++);

  const turnOf = new Map<string, number>();
  const perSessionTurn = new Map<string, number>();
  for (const node of items) {
    const turn = (perSessionTurn.get(node.sessionId) ?? 0) + 1;
    perSessionTurn.set(node.sessionId, turn);
    turnOf.set(node.nodeKey, turn);
  }

  const drawn = new Map<string, ProjectChatGraphLayoutNode>();
  for (const node of visibleItems) {
    drawn.set(node.nodeKey, {
      nodeKey: node.nodeKey,
      sessionId: node.sessionId,
      taskId: node.taskId,
      entryId: node.entryId,
      timestamp: node.timestamp,
      turn: turnOf.get(node.nodeKey) ?? 0,
      turnIndex: 0,
      summary: sessionBranchSummary(node.text),
      text: node.text,
      label: node.label,
      status: node.lastTurn,
      current: node.current,
      hasReply: node.hasReply,
      onCurrentBranch: node.onCurrentBranch,
      branches: (children.get(node.nodeKey) ?? []).length,
      collapsed: hiddenBy.has(node.nodeKey),
      hidden: hiddenBy.get(node.nodeKey) ?? 0,
      crossSession: node.crossSessionFrom !== null,
      lane: lanes.get(node.nodeKey) ?? 0,
      curveId: "",
      x: 0,
      y: 0,
    });
  }

  // 曲线起点：根、跨会话子会话、以及不是父节点主孩子的同会话分叉。
  const startCache = new Map<string, string>();
  const curveStartOf = (key: string): string => {
    const cached = startCache.get(key);
    if (cached !== undefined) return cached;
    const node = byKey.get(key);
    const parentKey = parentOf.get(key);
    let start = key;
    if (
      node !== undefined &&
      parentKey !== undefined &&
      !hidden.has(parentKey) &&
      node.crossSessionFrom === null &&
      continuation.get(parentKey) === key
    ) {
      start = curveStartOf(parentKey);
    }
    startCache.set(key, start);
    return start;
  };

  const chainByStart = new Map<string, string[]>();
  const starts = visibleItems.filter((node) => curveStartOf(node.nodeKey) === node.nodeKey).map((node) => node.nodeKey);
  for (const start of starts) {
    const chain: string[] = [];
    const seen = new Set<string>();
    let key: string | undefined = start;
    while (key !== undefined && !seen.has(key) && !hidden.has(key)) {
      seen.add(key);
      chain.push(key);
      const next = continuation.get(key);
      key = next !== undefined && !hidden.has(next) ? next : undefined;
    }
    chainByStart.set(start, chain);
  }

  const curveByStart = new Map<string, ProjectChatGraphCurve>();
  const buildCurve = (startKey: string): ProjectChatGraphCurve => {
    const existing = curveByStart.get(startKey);
    if (existing !== undefined) return existing;
    const nodeKeys = chainByStart.get(startKey) ?? [startKey];
    const first = drawn.get(startKey);
    const last = drawn.get(nodeKeys.at(-1) ?? startKey);
    if (first === undefined || last === undefined) throw new Error(`missing layout node ${startKey}`);
    const adjustment = adjustments[startKey] ?? {};
    const parentKey = parentOf.get(startKey);
    let parentCurve: ProjectChatGraphCurve | null = null;
    let p0: ProjectChatGraphPoint;
    if (parentKey !== undefined && !hidden.has(parentKey) && byKey.has(parentKey)) {
      parentCurve = buildCurve(curveStartOf(parentKey));
      const anchor = parentCurve.ticks.find((tick) => tick.nodeKey === parentKey);
      p0 = anchor?.point ?? { x: projectGraphPad, y: projectGraphPad + first.lane * projectGraphLaneHeight };
    } else {
      p0 = {
        x: Math.max(projectGraphPad, projectGraphPad + (adjustment.startDx ?? 0)),
        y: Math.max(projectGraphPad, projectGraphPad + first.lane * projectGraphLaneHeight + (adjustment.startDy ?? 0)),
      };
    }
    const span = Math.max(
      projectGraphMinCurveLength,
      projectGraphCurveWidth(nodeKeys.length) + (adjustment.endDx ?? 0),
    );
    const p1 = {
      x: p0.x + span,
      y: Math.max(projectGraphPad, projectGraphPad + last.lane * projectGraphLaneHeight + (adjustment.endDy ?? 0)),
    };
    const geometry = buildProjectGraphCurveGeometry(p0, p1);
    const isChild = parentCurve !== null;
    // 刻度只在阶跃结束后的水平段上：不再沿弯曲段旋转法线。
    const usableStart = geometry.flatStartX + (isChild ? projectGraphCurveLead : projectGraphCurveEndPad);
    const usableEnd = p1.x - projectGraphCurveEndPad;
    const usable = Math.max(1, usableEnd - usableStart);
    const curveSpan = Math.max(1, p1.x - p0.x);
    const ticks: ProjectChatGraphCurveTick[] = nodeKeys.map((nodeKey, index) => {
      const x =
        nodeKeys.length === 1 ? usableStart + usable / 2 : usableStart + (index / (nodeKeys.length - 1)) * usable;
      return {
        nodeKey,
        point: { x, y: p1.y },
        tangent: { x: 1, y: 0 },
        normal: { x: 0, y: 1 },
        u: (x - p0.x) / curveSpan,
      };
    });

    // 标题贴着阶跃结束处，放在弯头的内侧：向下弯放线上方，向上弯 / 水平放线下方。
    const rawTitle = sessionById.get(first.sessionId)?.title?.trim() || first.sessionId.slice(0, 8);
    // omp 标题槽可能以图标/格式字符开头；浏览器对无字形字符会画 tofu。
    const titleFull =
      rawTitle.replace(/^[\s\p{Cc}\p{Cf}\p{Co}]+/u, "").replace(/^\uFFFD+/u, "") || first.sessionId.slice(0, 8);
    let title = "";
    let titleWidth = 0;
    for (const char of titleFull) {
      const width = (char.codePointAt(0) ?? 0) >= 0x2e80 ? 11 : 6.2;
      if (titleWidth + width > 240) {
        title += "…";
        titleWidth += width;
        break;
      }
      title += char;
      titleWidth += width;
    }
    if (title === "") {
      title = titleFull;
      titleWidth = 48;
    }
    const titleX = geometry.flatStartX + 8;
    const titleY = p0.y < p1.y ? p1.y - 18 : p1.y + 18;
    const curve: ProjectChatGraphCurve = {
      id: startKey,
      sessionId: first.sessionId,
      lane: first.lane,
      colorIndex: colorBySession.get(first.sessionId) ?? 0,
      active: nodeKeys.every((key) => drawn.get(key)?.onCurrentBranch === true),
      startNodeKey: startKey,
      nodeKeys,
      parentCurveId: parentCurve?.id ?? null,
      anchorNodeKey: parentKey ?? null,
      crossSession: first.crossSession,
      p0,
      p1,
      c1: geometry.c1,
      c2: geometry.c2,
      length: geometry.length,
      flatStartX: geometry.flatStartX,
      samples: geometry.samples,
      title,
      titleFull,
      titleX,
      titleY,
      titleWidth: Math.max(40, titleWidth + 8),
      ticks,
    };
    for (const [index, tick] of ticks.entries()) {
      const node = drawn.get(tick.nodeKey);
      if (node === undefined) continue;
      node.curveId = curve.id;
      node.turnIndex = index + 1;
      node.x = tick.point.x;
      node.y = tick.point.y;
    }
    curveByStart.set(startKey, curve);
    return curve;
  };

  for (const start of starts) buildCurve(start);
  const startOrder = new Map(starts.map((key, index) => [key, index]));
  const curves = [...curveByStart.values()].sort((a, b) => (startOrder.get(a.id) ?? 0) - (startOrder.get(b.id) ?? 0));

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const curve of curves) {
    minX = Math.min(minX, curve.p0.x, curve.p1.x, curve.titleX);
    maxX = Math.max(maxX, curve.p0.x, curve.p1.x, curve.titleX + curve.titleWidth);
    minY = Math.min(minY, curve.p0.y, curve.p1.y, curve.titleY - 14);
    maxY = Math.max(maxY, curve.p0.y, curve.p1.y, curve.titleY + 14);
  }
  const hasCurves = curves.length > 0 && Number.isFinite(minX);
  const width = hasCurves ? Math.max(projectGraphPad * 2, maxX - Math.min(0, minX) + projectGraphPad) : 0;
  const height = hasCurves ? Math.max(projectGraphPad * 2, maxY - Math.min(0, minY) + projectGraphPad) : 0;

  return {
    nodes: [...drawn.values()],
    curves,
    width,
    height,
    visible: visibleItems.length,
    total: graph.nodes.length,
  };
}
