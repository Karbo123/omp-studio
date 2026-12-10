// Chat Graph 的轮次卡片：头部元信息、用户消息正文、分叉 / 回溯 / 标签 / 复制操作。
// 卡片只在曲线被选中且鼠标靠近刻度、或刻度被点击锁定时出现；锁定后鼠标可以自由移进卡片操作。
import { useRef, useState } from "react";
import type { TaskId } from "../../../../shared/ipc.ts";
import type { ProjectChatGraphLayoutNode } from "../../../../shared/project-chat-graph-layout.ts";
import { useTaskIdle, useTaskRunning } from "../../store/tasks-store.ts";
import { Branch, Close, CopyIcon, Dots, Tag } from "../../icons.tsx";
import { useT } from "../../i18n/use-t.ts";
import { Badge, Button, IconButton, TextField } from "../../ui/controls.tsx";
import { Menu, type MenuAnchor, type MenuEntry } from "../../ui/Menu.tsx";
import { SplitAction } from "../../ui/SplitAction.tsx";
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
  onFork(node: ProjectChatGraphLayoutNode, include: boolean): void;
  onOpen(node: ProjectChatGraphLayoutNode): void;
  onBranch(node: ProjectChatGraphLayoutNode, include: boolean, summarize: boolean): void;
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
  const forkBusy = busy || running;
  const rewindBusy = busy;
  const openBusy = busy;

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
  const branchDisabled =
    node.taskId === null
      ? t("tree.chatGraphHistoryOnly")
      : !idle
        ? t("tree.chatGraphBusy")
        : busy
          ? t("tree.chatGraphBusy")
          : undefined;
  const menuItems: MenuEntry[] = [
    {
      id: "branch",
      label: t("tree.rewindInclude"),
      note: t("tree.rewindIncludeTip"),
      icon: <Branch size={14} />,
      disabledReason: branchDisabled,
      onSelect: () => onBranch(node, true, false),
    },
    {
      id: "branch-exclude",
      label: t("tree.rewindExclude"),
      note: t("tree.rewindExcludeTip"),
      disabledReason: branchDisabled,
      onSelect: () => onBranch(node, false, false),
    },
    {
      id: "branch-summary",
      label: t("tree.chatGraphBranchSummary"),
      disabledReason: branchDisabled,
      onSelect: () => onBranch(node, true, true),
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
      label: t("tree.chatGraphCopyText"),
      icon: <CopyIcon size={14} />,
      onSelect: () => copyText(t, node.fullText ?? node.text),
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
      data-node-kind={node.kind}
      onPointerDown={(event) => event.stopPropagation()}
      onPointerEnter={() => onHover(true)}
      onPointerLeave={() => onHover(false)}
    >
      <div className="chat-graph-card-head">
        <div className="chat-graph-card-title">
          <span className="chat-graph-card-session">{sessionTitle}</span>
          <span className="chat-graph-card-turn">
            #{node.turn} · {node.kind === "assistant" ? t("tree.assistantOutput") : t("tree.userInput")}
          </span>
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
          {(node.fullText ?? node.text).trim() === "" ? t("tree.imageOnly") : (node.fullText ?? node.text)}
        </div>
      )}
      <div className="chat-graph-card-actions">
        <SplitAction
          label={t("tree.rewindInclude")}
          tip={t("tree.rewindIncludeTip")}
          excludeLabel={t("tree.rewindExclude")}
          excludeTip={t("tree.rewindExcludeTip")}
          menuLabel={t("tree.rewindMenuLabel")}
          testId="chat-graph-rewind"
          disabled={rewindBusy || node.taskId === null}
          onSelect={(include) => onBranch(node, include, false)}
        />
        <SplitAction
          variant="primary"
          label={t("tree.forkInclude")}
          tip={t("tree.forkIncludeTip")}
          excludeLabel={t("tree.forkExclude")}
          excludeTip={t("tree.forkExcludeTip")}
          menuLabel={t("tree.forkMenuLabel")}
          testId="chat-graph-fork-after"
          disabled={forkBusy || (node.kind === "user" && !node.hasReply)}
          onSelect={(include) => onFork(node, include)}
        />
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
