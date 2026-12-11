// 项目会话图（Chat Graph）：跨会话聚合（parentSession、坏文件容错）和曲线布局（分支、刻度、分叉锚点、收起、拖拽）。
// 数据全部是内存里的会话文件文本，不读 ~/.omp；会话文件格式和 session-index.test.ts 一致。
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ProjectChatGraphSession, ProjectChatGraphView, TaskId } from "../src/shared/ipc.ts";
import type { IndexedSession } from "../src/main/history/session-index.ts";
import {
  buildProjectGraphCurveGeometry,
  clampCurveAdjustment,
  filterProjectGraphComponent,
  layoutProjectChatGraph,
  projectGraphCurveEdgePad,
  projectGraphCurvePath,
  projectGraphCurveWidth,
  projectGraphEndpointRadius,
  projectGraphLaneHeight,
  projectGraphPad,
  projectGraphSessionHue,
  projectGraphTickEnvelope,
  sessionBranchSummary,
} from "../src/shared/project-chat-graph-layout.ts";
import { buildProjectChatGraph, type ProjectChatGraphDeps } from "../src/main/history/project-chat-graph.ts";
import { pathKey } from "../src/main/tasks/task-registry.ts";
import { parseSessionEntries } from "../src/main/tsp/session-tree-file.ts";

const projectCwd = path.resolve("chat graph 项目");
const bucket = path.join(projectCwd, "sessions");
const fileOf = (name: string) => path.join(bucket, `${name}.jsonl`);

const line = (value: Record<string, unknown>) => JSON.stringify(value);
const header = (id: string, parentSession?: string) =>
  line({
    type: "session",
    version: 3,
    id,
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: projectCwd,
    ...(parentSession === undefined ? {} : { parentSession }),
  });
const user = (id: string, parentId: string | null, timestamp: string, text: string) =>
  line({ type: "message", id, parentId, timestamp, message: { role: "user", content: [{ type: "text", text }] } });
const assistant = (id: string, parentId: string, timestamp: string) =>
  line({
    type: "message",
    id,
    parentId,
    timestamp,
    message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" },
  });
const compaction = (id: string, parentId: string, timestamp: string) =>
  line({ type: "compaction", id, parentId, timestamp, tokensBefore: 1200 });

const s1File = fileOf("2026-01-01T00-00-00-000Z_s1");
const s2File = fileOf("2026-01-02T00-00-00-000Z_s2");
const s3File = fileOf("2026-01-03T00-00-00-000Z_s3");

const s1Text = [
  header("s1"),
  user("u1", null, "2026-01-01T00:00:00.000Z", "这是一个很长的中文问题"),
  assistant("a1", "u1", "2026-01-01T00:01:00.000Z"),
  compaction("c1", "a1", "2026-01-01T00:02:00.000Z"),
  user("u2", "c1", "2026-01-01T00:10:00.000Z", "Fix the bug in parser now"),
  assistant("a2", "u2", "2026-01-01T00:11:00.000Z"),
  user("u3", "u2", "2026-01-01T00:20:00.000Z", "Third turn"),
  assistant("a3", "u3", "2026-01-01T00:21:00.000Z"),
].join("\n");

const s2Text = [
  header("s2", s1File),
  user("u1", null, "2026-01-01T00:00:00.000Z", "这是一个很长的中文问题"),
  assistant("a1", "u1", "2026-01-01T00:01:00.000Z"),
  user("u2", "a1", "2026-01-01T00:10:00.000Z", "Fix the bug in parser now"),
  assistant("a2", "u2", "2026-01-01T00:11:00.000Z"),
  user("u5", "a2", "2026-01-02T00:01:00.000Z", "After the fork"),
  assistant("a5", "u5", "2026-01-02T00:02:00.000Z"),
].join("\n");

const s3Text = [
  header("s3"),
  user("u1", null, "2026-01-03T00:00:00.000Z", "Unrelated root"),
  assistant("a1", "u1", "2026-01-03T00:01:00.000Z"),
].join("\n");

const indexed = (id: string, file: string, parent: string | null, modifiedAt: number): IndexedSession => ({
  id,
  file,
  cwd: projectCwd,
  title: id,
  firstPrompt: null,
  parent,
  lastTurn: "completed",
  modifiedAt,
  size: 0,
});

const sessions = [indexed("s1", s1File, null, 10), indexed("s2", s2File, s1File, 20)];
const texts = new Map([
  [s1File, s1Text],
  [s2File, s2Text],
]);

const deps = (overrides: Partial<ProjectChatGraphDeps> = {}): ProjectChatGraphDeps => ({
  sessions,
  links: [],
  readEntries: async (file) => {
    const text = texts.get(file);
    if (text === undefined) throw new Error(`no session fixture for ${file}`);
    return parseSessionEntries(text);
  },
  ...overrides,
});

async function graph(): Promise<ProjectChatGraphView> {
  return buildProjectChatGraph(projectCwd, deps());
}

/** 同一会话里往上的最近一个 User 节点（旧断言只看 User Input）；到根还没有就 null。 */
function nearestUserAncestor(
  byKey: ReadonlyMap<string, ProjectChatGraphView["nodes"][number]>,
  userKeys: ReadonlySet<string>,
  sessionId: string,
  entryId: string | null,
): string | null {
  let current = entryId;
  while (current !== null && !userKeys.has(`${sessionId}:${current}`)) {
    current = byKey.get(`${sessionId}:${current}`)?.parentEntryId ?? null;
  }
  return current;
}

/** 旧布局断言只看 User Input：去掉 AI Output，并把父指针 / 跨会话锚点收回到最近的 User 祖先。 */
async function userGraph(): Promise<ProjectChatGraphView> {
  const view = await graph();
  const byKey = new Map(view.nodes.map((node) => [node.nodeKey, node] as const));
  const parentSessionOf = new Map(view.sessions.map((session) => [session.id, session.parentId] as const));
  const users = view.nodes.filter((node) => node.kind === "user");
  const userKeys = new Set(users.map((node) => node.nodeKey));
  const nodes = users.map((node) => {
    const parentEntryId = nearestUserAncestor(byKey, userKeys, node.sessionId, node.parentEntryId);
    const parentSessionId = parentSessionOf.get(node.sessionId) ?? null;
    const crossSessionFrom =
      parentSessionId === null ? null : nearestUserAncestor(byKey, userKeys, parentSessionId, node.crossSessionFrom);
    return { ...node, parentEntryId, crossSessionFrom };
  });
  const nodeKeys = new Set(nodes.map((node) => node.nodeKey));
  return {
    ...view,
    nodes,
    edges: view.edges.filter((edge) => nodeKeys.has(edge.source) && nodeKeys.has(edge.target)),
  };
}

