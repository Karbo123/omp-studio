// 会话树面板：列出这个任务会话里的用户消息、压缩点（context 压缩过的分隔）和分支摘要（回溯时 omp 给被放弃的分支写的），
// 分叉处缩进，当前分支上的高亮；节点上显示 omp `/tree` 里打的标签；顶部搜索框按消息文字 / 标签过滤。
// 选中一条用户消息就回到它之前（omp 的 /tree），回溯前提示"下面 N 轮会离开当前对话"；每行还有"从这里分叉"（omp --fork）和"添加标签"
// （omp /tree 里的 Shift+L，主进程驱动，docs/architecture/session-tree.md）。
// 视图有两种：列表（默认，键盘 / 读屏走它）和分支图（每个用户消息一个节点，git 提交图的读法，右键出菜单）。
// 键盘：↑↓ / Home / End 移动，Enter 选中，Shift+Enter 分叉，Shift+L 打标签，Esc 清搜索 / 关闭；焦点在列表上，关闭后还给打开前的元素。
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import type { SessionTreeNode, TaskId } from "../../../../shared/ipc.ts";
import { layoutSessionBranch } from "../../../../shared/session-branch-layout.ts";
import { discardedTurns, filterTreeNodes, nodeMatches } from "../../../../shared/session-tree-view.ts";
import { useTaskIdle } from "../../store/tasks-store.ts";
import { Branch, Search, Tag } from "../../icons.tsx";
import { useT } from "../../i18n/use-t.ts";
import { Badge, Checkbox, IconButton, Segmented, TextField } from "../../ui/controls.tsx";
import { Dialog } from "../../ui/Dialog.tsx";
import { reportError } from "../../ui/errors.ts";
import { Menu, type MenuAnchor, type MenuEntry } from "../../ui/Menu.tsx";
import { branchToNode, forkFromMessage } from "./fork-actions.ts";
import { closeSessionTree, takeSessionTreeFocus, useSessionTreeOpen } from "./session-tree-store.ts";
import { SessionBranchGraph } from "./session-branch-graph/SessionBranchGraph.tsx";
import { focusIndexFromEnd } from "./tree-focus.ts";
import { copyText } from "../session-info/session-info-actions.ts";
import "./session-tree.css";

interface LabelEdit {
  entryId: string;
  value: string;
  saving: boolean;
}

/** 列表或分支图。分支图只画用户消息（压缩点、分支摘要在列表里看）。 */
type TreeView = "list" | "graph";

