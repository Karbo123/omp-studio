// Agent-centric logic graph for a workflow that declares meta.graph. Nodes are
// agents (workers or decision agents); edges are control flow, including
// labelled true/false branches and dashed loop back-edges.
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  Handle,
  MarkerType,
  Panel,
  Position,
  ReactFlow,
  useReactFlow,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useEffect, useMemo } from "react";
import type {
  WorkflowAgentStatus,
  WorkflowAgentView,
  WorkflowGraphEdgeView,
  WorkflowGraphNodeView,
  WorkflowRunView,
} from "../../../../shared/workflows.ts";
import { useT } from "../../i18n/use-t.ts";
import { formatCount } from "../composer/usage-format.ts";
import { agentDotStatus, agentStatusKey, type WorkflowDotStatus } from "./workflows-model.ts";

const NODE_W = 200;
const NODE_H = 62;
const COL_GAP = 56;
const ROW_GAP = 20;
const EDGE_STROKE = "var(--border-strong)";
const LOOP_STROKE = "var(--st-waiting-text)";

type LogicStatus = WorkflowAgentStatus | "idle";

type LogicData = {
  graphId: string;
  label: string;
  kind: WorkflowGraphNodeView["kind"];
  phase: string | null;
  status: LogicStatus;
  dot: WorkflowDotStatus | "idle";
  count: number;
  agentId: number | null;
  model: string | null;
  tokens: number | null;
  selected: boolean;
};

type LogicNode = Node<LogicData, "logic">;

function Anchors() {
  const style = { width: 4, height: 4, opacity: 0, border: 0, background: "transparent" } as const;
  return (
    <>
      <Handle id="l" type="target" position={Position.Left} style={style} />
      <Handle id="r" type="source" position={Position.Right} style={style} />
      <Handle id="t" type="target" position={Position.Top} style={style} />
      <Handle id="b" type="source" position={Position.Bottom} style={style} />
    </>
  );
}

function LogicBox({ data }: NodeProps<LogicNode>) {
  const t = useT();
  const status = data.status === "idle" ? t("workflows.graphNotRun") : t(agentStatusKey(data.status));
  const title = data.agentId === null ? `${data.label} · ${status}` : `#${data.agentId} ${data.label} · ${status}`;
  return (
    <div
      className="workflows-logic-node"
      data-kind={data.kind}
      data-status={data.status}
      data-selected={data.selected ? "true" : undefined}
      data-testid="workflows-graph-node"
      data-graph-id={data.graphId}
      title={title}
    >
      <Anchors />
      <span className="agents-dot" data-status={data.dot} aria-hidden="true" />
      <div className="workflows-logic-main">
        <div className="workflows-logic-head">
          <span className="workflows-logic-label">{data.label}</span>
          {data.kind === "decision" && <span className="workflows-logic-badge">{t("workflows.graphDecision")}</span>}
        </div>
        <div className="workflows-logic-meta">
          {data.phase !== null && <span className="workflows-logic-phase">{data.phase}</span>}
          {data.count > 1 && <span>×{data.count}</span>}
          {data.model !== null && (
            <span className="workflows-logic-model" title={data.model}>
              {data.model}
            </span>
          )}
          {data.tokens !== null && <span>{formatCount(data.tokens)}</span>}
        </div>
      </div>
    </div>
  );
}

const nodeTypes = { logic: LogicBox };

/** A path already laid out in flow coordinates, with its label kept off the cards. */
type RoutedEdgeData = {
  path: string;
  labelX: number;
  labelY: number;
};

function RoutedEdge({
  data,
  label,
  style,
  markerEnd,
  interactionWidth,
  labelStyle,
  labelBgStyle,
  labelBgPadding,
  labelBgBorderRadius,
}: EdgeProps) {
  const route = data as RoutedEdgeData | undefined;
  if (route === undefined) return null;
  return (
    <BaseEdge
      path={route.path}
      label={label}
      labelX={route.labelX}
      labelY={route.labelY}
      style={style ?? {}}
      {...(markerEnd === undefined ? {} : { markerEnd })}
      interactionWidth={interactionWidth ?? 20}
      labelStyle={labelStyle ?? {}}
      labelBgStyle={labelBgStyle ?? {}}
      labelBgPadding={labelBgPadding ?? [0, 0]}
      labelBgBorderRadius={labelBgBorderRadius ?? 0}
    />
  );
}

