// Display mapping for dynamic workflow runs: status dots/labels and the
// done/total count shown in the run list.
import type { MessageKey } from "../../../../shared/i18n/index.ts";
import type { WorkflowAgentStatus, WorkflowRunStatus, WorkflowRunView } from "../../../../shared/workflows.ts";

export type WorkflowDotStatus = "running" | "failed" | "aborted" | "completed";

const RUN_STATUS_KEY: Record<WorkflowRunStatus, MessageKey> = {
  pending: "workflows.statusPending",
  running: "workflows.statusRunning",
  paused: "workflows.statusPaused",
  completed: "workflows.statusCompleted",
  failed: "workflows.statusFailed",
  aborted: "workflows.statusAborted",
};

const AGENT_STATUS_KEY: Record<WorkflowAgentStatus, MessageKey> = {
  queued: "workflows.agentQueued",
  running: "workflows.agentRunning",
  done: "workflows.agentDone",
  error: "workflows.agentError",
  skipped: "workflows.agentSkipped",
};

export const runStatusKey = (status: WorkflowRunStatus): MessageKey => RUN_STATUS_KEY[status];
export const agentStatusKey = (status: WorkflowAgentStatus): MessageKey => AGENT_STATUS_KEY[status];

export function runDotStatus(status: WorkflowRunStatus): WorkflowDotStatus {
  if (status === "running" || status === "pending") return "running";
  if (status === "failed") return "failed";
  if (status === "aborted") return "aborted";
  return "completed";
}

export function agentDotStatus(status: WorkflowAgentStatus): WorkflowDotStatus {
  if (status === "running" || status === "queued") return "running";
  if (status === "error") return "failed";
  if (status === "skipped") return "aborted";
  return "completed";
}

export function runCounts(run: WorkflowRunView): { done: number; total: number; running: number } {
  let done = 0;
  let running = 0;
  for (const agent of run.agents) {
    if (agent.status === "done") done += 1;
    else if (agent.status === "running") running += 1;
  }
  return { done, total: run.agents.length, running };
}

export function runActive(run: WorkflowRunView): boolean {
  return run.status === "running" || run.status === "pending";
}
