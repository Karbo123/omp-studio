// Dynamic workflow panel, right sidebar. Two tabs mirror the subagent panel:
// Graph is the declared agent logic graph (or the phase fallback); Sessions is
// an independent subagent picker above one full-height transcript, so agent
// count never eats the list.
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { TaskId } from "../../../../shared/ipc.ts";
import type { WorkflowAgentView, WorkflowHistoryEntry, WorkflowRunView } from "../../../../shared/workflows.ts";
import { useT } from "../../i18n/use-t.ts";
import { Branch, Close, WorkflowIcon } from "../../icons.tsx";
import { Markdown } from "../../markdown/index.ts";
import { useTaskValue } from "../../store/tasks-store.ts";
import { Button, IconButton, Tabs, tabPanelProps } from "../../ui/controls.tsx";
import { reportErrorNow } from "../../ui/errors.ts";
import type { ExitProps } from "../../ui/presence.ts";
import { Select } from "../../ui/Select.tsx";
import { formatCount, formatMoney } from "../composer/usage-format.ts";
import { setPreviewWidth, usePreviewWidth } from "../file-preview/preview-store.ts";
import { formatElapsed } from "../tsp/fmt.ts";
import { useAge } from "../tsp/use-clock.ts";
import { agentDotStatus, agentStatusKey, runActive, runCounts, runDotStatus, runStatusKey } from "./workflows-model.ts";
import { closeWorkflowsPanel, selectWorkflowRun, useWorkflowWebConsole } from "./workflows-store.ts";
import type { WorkflowGraphDirection } from "../../../../shared/workflow-graph-layout.ts";
import { WorkflowGraph } from "./WorkflowGraph.tsx";
import { WorkflowLogicGraph } from "./WorkflowLogicGraph.tsx";
import "../file-preview/file-preview.css";
import "../agents/agents.css";
import "./workflows.css";

const minWidth = 280;
const maxShare = 0.7;
const keyboardStep = 16;
const EMPTY_RUNS: readonly WorkflowRunView[] = [];

type WorkflowsTab = "graph" | "sessions";

export function WorkflowsPanel({
  taskId,
  selected,
  exitProps,
}: {
  taskId: TaskId;
  selected: string | null;
  exitProps: ExitProps;
}) {
  const t = useT();
  const root = useRef<HTMLElement>(null);
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);
  const width = usePreviewWidth();
  const runs = useTaskValue(taskId, (task) => task?.workflows ?? EMPTY_RUNS);
  const current = useMemo(() => runs.find((run) => run.runId === selected) ?? runs[0] ?? null, [runs, selected]);
  const webConsole = useWorkflowWebConsole(taskId, current?.updatedAt ?? null);
  const [tab, setTab] = useState<WorkflowsTab>("graph");
  const [direction, setDirection] = useState<WorkflowGraphDirection>("vertical");
  const tabBase = `workflows-${taskId}`;

  useLayoutEffect(() => {
    root.current?.focus({ preventScroll: true });
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    closeWorkflowsPanel();
  };

  const clampWidth = (value: number) => {
    const parent = root.current?.parentElement;
    const max = parent ? parent.clientWidth * maxShare : value;
    return Math.max(minWidth, Math.min(max, value));
  };
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { startX: event.clientX, startWidth: root.current?.offsetWidth ?? minWidth };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current) setPreviewWidth(clampWidth(drag.current.startWidth + drag.current.startX - event.clientX));
  };
  const onResizerKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const now = root.current?.offsetWidth ?? minWidth;
    setPreviewWidth(clampWidth(now + (event.key === "ArrowLeft" ? keyboardStep : -keyboardStep)));
  };

  return (
    <section
      ref={root}
      className="file-preview workflows-panel"
      data-testid="workflows-panel"
      aria-label={t("workflows.panelLabel")}
      tabIndex={-1}
      style={width === null ? undefined : { flexBasis: width }}
      onKeyDown={onKeyDown}
      {...exitProps}
    >
      <div
        className="file-preview-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label={t("workflows.resize")}
        tabIndex={0}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={() => {
          drag.current = null;
        }}
        onKeyDown={onResizerKey}
      />
      <header className="file-preview-head">
        <Tabs<WorkflowsTab>
          label={t("workflows.tabsLabel")}
          idBase={tabBase}
          testId="workflows-tabs"
          value={tab}
          tabs={[
            { id: "graph", label: t("workflows.tabGraph") },
            {
              id: "sessions",
              label: t("workflows.tabSessions"),
              count: current !== null && current.agents.length > 0 ? current.agents.length : undefined,
            },
          ]}
          onChange={setTab}
        />
        <span className="file-preview-spacer" />
        {tab === "graph" && current !== null && (
          <IconButton
            label={t(direction === "vertical" ? "workflows.graphHorizontal" : "workflows.graphVertical")}
            pressed={direction === "horizontal"}
            testId="workflows-graph-direction"
            onClick={() => setDirection((value) => (value === "vertical" ? "horizontal" : "vertical"))}
          >
            {direction === "horizontal" ? <WorkflowIcon size={14} /> : <Branch size={14} />}
          </IconButton>
        )}
        <IconButton label={t("workflows.close")} testId="workflows-close" onClick={() => closeWorkflowsPanel()}>
          <Close size={14} />
        </IconButton>
      </header>

      {runs.length > 0 && current !== null ? (
        <WorkflowDetail
          key={current.runId}
          runs={runs}
          run={current}
          tab={tab}
          tabBase={tabBase}
          direction={direction}
          webConsole={webConsole}
          onOpenSessions={() => setTab("sessions")}
        />
      ) : (
        <div className="workflows-empty-pane" {...tabPanelProps(tabBase, tab)}>
          <p className="agents-empty" data-testid="workflows-empty">
            {t("workflows.empty")}
          </p>
        </div>
      )}
    </section>
  );
}