const edgeTypes = { logic: RoutedEdge };

function aggregateStatus(agents: readonly WorkflowAgentView[]): {
  status: LogicStatus;
  dot: WorkflowDotStatus | "idle";
} {
  if (agents.length === 0) return { status: "idle", dot: "idle" };
  if (agents.some((agent) => agent.status === "running" || agent.status === "queued")) {
    return { status: "running", dot: agentDotStatus("running") };
  }
  if (agents.some((agent) => agent.status === "error")) return { status: "error", dot: agentDotStatus("error") };
  if (agents.every((agent) => agent.status === "done")) return { status: "done", dot: agentDotStatus("done") };
  return { status: "skipped", dot: agentDotStatus("skipped") };
}

function representative(agents: readonly WorkflowAgentView[]): WorkflowAgentView | null {
  return (
    agents.find((agent) => agent.status === "running") ??
    agents.find((agent) => agent.status === "error") ??
    agents.find((agent) => agent.status === "queued") ??
    agents[agents.length - 1] ??
    null
  );
}

/** Match runtime agents to declared nodes: explicit graphId first, then an unambiguous label fallback. */
function matchAgents(
  graph: readonly WorkflowGraphNodeView[],
  agents: readonly WorkflowAgentView[],
): { runs: Map<string, WorkflowAgentView[]>; matched: Set<number> } {
  const runs = new Map<string, WorkflowAgentView[]>();
  const matched = new Set<number>();
  const labelOwners = new Map<string, number>();
  for (const node of graph) {
    for (const key of new Set([node.id, node.label])) {
      labelOwners.set(key, (labelOwners.get(key) ?? 0) + 1);
    }
  }
  for (const node of graph) {
    let nodeRuns = agents.filter((agent) => agent.graphId === node.id);
    if (nodeRuns.length === 0) {
      nodeRuns = agents.filter(
        (agent) =>
          agent.graphId === null &&
          !matched.has(agent.id) &&
          (agent.label === node.label || agent.label === node.id) &&
          labelOwners.get(agent.label) === 1,
      );
    }
    runs.set(node.id, nodeRuns);
    for (const agent of nodeRuns) matched.add(agent.id);
  }
  return { runs, matched };
}

function forwardEdges(
  graph: readonly WorkflowGraphNodeView[],
  edges: readonly WorkflowGraphEdgeView[],
): { forward: WorkflowGraphEdgeView[]; back: Set<string> } {
  const outgoing = new Map<string, WorkflowGraphEdgeView[]>();
  for (const edge of edges) {
    const bucket = outgoing.get(edge.from);
    if (bucket) bucket.push(edge);
    else outgoing.set(edge.from, [edge]);
  }
  const state = new Map<string, 0 | 1 | 2>();
  const back = new Set<string>();
  const visit = (id: string) => {
    state.set(id, 1);
    for (const edge of outgoing.get(id) ?? []) {
      const next = state.get(edge.to) ?? 0;
      if (next === 1) back.add(edge.id);
      else if (next === 0) visit(edge.to);
    }
    state.set(id, 2);
  };
  for (const node of graph) {
    if ((state.get(node.id) ?? 0) === 0) visit(node.id);
  }
  return { forward: edges.filter((edge) => !back.has(edge.id) && edge.kind !== "loop"), back };
}