describe("buildProjectChatGraph", () => {
  it("跨会话分叉：共享前缀去重，子会话只画自己新产生的消息并挂到真实分叉点", async () => {
    const view = await graph();
    expect(view.sessions.map((session) => session.id)).toEqual(["s1", "s2"]);
    expect(view.sessions[1]?.parentId).toBe("s1");
    // s2 文件是整份复制的父会话：u1/a1/u2/a2 与 s1 同 id，不重复画，只留它自己新发的 u5/a5。
    expect(view.nodes.map((node) => node.nodeKey)).toEqual([
      "s1:u1",
      "s1:a1",
      "s1:u2",
      "s1:a2",
      "s1:u3",
      "s1:a3",
      "s2:u5",
      "s2:a5",
    ]);
    // 压缩点不单独成节点，u2 接在本轮 AI Output 上。
    expect(view.nodes.find((node) => node.nodeKey === "s1:u2")?.parentEntryId).toBe("a1");
    expect(view.nodes.find((node) => node.nodeKey === "s2:u5")?.parentEntryId).toBeNull();
    expect(view.nodes.find((node) => node.nodeKey === "s2:u5")?.crossSessionFrom).toBe("a2");
    expect(view.nodes.find((node) => node.nodeKey === "s2:a5")?.parentEntryId).toBe("u5");
    expect(view.edges).toContainEqual({ source: "s1:a2", target: "s2:u5", crossSession: true });
    expect(view.edges.filter((edge) => edge.crossSession)).toHaveLength(1);
  });

  it("子会话从合并 AI Output 的中间助手条目分叉：锚点仍落到合并后的节点", async () => {
    const midFile = fileOf("2026-02-01T00-00-00-000Z_mid");
    const childFile = fileOf("2026-02-02T00-00-00-000Z_child");
    const midText = [
      header("mid"),
      user("u1", null, "2026-02-01T00:00:00.000Z", "问"),
      assistant("m1", "u1", "2026-02-01T00:01:00.000Z"),
      assistant("m2", "m1", "2026-02-01T00:02:00.000Z"),
      user("u2", "m2", "2026-02-01T00:03:00.000Z", "继续"),
    ].join("\n");
    // 子会话在 m1（合并节点的中间条目）之后分叉，父会话的展示节点只以 m2 为 entryId。
    const childText = [
      header("child", midFile),
      user("u1", null, "2026-02-01T00:00:00.000Z", "问"),
      assistant("m1", "u1", "2026-02-01T00:01:00.000Z"),
      user("c1", "m1", "2026-02-02T00:01:00.000Z", "分叉后"),
    ].join("\n");
    const view = await buildProjectChatGraph(projectCwd, {
      sessions: [indexed("mid", midFile, null, 10), indexed("child", childFile, midFile, 20)],
      links: [],
      readEntries: async (file) => parseSessionEntries(file === midFile ? midText : childText),
    });
    expect(view.nodes.map((node) => node.nodeKey)).toEqual(["mid:u1", "mid:m2", "mid:u2", "child:c1"]);
    expect(view.edges.find((edge) => edge.target === "child:c1")).toMatchObject({
      source: "mid:m2",
      crossSession: true,
    });
  });

  it("leafOverride 明确回溯到第一条消息之前时给会话标 rewoundToRoot", async () => {
    const view = await buildProjectChatGraph(
      projectCwd,
      deps({ leafOverrides: new Map([[pathKey(s1File), { afterEntryId: "a3", leafId: null }]]) }),
    );
    expect(view.sessions.find((session) => session.id === "s1")?.rewoundToRoot).toBe(true);
  });

  it("只保留和焦点会话连通的那张图，孤立根会话被过滤", async () => {
    const view = await buildProjectChatGraph(
      projectCwd,
      deps({
        sessions: [...sessions, indexed("s3", s3File, null, 30)],
        readEntries: async (file) => {
          const text = file === s3File ? s3Text : texts.get(file);
          if (text === undefined) throw new Error(`no session fixture for ${file}`);
          return parseSessionEntries(text);
        },
      }),
    );
    const relevant = filterProjectGraphComponent(view, "s2");
    expect(relevant.sessions.map((session) => session.id)).toEqual(["s1", "s2"]);
    expect(relevant.nodes.every((node) => node.sessionId !== "s3")).toBe(true);
    const relevantKeys = new Set(relevant.nodes.map((node) => node.nodeKey));
    expect(relevant.edges.every((edge) => relevantKeys.has(edge.source) && relevantKeys.has(edge.target))).toBe(true);

    const isolated = filterProjectGraphComponent(view, "s3");
    expect(isolated.sessions.map((session) => session.id)).toEqual(["s3"]);
    expect(isolated.nodes.map((node) => node.nodeKey)).toEqual(["s3:u1", "s3:a1"]);
    expect(filterProjectGraphComponent(view, "missing")).toBe(view);
    // 色相只由 session id 决定：同一会话永远同色。
    expect(projectGraphSessionHue("s1")).toBe(projectGraphSessionHue("s1"));
    expect(projectGraphSessionHue("s1")).toBeGreaterThanOrEqual(0);
    expect(projectGraphSessionHue("s1")).toBeLessThan(360);
  });

  it("标题槽为空时用首条用户消息兜底，不把会话 id 哈希当标题", async () => {
    const view = await buildProjectChatGraph(
      projectCwd,
      deps({
        sessions: sessions.map((session) =>
          session.id === "s1" ? { ...session, title: null, firstPrompt: "首条用户消息" } : session,
        ),
      }),
    );
    expect(view.sessions.find((session) => session.id === "s1")?.title).toBe("首条用户消息");
  });

  it("坏会话文件跳过并计数，其余会话照常返回", async () => {
    const bad = fileOf("2026-01-03T00-00-00-000Z_bad");
    const view = await buildProjectChatGraph(
      projectCwd,
      deps({
        sessions: [...sessions, indexed("bad", bad, null, 30)],
        readEntries: async (file) => {
          if (file === bad) throw new Error("corrupt session file");
          const text = texts.get(file);
          if (text === undefined) throw new Error(`no session fixture for ${file}`);
          return parseSessionEntries(text);
        },
      }),
    );
    expect(view.skippedSessions).toBe(1);
    expect(view.sessions.map((session) => session.id)).toEqual(["s1", "s2"]);
  });

  it("只有助手消息 / 别的项目 / 已归档的会话都不画", async () => {
    const emptyFile = fileOf("2026-01-04T00-00-00-000Z_empty");
    const empty = [header("empty"), assistant("a1", "", "2026-01-04T00:00:00.000Z")].join("\n");
    const view = await buildProjectChatGraph(projectCwd, {
      sessions: [
        indexed("empty", emptyFile, null, 40),
        { ...indexed("other", fileOf("2026-01-05T00-00-00-000Z_other"), null, 50), cwd: path.resolve("别的项目") },
        indexed("archived", s2File, s1File, 60),
      ],
      links: [{ id: "t1" as TaskId, sessionFile: s2File, archived: true }],
      readEntries: async (file) => parseSessionEntries(file === emptyFile ? empty : s1Text),
    });
    expect(view).toEqual({ cwd: projectCwd, sessions: [], nodes: [], edges: [], skippedSessions: 0 });
  });

  it("每轮是否已有助手回复：下一条用户消息截断，只有本轮分支里的助手算", async () => {
    const file = fileOf("2026-01-06T00-00-00-000Z_reply");
    const text = [
      header("reply"),
      user("u1", null, "2026-01-06T00:00:00.000Z", "no reply yet"),
      user("u2", "u1", "2026-01-06T00:01:00.000Z", "answered"),
      assistant("a2", "u2", "2026-01-06T00:02:00.000Z"),
      user("u3", "a2", "2026-01-06T00:03:00.000Z", "pending"),
    ].join("\n");
    const view = await buildProjectChatGraph(projectCwd, {
      sessions: [indexed("reply", file, null, 70)],
      links: [],
      readEntries: async () => parseSessionEntries(text),
    });
    expect(view.nodes.map((node) => [node.entryId, node.kind, node.hasReply])).toEqual([
      ["u1", "user", false],
      ["u2", "user", true],
      ["a2", "assistant", true],
      ["u3", "user", false],
    ]);
  });
});

