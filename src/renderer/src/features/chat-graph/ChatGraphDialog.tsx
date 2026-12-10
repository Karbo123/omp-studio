// 项目级 Chat Graph：90vw × 90vh 的曲线画布。宏观看分支曲线，选中分支后在鼠标附近显示轮次刻度；
// 点击刻度锁定消息卡片，卡片里做分叉、改写提问、就地回退、标签、复制。所有操作仍走既有 IPC，不写 ~/.omp。
import { useCallback, useEffect, useMemo, useState, type CSSProperties } from "react";
import type { ForkMode, ProjectChatGraphView, TaskId } from "../../../../shared/ipc.ts";
import type {
  ProjectChatGraphCurveAdjustment,
  ProjectChatGraphLayout,
  ProjectChatGraphLayoutNode,
} from "../../../../shared/project-chat-graph-layout.ts";
import {
  filterProjectGraphComponent,
  layoutProjectChatGraph,
  projectGraphSessionTitle,
} from "../../../../shared/project-chat-graph-layout.ts";
import { selectTask, useSelectedTaskId, useTasks } from "../../store/index.ts";
import { Search } from "../../icons.tsx";
import { useT } from "../../i18n/use-t.ts";
import { Button, Checkbox, TextField } from "../../ui/controls.tsx";
import { Dialog } from "../../ui/Dialog.tsx";
import { reportError } from "../../ui/errors.ts";
import { appendToDraft } from "../composer/draft-store.ts";
import { requestMessageFocus } from "../conversation/focus-message.ts";
import { branchToNodeAt } from "../conversation/fork-actions.ts";
import { refreshHistorySessions } from "../sidebar/use-history-sessions.ts";
import { loadCurveAdjustments, saveCurveAdjustments } from "./chat-graph-adjustments.ts";
import { closeChatGraph, useChatGraph, type ChatGraphTarget } from "./chat-graph-store.ts";
import { ChatGraphCanvas } from "./ChatGraphCanvas.tsx";
import "./chat-graph.css";

function sessionTitleOf(view: ProjectChatGraphView | null, sessionId: string): string {
  const session = view?.sessions.find((item) => item.id === sessionId);
  return projectGraphSessionTitle(session?.title, sessionId.slice(0, 8));
}

