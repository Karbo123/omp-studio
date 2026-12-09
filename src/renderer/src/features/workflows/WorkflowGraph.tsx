// Execution graph for one workflow run. The real graph only exists at runtime
// (fan-out width can come from args, a loop, or an earlier agent), so phases
// are columns and every agent is a node inside its phase. This mirrors the
// workflow package's own web console (RuntimeFlow) and reuses React Flow.
import {
  Background,
  BackgroundVariant,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useEffect, useMemo } from "react";
import type { WorkflowAgentStatus, WorkflowAgentView, WorkflowRunView } from "../../../../shared/workflows.ts";
import { formatCount } from "../composer/usage-format.ts";
import { agentDotStatus, type WorkflowDotStatus } from "./workflows-model.ts";

const PHASE_W = 190;
const AGENT_W = 166;
const AGENT_H = 48;
const PAD_X = 10;
const PAD_TOP = 27;
const PAD_BOTTOM = 9;
const GAP = 8;
const COL_GAP = 42;
const EMPTY_PHASE_H = 46;
const EDGE_STROKE = "var(--border-strong)";

type PhaseData = {
  title: string;
  meta: string;
  active: boolean;
};

type AgentData = {
  agentId: number;
  label: string;
  status: WorkflowAgentStatus;
  dot: WorkflowDotStatus;
  model: string | null;
  tokens: number | null;
  selected: boolean;
};

type PhaseNode = Node<PhaseData, "phase">;
type AgentNode = Node<AgentData, "agent">;
type FlowNode = PhaseNode | AgentNode;

function Anchors() {
  const style = { width: 4, height: 4, opacity: 0, border: 0, background: "transparent" } as const;
  return (
    <>
      <Handle id="l" type="target" position={Position.Left} style={style} />
      <Handle id="r" type="source" position={Position.Right} style={style} />
    </>
  );
}

function PhaseBox({ data }: NodeProps<PhaseNode>) {
  return (
    <div className="workflows-flow-phase" data-active={data.active ? "true" : undefined}>
      <Anchors />
      <div className="workflows-flow-phase-head">
        <span className="workflows-flow-title" title={data.title}>
          {data.title}
        </span>
        <span className="workflows-flow-meta">{data.meta}</span>
      </div>
    </div>
  );
}

function AgentBox({ data }: NodeProps<AgentNode>) {
  return (
    <div
      className="workflows-flow-agent"
      data-status={data.status}
      data-selected={data.selected ? "true" : undefined}
      data-testid="workflows-graph-agent"
      data-agent-id={data.agentId}
      title={`#${data.agentId} ${data.label}`}
    >
      <span className="agents-dot" data-status={data.dot} aria-hidden="true" />
      <span className="workflows-flow-agent-label">
        #{data.agentId} {data.label}
      </span>
      {data.model !== null && (
        <span className="workflows-flow-agent-model" title={data.model}>
          {data.model}
        </span>
      )}
      <span className="workflows-flow-agent-tokens">{data.tokens === null ? "" : formatCount(data.tokens)}</span>
    </div>
  );
}

const nodeTypes = { phase: PhaseBox, agent: AgentBox };

function buildGraph(
  run: WorkflowRunView,
  noPhase: string,
  selectedAgent: number | null,
): { nodes: FlowNode[]; edges: Edge[] } {
  const phases = [...new Set(run.phases)];
  const byPhase = new Map<string, WorkflowAgentView[]>();
  if (run.agents.some((agent) => agent.phase === null) && !phases.includes(noPhase)) phases.unshift(noPhase);
  for (const agent of run.agents) {
    const phase = agent.phase ?? noPhase;
    if (!phases.includes(phase)) phases.push(phase);
    const bucket = byPhase.get(phase);
    if (bucket) bucket.push(agent);
    else byPhase.set(phase, [agent]);
  }

  const nodes: FlowNode[] = [];
  const edges: Edge[] = [];
  let x = 0;

  phases.forEach((phase, column) => {
    const agents = byPhase.get(phase) ?? [];
    const phaseId = `phase:${column}`;
    const height =
      agents.length === 0 ? EMPTY_PHASE_H : PAD_TOP + agents.length * AGENT_H + GAP * (agents.length - 1) + PAD_BOTTOM;
    const done = agents.filter((agent) => agent.status === "done").length;

    nodes.push({
      id: phaseId,
      type: "phase",
      position: { x, y: 0 },
      style: { width: PHASE_W, height },
      draggable: false,
      selectable: false,
      data: {
        title: phase,
        meta: agents.length === 0 ? "" : `${done}/${agents.length}`,
        active: phase === run.phase,
      },
    });

    if (column > 0) {
      edges.push({
        id: `phase-edge:${column}`,
        source: `phase:${column - 1}`,
        target: phaseId,
        sourceHandle: "r",
        targetHandle: "l",
        type: "smoothstep",
        animated: phase === run.phase,
        style: { stroke: EDGE_STROKE, strokeWidth: 1.5 },
        markerEnd: { type: MarkerType.ArrowClosed, color: EDGE_STROKE, width: 14, height: 14 },
      });
    }

    agents.forEach((agent, row) => {
      nodes.push({
        id: `agent:${agent.id}`,
        type: "agent",
        parentId: phaseId,
        extent: "parent",
        position: { x: PAD_X, y: PAD_TOP + row * (AGENT_H + GAP) },
        style: { width: AGENT_W, height: AGENT_H },
        draggable: false,
        data: {
          agentId: agent.id,
          label: agent.label,
          status: agent.status,
          dot: agentDotStatus(agent.status),
          model: agent.model,
          tokens: agent.tokens,
          selected: agent.id === selectedAgent,
        },
      });
    });

    x += PHASE_W + COL_GAP;
  });

  return { nodes, edges };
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

export function WorkflowGraph({
  run,
  noPhase,
  emptyLabel,
  selectedAgent,
  onSelectAgent,
}: {
  run: WorkflowRunView;
  noPhase: string;
  emptyLabel: string;
  selectedAgent: number | null;
  onSelectAgent(agentId: number): void;
}) {
  const { nodes, edges } = useMemo(() => buildGraph(run, noPhase, selectedAgent), [run, noPhase, selectedAgent]);
  // Only membership changes the layout; usage ticks must not refit.
  const signature = useMemo(
    () => `${run.phases.join("|")}#${run.agents.map((agent) => `${agent.id}:${agent.phase ?? ""}`).join(",")}`,
    [run.phases, run.agents],
  );

  if (nodes.length === 0) {
    return (
      <div className="workflows-graph workflows-graph-empty" data-testid="workflows-graph">
        <p className="agents-muted">{emptyLabel}</p>
      </div>
    );
  }

  return (
    <div className="workflows-graph" data-testid="workflows-graph">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        fitView
        fitViewOptions={{ padding: 0.12, maxZoom: 1 }}
        minZoom={0.15}
        maxZoom={1.6}
        nodesDraggable={false}
        nodesConnectable={false}
        proOptions={{ hideAttribution: true }}
        onNodeClick={(_event, node) => {
          if (node.type === "agent") onSelectAgent((node.data as AgentData).agentId);
        }}
      >
        <Background variant={BackgroundVariant.Dots} gap={18} size={1} color="var(--border)" />
        <AutoFit signature={signature} />
      </ReactFlow>
    </div>
  );
}