describe("真实结构：回溯后 fork 的整份复制会话", () => {
  const parentFile = fileOf("2026-02-01T00-00-00-000Z_parent");
  const childFile = fileOf("2026-02-02T00-00-00-000Z_child");
  const pristineFile = fileOf("2026-02-03T00-00-00-000Z_pristine");
  const replayFile = fileOf("2026-02-04T00-00-00-000Z_replay");
  // A→F 的原始主线；之后回溯到 C 再问一轮 G，D→F 因此变成废弃分支。
  const parentLines = [
    header("parent"),
    user("u1", null, "2026-02-01T00:00:00.000Z", "A"),
    assistant("a1", "u1", "2026-02-01T00:01:00.000Z"),
    user("u2", "a1", "2026-02-01T00:02:00.000Z", "B"),
    assistant("a2", "u2", "2026-02-01T00:03:00.000Z"),
    user("u3", "a2", "2026-02-01T00:04:00.000Z", "C"),
    assistant("a3", "u3", "2026-02-01T00:05:00.000Z"),
    user("u4", "a3", "2026-02-01T00:06:00.000Z", "D"),
    assistant("a4", "u4", "2026-02-01T00:07:00.000Z"),
    user("u5", "a4", "2026-02-01T00:08:00.000Z", "E"),
    assistant("a5", "u5", "2026-02-01T00:09:00.000Z"),
    user("u6", "a5", "2026-02-01T00:10:00.000Z", "F"),
    assistant("a6", "u6", "2026-02-01T00:11:00.000Z"),
    user("u7", "a3", "2026-02-01T00:20:00.000Z", "G"),
    assistant("a7", "u7", "2026-02-01T00:21:00.000Z"),
  ];
  const parentText = parentLines.join("\n");
  // 从 E 的回答 fork 出来：omp --fork 整份复制父会话文件（含 D→F 和 G 两条分支），再发一轮 H。
  const childText = [
    header("child", "parent"),
    ...parentLines.slice(1),
    user("u8", "a5", "2026-02-02T00:00:00.000Z", "H"),
    assistant("a8", "u8", "2026-02-02T00:01:00.000Z"),
  ].join("\n");

  const readFrom = (texts: Record<string, string>) => async (file: string) => {
    const text = texts[file];
    if (text === undefined) throw new Error(`no session fixture for ${file}`);
    return parseSessionEntries(text);
  };

  it("子会话只画新消息并挂到真实分叉点，父会话最早的主线保持水平骨干", async () => {
    const view = await buildProjectChatGraph(projectCwd, {
      sessions: [indexed("parent", parentFile, null, 10), indexed("child", childFile, "parent", 20)],
      links: [],
      readEntries: readFrom({ [parentFile]: parentText, [childFile]: childText }),
    });
    // 复制来的 A→G 前缀（含继承来的废弃分支）一个都不画。
    expect(view.nodes.filter((node) => node.sessionId === "child").map((node) => node.nodeKey)).toEqual([
      "child:u8",
      "child:a8",
    ]);
    // 真实分叉点是 E 的回答 a5，不是父会话最后一条用户消息 u7。
    expect(view.nodes.find((node) => node.nodeKey === "child:u8")?.crossSessionFrom).toBe("a5");
    expect(view.edges.filter((edge) => edge.crossSession)).toEqual([
      { source: "parent:a5", target: "child:u8", crossSession: true },
    ]);

    const layout = layoutProjectChatGraph({ ...view, currentSessionId: "parent" });
    const backbone = layout.curves.find((curve) => curve.id === "parent:u1")!;
    // 水平骨干是 A→F 这条最早发出的主线：回溯出来的 G 从 C 向下分叉，不抢水平线。
    expect(backbone.nodeKeys).toEqual([
      "parent:u1",
      "parent:a1",
      "parent:u2",
      "parent:a2",
      "parent:u3",
      "parent:a3",
      "parent:u4",
      "parent:a4",
      "parent:u5",
      "parent:a5",
      "parent:u6",
      "parent:a6",
    ]);
    const rewind = layout.curves.find((curve) => curve.nodeKeys.includes("parent:u7"))!;
    expect(rewind.parentCurveId).toBe(backbone.id);
    expect(rewind.anchorNodeKey).toBe("parent:a3");
    expect(rewind.segments.every((segment) => segment.active)).toBe(true);
    // A→E 在活跃路径上（子会话还挂在 a5 上），F 已废弃：同一曲线先实线后虚线。
    expect(backbone.segments.map((segment) => segment.active)).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      false,
      false,
      false,
    ]);
    // 拓扑不变量：任何曲线上都不允许出现“虚线段 → 实线段”。
    for (const curve of layout.curves) {
      let sawInactive = false;
      for (const segment of curve.segments) {
        if (!segment.active) sawInactive = true;
        else expect(sawInactive).toBe(false);
      }
    }
    const child = layout.curves.find((curve) => curve.sessionId === "child")!;
    expect(child.nodeKeys).toEqual(["child:u8", "child:a8"]);
    expect(child.anchorNodeKey).toBe("parent:a5");
    // 子会话从 E（Turn 5）接着数：新提问是 Turn 6。
    expect(layout.nodes.find((node) => node.nodeKey === "child:u8")?.turn).toBe(6);
  });

  it("刚 fork 还没发消息的子会话：只画分叉点本身，不复制共享前缀", async () => {
    const view = await buildProjectChatGraph(projectCwd, {
      sessions: [indexed("parent", parentFile, null, 10), indexed("pristine", pristineFile, "parent", 20)],
      links: [],
      readEntries: readFrom({ [parentFile]: parentText, [pristineFile]: parentText }),
    });
    // 文件是父会话的整份拷贝：只留当前分支最后一条（a7）当锚点，不重复画 A→G。
    expect(view.nodes.filter((node) => node.sessionId === "pristine").map((node) => node.nodeKey)).toEqual([
      "pristine:a7",
    ]);
    expect(view.nodes.find((node) => node.nodeKey === "pristine:a7")?.crossSessionFrom).toBe("a7");
    const layout = layoutProjectChatGraph({ ...view, currentSessionId: "parent" });
    const pristine = layout.curves.find((curve) => curve.sessionId === "pristine")!;
    expect(pristine.nodeKeys).toEqual(["pristine:a7"]);
    expect(pristine.anchorNodeKey).toBe("parent:a7");
    // 和父会话是同一条消息：轮次照抄父会话（Turn 7），不再 +1。
    expect(layout.nodes.find((node) => node.nodeKey === "pristine:a7")?.turn).toBe(7);
  });

  it("和父会话没有共同条目（手造 / 重放的会话）时按时间挂到父会话最后一个用户消息", async () => {
    const replayText = [
      header("replay", "parent"),
      user("r1", null, "2026-02-04T00:00:00.000Z", "重放的一轮"),
      assistant("r2", "r1", "2026-02-04T00:01:00.000Z"),
    ].join("\n");
    const view = await buildProjectChatGraph(projectCwd, {
      sessions: [indexed("parent", parentFile, null, 10), indexed("replay", replayFile, "parent", 20)],
      links: [],
      readEntries: readFrom({ [parentFile]: parentText, [replayFile]: replayText }),
    });
    expect(view.nodes.filter((node) => node.sessionId === "replay").map((node) => node.nodeKey)).toEqual([
      "replay:r1",
      "replay:r2",
    ]);
    // 文件名时间 2026-02-04 晚于父会话所有用户消息：锚点是最后一条用户消息 u7。
    expect(view.nodes.find((node) => node.nodeKey === "replay:r1")?.crossSessionFrom).toBe("u7");
    // 没有共同条目也保持自己的同会话父子链。
    expect(view.nodes.find((node) => node.nodeKey === "replay:r2")?.parentEntryId).toBe("r1");
  });
});