function ChatGraphDialog({ target, open, onExited }: { target: ChatGraphTarget; open: boolean; onExited(): void }) {
  const t = useT();
  const selectedTaskId = useSelectedTaskId();
  const [view, setView] = useState<ProjectChatGraphView | null>(null);
  const tasks = useTasks();
  // 会话文件里的 title 可能为空，或者 Studio 改名后还没写回文件；任务标题是实时更新的，
  // 在 Chat Graph 里优先用它，任务标题变化时布局和卡片标题一起重算。
  const displayView = useMemo<ProjectChatGraphView | null>(() => {
    if (view === null) return null;
    const taskTitles = new Map(tasks.map((task) => [task.id, task.title] as const));
    let changed = false;
    const sessions = view.sessions.map((session) => {
      if (session.taskId === null) return session;
      const title = taskTitles.get(session.taskId);
      if (title === undefined || title.trim() === "" || title === session.title) return session;
      changed = true;
      return { ...session, title };
    });
    return changed ? { ...view, sessions } : view;
  }, [view, tasks]);
  const [error, setError] = useState<unknown>(null);
  const [showAll, setShowAll] = useState(false);
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [hovered, setHovered] = useState<ProjectChatGraphLayoutNode | null>(null);
  const [fitToken, setFitToken] = useState(0);
  const [adjustments, setAdjustments] = useState(() => loadCurveAdjustments(target.cwd));
  const [adjustmentsCwd, setAdjustmentsCwd] = useState(target.cwd);
  const [display, setDisplay] = useState(() => ({ width: window.screen.width, height: window.screen.height }));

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

  useEffect(() => {
    setAdjustments(loadCurveAdjustments(target.cwd));
    setAdjustmentsCwd(target.cwd);
  }, [target.cwd]);

  useEffect(() => {
    if (adjustmentsCwd === target.cwd) saveCurveAdjustments(target.cwd, adjustments);
  }, [adjustments, adjustmentsCwd, target.cwd]);

  const load = useCallback(
    async (fit = true) => {
      setError(null);
      try {
        setView(await window.studio.getProjectChatGraph(target.cwd));
        if (fit) setFitToken((token) => token + 1);
      } catch (reason: unknown) {
        setError(reason);
        setView(null);
      }
    },
    [target.cwd],
  );

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  useEffect(() => {
    if (open) setShowAll(false);
  }, [open, target.cwd, target.sessionId, target.taskId]);

  const focusedTaskId = target.taskId ?? selectedTaskId;
  const focusSessionId =
    target.sessionId != null && displayView?.sessions.some((session) => session.id === target.sessionId)
      ? target.sessionId
      : focusedTaskId === null
        ? null
        : (displayView?.sessions.find((session) => session.taskId === focusedTaskId)?.id ?? null);
  const currentSessionId = focusSessionId;
  // 默认只看当前会话所在的连通图；勾选“显示全部”才把同一文件夹里其他孤立图也画出来。
  const filteredView = useMemo(
    () =>
      displayView === null
        ? null
        : showAll || focusSessionId === null
          ? displayView
          : filterProjectGraphComponent(displayView, focusSessionId),
    [displayView, focusSessionId, showAll],
  );

  const layout = useMemo<ProjectChatGraphLayout | null>(
    () =>
      filteredView === null
        ? null
        : layoutProjectChatGraph({ ...filteredView, currentSessionId }, collapsed, adjustments),
    [filteredView, currentSessionId, collapsed, adjustments],
  );

  const titles = useMemo(
    () =>
      new Map(
        (filteredView?.sessions ?? []).map((session) => [
          session.id,
          projectGraphSessionTitle(session.title, session.id.slice(0, 8)).toLocaleLowerCase(),
        ]),
      ),
    [filteredView],
  );
  const matched = useMemo(() => {
    if (layout === null) return null;
    const needle = query.trim().toLocaleLowerCase();
    if (needle === "") return null;
    return new Set(
      layout.nodes
        .filter(
          (node) =>
            (node.fullText ?? node.text).toLocaleLowerCase().includes(needle) ||
            (node.label ?? "").toLocaleLowerCase().includes(needle) ||
            (titles.get(node.sessionId) ?? "").includes(needle),
        )
        .map((node) => node.nodeKey),
    );
  }, [layout, query, titles]);

  const run = (
    job: () => Promise<void>,
    failure: "tree.forkFailed" | "tree.chatGraphOpenFailed" | "tree.branchFailed",
  ) => {
    if (busy) return;
    setBusy(true);
    job()
      .catch((reason: unknown) => reportError(t, reason, (detail) => t(failure, { message: detail })))
      .finally(() => setBusy(false));
  };

  const fork = (node: ProjectChatGraphLayoutNode, include: boolean) => {
    const mode: ForkMode =
      node.kind === "user" ? (include ? "at-entry" : "before-user") : include ? "at-entry" : "before-entry";
    run(async () => {
      const result =
        node.taskId !== null
          ? await window.studio.forkTask(node.taskId, node.entryId, mode)
          : await window.studio.forkSession(node.sessionId, node.entryId, mode);
      if (result.text !== "") appendToDraft(result.task.id, [{ text: result.text }]);
      refreshHistorySessions();
      await selectTask(result.task.id);
      closeChatGraph();
    }, "tree.forkFailed");
  };

  const openNode = (node: ProjectChatGraphLayoutNode) => {
    run(async () => {
      let taskId: TaskId;
      if (node.taskId !== null) {
        taskId = node.taskId;
        await selectTask(taskId);
      } else {
        const task = await window.studio.resumeSession(node.sessionId);
        taskId = task.id;
        await selectTask(taskId);
      }
      // AI Output 可能由多段正常文本合并而成；用第一段定位到对应的 TSP 回答卡片。
      const focusText =
        node.kind === "assistant"
          ? ((node.fullText ?? node.text).split("\n\n")[0] ?? node.text)
          : (node.fullText ?? node.text);
      requestMessageFocus(taskId, focusText);
      closeChatGraph();
    }, "tree.chatGraphOpenFailed");
  };

  const branch = (node: ProjectChatGraphLayoutNode, include: boolean, summarize: boolean) => {
    const taskId = node.taskId;
    if (taskId === null) return;
    run(async () => {
      await branchToNodeAt(taskId, node.entryId, include, summarize);
      await selectTask(taskId);
      closeChatGraph();
    }, "tree.branchFailed");
  };

  const label = async (node: ProjectChatGraphLayoutNode, next: string | null) => {
    const taskId = node.taskId;
    if (taskId === null) throw new Error("history session needs a task first");
    try {
      await window.studio.labelTreeEntry(taskId, node.entryId, next);
      await load(false);
    } catch (reason: unknown) {
      reportError(t, reason, (message) => t("tree.labelFailed", { message }));
      throw reason;
    }
  };

  const toggleCollapse = useCallback((nodeKey: string) => {
    setHovered(null);
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(nodeKey)) next.delete(nodeKey);
      else next.add(nodeKey);
      return next;
    });
    setFitToken((token) => token + 1);
  }, []);

  const adjust = (curveId: string, adjustment: ProjectChatGraphCurveAdjustment) => {
    setAdjustments((current) => ({ ...current, [curveId]: adjustment }));
  };

  const resetLayout = () => {
    setAdjustments({});
    setFitToken((token) => token + 1);
  };

  const count =
    layout === null
      ? null
      : t("tree.chatGraphCount", {
          sessions: filteredView?.sessions.length ?? 0,
          turns: layout.nodes.filter((node) => node.kind === "user").length,
        });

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
          <Checkbox
            checked={focusSessionId === null ? true : showAll}
            disabled={focusSessionId === null}
            testId="chat-graph-show-all"
            onChange={(next) => {
              setShowAll(next);
              setHovered(null);
              setFitToken((token) => token + 1);
            }}
          >
            {t("tree.chatGraphShowAll")}
          </Checkbox>
          <Button
            variant="quiet"
            size="sm"
            testId="chat-graph-fit"
            disabled={layout === null || layout.curves.length === 0}
            onClick={() => setFitToken((token) => token + 1)}
          >
            {t("tree.chatGraphFit")}
          </Button>
          <Button
            variant="quiet"
            size="sm"
            testId="chat-graph-reset"
            disabled={Object.keys(adjustments).length === 0}
            onClick={resetLayout}
          >
            {t("tree.chatGraphReset")}
          </Button>
          <Button
            variant="quiet"
            size="sm"
            testId="chat-graph-expand-all"
            disabled={collapsed.size === 0}
            onClick={() => {
              setCollapsed(new Set());
              setFitToken((token) => token + 1);
            }}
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
        ) : filteredView === null ? (
          <p className="chat-graph-note">{t("tree.chatGraphLoading")}</p>
        ) : layout === null || layout.curves.length === 0 ? (
          <p className="chat-graph-note" data-testid="chat-graph-empty">
            {t("tree.chatGraphEmpty")}
          </p>
        ) : (
          <ChatGraphCanvas
            layout={layout}
            matched={matched}
            collapsed={collapsed}
            busy={busy}
            fitToken={fitToken}
            adjustments={adjustments}
            sessionTitleOf={(sessionId) => sessionTitleOf(filteredView, sessionId)}
            onAdjust={adjust}
            onFork={fork}
            onOpen={openNode}
            onBranch={branch}
            onLabel={label}
            onToggleCollapse={toggleCollapse}
            onHoverNode={setHovered}
          />
        )}
        <p className="chat-graph-hint" data-testid="chat-graph-hint">
          {view !== null && view.skippedSessions > 0 && (
            <span className="chat-graph-skipped">{t("tree.chatGraphSkipped", { count: view.skippedSessions })}</span>
          )}
          <span className="chat-graph-hint-text">
            {hovered === null
              ? t("tree.chatGraphHint")
              : `${sessionTitleOf(filteredView, hovered.sessionId)} · #${hovered.turn} ${hovered.text}`}
          </span>
        </p>
      </div>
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
