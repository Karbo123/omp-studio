// 项目级 Chat Graph：90vw × 90vh 的画布，把文件夹下所有会话的用户消息轮次画成一张跨会话分叉图。
// 左键节点 = 打开那条会话（已有任务直接选中；纯历史会话先恢复），右键 = 分叉 / 回溯 / 收起 / 复制条目 id。
// 节点数据不随悬停变化（悬停只更新底部提示行）：React Flow 每次重建节点会把 mousedown 和 mouseup 之间的元素换掉，click 就丢了。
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
  type ReactFlowInstance,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { ProjectChatGraphLayoutNode } from "../../../../shared/project-chat-graph-layout.ts";
import {
  layoutProjectChatGraph,
  projectGraphNodeHeight,
  projectGraphNodeWidth,
} from "../../../../shared/project-chat-graph-layout.ts";
import type { ProjectChatGraphView } from "../../../../shared/ipc.ts";
import { selectTask, useSelectedTaskId } from "../../store/index.ts";
import { Branch, Search } from "../../icons.tsx";
import { useT } from "../../i18n/use-t.ts";
import { Button, TextField } from "../../ui/controls.tsx";
import { Dialog } from "../../ui/Dialog.tsx";
import { reportError } from "../../ui/errors.ts";
import { Menu, type MenuAnchor, type MenuEntry } from "../../ui/Menu.tsx";
import { branchToNode } from "../conversation/fork-actions.ts";
import { copyText } from "../session-info/session-info-actions.ts";
import { refreshHistorySessions } from "../sidebar/use-history-sessions.ts";
import { closeChatGraph, useChatGraph, type ChatGraphTarget } from "./chat-graph-store.ts";
import "./chat-graph.css";

/** 一条分支的颜色（和图表系列色同一组，6 条一循环）。 */
const laneColors = ["--chart-1", "--chart-2", "--chart-3", "--chart-4", "--chart-5", "--chart-6"] as const;

type ChatNodeData = ProjectChatGraphLayoutNode &
  Record<string, unknown> & {
    /** 搜索命中（没有查询时全命中）。 */
    matched: boolean;
    /** 当前选中任务所在的会话。 */
    active: boolean;
    sessionTitle: string;
    disabled: boolean;
    onToggleCollapse(nodeKey: string): void;
  };

type ChatFlowNode = Node<ChatNodeData, "chat">;

/** 圆圈里是轮次，旁边是摘要；分叉点右边有收起 / 展开按钮。 */
function ChatGraphNode({ data }: NodeProps<ChatFlowNode>) {
  const t = useT();
  return (
    <div
      className="chat-graph-node"
      data-lane={(data.lane % laneColors.length) + 1}
      data-active={data.active ? "true" : undefined}
      data-branch={data.onCurrentBranch ? "true" : undefined}
      data-current={data.current ? "true" : undefined}
      data-cross={data.crossSession ? "true" : undefined}
      data-match={data.matched ? undefined : "false"}
      data-collapsed={data.collapsed ? "true" : undefined}
      data-session-id={data.sessionId}
      data-entry-id={data.entryId}
      data-node-key={data.nodeKey}
      data-testid="chat-graph-node"
      title={`${data.sessionTitle}\n#${data.turn}${data.label === null ? "" : ` · ${data.label}`}\n${data.text}`}
    >
      <Handle type="target" position={Position.Left} id="in" />
      <span className="chat-graph-turn">{data.turn}</span>
      <span className="chat-graph-main">
        <span className="chat-graph-text">{data.summary === "" ? t("tree.imageOnly") : data.summary}</span>
        {data.label !== null && <span className="chat-graph-label">{data.label}</span>}
      </span>
      {data.status !== null && <span className="chat-graph-dot" data-status={data.status} title={data.status} />}
      {data.branches > 1 && (
        <button
          type="button"
          className="chat-graph-toggle nodrag nopan"
          disabled={data.disabled}
          aria-label={data.collapsed ? t("tree.expandBranch") : t("tree.collapseBranch")}
          title={data.collapsed ? t("tree.expandBranch") : t("tree.collapseBranch")}
          onClick={(event) => {
            event.stopPropagation();
            data.onToggleCollapse(data.nodeKey);
          }}
        >
          {data.collapsed ? `+${data.hidden}` : "−"}
        </button>
      )}
      <Handle type="source" position={Position.Right} id="out" />
    </div>
  );
}