describe("三级跨会话分叉（S1 → S2 → S3）", () => {
  const g1 = fileOf("2026-03-01T00-00-00-000Z_g1");
  const g2 = fileOf("2026-03-02T00-00-00-000Z_g2");
  const g3 = fileOf("2026-03-03T00-00-00-000Z_g3");
  const g4 = fileOf("2026-03-04T00-00-00-000Z_g4");
  const prefix = [
    user("u1", null, "2026-03-01T00:00:00.000Z", "one"),
    assistant("a1", "u1", "2026-03-01T00:01:00.000Z"),
    user("u2", "a1", "2026-03-01T00:02:00.000Z", "two"),
    assistant("a2", "u2", "2026-03-01T00:03:00.000Z"),
  ];
  const texts: Record<string, string> = {
    [g1]: [header("g1"), ...prefix].join("\n"),
    // S2 从 S1 的 a2 fork 出来，只多一轮 u5/a5。
    [g2]: [
      header("g2", g1),
      ...prefix,
      user("u5", "a2", "2026-03-02T00:00:00.000Z", "five"),
      assistant("a5", "u5", "2026-03-02T00:01:00.000Z"),
    ].join("\n"),
    // S3 从 S2 里被去重掉的共享前缀 a2 分叉：真正画 a2 的是 S1，不是直接父会话 S2。
    [g3]: [
      header("g3", g2),
      ...prefix,
      user("u6", "a2", "2026-03-03T00:00:00.000Z", "six"),
      assistant("a6", "u6", "2026-03-03T00:01:00.000Z"),
    ].join("\n"),
    // S4 从 S1 的 u2 之前分叉：只有共享前缀，自己还没发新消息，叶子停在用户消息上。
    [g4]: [header("g4", g1), ...prefix.slice(0, 3)].join("\n"),
  };
  const graphOfAll = () =>
    buildProjectChatGraph(projectCwd, {
      sessions: [
        indexed("g1", g1, null, 10),
        indexed("g2", g2, g1, 20),
        indexed("g3", g3, g2, 30),
        indexed("g4", g4, g1, 40),
      ],
      links: [],
      readEntries: async (file) => {
        const text = texts[file];
        if (text === undefined) throw new Error(`no session fixture for ${file}`);
        return parseSessionEntries(text);
      },
    });

  it("S3 的锚点是 S1 里真正画出共享前缀的节点，不是直接父会话", async () => {
    const view = await graphOfAll();
    expect(view.nodes.filter((node) => node.sessionId === "g3").map((node) => node.nodeKey)).toEqual([
      "g3:u6",
      "g3:a6",
    ]);
    expect(view.nodes.find((node) => node.nodeKey === "g3:u6")?.crossSessionFrom).toBe("a2");
    expect(view.edges).toContainEqual({ source: "g1:a2", target: "g3:u6", crossSession: true });
    expect(view.edges.some((edge) => edge.crossSession && edge.source.startsWith("g2:"))).toBe(false);
  });

  it("布局接回 S1 的锚点、轮次衔接；刚分叉未发消息的占位节点不 +1", async () => {
    const view = await graphOfAll();
    const layout = layoutProjectChatGraph({ ...view, currentSessionId: "g1" });
    const root = layout.curves.find((curve) => curve.id === "g1:u1")!;
    const third = layout.curves.find((curve) => curve.id === "g3:u6")!;
    expect(third.parentCurveId).toBe(root.id);
    expect(third.anchorNodeKey).toBe("g1:a2");
    const anchor = root.ticks.find((tick) => tick.nodeKey === "g1:a2")!;
    expect(third.p0.x).toBeCloseTo(anchor.point.x, 6);
    expect(third.p0.y).toBeCloseTo(anchor.point.y, 6);
    expect(layout.nodes.find((node) => node.nodeKey === "g3:u6")?.turn).toBe(3);
    // 占位节点就是 S1 的 u2：轮次照抄（Turn 2），不再 +1。
    const placeholder = layout.curves.find((curve) => curve.id === "g4:u2")!;
    expect(placeholder.anchorNodeKey).toBe("g1:u2");
    expect(layout.nodes.find((node) => node.nodeKey === "g4:u2")?.turn).toBe(2);
  });
});

