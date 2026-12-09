// Dynamic workflow panel (right sidebar): same slot as the file/agents panels,
// so opening it closes the file preview; App closes the agents panel.
import type { TaskId } from "../../../../shared/ipc.ts";
import { createStore, useStoreValue } from "../../store/create-store.ts";
import { closeFilePreview } from "../file-preview/preview-store.ts";

interface WorkflowsPanelState {
  taskId: TaskId;
  /** Selected run id; null = follow the newest run. */
  selected: string | null;
}

const store = createStore<WorkflowsPanelState | null>(null);
let returnFocus: HTMLElement | null = null;

function rememberFocus(): void {
  if (store.get() !== null) return;
  const active = document.activeElement;
  returnFocus = active instanceof HTMLElement && active !== document.body ? active : null;
}

function openWorkflowsPanel(taskId: TaskId, runId?: string): void {
  const current = store.get();
  closeFilePreview();
  rememberFocus();
  const selected = runId ?? (current?.taskId === taskId ? current.selected : null);
  if (current?.taskId === taskId && current.selected === selected) return;
  store.set({ taskId, selected });
}

export function toggleWorkflowsPanel(taskId: TaskId): void {
  if (store.get()?.taskId === taskId) closeWorkflowsPanel();
  else openWorkflowsPanel(taskId);
}

export function selectWorkflowRun(runId: string): void {
  const current = store.get();
  if (current === null || current.selected === runId) return;
  store.set({ ...current, selected: runId });
}

export function closeWorkflowsPanel(restoreFocus = true): void {
  if (store.get() === null) return;
  store.set(null);
  const target = returnFocus;
  returnFocus = null;
  if (restoreFocus && target?.isConnected) target.focus();
}

export function useWorkflowsPanel(): WorkflowsPanelState | null {
  return useStoreValue(store, (state) => state);
}
