// 会话分支图（git 提交图的读法）：每个用户消息一个节点，一列一轮、一条分支一条 lane，连线是直线。
// 点击 = 和列表里点一行一样（回到那条消息之前）；右键 = 分叉 / 标签 / 回溯 / 复制条目 id；分叉点右边的小按钮收起 / 展开分支。
// 键盘和读屏走列表模式（这里不抢按键，`nodesFocusable` 关掉），图只负责看和点。
import {
  Background,
  BackgroundVariant,
  Handle,
  Position,
  ReactFlow,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useEffect, useMemo, type RefObject } from "react";
import {
  branchNodeHeight,
  branchNodeWidth,
  type SessionBranchLayout,
  type SessionBranchNode as BranchPoint,
} from "../../../../../shared/session-branch-layout.ts";
import { useT } from "../../../i18n/use-t.ts";
import "./session-branch-graph.css";

/** 一条分支的颜色（和图表系列色同一组，6 条一循环）。 */
const laneColors = ["--chart-1", "--chart-2", "--chart-3", "--chart-4", "--chart-5", "--chart-6"] as const;

type BranchNodeData = BranchPoint &
  Record<string, unknown> & {
    /** 搜索命中（没有查询时全命中）。 */
    matched: boolean;
    /** 列表 / 键盘选中的那一条。 */
    active: boolean;
    disabled: boolean;
    onToggleCollapse(entryId: string): void;
  };

type BranchFlowNode = Node<BranchNodeData, "branch">;

function BranchBox({ data }: NodeProps<BranchFlowNode>) {
  const t = useT();
  // 圆圈里是轮次，旁边是消息摘要；只有图片的消息没有文字，换成本地化的"（图片）"。
  return (
    <div
      className="branch-graph-node"
      data-lane={(data.lane % laneColors.length) + 1}
      data-active={data.active ? "true" : undefined}
      data-branch={data.onCurrentBranch ? "true" : undefined}
      data-current={data.current ? "true" : undefined}
      data-match={data.matched ? undefined : "false"}
      data-collapsed={data.collapsed ? "true" : undefined}
      data-entry-id={data.entryId}
      data-testid="session-tree-graph-node"
      title={`#${data.turn} ${data.label === null ? data.text : `${data.label}\n${data.text}`}`}
    >
      <Handle type="target" position={Position.Left} id="in" />
      <span className="branch-graph-turn">{data.turn}</span>
      <span className="branch-graph-text">{data.summary === "" ? t("tree.imageOnly") : data.summary}</span>
      {data.label !== null && <span className="branch-graph-label">{data.label}</span>}
      {data.branches > 1 && (
        <button
          type="button"
          className="branch-graph-toggle nodrag nopan"
          disabled={data.disabled}
          aria-label={data.collapsed ? t("tree.expandBranch") : t("tree.collapseBranch")}
          title={data.collapsed ? t("tree.expandBranch") : t("tree.collapseBranch")}
          // 收起 / 展开不该同时触发节点的点击（那会回溯）。
          onClick={(event) => {
            event.stopPropagation();
            data.onToggleCollapse(data.entryId);
          }}
        >
          {data.collapsed ? `+${data.hidden}` : "−"}
        </button>
      )}
      <Handle type="source" position={Position.Right} id="out" />
    </div>
  );
}

const nodeTypes = { branch: BranchBox };

/** 分支一多、一收起，节点位置就变了：重新框住整张图（首帧也走这里，和 WorkflowGraph 一样）。 */
function AutoFit({ signature }: { signature: string }) {
  const { fitView } = useReactFlow();
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      void fitView({ padding: 0.12, maxZoom: 1, duration: 180 });
    });
    return () => cancelAnimationFrame(frame);
  }, [fitView, signature]);
  return null;
}

export function SessionBranchGraph({
  containerRef,
  layout,
  matched,
  activeId,
  disabled,
  onPick,
  onHover,
  onToggleCollapse,
  onMenu,
}: {
  /** 画布根（能接焦点）：切到分支图后焦点放这里，按键照常冒泡到面板的 onKeyDown。 */
  containerRef: RefObject<HTMLDivElement | null>;
  layout: SessionBranchLayout;
  /** 命中的 entryId；没有搜索时为 null（全部正常显示）。 */
  matched: ReadonlySet<string> | null;
  activeId: string | null;
  disabled: boolean;
  onPick(entryId: string): void;
  /** 悬停节点（离开图为 null）：和列表里 onMouseMove 一样，让提示行显示"几轮会离开当前对话"。 */
  onHover(entryId: string | null): void;
  onToggleCollapse(entryId: string): void;
  /** 右键节点：x / y 是光标位置（菜单贴在那里弹出）。 */
  onMenu(entryId: string, at: { x: number; y: number }): void;
}) {
  const t = useT();
  const nodes = useMemo<BranchFlowNode[]>(
    () =>
      layout.nodes.map((point) => ({
        id: point.entryId,
        type: "branch",
        position: { x: point.x, y: point.y },
        style: { width: branchNodeWidth, height: branchNodeHeight },
        draggable: false,
        data: {
          ...point,
          matched: matched === null || matched.has(point.entryId),
          active: point.entryId === activeId,
          disabled,
          onToggleCollapse,
        },
      })),
    [layout, matched, activeId, disabled, onToggleCollapse],
  );

  const edges = useMemo<Edge[]>(
    () =>
      layout.edges.map((edge) => ({
        id: `${edge.source}>${edge.target}`,
        source: edge.source,
        target: edge.target,
        sourceHandle: "out",
        targetHandle: "in",
        type: "straight",
        style: {
          stroke: `var(${laneColors[edge.lane % laneColors.length]})`,
          strokeWidth: edge.onCurrentBranch ? 2 : 1.5,
          opacity: edge.onCurrentBranch ? 0.9 : 0.4,
        },
      })),
    [layout],
  );

  // 节点成员或 lane 变化才重新框一次；搜索、选中不挪镜头。
  const signature = useMemo(() => layout.nodes.map((point) => `${point.entryId}:${point.lane}`).join(","), [layout]);

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      aria-label={t("tree.viewGraph")}
      className="tree-graph"
      onMouseLeave={() => onHover(null)}
      data-testid="session-tree-graph"
      // React Flow 自己按平移 / 缩放裁 viewport：超出行框的内容本来就是"画面外"，不是丢内容。
      data-clip="React Flow 的 viewport 按设计裁掉平移 / 缩放后画面外的节点"
    >
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        fitView
        fitViewOptions={{ padding: 0.12, maxZoom: 1 }}
        minZoom={0.2}
        maxZoom={1.5}
        nodesDraggable={false}
        nodesConnectable={false}
        nodesFocusable={false}
        edgesFocusable={false}
        proOptions={{ hideAttribution: true }}
        onNodeClick={(_event, node) => {
          if (!disabled) onPick(node.id);
        }}
        onNodeMouseEnter={(_event, node) => onHover(node.id)}
        onNodeContextMenu={(event, node) => {
          event.preventDefault();
          onMenu(node.id, { x: event.clientX, y: event.clientY });
        }}
      >
        <Background variant={BackgroundVariant.Dots} gap={18} size={1} color="var(--border)" />
        <AutoFit signature={signature} />
      </ReactFlow>
    </div>
  );
}