describe("layoutProjectChatGraph", () => {
  it("每条连续分支一条曲线：根曲线、跨会话子曲线、lane 和精确分叉锚点", async () => {
    const view = await userGraph();
    const layout = layoutProjectChatGraph({ ...view, currentSessionId: "s1" });
    expect(layout.nodes.map((node) => node.nodeKey)).toEqual(["s1:u1", "s1:u2", "s1:u3", "s2:u5"]);
    expect(layout.nodes.map((node) => node.lane)).toEqual([0, 0, 0, 1]);
    // 子会话从父会话 u2（Turn 2）接着数：它的第一条新提问是 Turn 3，不会又回到 Turn 1。
    expect(layout.nodes.map((node) => node.turn)).toEqual([1, 2, 3, 3]);
    expect(layout.nodes.map((node) => node.turnIndex)).toEqual([1, 2, 3, 1]);
    expect(layout.curves.map((curve) => curve.id)).toEqual(["s1:u1", "s2:u5"]);

    const root = layout.curves[0]!;
    const child = layout.curves[1]!;
    expect(root.nodeKeys).toEqual(["s1:u1", "s1:u2", "s1:u3"]);
    expect(root.parentCurveId).toBeNull();
    expect(child.nodeKeys).toEqual(["s2:u5"]);
    expect(child.parentCurveId).toBe(root.id);
    expect(child.anchorNodeKey).toBe("s1:u2");
    expect(child.crossSession).toBe(true);
    // 子曲线起点 = 父曲线第 2 轮刻度坐标（不是近似、不是父曲线端点）。
    const anchor = root.ticks.find((tick) => tick.nodeKey === "s1:u2")!;
    expect(child.p0.x).toBeCloseTo(anchor.point.x, 6);
    expect(child.p0.y).toBeCloseTo(anchor.point.y, 6);
    // 圆弧切点之后才放刻度：全部在水平尾段上，法线固定竖直。
    expect(child.tangentX).toBeGreaterThan(child.p0.x);
    // 子会话现在只有一条新消息：单个刻度居中，两端留白相同。
    expect(child.ticks).toHaveLength(1);
    const childTickX = child.ticks[0]!.point.x;
    expect(childTickX - (child.tangentX + projectGraphCurveEdgePad)).toBeCloseTo(
      child.p1.x - projectGraphCurveEdgePad - childTickX,
      6,
    );
    expect(child.ticks.every((tick) => tick.point.y === child.p1.y)).toBe(true);
    expect(child.ticks[0]!.normal).toEqual({ x: 0, y: 1 });
    // 标题从切点之后开始，并放在弯头内侧。
    expect(root.title).toBe("s1");
    expect(child.title).toBe("s2");
    expect(root.titleStartX).toBeCloseTo(root.p0.x + projectGraphEndpointRadius + 8, 6);
    expect(child.titleStartX).toBeCloseTo(child.tangentX + 8, 6);
    expect(root.titleAbove).toBe(false);
    expect(child.titleAbove).toBe(true);
    expect(child.titleMaxWidth).toBeCloseTo(child.p1.x - projectGraphEndpointRadius - 8 - child.titleStartX, 6);
    expect(child.titleWidth).toBeGreaterThan(0);
    expect(projectGraphCurvePath(child)).toContain(`A ${child.arcRadius} ${child.arcRadius}`);
    expect(projectGraphCurvePath(child)).toContain(`L ${child.p1.x} ${child.p1.y}`);
    // 跨会话 fork 的两个 session 都是激活路径：实线、不同颜色。
    expect(root.active).toBe(true);
    expect(child.active).toBe(true);
    expect(root.segments.every((segment) => segment.active)).toBe(true);
    expect(child.segments.every((segment) => segment.active)).toBe(true);
    expect(root.colorHue).not.toBe(child.colorHue);
    // 节点坐标就是曲线上的刻度中心。
    for (const node of layout.nodes) {
      const tick = layout.curves
        .flatMap((curve) => curve.ticks)
        .find((candidate) => candidate.nodeKey === node.nodeKey)!;
      expect(node.x).toBeCloseTo(tick.point.x, 6);
      expect(node.y).toBeCloseTo(tick.point.y, 6);
    }
    expect(layout.width).toBeGreaterThan(0);
    expect(layout.height).toBe(projectGraphPad * 2 + projectGraphLaneHeight);
    expect(layout.visible).toBe(4);
    expect(layout.total).toBe(4);
  });

  it("User Input 与 AI Output 一起排布：AI 节点共用当前轮，曲线刻度不重叠", async () => {
    const view = await graph();
    const layout = layoutProjectChatGraph({ ...view, currentSessionId: "s1" });
    expect(layout.nodes.map((node) => [node.nodeKey, node.kind, node.turn])).toEqual([
      ["s1:u1", "user", 1],
      ["s1:a1", "assistant", 1],
      ["s1:u2", "user", 2],
      ["s1:a2", "assistant", 2],
      ["s1:u3", "user", 3],
      ["s1:a3", "assistant", 3],
      ["s2:u5", "user", 3],
      ["s2:a5", "assistant", 3],
    ]);
    expect(layout.curves.find((curve) => curve.id === "s1:u1")?.nodeKeys).toEqual(["s1:u1", "s1:a1", "s1:u2", "s1:a2"]);
    // u3 和 a2 是 u2 下的两条分支：新分支单独一条曲线，不再被折进主续线。
    expect(layout.curves.find((curve) => curve.id === "s1:u3")?.nodeKeys).toEqual(["s1:u3", "s1:a3"]);
    expect(layout.total).toBe(8);
  });

  it("会话没有任何 onCurrentBranch 节点时，退到最后一条路径，不把整条会话误画成虚线", async () => {
    const view = await userGraph();
    const layout = layoutProjectChatGraph({
      ...view,
      nodes: view.nodes.map((node) => ({ ...node, onCurrentBranch: false, current: false })),
      currentSessionId: "s1",
    });
    expect(layout.curves.every((curve) => curve.segments.every((segment) => segment.active))).toBe(true);
  });

  it("明确回溯到根的会话不兜底点亮末尾节点；其它会话照常兜底", () => {
    const session = (id: string, rewoundToRoot: boolean): ProjectChatGraphSession => ({
      id,
      taskId: null,
      title: id,
      file: `${id}.jsonl`,
      cwd: projectCwd,
      modifiedAt: 1,
      startedAt: 1,
      parentId: null,
      ...(rewoundToRoot ? { rewoundToRoot: true } : {}),
      lastTurn: null,
    });
    const node = (sessionId: string, entryId: string, kind: "user" | "assistant", parentEntryId: string | null) => ({
      nodeKey: `${sessionId}:${entryId}`,
      sessionId,
      taskId: null,
      entryId,
      kind,
      timestamp: 1,
      text: entryId,
      label: null,
      parentEntryId,
      crossSessionFrom: null,
      onCurrentBranch: false,
      current: false,
      hasReply: kind === "user",
      lastTurn: null,
    });
    const layout = layoutProjectChatGraph({
      cwd: projectCwd,
      sessions: [session("r", true), session("o", false)],
      nodes: [
        node("r", "u1", "user", null),
        node("r", "a1", "assistant", "u1"),
        node("o", "u2", "user", null),
        node("o", "a2", "assistant", "u2"),
      ],
      edges: [
        { source: "r:u1", target: "r:a1", crossSession: false },
        { source: "o:u2", target: "o:a2", crossSession: false },
      ],
      skippedSessions: 0,
      currentSessionId: "r",
    });
    const r = layout.curves.find((curve) => curve.nodeKeys.every((key) => key.startsWith("r:")));
    const o = layout.curves.find((curve) => curve.nodeKeys.every((key) => key.startsWith("o:")));
    expect(r?.segments.every((segment) => !segment.active)).toBe(true);
    expect(o?.segments.some((segment) => segment.active)).toBe(true);
  });

  it("同会话分叉另起一条子曲线：主续线按最早创建，兄弟曲线不会挤在同一 lane", async () => {
    const view = await userGraph();
    const branch = { ...view.nodes[2]!, nodeKey: "s1:u4", entryId: "u4", parentEntryId: "u2", current: false };
    view.nodes.splice(3, 0, branch);
    view.edges.push({ source: "s1:u2", target: "s1:u4", crossSession: false });
    const layout = layoutProjectChatGraph({ ...view, currentSessionId: "s1" });
    const third = layout.curves.find((curve) => curve.nodeKeys.includes("s1:u3"));
    const fourth = layout.curves.find((curve) => curve.nodeKeys.includes("s1:u4"));
    expect(third?.id).toBe("s1:u1");
    expect(fourth?.id).toBe("s1:u4");
    expect(fourth?.parentCurveId).toBe("s1:u1");
    expect(fourth?.anchorNodeKey).toBe("s1:u2");
    expect(fourth?.lane).toBe(1);
    expect(layout.nodes.find((node) => node.nodeKey === "s2:u5")?.lane).toBe(2);
  });

  it("同会话 tree 回溯：旧分支是未激活虚线，和当前分支共用 session 颜色", async () => {
    const view = await userGraph();
    const oldBranch = {
      ...view.nodes[2]!,
      nodeKey: "s1:u4",
      entryId: "u4",
      parentEntryId: "u2",
      onCurrentBranch: false,
      current: false,
    };
    view.nodes.splice(3, 0, oldBranch);
    view.edges.push({ source: "s1:u2", target: "s1:u4", crossSession: false });
    const layout = layoutProjectChatGraph({ ...view, currentSessionId: "s1" });
    const current = layout.curves.find((curve) => curve.nodeKeys.includes("s1:u3"))!;
    const inactive = layout.curves.find((curve) => curve.nodeKeys.includes("s1:u4"))!;
    expect(current.active).toBe(true);
    expect(inactive.active).toBe(false);
    expect(current.segments.every((segment) => segment.active)).toBe(true);
    expect(inactive.segments.every((segment) => !segment.active)).toBe(true);
    expect(inactive.colorHue).toBe(current.colorHue);
  });

  it("活跃前缀 + 死胡同后缀按轮次拆段：实线前缀不能因为后继未激活而变成虚线", async () => {
    const view = await userGraph();
    const mixed = view.nodes.map((node) =>
      node.nodeKey === "s1:u3" ? { ...node, onCurrentBranch: false, current: false } : node,
    );
    const layout = layoutProjectChatGraph({ ...view, nodes: mixed, currentSessionId: "s1" });
    const root = layout.curves.find((curve) => curve.id === "s1:u1")!;
    expect(root.active).toBe(true);
    expect(root.segments.map((segment) => segment.active)).toEqual([true, true, false, false]);
    // 拓扑不变量：遍历所有曲线，都不允许出现“虚线段 → 实线段”。
    for (const curve of layout.curves) {
      let sawInactive = false;
      for (const segment of curve.segments) {
        if (!segment.active) sawInactive = true;
        else expect(sawInactive).toBe(false);
      }
    }
  });

  it("跨会话 fork 的共享前缀也按活跃并集保持实线", async () => {
    const view = await userGraph();
    // 父会话当前只回到 u2，子会话（fork）继续到自己的活跃叶子：u1 → u2 是共享前缀。
    const parentBehind = view.nodes.map((node) =>
      node.sessionId === "s1" && (node.nodeKey === "s1:u2" || node.nodeKey === "s1:u3")
        ? { ...node, onCurrentBranch: false, current: false }
        : node,
    );
    const layout = layoutProjectChatGraph({ ...view, nodes: parentBehind, currentSessionId: "s1" });
    const root = layout.curves.find((curve) => curve.id === "s1:u1")!;
    const child = layout.curves.find((curve) => curve.id === "s2:u5")!;
    expect(root.segments.map((segment) => segment.active)).toEqual([true, true, false, false]);
    expect(child.segments.every((segment) => segment.active)).toBe(true);
  });

  it("收起分叉点：子曲线一起隐藏，父曲线收在锚点；节点记 +N", async () => {
    const view = await userGraph();
    const layout = layoutProjectChatGraph({ ...view, currentSessionId: "s1" }, new Set(["s1:u2"]));
    expect(layout.nodes.map((node) => node.nodeKey)).toEqual(["s1:u1", "s1:u2"]);
    expect(layout.nodes[1]?.collapsed).toBe(true);
    expect(layout.nodes[1]?.hidden).toBe(2);
    expect(layout.nodes[1]?.branches).toBe(2);
    expect(layout.curves).toHaveLength(1);
    expect(layout.curves[0]?.nodeKeys).toEqual(["s1:u1", "s1:u2"]);
    expect(layout.curves[0]?.ticks).toHaveLength(2);
    expect(layout.visible).toBe(2);
    expect(layout.total).toBe(4);
    expect(layoutProjectChatGraph(view).nodes).toHaveLength(4);
  });

  it("只有一条子分支的节点收起无效", async () => {
    const layout = layoutProjectChatGraph(await userGraph(), new Set(["s1:u1"]));
    expect(layout.visible).toBe(4);
    expect(layout.nodes[0]?.collapsed).toBe(false);
  });

  it("拖拽只改视图长度：最小跨度生效，父曲线变化后子曲线锚点实时跟随", async () => {
    const view = await userGraph();
    const base = layoutProjectChatGraph({ ...view, currentSessionId: "s1" });
    const before = base.curves[0]!;
    const childBefore = base.curves[1]!;
    const stretched = layoutProjectChatGraph({ ...view, currentSessionId: "s1" }, new Set(), {
      "s1:u1": { endDx: 60 },
    });
    const after = stretched.curves[0]!;
    const childAfter = stretched.curves[1]!;
    expect(after.p1.x - after.p0.x).toBeGreaterThan(before.p1.x - before.p0.x);
    expect(childAfter.p0.x).not.toBeCloseTo(childBefore.p0.x, 3);
    expect(childAfter.p0.x).toBeCloseTo(after.ticks.find((tick) => tick.nodeKey === "s1:u2")!.point.x, 6);
    const squeezed = layoutProjectChatGraph({ ...view, currentSessionId: "s1" }, new Set(), {
      "s1:u1": { endDx: -10_000 },
    });
    // 文档下界 120：拖到最窄也不会比它短。
    expect(squeezed.curves[0]!.p1.x - squeezed.curves[0]!.p0.x).toBeGreaterThanOrEqual(120);
  });

  it("摘要中文 5 字、英文 10 字符截断", async () => {
    const layout = layoutProjectChatGraph(await userGraph());
    expect(layout.nodes.find((node) => node.nodeKey === "s1:u1")?.summary).toBe("这是一个很…");
    expect(layout.nodes.find((node) => node.nodeKey === "s1:u2")?.summary).toBe("Fix the bu…");
  });

  it("没有节点（或空图）时画布是空的", async () => {
    const view: ProjectChatGraphView = { cwd: projectCwd, sessions: [], nodes: [], edges: [], skippedSessions: 0 };
    expect(layoutProjectChatGraph(view)).toEqual({
      nodes: [],
      curves: [],
      width: 0,
      height: 0,
      visible: 0,
      total: 0,
    });
  });
});