function layout(
  graph: readonly WorkflowGraphNodeView[],
  edges: readonly WorkflowGraphEdgeView[],
): { positions: Map<string, { x: number; y: number }>; back: Set<string>; ranks: Map<string, number> } {
  const { forward, back } = forwardEdges(graph, edges);
  const ids = new Set(graph.map((node) => node.id));
  const indegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const id of ids) {
    indegree.set(id, 0);
    outgoing.set(id, []);
  }
  for (const edge of forward) {
    if (!ids.has(edge.from) || !ids.has(edge.to) || edge.from === edge.to) continue;
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
    outgoing.get(edge.from)?.push(edge.to);
  }
  const rank = new Map<string, number>();
  const queue: string[] = [];
  for (const id of ids) {
    rank.set(id, 0);
    if ((indegree.get(id) ?? 0) === 0) queue.push(id);
  }
  while (queue.length > 0) {
    const id = queue.shift() as string;
    const nextRank = (rank.get(id) ?? 0) + 1;
    for (const to of outgoing.get(id) ?? []) {
      rank.set(to, Math.max(rank.get(to) ?? 0, nextRank));
      const left = (indegree.get(to) ?? 0) - 1;
      indegree.set(to, left);
      if (left === 0) queue.push(to);
    }
  }
  const byRank = new Map<number, string[]>();
  for (const node of graph) {
    const level = rank.get(node.id) ?? 0;
    const bucket = byRank.get(level);
    if (bucket) bucket.push(node.id);
    else byRank.set(level, [node.id]);
  }
  const maxRows = Math.max(1, ...[...byRank.values()].map((rows) => rows.length));
  const positions = new Map<string, { x: number; y: number }>();
  for (const [level, rows] of byRank) {
    const offset = ((maxRows - rows.length) * (NODE_H + ROW_GAP)) / 2;
    rows.forEach((id, row) => {
      positions.set(id, {
        x: level * (NODE_W + COL_GAP),
        y: offset + row * (NODE_H + ROW_GAP),
      });
    });
  }
  return { positions, back, ranks: rank };
}

type Point = { x: number; y: number };

/** Rounded orthogonal polyline; every turn gets the same small radius as React Flow edges. */
function roundedPolyline(points: readonly Point[], radius = 8): string {
  const out = [`M ${points[0]?.x ?? 0} ${points[0]?.y ?? 0}`];
  for (let index = 1; index < points.length - 1; index += 1) {
    const previous = points[index - 1] as Point;
    const current = points[index] as Point;
    const next = points[index + 1] as Point;
    const inLength = Math.hypot(current.x - previous.x, current.y - previous.y);
    const outLength = Math.hypot(next.x - current.x, next.y - current.y);
    const bend = Math.min(radius, inLength / 2, outLength / 2);
    if (bend < 1) {
      out.push(`L ${current.x} ${current.y}`);
      continue;
    }
    const before = {
      x: current.x + ((previous.x - current.x) / inLength) * bend,
      y: current.y + ((previous.y - current.y) / inLength) * bend,
    };
    const after = {
      x: current.x + ((next.x - current.x) / outLength) * bend,
      y: current.y + ((next.y - current.y) / outLength) * bend,
    };
    out.push(`L ${before.x} ${before.y}`, `Q ${current.x} ${current.y} ${after.x} ${after.y}`);
  }
  const last = points[points.length - 1];
  if (last !== undefined) out.push(`L ${last.x} ${last.y}`);
  return out.join(" ");
}

