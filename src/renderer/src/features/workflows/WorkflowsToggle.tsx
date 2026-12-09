// Top-bar button to the left of the subagents toggle, as requested.
import type { TaskId } from "../../../../shared/ipc.ts";
import { useT } from "../../i18n/use-t.ts";
import { WorkflowIcon } from "../../icons.tsx";
import { IconButton } from "../../ui/controls.tsx";
import { toggleWorkflowsPanel, useWorkflowsPanel } from "./workflows-store.ts";

export function WorkflowsToggle({ taskId }: { taskId: TaskId }) {
  const t = useT();
  const open = useWorkflowsPanel()?.taskId === taskId;
  return (
    <IconButton
      label={t("workflows.panelLabel")}
      pressed={open}
      expanded={open}
      testId="topbar-workflows"
      onClick={() => toggleWorkflowsPanel(taskId)}
    >
      <WorkflowIcon size={16} />
    </IconButton>
  );
}