describe("project graph curve geometry", () => {
  it("拖拽偏移实时夹紧：起点不出留白、终点高度不越 lane、长度不小于自动布局最小跨度", () => {
    const curve = { nodeKeys: ["a", "b", "c"], lane: 2, p0: { x: 100, y: 300 }, parentCurveId: null };
    const clamped = clampCurveAdjustment(curve, {
      startDx: -500,
      startDy: -500,
      endDx: -500,
      endDy: 500,
    });
    expect(clamped.startDx).toBe(-projectGraphPad);
    expect(clamped.startDy).toBe(-2 * projectGraphLaneHeight);
    expect(clamped.endDy).toBeCloseTo(projectGraphLaneHeight * 0.45, 6);
    // 被抬到只让曲线缩到最小跨度，而不是 -500 的死区。
    expect(clamped.endDx).toBeGreaterThan(-500);
    expect(clamped.endDx).toBeGreaterThan(0);
  });

  it("分叉几何：60° 斜线、圆弧倒角，切点后接水平段", () => {
    const geometry = buildProjectGraphCurveGeometry({ x: 0, y: 0 }, { x: 200, y: 100 });
    expect(geometry.tangentX).toBeGreaterThan(0);
    expect(geometry.arcRadius).toBeGreaterThan(0);
    expect(geometry.length).toBeGreaterThan(200);
    expect(geometry.samples.at(-1)?.point).toEqual({ x: 200, y: 100 });
    const startSlope = (geometry.arcStart.y - 0) / (geometry.arcStart.x - 0);
    expect(startSlope).toBeCloseTo(Math.tan(Math.PI / 3), 4);
    // 倒角半径受斜线长度和水平余量限制。
    const short = buildProjectGraphCurveGeometry({ x: 0, y: 0 }, { x: 100, y: 100 });
    expect(short.arcRadius).toBeLessThanOrEqual(geometry.arcRadius);
  });

  it("标题去掉无字形的私有区/格式前缀，避免首字符 tofu", async () => {
    const view = await userGraph();
    const layout = layoutProjectChatGraph({
      ...view,
      sessions: view.sessions.map((session) =>
        session.id === "s1" ? { ...session, title: "\u{F0219}\uE000Graph" } : { ...session, title: "\u200B\uFFFDNode" },
      ),
    });
    expect(layout.curves.find((curve) => curve.sessionId === "s1")?.title).toBe("Graph");
    expect(layout.curves.find((curve) => curve.sessionId === "s2")?.title).toBe("Node");
  });

  it("悬停刻度高度按刻度序号高斯衰减：第 8 个邻居的 STD 为 8", () => {
    const center = projectGraphTickEnvelope(0, 8);
    const near = projectGraphTickEnvelope(1, 8);
    const far = projectGraphTickEnvelope(8, 8);
    const edge = projectGraphTickEnvelope(Number.POSITIVE_INFINITY, 8);
    expect(center).toBe(1);
    expect(near).toBeLessThan(center);
    expect(far).toBeLessThan(near);
    expect(far).toBeCloseTo(Math.exp(-0.5), 6);
    expect(edge).toBe(0);
  });

  it("曲线初始跨度随轮次亚线性增长，并在上下限内", () => {
    expect(projectGraphCurveWidth(1)).toBe(120);
    expect(projectGraphCurveWidth(100)).toBeCloseTo(360, 5);
    expect(projectGraphCurveWidth(10_000)).toBe(640);
  });
});

