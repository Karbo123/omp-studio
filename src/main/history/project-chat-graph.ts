// 项目级 Chat Graph：把一个文件夹下所有未归档会话拼成一张跨会话的分叉图。
// 每个节点是一条用户消息轮次（用户提问 + 它后面的工具调用和 AI 回答，直到下一条用户消息之前）；压缩点 / 分支摘要是树里的分隔节点，
// 不单独画，它们所属的轮次仍然是最靠近的那条用户消息。跨会话连边只读会话头的 `parentSession`（omp 整会话分叉写父会话 id，
// 从某条消息回溯出的新文件写父会话文件路径），不解析 omp 的 RPC，也不写 ~/.omp。
// 单个会话文件坏掉时跳过（计入 skippedSessions），其余会话照常返回；会话图只是只读视图，失败不该让侧栏入口整个不可用。
import path from "node:path";
import type {
  ProjectChatGraphEdge,
  ProjectChatGraphNode,
  ProjectChatGraphSession,
  ProjectChatGraphView,
  SessionTreeNode,
  TaskId,
} from "../../shared/ipc.ts";
import { pathKey } from "../tasks/task-registry.ts";
import { buildTreeFromEntries, type LeafOverride, type SessionEntry } from "../tsp/session-tree-file.ts";
import type { IndexedSession } from "./session-index.ts";
import type { SessionLink } from "./session-summaries.ts";

/** 读会话文件的函数（主进程传缓存读取器；单测可以直接给内存里的条目）。 */
export type ReadSessionEntries = (file: string) => Promise<readonly SessionEntry[]>;

export interface ProjectChatGraphDeps {
  /** 会话索引（`SessionIndex.scan().sessions`），通常是整个 agent 目录的。 */
  sessions: readonly IndexedSession[];
  /** 任务池的会话链接（任务行、已归档、回溯时离开的文件）。 */
  links: readonly SessionLink[];
  readEntries: ReadSessionEntries;
  /** 各会话文件在内存里移动过的叶子位置（任务池给）：页内 `/tree` 回溯后文件还没写新条目时，活跃路径按它算。 */
  leafOverrides?: ReadonlyMap<string, LeafOverride> | undefined;
}

interface BuiltSession {
  session: IndexedSession;
  parent: BuiltSession | null;
  taskId: TaskId | null;
  startedAt: number | null;
  tree: SessionTreeNode[];
  users: SessionTreeNode[];
  /** 用户消息条目的原始内容（时间戳、完整文字）；只留用户节点，不占整份会话的内存。 */
  rawById: Map<string, Record<string, unknown>>;
  /** 条目 id → 子条目 id；判断一轮有没有助手回复。 */
  childrenByParent: Map<string, string[]>;
  /** 树里能画成图节点的条目（user / 合并后的 AI Output），先序；跨会话去重和找父节点都靠它。 */
  displayedById: Map<string, SessionTreeNode>;
  /** 树节点 entryId → 最近的可画祖先 entryId（跳过压缩点 / 分支摘要）。 */
  parentById: Map<string, string | null>;
}