function WorkflowDetail({
  runs,
  run,
  tab,
  tabBase,
  direction,
  webConsole,
  onOpenSessions,
}: {
  runs: readonly WorkflowRunView[];
  run: WorkflowRunView;
  tab: WorkflowsTab;
  tabBase: string;
  direction: WorkflowGraphDirection;
  webConsole: string | null;
  onOpenSessions(): void;
}) {
  const t = useT();
  const [selectedAgent, setSelectedAgent] = useState<number | null>(
    () => run.agents.find((agent) => agent.status === "running")?.id ?? run.agents[0]?.id ?? null,
  );
  const selected =
    run.agents.find((agent) => agent.id === selectedAgent) ??
    run.agents.find((agent) => agent.status === "running") ??
    run.agents[0] ??
    null;
  const counts = runCounts(run);
  const elapsed = useAge(run.durationMs ?? undefined, runActive(run), "seconds", Date.parse(run.startedAt));
  const multipleRuns = runs.length > 1;
  const options = runs.map((item) => {
    const itemCounts = runCounts(item);
    return {
      value: item.runId,
      label: item.name,
      display: item.name,
      note: `${t(runStatusKey(item.status))} · ${itemCounts.done}/${itemCounts.total}`,
    };
  });
  const agentOptions = run.agents.map((agent) => ({
    value: String(agent.id),
    label: agent.label,
    display: `#${agent.id} ${agent.label}`,
    note: [
      t(agentStatusKey(agent.status)),
      agent.phase ?? t("workflows.noPhaseAgent"),
      agent.tokens === null ? null : `${formatCount(agent.tokens)} tok`,
    ]
      .filter((part): part is string => part !== null)
      .join(" · "),
  }));

  const openAgent = (id: number) => {
    setSelectedAgent(id);
    onOpenSessions();
  };

  return (
    <>
      <div className="workflows-runbar">
        {multipleRuns ? (
          <Select
            value={run.runId}
            options={options}
            onChange={selectWorkflowRun}
            size="sm"
            width="100%"
            label={t("workflows.listLabel")}
            testId="workflows-run-select"
          />
        ) : (
          <span className="workflows-run-name" title={run.name}>
            {run.name}
          </span>
        )}
        <span className="workflows-run-state" data-status={run.status}>
          <span className="agents-dot" data-status={runDotStatus(run.status)} aria-hidden="true" />
          {t(runStatusKey(run.status))}
        </span>
        <span className="workflows-run-time">{formatElapsed(elapsed, "seconds")}</span>
      </div>

      <div className="workflows-stats" data-testid="workflows-stats">
        <div className="workflows-stats-values">
          <WorkflowStat label={t("workflows.agents")} value={`${counts.done}/${counts.total}`} />
          <WorkflowStat label={t("workflows.tokens")} value={formatCount(run.tokens)} />
          <WorkflowStat label={t("workflows.cost")} value={formatMoney(run.cost)} />
          <WorkflowStat label={t("workflows.time")} value={formatElapsed(elapsed, "seconds")} />
        </div>
        {webConsole !== null && (
          <Button
            className="workflows-web-console"
            icon={<WorkflowIcon size={14} />}
            testId="workflows-web-console"
            onClick={() => void window.studio.openExternal(webConsole).catch(reportErrorNow)}
          >
            {t("workflows.webConsole")}
          </Button>
        )}
      </div>

      {tab === "graph" ? (
        <div className="workflows-pane workflows-pane-graph" {...tabPanelProps(tabBase, "graph")}>
          {run.graph !== null ? (
            <WorkflowLogicGraph
              run={run}
              graph={run.graph}
              direction={direction}
              selectedAgent={selected?.id ?? null}
              onSelectAgent={openAgent}
            />
          ) : (
            <>
              <p className="workflows-graph-hint">{t("workflows.graphFallback")}</p>
              <WorkflowGraph
                run={run}
                noPhase={t("workflows.noPhaseAgent")}
                emptyLabel={t("workflows.graphEmpty")}
                direction={direction}
                selectedAgent={selected?.id ?? null}
                onSelectAgent={openAgent}
              />
            </>
          )}
        </div>
      ) : (
        <div className="workflows-pane workflows-pane-sessions" {...tabPanelProps(tabBase, "sessions")}>
          <div className="workflows-agent-picker">
            {selected !== null ? (
              <Select<string>
                value={String(selected.id)}
                options={agentOptions}
                onChange={(value) => setSelectedAgent(Number(value))}
                size="sm"
                width="100%"
                label={t("workflows.selectSubagent")}
                search={t("workflows.filterSubagents")}
                testId="workflows-agent-select"
              />
            ) : (
              <p className="agents-muted">{t("workflows.noAgents")}</p>
            )}
          </div>
          {selected !== null && (
            <div className="workflows-session-pane ui-scroll-fade" data-testid="workflows-session">
              <WorkflowAgentSession key={`${run.runId}:${selected.id}`} agent={selected} />
            </div>
          )}
        </div>
      )}
    </>
  );
}

function WorkflowStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="workflows-stat">
      <span className="workflows-stat-label">{label}</span>
      <span className="workflows-stat-value" title={value}>
        {value}
      </span>
    </div>
  );
}

function WorkflowAgentSession({ agent }: { agent: WorkflowAgentView }) {
  const t = useT();
  // The first user entry is the workflow prompt wrapper; the prompt block above
  // already shows it in full. Older records without prompt keep every entry.
  const history = agent.prompt !== "" && agent.history[0]?.role === "user" ? agent.history.slice(1) : agent.history;
  const lastAssistant = history.toReversed().find((entry) => entry.role === "assistant" && entry.kind === "text");
  const showResult =
    agent.status === "done" &&
    agent.resultPreview !== null &&
    !(lastAssistant?.text.includes(agent.resultPreview) ?? false);

  return (
    <div className="workflows-session-detail" data-agent-id={agent.id} data-status={agent.status}>
      <div className="workflows-session-head">
        <span className="agents-dot" data-status={agentDotStatus(agent.status)} aria-hidden="true" />
        <span className="workflows-session-name" title={agent.label}>
          #{agent.id} {agent.label}
        </span>
        {agent.phase !== null && <span className="agents-chip">{agent.phase}</span>}
        <span className="workflows-session-status">{t(agentStatusKey(agent.status))}</span>
      </div>
      <div className="workflows-session-meta">
        {agent.model !== null && <span className="workflows-session-model">{agent.model}</span>}
        {agent.tokens !== null && <span>{formatCount(agent.tokens)} tok</span>}
      </div>

      <div className="workflows-session-body">
        {agent.error !== null && <p className="workflows-agent-error">{agent.error}</p>}

        {agent.prompt !== "" && (
          <div className="workflows-block">
            <div className="workflows-block-label">{t("workflows.input")}</div>
            <pre className="workflows-pre workflows-prompt">{agent.prompt}</pre>
          </div>
        )}

        {history.length > 0 && (
          <div className="workflows-block">
            <div className="workflows-block-label">{t("workflows.session")}</div>
            <div className="workflows-session">
              {history.map((entry, index) => (
                <WorkflowHistoryRow key={`${entry.role}:${entry.kind}:${entry.timestamp ?? index}`} entry={entry} />
              ))}
            </div>
          </div>
        )}

        {showResult && (
          <div className="workflows-block">
            <div className="workflows-block-label">{t("workflows.output")}</div>
            <div className="workflows-output">
              <Markdown source={agent.resultPreview ?? ""} streaming={false} />
            </div>
          </div>
        )}

        {history.length === 0 && agent.prompt === "" && agent.error === null && (
          <p className="agents-muted">
            {agent.status === "running" || agent.status === "queued"
              ? t("workflows.waitingOutput")
              : t("workflows.noHistory")}
          </p>
        )}
      </div>
    </div>
  );
}

function WorkflowHistoryRow({ entry }: { entry: WorkflowHistoryEntry }) {
  const t = useT();
  if (entry.kind === "toolCall" || entry.kind === "toolResult") {
    const label = entry.kind === "toolCall" ? t("workflows.toolCall") : t("workflows.toolResult");
    return (
      <div className="workflows-entry" data-kind={entry.kind} data-error={entry.isError ? "true" : undefined}>
        <div className="workflows-entry-role">
          <span>{label}</span>
          {entry.toolName !== null && <code>{entry.toolName}</code>}
          {entry.path !== null && <span className="workflows-entry-path">{entry.path}</span>}
        </div>
        <pre className="workflows-pre workflows-code">{entry.diff ?? entry.text}</pre>
      </div>
    );
  }
  if (entry.kind === "error") {
    return (
      <div className="workflows-entry" data-kind="error" data-error="true">
        <div className="workflows-entry-role">{t("workflows.error")}</div>
        <pre className="workflows-pre workflows-code">{entry.text}</pre>
      </div>
    );
  }
  return (
    <div className="workflows-entry" data-role={entry.role}>
      <div className="workflows-entry-role">
        {entry.role === "user" ? t("workflows.user") : t("workflows.agentRole")}
      </div>
      <div className="workflows-entry-text">
        <Markdown source={entry.text} streaming={false} />
      </div>
    </div>
  );
}
