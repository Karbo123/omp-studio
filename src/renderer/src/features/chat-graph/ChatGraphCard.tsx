// Chat Graph 的轮次卡片：头部元信息、用户消息正文、分叉 / 回溯 / 标签 / 复制操作。
// 卡片只在曲线被选中且鼠标靠近刻度、或刻度被点击锁定时出现；锁定后鼠标可以自由移进卡片操作。
import { useRef, useState } from "react";
import type { ForkMode, TaskId } from "../../../../shared/ipc.ts";
import type { ProjectChatGraphLayoutNode } from "../../../../shared/project-chat-graph-layout.ts";
import { useTaskIdle, useTaskRunning } from "../../store/tasks-store.ts";
import { Branch, Close, CopyIcon, Dots, Tag } from "../../icons.tsx";
import { useT } from "../../i18n/use-t.ts";
import { Badge, Button, IconButton, TextField } from "../../ui/controls.tsx";
import { Menu, type MenuAnchor, type MenuEntry } from "../../ui/Menu.tsx";
import { copyText } from "../session-info/session-info-actions.ts";

function stamp(value: number | null): string {
  if (value === null) return "";
  const date = new Date(value);
  return `${date.toLocaleDateString()} ${date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

export function ChatGraphCard({
  node,
  sessionTitle,
  selected,
  busy,
  collapsed,
  onClose,
  onHover,
  onFork,
  onOpen,
  onBranch,
  onLabel,
  onToggleCollapse,
}: {
  node: ProjectChatGraphLayoutNode;
  sessionTitle: string;
  selected: boolean;
  busy: boolean;
  collapsed: boolean;
  onClose(): void;
  onHover(hovered: boolean): void;
  onFork(node: ProjectChatGraphLayoutNode, mode: ForkMode): void;
  onOpen(node: ProjectChatGraphLayoutNode): void;
  onBranch(node: ProjectChatGraphLayoutNode, summarize: boolean): void;
  onLabel(node: ProjectChatGraphLayoutNode, label: string | null): Promise<void>;
  onToggleCollapse(nodeKey: string): void;
}) {
  const t = useT();
  const taskKey = node.taskId ?? ("__chat_graph_none__" as TaskId);
  const idle = useTaskIdle(taskKey);
  const running = useTaskRunning(taskKey);
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(node.label ?? "");
  const [saving, setSaving] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const labelBusy = node.taskId === null || !idle || busy || saving;
  const forkAfterBusy = busy || running || !node.hasReply;
  const forkBeforeBusy = busy || running;
  const openBusy = busy;
  const disabledReason = (reason: string | undefined): string | undefined =>
    reason === undefined ? undefined : reason;

  const startLabel = () => {
    if (labelBusy) return;
    setValue(node.label ?? "");
    setEditing(true);
  };
  const saveLabel = () => {
    if (labelBusy) return;
    setSaving(true);
    onLabel(node, value.trim() === "" ? null : value.trim())
      .then(
        () => setEditing(false),
        () => undefined,
      )
      .finally(() => setSaving(false));
  };
  const openMenu = () => {
    const rect = moreRef.current?.getBoundingClientRect();
    if (rect === undefined) return;
    setMenu({ x: rect.right, y: rect.bottom, returnFocus: moreRef.current });
  };
  const menuItems: MenuEntry[] = [
    {
      id: "branch",
      label: t("tree.chatGraphBranch"),
      icon: <Branch size={14} />,
      disabledReason: disabledReason(
        node.taskId === null
          ? t("tree.chatGraphHistoryOnly")
          : !idle
            ? t("tree.chatGraphBusy")
            : busy
              ? t("tree.chatGraphBusy")
              : undefined,
      ),
      onSelect: () => onBranch(node, false),
    },
    {
      id: "branch-summary",
      label: t("tree.chatGraphBranchSummary"),
      disabledReason: disabledReason(
        node.taskId === null
          ? t("tree.chatGraphHistoryOnly")
          : !idle
            ? t("tree.chatGraphBusy")
            : busy
              ? t("tree.chatGraphBusy")
              : undefined,
      ),
      onSelect: () => onBranch(node, true),
    },
    ...(node.branches > 1
      ? [
          {
            id: "collapse",
            label: collapsed ? t("tree.chatGraphExpandChildren") : t("tree.chatGraphCollapseChildren"),
            onSelect: () => onToggleCollapse(node.nodeKey),
          },
        ]
      : []),
    { kind: "separator" as const, id: "sep" },
    {
      id: "copy-text",
      label: t("tree.chatGraphCopyPrompt"),
      icon: <CopyIcon size={14} />,
      onSelect: () => copyText(t, node.text),
    },
    {
      id: "copy-id",
      label: t("tree.copyEntry"),
      icon: <CopyIcon size={14} />,
      onSelect: () => copyText(t, node.entryId),
    },
  ];

  return (
    <div
      className="chat-graph-card"
      data-testid="chat-graph-card"
      data-node-key={node.nodeKey}
      onPointerDown={(event) => event.stopPropagation()}
      onPointerEnter={() => onHover(true)}
      onPointerLeave={() => onHover(false)}
    >
      <div className="chat-graph-card-head">
        <div className="chat-graph-card-title">
          <span className="chat-graph-card-session">{sessionTitle}</span>
          <span className="chat-graph-card-turn">#{node.turn}</span>
          {node.timestamp !== null && <span className="chat-graph-card-time">{stamp(node.timestamp)}</span>}
        </div>
        <div className="chat-graph-card-meta">
          {node.label !== null && <Badge tone="accent">{node.label}</Badge>}
          {node.status !== null && (
            <span className="chat-graph-card-status" data-status={node.status} title={node.status} />
          )}
          {selected && (
            <IconButton size="sm" label={t("common.close")} testId="chat-graph-card-close" onClick={onClose}>
              <Close size={14} />
            </IconButton>
          )}
        </div>
      </div>
      {editing ? (
        <div className="chat-graph-card-label-edit">
          <TextField
            size="sm"
            width="100%"
            value={value}
            autoFocus
            placeholder={t("tree.labelPlaceholder")}
            aria-label={t("tree.labelInputLabel")}
            onChange={setValue}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                saveLabel();
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setEditing(false);
              }
            }}
          />
          <Button size="sm" variant="primary" loading={saving} onClick={saveLabel}>
            {t("tree.labelSave")}
          </Button>
          <Button size="sm" variant="quiet" onClick={() => setEditing(false)}>
            {t("common.cancel")}
          </Button>
        </div>
      ) : (
        <div className="chat-graph-card-body" data-testid="chat-graph-card-text">
          {node.text.trim() === "" ? t("tree.imageOnly") : node.text}
        </div>
      )}
      <div className="chat-graph-card-actions">
        <Button
          size="sm"
          variant="primary"
          testId="chat-graph-fork-after"
          disabled={forkAfterBusy}
          title={forkAfterBusy ? t("tree.chatGraphForkBusy") : t("tree.chatGraphForkAfterHint")}
          onClick={() => onFork(node, "after-answer")}
        >
          {t("tree.chatGraphForkAfter")}
        </Button>
        <Button
          size="sm"
          testId="chat-graph-fork-before"
          disabled={forkBeforeBusy}
          title={forkBeforeBusy ? t("tree.chatGraphBusy") : t("tree.chatGraphForkBeforeHint")}
          onClick={() => onFork(node, "before-user")}
        >
          {t("tree.chatGraphForkBefore")}
        </Button>
        <Button size="sm" variant="quiet" testId="chat-graph-open" disabled={openBusy} onClick={() => onOpen(node)}>
          {t("tree.chatGraphOpen")}
        </Button>
        <span className="chat-graph-card-grow" />
        <IconButton
          size="sm"
          label={node.label === null ? t("tree.addLabel") : t("tree.editLabel")}
          testId="chat-graph-label"
          disabled={labelBusy}
          tip={labelBusy ? t("tree.chatGraphHistoryOnly") : undefined}
          onClick={startLabel}
        >
          <Tag size={14} />
        </IconButton>
        <IconButton ref={moreRef} size="sm" label={t("tree.chatGraphMore")} testId="chat-graph-more" onClick={openMenu}>
          <Dots size={14} />
        </IconButton>
      </div>
      {menu !== null && (
        <Menu
          anchor={menu}
          label={t("tree.chatGraphMenuLabel")}
          testId="chat-graph-card-menu"
          items={menuItems}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}