const sessionStartPattern = /(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/;
const readConcurrency = 8;

/** 会话文件的创建时间在文件名里：`2026-12-09T09-49-08-343Z_<id>.jsonl`；认不出为 null。 */
function sessionStartedAt(file: string): number | null {
  const match = sessionStartPattern.exec(path.basename(file));
  if (match === null) return null;
  const time = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`);
  return Number.isNaN(time) ? null : time;
}

function timestampOf(raw: Record<string, unknown> | undefined): number | null {
  const value = raw?.["timestamp"];
  if (typeof value !== "string") return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

/** 这一轮用户消息到下一条用户消息之间有没有助手回复；分叉里任一分支有回复就算有。 */
function hasAssistantReply(
  startId: string,
  childrenByParent: ReadonlyMap<string, readonly string[]>,
  rawById: ReadonlyMap<string, Record<string, unknown>>,
): boolean {
  const stack = [...(childrenByParent.get(startId) ?? [])];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const id = stack.pop();
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    const raw = rawById.get(id);
    const message = raw?.["message"];
    const role =
      typeof message === "object" && message !== null ? (message as Record<string, unknown>)["role"] : undefined;
    if (role === "user") continue;
    if (role === "assistant") return true;
    stack.push(...(childrenByParent.get(id) ?? []));
  }
  return false;
}

const nodeKey = (sessionId: string, entryId: string): string => `${sessionId}:${entryId}`;

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = Array.from({ length: items.length }) as R[];
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++;
      const item = items[index];
      if (item === undefined) return;
      results[index] = await fn(item);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * 会话索引 + 条目读取 → 项目会话图。`projectCwd` 必须和会话头里的 cwd 完全一致（大小写、分隔符按 pathKey 归一）。
 * 已归档任务、任务回溯离开的旧文件不画（和侧栏的会话列表同一口径）；没有用户消息的会话不出现在结果里。
 */
export async function buildProjectChatGraph(
  projectCwd: string,
  deps: ProjectChatGraphDeps,
): Promise<ProjectChatGraphView> {
  const wanted = pathKey(projectCwd);
  const linkByFile = new Map<string, SessionLink>();
  for (const link of deps.links) {
    if (link.sessionFile !== null) linkByFile.set(pathKey(link.sessionFile), link);
  }
  const left = new Set(deps.links.flatMap((link) => (link.leftSessionFiles ?? []).map((file) => pathKey(file))));

  let skippedSessions = 0;
  const candidates = deps.sessions.filter((session) => {
    if (pathKey(session.cwd) !== wanted) return false;
    const fileKey = pathKey(session.file);
    // 已归档任务不画；任务回溯时离开的旧文件也不画（同一个任务的过去，侧栏同样不列）。
    if (linkByFile.get(fileKey)?.archived === true) return false;
    if (left.has(fileKey) && !linkByFile.has(fileKey)) return false;
    return true;
  });

  const built = await mapLimit(candidates, readConcurrency, async (session): Promise<BuiltSession | null> => {
    try {
      const entries = await deps.readEntries(session.file);
      const tree = buildTreeFromEntries(entries, deps.leafOverrides?.get(pathKey(session.file)) ?? null);
      const users = tree.filter((node) => node.kind === "user");
      if (users.length === 0) return null;
      const rawById = new Map<string, Record<string, unknown>>();
      const childrenByParent = new Map<string, string[]>();
      for (const entry of entries) {
        if (entry.raw["type"] === "message" && typeof entry.raw["id"] === "string") rawById.set(entry.id, entry.raw);
        if (entry.parentId !== null) {
          const children = childrenByParent.get(entry.parentId);
          if (children === undefined) childrenByParent.set(entry.parentId, [entry.id]);
          else children.push(entry.id);
        }
      }
      const displayed = tree.filter((node) => node.kind === "user" || node.kind === "assistant");
      const displayedById = new Map<string, SessionTreeNode>();
      for (const node of displayed) {
        for (const entryId of node.entryIds ?? [node.entryId]) displayedById.set(entryId, node);
      }
      return {
        session,
        parent: null,
        taskId: linkByFile.get(pathKey(session.file))?.id ?? null,
        startedAt: sessionStartedAt(session.file),
        tree,
        users,
        rawById,
        childrenByParent,
        displayedById,
        parentById: new Map(tree.map((node) => [node.entryId, node.parent] as const)),
      };
    } catch {
      skippedSessions += 1;
      return null;
    }
  });

  const withNodes = built.filter((session): session is BuiltSession => session !== null);
  const byId = new Map(withNodes.map((session) => [session.session.id, session]));
  const byFile = new Map(withNodes.map((session) => [pathKey(session.session.file), session]));
  for (const session of withNodes) {
    const parent = session.session.parent;
    if (parent === null) continue;
    const found = byId.get(parent) ?? byFile.get(pathKey(parent)) ?? null;
    session.parent = found === session ? null : found;
  }

  /** 一个会话里要画的节点：entryId → 同会话父条目 / 跨会话锚点（真正画出锚点的那个祖先会话 + 条目 id）。 */
  interface PlannedNode {
    parentEntryId: string | null;
    crossSession: { sessionId: string; entryId: string } | null;
  }

  const plans = new Map<BuiltSession, Map<string, PlannedNode>>();

  /**
   * 会话要画哪些节点。`omp --fork` 整份复制父会话文件，子会话里和父会话重名的条目是复制来的共享前缀，
   * 一律不画：只画它自己新产生的消息，挂到父会话里真实的分叉点上。这样即使面对没裁剪过的旧 fork 文件，
   * 图上也不会重复画 A→K 前缀，更不会把继承来的废弃分支（C→N）当成子会话自己的分支。
   */
  const planOf = (session: BuiltSession): Map<string, PlannedNode> => {
    const cached = plans.get(session);
    if (cached !== undefined) return cached;
    const plan = new Map<string, PlannedNode>();
    // 先放进缓存：父链不该有环，但会话头互相指认的坏数据不能把这里挂死。
    plans.set(session, plan);
    const drawable = [...new Set(session.displayedById.values())];
    const parent = session.parent;
    const parentDisplay = parent?.displayedById ?? null;
    const parentPlan = parent === null ? null : planOf(parent);

    /** 最近的可画祖先：同会话里继续画它，还是挂到某个祖先会话已经画出来的节点上。 */
    const parentLinkOf = (node: SessionTreeNode): PlannedNode => {
      let current = node.parent;
      const seen = new Set<string>();
      while (current !== null && !seen.has(current)) {
        seen.add(current);
        const listed = session.displayedById.get(current);
        if (listed === undefined) {
          current = session.parentById.get(current) ?? null;
          continue;
        }
        // 合并 AI 节点的 entryId 是这一轮最后一条助手消息；中间条目的 parent 也要落到同一个图节点上。
        const canonical = listed.entryId;
        if (parentDisplay === null || !parentDisplay.has(current)) {
          return { parentEntryId: canonical, crossSession: null };
        }
        // 父会话也画了它才算锚点；父会话自己把它当共享前缀去掉了，就到更上面的会话里找真正画它的那个
        // （三级及以上分叉 S1 → S2 → S3：S3 从 S2 去重掉的 S1 节点分叉）。
        const owner = parent === null ? null : findAncestorOwner(parent, canonical);
        if (owner !== null) {
          return {
            parentEntryId: null,
            crossSession: { sessionId: owner.session.id, entryId: owner.entryId },
          };
        }
        current = listed.parent;
      }
      return { parentEntryId: null, crossSession: null };
    };

    /** 两份文件没有任何共同条目（手造夹具 / 重放的会话）时，按时间挑父会话最后一个已画的用户消息当锚点。 */
    const timeAnchor = (): string | null => {
      if (parent === null || parentPlan === null) return null;
      const cutoff = session.startedAt;
      let best: string | null = null;
      for (const node of parent.users) {
        if (!parentPlan.has(node.entryId)) continue;
        const time = timestampOf(parent.rawById.get(node.entryId));
        if (cutoff !== null && time !== null && time > cutoff) continue;
        best = node.entryId;
      }
      if (best !== null) return best;
      for (let index = parent.users.length - 1; index >= 0; index -= 1) {
        const node = parent.users[index];
        if (node !== undefined && parentPlan.has(node.entryId)) return node.entryId;
      }
      return null;
    };

    if (parent === null || parentDisplay === null) {
      for (const node of drawable) plan.set(node.entryId, parentLinkOf(node));
      return plan;
    }

    // 复制来的共享前缀（父会话里同名的条目）不画；剩下的才是子会话自己新产生的消息。
    const own = drawable.filter((node) => !parentDisplay.has(node.entryId));
    if (own.length === 0) {
      // 刚 fork 出来还没发新消息：只画当前分支最后一条当锚点，不复制整段前缀。
      const leaf = drawable.findLast((node) => node.onCurrentBranch) ?? drawable.at(-1);
      if (leaf !== undefined) {
        // 这条消息本身在某个祖先会话里画着，就直接挂到它自己；否则按时间挑父会话的落点。
        const owner = findAncestorOwner(parent, leaf.entryId);
        if (owner !== null) {
          plan.set(leaf.entryId, {
            parentEntryId: null,
            crossSession: { sessionId: owner.session.id, entryId: owner.entryId },
          });
        } else {
          const anchor = timeAnchor();
          if (anchor !== null) {
            plan.set(leaf.entryId, {
              parentEntryId: null,
              crossSession: { sessionId: parent.session.id, entryId: anchor },
            });
          }
        }
      }
      return plan;
    }
    for (const node of own) plan.set(node.entryId, parentLinkOf(node));
    if (![...plan.values()].some((link) => link.crossSession !== null)) {
      // 和父会话没有共同条目：首条用户消息按时间挂到父会话的分叉点上，其余保持同会话父子链。
      const anchor = timeAnchor();
      const first = own.find((node) => node.kind === "user") ?? own[0];
      if (anchor !== null && first !== undefined) {
        plan.set(first.entryId, {
          parentEntryId: null,
          crossSession: { sessionId: parent.session.id, entryId: anchor },
        });
      }
    }
    return plan;
  };

  /**
   * `entryId` 实际画在哪个祖先会话里：直接父会话可能把它当共享前缀去重掉了（三级分叉 S1 → S2 → S3），
   * 再往上的会话才是它真正的宿主。整条祖先链都没画它时返回 null。
   */
  function findAncestorOwner(
    start: BuiltSession,
    entryId: string,
  ): { session: BuiltSession["session"]; entryId: string } | null {
    const seen = new Set<BuiltSession>();
    let ancestor: BuiltSession | null = start;
    while (ancestor !== null && !seen.has(ancestor)) {
      seen.add(ancestor);
      // 合并 AI Output 的中间条目在展示层归到最后一条助手消息；祖先计划里也只有那个 id。
      const canonical = ancestor.displayedById.get(entryId)?.entryId ?? entryId;
      if (planOf(ancestor).has(canonical)) return { session: ancestor.session, entryId: canonical };
      ancestor = ancestor.parent;
    }
    return null;
  }

  const sessions: ProjectChatGraphSession[] = [];
  const nodes: ProjectChatGraphNode[] = [];
  const edges: ProjectChatGraphEdge[] = [];
  const edgeKeys = new Set<string>();

  const addEdge = (source: string, target: string, crossSession: boolean): void => {
    const key = `${source}>${target}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ source, target, crossSession });
  };

  for (const entry of withNodes) {
    sessions.push({
      id: entry.session.id,
      taskId: entry.taskId,
      // 标题槽可能为空（老会话 / 还没自动起标题）；侧栏这时用首条用户消息，图里也用同一口径，别露出 id 哈希。
      title: entry.session.title ?? entry.session.firstPrompt,
      file: entry.session.file,
      cwd: entry.session.cwd,
      modifiedAt: entry.session.modifiedAt,
      startedAt: entry.startedAt,
      parentId: entry.parent?.session.id ?? null,
      ...(deps.leafOverrides?.get(pathKey(entry.session.file))?.leafId === null ? { rewoundToRoot: true } : {}),
      lastTurn: entry.session.lastTurn,
    });
    for (const [entryId, link] of planOf(entry)) {
      const message = entry.displayedById.get(entryId);
      if (message === undefined || (message.kind !== "user" && message.kind !== "assistant")) continue;
      const key = nodeKey(entry.session.id, entryId);
      // 压缩点 / 摘要不是图节点；边接到最近的可画祖先，避免布局引用不存在的 nodeKey。
      if (link.parentEntryId !== null) {
        addEdge(nodeKey(entry.session.id, link.parentEntryId), key, false);
      } else if (link.crossSession !== null) {
        addEdge(nodeKey(link.crossSession.sessionId, link.crossSession.entryId), key, true);
      }
      nodes.push({
        nodeKey: key,
        sessionId: entry.session.id,
        taskId: entry.taskId,
        entryId,
        kind: message.kind,
        timestamp: timestampOf(entry.rawById.get(entryId)),
        text: message.text,
        ...(message.fullText === undefined ? {} : { fullText: message.fullText }),
        ...(message.firstEntryId === undefined ? {} : { firstEntryId: message.firstEntryId }),
        ...(message.lastEntryId === undefined ? {} : { lastEntryId: message.lastEntryId }),
        label: message.label ?? null,
        parentEntryId: link.parentEntryId,
        crossSessionFrom: link.crossSession?.entryId ?? null,
        onCurrentBranch: message.onCurrentBranch,
        current: message.current,
        hasReply: message.kind === "assistant" || hasAssistantReply(entryId, entry.childrenByParent, entry.rawById),
        lastTurn: entry.session.lastTurn,
      });
    }
  }

  return { cwd: projectCwd, sessions, nodes, edges, skippedSessions };
}