function buildGraph(
  run: WorkflowRunView,
  graph: { nodes: readonly WorkflowGraphNodeView[]; edges: readonly WorkflowGraphEdgeView[] },
  selectedAgent: number | null,
  loopLabel: string,
): { nodes: LogicNode[]; edges: Edge[]; unmapped: number } {
  const { runs, matched } = matchAgents(graph.nodes, run.agents);
  const { positions, back, ranks } = layout(graph.nodes, graph.edges);
  const nodes: LogicNode[] = graph.nodes.map((node) => {
    const nodeRuns = runs.get(node.id) ?? [];
    const status = aggregateStatus(nodeRuns);
    const representativeAgent = representative(nodeRuns);
    return {
      id: node.id,
      type: "logic",
      position: positions.get(node.id) ?? { x: 0, y: 0 },
      style: { width: NODE_W, height: NODE_H },
      draggable: false,
      data: {
        graphId: node.id,
        label: node.label,
        kind: node.kind,
        phase: node.phase ?? representativeAgent?.phase ?? null,
        status: status.status,
        dot: status.dot,
        count: nodeRuns.length,
        agentId: representativeAgent?.id ?? null,
        model: nodeRuns.find((agent) => agent.model !== null)?.model ?? null,
        tokens: nodeRuns.length === 0 ? null : nodeRuns.reduce((sum, agent) => sum + (agent.tokens ?? 0), 0),
        selected: nodeRuns.some((agent) => agent.id === selectedAgent),
      },
    };
  });
  const boxes = graph.nodes.map((node) => positions.get(node.id)).filter((box): box is Point => box !== undefined);
  const top = Math.min(...boxes.map((box) => box.y));
  const bottom = Math.max(...boxes.map((box) => box.y + NODE_H));
  const outgoing = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.from !== edge.to && edge.kind !== "loop" && !back.has(edge.id)) outgoing.add(edge.from);
  }
  let loopLane = 0;
  let skipLane = 0;
  const edges: Edge[] = graph.edges.map((edge) => {
    const self = edge.from === edge.to;
    const loop = edge.kind === "loop" || back.has(edge.id) || self;
    const source = positions.get(edge.from);
    const target = positions.get(edge.to);
    const sourceRank = ranks.get(edge.from) ?? 0;
    const targetRank = ranks.get(edge.to) ?? 0;
    const skip = !loop && targetRank > sourceRank + 1;
    const stroke = loop ? LOOP_STROKE : EDGE_STROKE;
    const label = edge.label ?? (loop ? loopLabel : undefined);
    let type = "smoothstep";
    let route: RoutedEdgeData | undefined;
    let sourceHandle: "b" | "r" = loop ? "b" : "r";
    let targetHandle: "t" | "l" = loop ? "t" : "l";

    if (source !== undefined && target !== undefined && self) {
      // A self-loop on the right would cross the card's outgoing edges. When
      // the card has normal outgoing edges, put the loop above it instead.
      const center = source.x + NODE_W / 2;
      const right = center + NODE_W / 2 + 36;
      if (outgoing.has(edge.from)) {
        const lane = source.y - 30;
        const upper = source.y - 18;
        route = {
          path: roundedPolyline([
            { x: center, y: source.y },
            { x: center, y: upper },
            { x: right, y: upper },
            { x: right, y: lane },
            { x: center, y: lane },
            { x: center, y: source.y },
          ]),
          labelX: center,
          labelY: lane + 10,
        };
      } else {
        const loopBottom = source.y + NODE_H + 18;
        const loopTop = source.y - 22;
        route = {
          path: roundedPolyline([
            { x: center, y: source.y + NODE_H },
            { x: center, y: loopBottom },
            { x: right, y: loopBottom },
            { x: right, y: loopTop },
            { x: center, y: loopTop },
            { x: center, y: source.y },
          ]),
          labelX: center,
          labelY: loopBottom + 10,
        };
      }
      type = "logic";
    } else if (source !== undefined && target !== undefined && loop) {
      // Back edge: use a dedicated lane below the whole graph, never through a card.
      const lane = bottom + 36 + loopLane * 22;
      loopLane += 1;
      const sourceChannel = source.x + NODE_W + COL_GAP / 2;
      const targetChannel = target.x + NODE_W + COL_GAP / 2;
      const sourceY = source.y + NODE_H / 2;
      const targetY = target.y + NODE_H / 2;
      route = {
        path: roundedPolyline([
          { x: source.x + NODE_W, y: sourceY },
          { x: sourceChannel, y: sourceY },
          { x: sourceChannel, y: lane },
          { x: targetChannel, y: lane },
          { x: targetChannel, y: targetY },
          { x: target.x + NODE_W, y: targetY },
        ]),
        labelX: (sourceChannel + targetChannel) / 2,
        labelY: lane + 14,
      };
      type = "logic";
    } else if (source !== undefined && target !== undefined && skip) {
      // An edge that skips layers crosses the columns in between; route it above the graph.
      const lane = top - 36 - skipLane * 22;
      skipLane += 1;
      const sourceChannel = source.x + NODE_W + COL_GAP / 2;
      const targetChannel = target.x - COL_GAP / 2;
      const sourceY = source.y + NODE_H / 2;
      const targetY = target.y + NODE_H / 2;
      route = {
        path: roundedPolyline([
          { x: source.x + NODE_W, y: sourceY },
          { x: sourceChannel, y: sourceY },
          { x: sourceChannel, y: lane },
          { x: targetChannel, y: lane },
          { x: targetChannel, y: targetY },
          { x: target.x, y: targetY },
        ]),
        labelX: (sourceChannel + targetChannel) / 2,
        labelY: lane + 14,
      };
      type = "logic";
    } else if (source !== undefined && target !== undefined) {
      // Adjacent columns: stay in the gap between cards, never through a card.
      const sourceX = source.x + NODE_W;
      const targetX = target.x;
      const sourceY = source.y + NODE_H / 2;
      const targetY = target.y + NODE_H / 2;
      const midX = (sourceX + targetX) / 2;
      route = {
        path: roundedPolyline(
          sourceY === targetY
            ? [
                { x: sourceX, y: sourceY },
                { x: targetX, y: targetY },
              ]
            : [
                { x: sourceX, y: sourceY },
                { x: midX, y: sourceY },
                { x: midX, y: targetY },
                { x: targetX, y: targetY },
              ],
        ),
        labelX: midX,
        labelY: (sourceY + targetY) / 2,
      };
      type = "logic";
    }

    return {
      id: edge.id,
      source: edge.from,
      target: edge.to,
      sourceHandle,
      targetHandle,
      type,
      ...(route === undefined ? {} : { data: route }),
      label,
      labelStyle: { fill: "var(--text-2)", fontSize: 10, fontWeight: 500 },
      labelBgStyle: { fill: "var(--bg-raised)" },
      labelBgPadding: [4, 2],
      labelBgBorderRadius: 4,
      style: { stroke, strokeWidth: 1.5, strokeDasharray: loop ? "5 4" : undefined },
      markerEnd: { type: MarkerType.ArrowClosed, color: stroke, width: 14, height: 14 },
    };
  });
  return { nodes, edges, unmapped: run.agents.filter((agent) => !matched.has(agent.id)).length };
}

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