describe("project graph 自动布局的几何不变量", () => {
  /** 12 条跨会话分支 + 一条 6 轮主线：lane 差最大 11，垂直落差会吃掉水平段。 */
  const wideView = (): ProjectChatGraphView => {
    const sessions: ProjectChatGraphView["sessions"] = [
      {
        id: "s1",
        taskId: null,
        title: "主线会话",
        file: fileOf("s1"),
        cwd: projectCwd,
        modifiedAt: 0,
        startedAt: 0,
        parentId: null,
        lastTurn: "completed",
      },
    ];
    const nodes: ProjectChatGraphView["nodes"] = [];
    for (let index = 1; index <= 6; index += 1) {
      nodes.push({
        nodeKey: `s1:u${index}`,
        sessionId: "s1",
        taskId: null,
        entryId: `u${index}`,
        kind: "user",
        timestamp: index,
        text: `主线第 ${index} 轮`,
        label: null,
        parentEntryId: index === 1 ? null : `u${index - 1}`,
        crossSessionFrom: null,
        onCurrentBranch: true,
        current: index === 6,
        hasReply: true,
        lastTurn: "completed",
      });
    }
    for (let index = 1; index <= 12; index += 1) {
      const id = `s${index + 1}`;
      sessions.push({
        id,
        taskId: null,
        title: `分支会话 ${index}`,
        file: fileOf(id),
        cwd: projectCwd,
        modifiedAt: index,
        startedAt: index,
        parentId: "s1",
        lastTurn: "completed",
      });
      nodes.push({
        nodeKey: `${id}:u1`,
        sessionId: id,
        taskId: null,
        entryId: "u1",
        kind: "user",
        timestamp: 100 + index,
        text: `分支 ${index}`,
        label: null,
        parentEntryId: null,
        crossSessionFrom: "u2",
        onCurrentBranch: false,
        current: false,
        hasReply: true,
        lastTurn: "completed",
      });
    }
    return { cwd: projectCwd, sessions, nodes, edges: [], skippedSessions: 0 };
  };

  it("刻度全部落在水平段的两端留白内，标题宽度为正", () => {
    const layout = layoutProjectChatGraph({ ...wideView(), currentSessionId: "s1" });
    expect(layout.curves.length).toBe(13);
    for (const curve of layout.curves) {
      expect(curve.titleMaxWidth).toBeGreaterThan(0);
      for (const tick of curve.ticks) {
        expect(tick.point.x).toBeGreaterThanOrEqual(curve.tangentX + projectGraphCurveEdgePad - 1e-6);
        expect(tick.point.x).toBeLessThanOrEqual(curve.p1.x - projectGraphCurveEdgePad + 1e-6);
      }
    }
  });

  it("同一分支的子树占连续 lane：兄弟分支不互相穿插", () => {
    const layout = layoutProjectChatGraph({ ...wideView(), currentSessionId: "s1" });
    const mainLanes = new Set(layout.nodes.filter((node) => node.sessionId === "s1").map((node) => node.lane));
    expect([...mainLanes]).toEqual([0]);
    const branchLanes = layout.nodes
      .filter((node) => node.sessionId !== "s1")
      .map((node) => node.lane)
      .sort((a, b) => a - b);
    // 每条分支各占一条 lane，且从 1 起连续，中间不留空洞。
    expect(branchLanes).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
  });
});