const nodeTypes = { chat: ChatGraphNode };

/** 节点位置变了就重新框住整张图（首帧也走这里）。 */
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

interface GraphMenu {
  nodeKey: string;
  anchor: MenuAnchor;
}

function sessionTitleOf(view: ProjectChatGraphView | null, sessionId: string): string {
  return view?.sessions.find((session) => session.id === sessionId)?.title ?? sessionId.slice(0, 8);
}

function ChatGraphDialog({ target, open, onExited }: { target: ChatGraphTarget; open: boolean; onExited(): void }) {
  const t = useT();
  const selectedTaskId = useSelectedTaskId();
  const [view, setView] = useState<ProjectChatGraphView | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [menu, setMenu] = useState<GraphMenu | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // 尺寸按“显示屏”的 90% 算（screen 是物理显示器，不是应用视口）；窗口比显示屏小时由 CSS 再夹回视口。
  const [display, setDisplay] = useState(() => ({ width: window.screen.width, height: window.screen.height }));
  const flow = useRef<ReactFlowInstance<ChatFlowNode, Edge> | null>(null);

  useEffect(() => {
    if (!open) return;
    const update = () => setDisplay({ width: window.screen.width, height: window.screen.height });
    update();
    window.addEventListener("resize", update);
    window.addEventListener("focus", update);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("focus", update);
    };
  }, [open]);

  const load = useCallback(async () => {
    setError(null);
    try {
      setView(await window.studio.getProjectChatGraph(target.cwd));
    } catch (reason: unknown) {
      setError(reason);
      setView(null);
    }
  }, [target.cwd]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const focusedTaskId = target.taskId ?? selectedTaskId;
  const currentSessionId =
    target.sessionId != null && view?.sessions.some((session) => session.id === target.sessionId)
      ? target.sessionId
      : focusedTaskId === null
        ? null
        : (view?.sessions.find((session) => session.taskId === focusedTaskId)?.id ?? null);
  const layout = useMemo(
    () => (view === null ? null : layoutProjectChatGraph({ ...view, currentSessionId }, collapsed)),
    [view, currentSessionId, collapsed],
  );

  const titles = useMemo(
    () => new Map((view?.sessions ?? []).map((session) => [session.id, session.title?.toLocaleLowerCase() ?? ""])),
    [view],
  );
  const matched = useMemo(() => {
    if (layout === null) return null;
    const needle = query.trim().toLocaleLowerCase();
    if (needle === "") return null;
    return new Set(
      layout.nodes
        .filter(
          (node) =>
            node.text.toLocaleLowerCase().includes(needle) ||
            (node.label ?? "").toLocaleLowerCase().includes(needle) ||
            (titles.get(node.sessionId) ?? "").includes(needle),
        )
        .map((node) => node.nodeKey),
    );
  }, [layout, query, titles]);

  const toggleCollapse = useCallback((nodeKey: string) => {
    setHover(null);
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(nodeKey)) next.delete(nodeKey);
      else next.add(nodeKey);
      return next;
    });
  }, []);

  const nodes = useMemo<ChatFlowNode[]>(
    () =>
      (layout?.nodes ?? []).map((node) => ({
        id: node.nodeKey,
        type: "chat",
        position: { x: node.x, y: node.y },
        style: { width: projectGraphNodeWidth, height: projectGraphNodeHeight },
        draggable: false,
        data: {
          ...node,
          matched: matched === null || matched.has(node.nodeKey),
          active: node.sessionId === currentSessionId,
          sessionTitle: sessionTitleOf(view, node.sessionId),
          disabled: busy,
          onToggleCollapse: toggleCollapse,
        },
      })),
    [layout, matched, currentSessionId, view, busy, toggleCollapse],
  );

  const edges = useMemo<Edge[]>(
    () =>
      (layout?.edges ?? []).map((edge) => ({
        id: `${edge.source}>${edge.target}`,
        source: edge.source,
        target: edge.target,
        sourceHandle: "out",
        targetHandle: "in",
        type: "straight",
        style: {
          stroke: `var(${laneColors[edge.lane % laneColors.length]})`,
          strokeWidth: edge.onCurrentBranch ? 2 : 1.5,
          opacity: edge.crossSession ? 0.55 : edge.onCurrentBranch ? 0.9 : 0.4,
          ...(edge.crossSession && { strokeDasharray: "6 5" }),
        },
      })),
    [layout],
  );

  const signature = useMemo(
    () => (layout?.nodes ?? []).map((node) => `${node.nodeKey}:${node.lane}`).join(","),
    [layout],
  );

  const openNode = (node: ProjectChatGraphLayoutNode | undefined) => {
    if (node === undefined || busy) return;
    setBusy(true);
    const job =
      node.taskId !== null
        ? selectTask(node.taskId)
        : window.studio.resumeSession(node.sessionId).then((task) => selectTask(task.id));
    job.then(closeChatGraph, (reason: unknown) => {
      reportError(t, reason, (message) => t("tree.chatGraphOpenFailed", { message }));
    });
    job.finally(() => setBusy(false));
  };

  const fork = (node: ProjectChatGraphLayoutNode) => {
    setMenu(null);
    setBusy(true);
    const job =
      node.taskId !== null
        ? window.studio.forkTask(node.taskId, node.entryId, "after-answer")
        : window.studio.forkSession(node.sessionId, node.entryId, "after-answer");
    job
      .then(
        () => {
          refreshHistorySessions();
          return load();
        },
        (reason: unknown) => reportError(t, reason, (message) => t("tree.forkFailed", { message })),
      )
      .finally(() => setBusy(false));
  };

  const rewind = (node: ProjectChatGraphLayoutNode) => {
    setMenu(null);
    if (node.taskId === null) return;
    setBusy(true);
    branchToNode(node.taskId, node.entryId)
      .then(load, (reason: unknown) => reportError(t, reason, (message) => t("tree.branchFailed", { message })))
      .finally(() => setBusy(false));
  };

  const menuNode = menu === null ? undefined : layout?.nodes.find((node) => node.nodeKey === menu.nodeKey);
  const menuItems: MenuEntry[] =
    menuNode === undefined
      ? []
      : [
          {
            id: "fork",
            label: t("tree.fork"),
            icon: <Branch size={14} />,
            disabledReason: busy ? t("tree.forkBusy") : undefined,
            onSelect: () => fork(menuNode),
          },
          ...(menuNode.taskId === null
            ? []
            : [
                {
                  id: "rewind",
                  label: t("tree.pick"),
                  disabledReason: busy ? t("tree.rewindBusy") : undefined,
                  onSelect: () => rewind(menuNode),
                },
              ]),
          ...(menuNode.branches > 1
            ? [
                {
                  id: "collapse",
                  label: collapsed.has(menuNode.nodeKey) ? t("tree.expandBranch") : t("tree.collapseBranch"),
                  onSelect: () => toggleCollapse(menuNode.nodeKey),
                },
              ]
            : []),
          { kind: "separator" as const, id: "sep" },
          { id: "copy", label: t("tree.copyEntry"), onSelect: () => copyText(t, menuNode.entryId) },
        ];

  const hovered = hover === null ? undefined : layout?.nodes.find((node) => node.nodeKey === hover);
  const count =
    layout === null ? null : t("tree.chatGraphCount", { sessions: view?.sessions.length ?? 0, turns: layout.total });

  return (
    <Dialog
      open={open}
      onClose={closeChatGraph}
      size="lg"
      title={t("tree.chatGraphTitle", { project: target.label })}
      desc={count ?? undefined}
      testId="chat-graph-dialog"
      className="chat-graph-dialog"
      style={
        {
          "--chat-graph-screen-w": `${display.width}px`,
          "--chat-graph-screen-h": `${display.height}px`,
        } as CSSProperties
      }
      lockHeight
      onExited={onExited}
    >
      <div className="chat-graph-body">
        <div className="chat-graph-toolbar">
          <TextField
            size="sm"
            width="100%"
            className="chat-graph-search"
            testId="chat-graph-search"
            value={query}
            placeholder={t("tree.chatGraphSearchPlaceholder")}
            aria-label={t("tree.chatGraphSearchLabel")}
            leading={<Search size={14} />}
            onChange={setQuery}
          />
          <Button
            variant="quiet"
            size="sm"
            testId="chat-graph-fit"
            disabled={layout === null || layout.nodes.length === 0}
            onClick={() => flow.current?.fitView({ padding: 0.12, maxZoom: 1, duration: 180 })}
          >
            {t("tree.chatGraphFit")}
          </Button>
          <Button
            variant="quiet"
            size="sm"
            testId="chat-graph-expand-all"
            disabled={collapsed.size === 0}
            onClick={() => setCollapsed(new Set())}
          >
            {t("tree.chatGraphExpandAll")}
          </Button>
        </div>
        {error !== null ? (
          <div className="chat-graph-note" role="alert" data-testid="chat-graph-error">
            {t("tree.chatGraphFailed", { message: String((error as Error).message ?? error) })}
            <Button variant="quiet" size="sm" onClick={() => void load()}>
              {t("common.retry")}
            </Button>
          </div>
        ) : view === null ? (
          <p className="chat-graph-note">{t("tree.chatGraphLoading")}</p>
        ) : layout === null || layout.nodes.length === 0 ? (
          <p className="chat-graph-note" data-testid="chat-graph-empty">
            {t("tree.chatGraphEmpty")}
          </p>
        ) : (
          <div className="chat-graph-canvas" data-testid="chat-graph-canvas">
            <ReactFlow
              nodes={nodes}
              edges={edges}
              nodeTypes={nodeTypes}
              fitView
              fitViewOptions={{ padding: 0.12, maxZoom: 1 }}
              minZoom={0.15}
              maxZoom={1.5}
              nodesDraggable={false}
              nodesConnectable={false}
              nodesFocusable={false}
              edgesFocusable={false}
              proOptions={{ hideAttribution: true }}
              onInit={(instance) => {
                flow.current = instance;
              }}
              onNodeClick={(_event, node) => openNode(layout.nodes.find((item) => item.nodeKey === node.id))}
              onNodeMouseEnter={(_event, node) => setHover(node.id)}
              onNodeMouseLeave={() => setHover(null)}
              onNodeContextMenu={(event, node) => {
                event.preventDefault();
                setMenu({ nodeKey: node.id, anchor: { x: event.clientX, y: event.clientY, returnFocus: null } });
              }}
            >
              <Background variant={BackgroundVariant.Dots} gap={18} size={1} color="var(--border)" />
              <AutoFit signature={signature} />
            </ReactFlow>
          </div>
        )}
        <p className="chat-graph-hint" data-testid="chat-graph-hint">
          {view !== null && view.skippedSessions > 0 && (
            <span className="chat-graph-skipped">{t("tree.chatGraphSkipped", { count: view.skippedSessions })}</span>
          )}
          <span className="chat-graph-hint-text">
            {hovered === undefined
              ? t("tree.chatGraphHint")
              : `${sessionTitleOf(view, hovered.sessionId)} · #${hovered.turn} ${hovered.text}`}
          </span>
        </p>
      </div>
      {menu !== null && menuNode !== undefined && (
        <Menu
          anchor={menu.anchor}
          label={t("tree.chatGraphMenuLabel")}
          testId="chat-graph-menu"
          items={menuItems}
          onClose={() => setMenu(null)}
        />
      )}
    </Dialog>
  );
}

/** 全局挂载点：第一次打开后保持挂载，关闭时放完 Dialog 的退出动画再卸载。 */
export function ChatGraphHost() {
  const target = useChatGraph();
  const [shown, setShown] = useState<ChatGraphTarget | null>(target);
  if (target !== null && target !== shown) setShown(target);
  return shown === null ? null : (
    <ChatGraphDialog target={shown} open={target !== null} onExited={() => setShown(null)} />
  );
}