export function WorkflowLogicGraph({
  run,
  graph,
  selectedAgent,
  onSelectAgent,
}: {
  run: WorkflowRunView;
  graph: NonNullable<WorkflowRunView["graph"]>;
  selectedAgent: number | null;
  onSelectAgent(agentId: number): void;
}) {
  const t = useT();
  const loopLabel = t("workflows.graphLoop");
  const { nodes, edges, unmapped } = useMemo(
    () => buildGraph(run, graph, selectedAgent, loopLabel),
    [run, graph, selectedAgent, loopLabel],
  );
  const signature = useMemo(
    () =>
      `${graph.nodes.map((node) => node.id).join("|")}#${graph.edges
        .map((edge) => `${edge.id}:${edge.from}->${edge.to}:${edge.kind}`)
        .join("|")}`,
    [graph],
  );
  return (
    <div className="workflows-graph workflows-logic-graph" data-testid="workflows-graph">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        fitView
        fitViewOptions={{ padding: 0.12, maxZoom: 1 }}
        minZoom={0.15}
        maxZoom={1.6}
        nodesDraggable={false}
        nodesConnectable={false}
        proOptions={{ hideAttribution: true }}
        onNodeClick={(_event, node) => {
          const agentId = (node.data as LogicData).agentId;
          if (agentId !== null) onSelectAgent(agentId);
        }}
      >
        <Background variant={BackgroundVariant.Dots} gap={18} size={1} color="var(--border)" />
        <Panel position="top-left" className="workflows-logic-legend">
          <span>
            <i className="workflows-logic-swatch" data-kind="work" aria-hidden="true" />
            {t("workflows.graphLegendAgent")}
          </span>
          <span>
            <i className="workflows-logic-swatch" data-kind="decision" aria-hidden="true" />
            {t("workflows.graphDecision")}
          </span>
          <span>
            <i className="workflows-logic-swatch" data-kind="loop" aria-hidden="true" />
            {t("workflows.graphLoop")}
          </span>
        </Panel>
        <AutoFit signature={signature} />
      </ReactFlow>
      {unmapped > 0 && (
        <div className="workflows-logic-note" data-testid="workflows-graph-unmapped">
          {t("workflows.graphUnmapped", { count: unmapped })}
        </div>
      )}
    </div>
  );
}