describe("sessionBranchSummary", () => {
  it("中文 5 个字截断加省略号", () => {
    expect(sessionBranchSummary("分析会话历史")).toBe("分析会话历…");
    expect(sessionBranchSummary("修复分叉")).toBe("修复分叉");
  });

  it("英文按半个字算：10 个字符", () => {
    expect(sessionBranchSummary("Fix the bug in parser now")).toBe("Fix the bu…");
    expect(sessionBranchSummary("Fix bug")).toBe("Fix bug");
  });

  it("空白折成一个空格；空消息是空串（界面换成「（图片）」）", () => {
    expect(sessionBranchSummary("  a\n\nb\t c ")).toBe("a b c");
    expect(sessionBranchSummary("")).toBe("");
  });
});

describe("project graph 森林与兄弟顺序", () => {
  /** 两张互不相连的根会话（两个连通分量），各一轮。 */
  const forest = (): ProjectChatGraphView => ({
    cwd: projectCwd,
    sessions: ["s1", "s2"].map((id, index) => ({
      id,
      taskId: null,
      title: `会话 ${id}`,
      file: fileOf(id),
      cwd: projectCwd,
      modifiedAt: index,
      startedAt: index,
      parentId: null,
      lastTurn: "completed" as const,
    })),
    nodes: ["s1", "s2"].map((id, index) => ({
      nodeKey: `${id}:u1`,
      sessionId: id,
      taskId: null,
      entryId: "u1",
      kind: "user" as const,
      timestamp: index,
      text: `根 ${id}`,
      label: null,
      parentEntryId: null,
      crossSessionFrom: null,
      onCurrentBranch: true,
      current: true,
      hasReply: true,
      lastTurn: "completed" as const,
    })),
    edges: [],
    skippedSessions: 0,
  });

  it("独立根树之间留 1 个 lane 的间隙，不贴在一起", () => {
    const layout = layoutProjectChatGraph(forest());
    const lanes = layout.nodes.map((node) => node.lane).sort((a, b) => a - b);
    expect(lanes).toEqual([0, 2]);
  });
});