function TreeDialog({ taskId, open, onExited }: { taskId: TaskId; open: boolean; onExited(): void }) {
  const t = useT();
  const listId = useId();
  const [nodes, setNodes] = useState<SessionTreeNode[] | null>(null);
  const [view, setView] = useState<TreeView>("list");
  const [active, setActive] = useState(0);
  const [query, setQuery] = useState("");
  const [labelEdit, setLabelEdit] = useState<LabelEdit | null>(null);
  const [forking, setForking] = useState(false);
  const [summarize, setSummarize] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  // 分支图里选中的节点；方向键 / 点击时更新，没选过时对准当前节点。
  const [graphPick, setGraphPick] = useState<string | null>(null);
  // 鼠标悬停的节点：只喂提示行（"N 轮会离开当前对话"），不进图的节点数据——悬停重建节点会让紧接着的点击
  // 落在 mousedown / mouseup 之间被换掉的元素上，click 就不发给节点了（e2e 里抓到过）。
  const [hoverId, setHoverId] = useState<string | null>(null);
  // 菜单的锚点在打开时定格：每次渲染新建锚点对象会让 Menu 以为换了位置而重新打开它（菜单项上的悬停会重渲染面板）。
  const [menu, setMenu] = useState<{ entryId: string; anchor: MenuAnchor } | null>(null);
  const idle = useTaskIdle(taskId);
  const activeRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const graphRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    window.studio.getSessionTree(taskId).then(
      ({ nodes: loaded }) => {
        if (cancelled) return;
        setNodes(loaded);
        const focus = takeSessionTreeFocus();
        const focused = focus === null ? null : focusIndexFromEnd(loaded, focus);
        const current = loaded.findIndex((node) => node.current);
        setActive(focused ?? (current >= 0 ? current : Math.max(0, loaded.length - 1)));
      },
      (error: unknown) => {
        if (cancelled) return;
        setNodes([]);
        reportError(t, error, (message) => t("tree.loadFailed", { message }));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [taskId, t]);

  const visible = useMemo(() => filterTreeNodes(nodes ?? [], query), [nodes, query]);
  const count = visible.length;
  const activeNode = visible[active];
  const layout = useMemo(() => layoutSessionBranch(nodes ?? [], collapsed), [nodes, collapsed]);
  // 搜索：列表直接过滤行，分支图里不匹配的淡化（分支形状还能看）。
  const matched = useMemo(() => {
    if (nodes === null || query.trim() === "") return null;
    return new Set(
      nodes.filter((node) => node.kind === "user" && nodeMatches(node, query)).map((node) => node.entryId),
    );
  }, [nodes, query]);
  const graphNode =
    layout.nodes.find((node) => node.entryId === graphPick) ??
    layout.nodes.find((node) => node.current) ??
    layout.nodes.at(-1);
  // 提示行和 Enter / Shift+L 对着"鼠标悬停的那条，否则方向键选中的那条"。
  const targetId = view === "graph" ? (hoverId ?? graphNode?.entryId ?? null) : (activeNode?.entryId ?? null);
  const target = useMemo(
    () => (nodes === null || targetId === null ? undefined : nodes.find((node) => node.entryId === targetId)),
    [nodes, targetId],
  );
  // 回溯会让当前对话里几轮离开（只对用户消息有意义）；0 轮时不提示。
  const discard = useMemo(
    () => (target?.kind === "user" && nodes !== null ? discardedTurns(nodes, target.entryId) : 0),
    [nodes, target],
  );

  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: "nearest" });
  }, [active, visible]);

  // 切视图后焦点跟着走：分支图里方向键 / Enter 同样要生效（按键都冒泡到 .tree-body 的 onKeyDown）。
  useEffect(() => {
    if (view === "graph") graphRef.current?.focus();
    else listRef.current?.focus();
  }, [view]);

  const busy = forking || summarizing;

  const pick = (node: SessionTreeNode) => {
    if (busy || node.kind !== "user") return;
    if (summarize) {
      // omp 要调一次模型给被放弃的分支写摘要，等它写完再关面板（期间标题提示，行都不可点）。
      setSummarizing(true);
      branchToNode(taskId, node.entryId, true).then(closeSessionTree, (error: unknown) => {
        setSummarizing(false);
        reportError(t, error, (message) => t("tree.branchFailed", { message }));
      });
      return;
    }
    closeSessionTree();
    branchToNode(taskId, node.entryId).catch((error: unknown) =>
      reportError(t, error, (message) => t("tree.branchFailed", { message })),
    );
  };

  const fork = (node: SessionTreeNode) => {
    if (busy || !idle || node.kind !== "user") return;
    setForking(true);
    forkFromMessage(taskId, node.entryId).then(closeSessionTree, (error: unknown) => {
      setForking(false);
      reportError(t, error, (message) => t("tree.forkFailed", { message }));
    });
  };

  /** 打标签在列表里就地编辑：从分支图过来时先切回列表、把那一条选中（搜索没命中它就先清掉搜索）。 */
  const startLabel = (node: SessionTreeNode) => {
    if (busy || !idle) return;
    if (view === "graph") {
      setView("list");
      const row = filterTreeNodes(nodes ?? [], query).findIndex((candidate) => candidate.entryId === node.entryId);
      if (row >= 0) setActive(row);
      else {
        setQuery("");
        setActive(filterTreeNodes(nodes ?? [], "").findIndex((candidate) => candidate.entryId === node.entryId));
      }
    }
    setLabelEdit({ entryId: node.entryId, value: node.label ?? "", saving: false });
  };

  const stopLabel = () => {
    setLabelEdit(null);
    listRef.current?.focus();
  };

  const saveLabel = () => {
    if (labelEdit === null || labelEdit.saving) return;
    const { entryId, value } = labelEdit;
    const label = value.trim();
    setLabelEdit({ ...labelEdit, saving: true });
    window.studio
      .labelTreeEntry(taskId, entryId, label === "" ? null : label)
      .then(() => window.studio.getSessionTree(taskId))
      .then(
        ({ nodes: loaded }) => {
          setNodes(loaded);
          stopLabel();
        },
        (error: unknown) => {
          setLabelEdit((current) => (current === null ? null : { ...current, saving: false }));
          reportError(t, error, (message) => t("tree.labelFailed", { message }));
        },
      );
  };

  // useCallback：分支图的节点数据带着它，函数换了身份整张图会重建（悬停、搜索都会重渲染面板）。
  const toggleCollapse = useCallback((entryId: string) => {
    // 收起后悬停的那条可能已经不画了：提示行回到方向键选中的那条。
    setHoverId(null);
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(entryId)) next.delete(entryId);
      else next.add(entryId);
      return next;
    });
  }, []);

  /** 分支图里移动选中：按图里画出来的顺序（收起的分支跳过），到头就停在边上。 */
  const stepGraph = (step: number) => {
    if (layout.nodes.length === 0) return;
    const from = layout.nodes.findIndex((node) => node.entryId === graphNode?.entryId);
    const index = Math.min(layout.nodes.length - 1, Math.max(0, (from < 0 ? 0 : from) + step));
    const next = layout.nodes[index];
    if (next !== undefined) setGraphPick(next.entryId);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const element = event.target;
    // 标签输入框自己处理按键（Enter 保存、Esc 取消）。
    if (labelEdit !== null && element instanceof HTMLInputElement && element.dataset["role"] === "label") return;
    const inSearch = element instanceof HTMLInputElement;
    const graph = view === "graph";
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        if (graph) stepGraph(1);
        else setActive((index) => Math.min(count - 1, index + 1));
        return;
      case "ArrowUp":
        event.preventDefault();
        if (graph) stepGraph(-1);
        else setActive((index) => Math.max(0, index - 1));
        return;
      case "Home":
        if (inSearch) return;
        event.preventDefault();
        if (graph) setGraphPick(layout.nodes[0]?.entryId ?? null);
        else setActive(0);
        return;
      case "End":
        if (inSearch) return;
        event.preventDefault();
        if (graph) setGraphPick(layout.nodes.at(-1)?.entryId ?? null);
        else setActive(Math.max(0, count - 1));
        return;
      case "Enter": {
        if (event.nativeEvent.isComposing) return;
        event.preventDefault();
        if (target) (event.shiftKey ? fork : pick)(target);
        return;
      }
      case "L":
        if (inSearch || !event.shiftKey || !target) return;
        event.preventDefault();
        startLabel(target);
        return;
      case "Escape":
        // 搜索框里有字时 Esc 先清字，不关面板。
        if (!inSearch || query === "") return;
        event.preventDefault();
        event.stopPropagation();
        setQuery("");
        setActive(0);
        return;
    }
  };

  /** 节点上右键弹出的菜单：分叉、标签、回溯、复制条目 id；分叉点还能收起 / 展开。 */
  const menuItems = (node: SessionTreeNode): MenuEntry[] => {
    const user = node.kind === "user";
    const branches = layout.nodes.find((item) => item.entryId === node.entryId)?.branches ?? 0;
    const items: MenuEntry[] = [
      {
        id: "fork",
        label: t("tree.fork"),
        icon: <Branch size={14} />,
        disabledReason: user ? (idle ? undefined : t("tree.forkBusy")) : t("tree.forkUserOnly"),
        onSelect: () => fork(node),
      },
      {
        id: "label",
        label: node.label === undefined ? t("tree.addLabel") : t("tree.editLabel"),
        icon: <Tag size={14} />,
        disabledReason: idle ? undefined : t("tree.labelBusy"),
        onSelect: () => startLabel(node),
      },
      {
        id: "rewind",
        label: t("tree.pick"),
        disabledReason: user ? (busy ? t("tree.rewindBusy") : undefined) : t("tree.rewindUserOnly"),
        onSelect: () => pick(node),
      },
    ];
    if (user && branches > 1)
      items.push({
        id: "collapse",
        label: collapsed.has(node.entryId) ? t("tree.expandBranch") : t("tree.collapseBranch"),
        onSelect: () => toggleCollapse(node.entryId),
      });
    items.push(
      { kind: "separator", id: "sep" },
      { id: "copy", label: t("tree.copyEntry"), onSelect: () => copyText(t, node.entryId) },
    );
    return items;
  };

  const menuNode = menu === null ? undefined : nodes?.find((node) => node.entryId === menu.entryId);

  return (
    <Dialog
      open={open}
      onClose={closeSessionTree}
      size="md"
      title={forking ? t("tree.forking") : summarizing ? t("tree.summarizing") : t("tree.title")}
      testId="session-tree"
      className="tree-dialog"
      lockHeight
      onExited={onExited}
      footStart={
        nodes !== null && nodes.length > 0 ? (
          <span title={t("tree.summarizeHint")}>
            <Checkbox checked={summarize} disabled={busy} testId="session-tree-summarize" onChange={setSummarize}>
              {t("tree.summarize")}
            </Checkbox>
          </span>
        ) : undefined
      }
    >
      {nodes === null ? (
        <p className="tree-note">{t("tree.loading")}</p>
      ) : nodes.length === 0 ? (
        <p className="tree-note">{t("tree.empty")}</p>
      ) : (
        <div className="tree-body" onKeyDown={onKeyDown}>
          <div className="tree-search-row">
            <TextField
              width="auto"
              className="tree-search"
              testId="session-tree-search"
              value={query}
              placeholder={t("tree.searchPlaceholder")}
              aria-label={t("tree.searchLabel")}
              leading={<Search size={14} />}
              onChange={(next) => {
                setQuery(next);
                setActive(0);
              }}
            />
            <Segmented<TreeView>
              size="sm"
              value={view}
              label={t("tree.viewLabel")}
              testId="session-tree-view"
              options={[
                { value: "list", label: t("tree.viewList") },
                { value: "graph", label: t("tree.viewGraph") },
              ]}
              onChange={setView}
            />
          </div>
          {view === "graph" ? (
            layout.nodes.length === 0 ? (
              <p className="tree-note">{t("tree.empty")}</p>
            ) : (
              <SessionBranchGraph
                containerRef={graphRef}
                layout={layout}
                matched={matched}
                activeId={graphNode?.entryId ?? null}
                disabled={busy}
                onPick={(entryId) => {
                  setGraphPick(entryId);
                  const node = nodes.find((candidate) => candidate.entryId === entryId);
                  if (node) pick(node);
                }}
                onHover={setHoverId}
                onToggleCollapse={toggleCollapse}
                onMenu={(entryId, at) =>
                  setMenu({ entryId, anchor: { x: at.x, y: at.y, returnFocus: graphRef.current } })
                }
              />
            )
          ) : visible.length === 0 ? (
            <p className="tree-note" data-testid="session-tree-nomatch">
              {t("tree.noMatch")}
            </p>
          ) : (
            <div
              ref={listRef}
              className="tree-list ui-scroll-fade"
              role="listbox"
              tabIndex={-1}
              data-autofocus=""
              aria-label={t("tree.title")}
              aria-activedescendant={`${listId}-${active}`}
              aria-busy={busy}
            >
              {visible.map((node, index) => {
                const editing = labelEdit?.entryId === node.entryId ? labelEdit : null;
                return (
                  <div
                    key={node.entryId}
                    id={`${listId}-${index}`}
                    ref={index === active ? activeRef : undefined}
                    className="tree-row"
                    role="option"
                    aria-selected={index === active}
                    data-active={index === active}
                    data-branch={node.onCurrentBranch}
                    data-current={node.current}
                    data-kind={node.kind}
                    data-testid="session-tree-node"
                    title={node.kind === "user" && editing === null ? t("tree.pick") : undefined}
                    style={{ "--indent": node.indent } as CSSProperties}
                    onMouseMove={() => setActive(index)}
                    onClick={() => pick(node)}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      setMenu({
                        entryId: node.entryId,
                        anchor: { x: event.clientX, y: event.clientY, returnFocus: listRef.current },
                      });
                    }}
                  >
                    {node.indent > 0 && (
                      <span className="tree-guides" aria-hidden="true">
                        {Array.from({ length: node.indent }, (_, level) => (
                          <span key={level} className="tree-guide" />
                        ))}
                      </span>
                    )}
                    {node.kind === "compaction" && (
                      <span className="tree-text" data-testid="session-tree-compaction">
                        {t("tree.compaction")}
                        {node.tokensBefore !== undefined &&
                          ` · ${t("tree.compactionTokens", { tokens: node.tokensBefore.toLocaleString("en-US") })}`}
                      </span>
                    )}
                    {node.kind === "branch_summary" && (
                      <Badge testId="session-tree-summary-badge">{t("tree.branchSummary")}</Badge>
                    )}
                    {editing !== null ? (
                      <span className="tree-label-edit" onClick={(event) => event.stopPropagation()}>
                        <TextField
                          size="sm"
                          width="100%"
                          testId="session-tree-label-input"
                          data-role="label"
                          autoFocus
                          value={editing.value}
                          disabled={editing.saving}
                          placeholder={t("tree.labelPlaceholder")}
                          aria-label={t("tree.labelInputLabel")}
                          maxLength={200}
                          onChange={(value) => setLabelEdit({ ...editing, value })}
                          onKeyDown={(event) => {
                            if (event.nativeEvent.isComposing) return;
                            if (event.key === "Enter") {
                              event.preventDefault();
                              event.stopPropagation();
                              saveLabel();
                            } else if (event.key === "Escape") {
                              event.preventDefault();
                              event.stopPropagation();
                              stopLabel();
                            }
                          }}
                        />
                      </span>
                    ) : (
                      <>
                        {node.label !== undefined && (
                          <Badge tone="warning" testId="session-tree-label">
                            {node.label}
                          </Badge>
                        )}
                        {node.kind !== "compaction" && (
                          <span className="tree-text">
                            {node.text === "" && node.kind === "user" ? t("tree.imageOnly") : node.text}
                          </span>
                        )}
                      </>
                    )}
                    {node.current && <Badge tone="accent">{t("tree.current")}</Badge>}
                    {editing === null && (
                      <IconButton
                        className="tree-act"
                        label={node.label === undefined ? t("tree.addLabel") : t("tree.editLabel")}
                        tip={idle ? undefined : t("tree.labelBusy")}
                        tabIndex={-1}
                        testId="session-tree-label-edit"
                        disabled={busy || !idle}
                        onClick={(event) => {
                          event.stopPropagation();
                          startLabel(node);
                        }}
                      >
                        <Tag size={14} />
                      </IconButton>
                    )}
                    {node.kind === "user" && (
                      <IconButton
                        className="tree-act"
                        label={t("tree.fork")}
                        tabIndex={-1}
                        testId="session-tree-fork"
                        disabled={busy || !idle}
                        onClick={(event) => {
                          event.stopPropagation();
                          fork(node);
                        }}
                      >
                        <Branch size={14} />
                      </IconButton>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {/* 提示行始终占一行：悬停 / 方向键换节点时它出现、消失，外框高度不变 */}
          <p
            className="tree-hint"
            role={discard > 0 ? "status" : undefined}
            aria-hidden={discard > 0 ? undefined : true}
            data-testid={discard > 0 ? "session-tree-discard" : undefined}
            data-count={discard > 0 ? discard : undefined}
          >
            {discard > 0 ? t("tree.discard", { count: discard }) : "\u00a0"}
          </p>
        </div>
      )}
      {menu !== null && menuNode !== undefined && (
        <Menu
          anchor={menu.anchor}
          label={t("tree.menuLabel")}
          testId="session-tree-menu"
          items={menuItems(menuNode)}
          onClose={() => setMenu(null)}
        />
      )}
    </Dialog>
  );
}

export function SessionTreePanel({ taskId }: { taskId: TaskId }) {
  const open = useSessionTreeOpen(taskId);
  // Dialog 自己放退出动画：打开时挂上，动画放完（onExited）才卸载，面板里的状态随之重置。
  const [shown, setShown] = useState(open);
  if (open && !shown) setShown(true);
  return shown ? <TreeDialog taskId={taskId} open={open} onExited={() => setShown(false)} /> : null;
}
