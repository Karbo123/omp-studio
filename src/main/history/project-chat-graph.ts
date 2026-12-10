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
  userIds: Set<string>;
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
      return {
        session,
        parent: null,
        taskId: linkByFile.get(pathKey(session.file))?.id ?? null,
        startedAt: sessionStartedAt(session.file),
        tree,
        users,
        rawById,
        childrenByParent,
        userIds: new Set(users.map((node) => node.entryId)),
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

  /** 子会话第一轮连到父会话的哪个用户节点：父会话文件路径（回溯出的新文件）优先用两份文件共有的最后一条用户消息。 */
  const forkSource = (session: BuiltSession): string | null => {
    const parent = session.parent;
    if (parent === null) return null;
    const source = session.session.parent;
    if (source !== null && (source.includes("/") || source.includes("\\") || source.endsWith(".jsonl"))) {
      // 回溯出的新文件只保留到分叉点，但之后可能又长出新消息：从后往前找第一条仍出现在父会话里的用户消息。
      for (let index = session.users.length - 1; index >= 0; index -= 1) {
        const entry = session.users[index];
        if (entry !== undefined && parent.userIds.has(entry.entryId)) return entry.entryId;
      }
    }
    const cutoff = session.startedAt;
    let fallback: string | null = null;
    for (const node of parent.users) {
      const time = timestampOf(parent.rawById.get(node.entryId));
      if (cutoff !== null && time !== null && time > cutoff) continue;
      fallback = node.entryId;
    }
    return fallback ?? parent.users.at(-1)?.entryId ?? null;
  };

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
    const crossFrom = forkSource(entry);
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
      lastTurn: entry.session.lastTurn,
    });
    const firstUser = entry.users[0];
    const displayedById = new Map(
      entry.tree
        .filter((node) => node.kind === "user" || node.kind === "assistant")
        .map((node) => [node.entryId, node] as const),
    );
    // 往上找"最近的可画祖先"要按父链走很多步；建一次父表，别每步都线性扫整棵树。
    const parentById = new Map(entry.tree.map((node) => [node.entryId, node.parent] as const));
    for (const message of entry.tree) {
      if (message.kind !== "user" && message.kind !== "assistant") continue;
      // 压缩点 / 摘要不是图节点；边接到最近的可画祖先，避免布局引用不存在的 nodeKey。
      let parentEntryId = message.parent;
      while (parentEntryId !== null) {
        const parent = displayedById.get(parentEntryId);
        if (parent !== undefined) break;
        parentEntryId = parentById.get(parentEntryId) ?? null;
      }
      const key = nodeKey(entry.session.id, message.entryId);
      if (parentEntryId !== null) addEdge(nodeKey(entry.session.id, parentEntryId), key, false);
      nodes.push({
        nodeKey: key,
        sessionId: entry.session.id,
        taskId: entry.taskId,
        entryId: message.entryId,
        kind: message.kind,
        timestamp: timestampOf(entry.rawById.get(message.entryId)),
        text: message.text,
        ...(message.fullText === undefined ? {} : { fullText: message.fullText }),
        ...(message.firstEntryId === undefined ? {} : { firstEntryId: message.firstEntryId }),
        ...(message.lastEntryId === undefined ? {} : { lastEntryId: message.lastEntryId }),
        label: message.label ?? null,
        parentEntryId,
        crossSessionFrom: crossFrom !== null && message.kind === "user" && message === firstUser ? crossFrom : null,
        onCurrentBranch: message.onCurrentBranch,
        current: message.current,
        hasReply:
          message.kind === "assistant" || hasAssistantReply(message.entryId, entry.childrenByParent, entry.rawById),
        lastTurn: entry.session.lastTurn,
      });
    }
    if (crossFrom !== null && entry.parent !== null && firstUser !== undefined) {
      addEdge(nodeKey(entry.parent.session.id, crossFrom), nodeKey(entry.session.id, firstUser.entryId), true);
    }
  }

  return { cwd: projectCwd, sessions, nodes, edges, skippedSessions };
}
