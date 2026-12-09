// 项目会话图（Chat Graph）：跨会话聚合（parentSession、坏文件容错）和横向布局（lane、x、收起、摘要）。
// 数据全部是内存里的会话文件文本，不读 ~/.omp；会话文件格式和 session-index.test.ts / session-branch-layout.test.ts 一致。
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ProjectChatGraphView, TaskId } from "../src/shared/ipc.ts";
import type { IndexedSession } from "../src/main/history/session-index.ts";
import {
  layoutProjectChatGraph,
  projectGraphLaneHeight,
  projectGraphNodeWidth,
  projectGraphPad,
  projectGraphStepX,
} from "../src/shared/project-chat-graph-layout.ts";
import { buildProjectChatGraph, type ProjectChatGraphDeps } from "../src/main/history/project-chat-graph.ts";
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

describe("buildProjectChatGraph", () => {
  it("跨会话分叉：parentSession 是父会话文件路径时接到两份文件共有的最后一条用户消息", async () => {
    const view = await graph();
    expect(view.sessions.map((session) => session.id)).toEqual(["s1", "s2"]);
    expect(view.sessions[1]?.parentId).toBe("s1");
    expect(view.nodes.map((node) => node.nodeKey)).toEqual(["s1:u1", "s1:u2", "s1:u3", "s2:u1", "s2:u2", "s2:u5"]);
    // 压缩点不单独成节点，u2 仍接在最近的上一条用户消息 u1 上。
    expect(view.nodes.find((node) => node.nodeKey === "s1:u2")?.parentEntryId).toBe("u1");
    expect(view.nodes.find((node) => node.nodeKey === "s2:u1")?.crossSessionFrom).toBe("u2");
    expect(view.edges).toContainEqual({ source: "s1:u2", target: "s2:u1", crossSession: true });
    expect(view.edges.filter((edge) => edge.crossSession)).toHaveLength(1);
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
});

describe("layoutProjectChatGraph", () => {
  it("当前会话在 lane 0，跨会话分叉向下开新 lane；x 按会话起点向右推进，节点不重叠", async () => {
    const view = await graph();
    const layout = layoutProjectChatGraph({ ...view, currentSessionId: "s1" });
    expect(layout.nodes.map((node) => node.nodeKey)).toEqual(["s1:u1", "s1:u2", "s1:u3", "s2:u1", "s2:u2", "s2:u5"]);
    expect(layout.nodes.map((node) => node.lane)).toEqual([0, 0, 0, 1, 1, 1]);
    expect(layout.nodes.map((node) => node.x)).toEqual([
      projectGraphPad,
      projectGraphPad + projectGraphStepX,
      projectGraphPad + 2 * projectGraphStepX,
      projectGraphPad + 2 * projectGraphStepX,
      projectGraphPad + 3 * projectGraphStepX,
      projectGraphPad + 4 * projectGraphStepX,
    ]);
    expect(layout.nodes.map((node) => node.y)).toEqual(
      layout.nodes.map((node) => projectGraphPad + node.lane * projectGraphLaneHeight),
    );
    // 同 x 的节点在不同 lane；同一 lane 的节点 x 递增。
    for (const a of layout.nodes)
      for (const b of layout.nodes) if (a !== b && a.x === b.x) expect(a.lane === b.lane && a.y === b.y).toBe(false);
    expect(layout.nodes[0]?.branches).toBe(1);
    expect(layout.nodes[1]?.branches).toBe(2);
    expect(layout.edges).toContainEqual({
      source: "s1:u2",
      target: "s2:u1",
      lane: 1,
      crossSession: true,
      onCurrentBranch: true,
    });
    expect(layout.width).toBe(projectGraphPad + 4 * projectGraphStepX + projectGraphNodeWidth + projectGraphPad);
    expect(layout.height).toBe(projectGraphPad * 2 + projectGraphLaneHeight + 46);
    expect(layout.visible).toBe(6);
    expect(layout.total).toBe(6);
  });

  it("同一次分叉的兄弟节点在同一列、不同 lane，连线不穿过中间分支的节点", async () => {
    const view = await graph();
    const branch = { ...view.nodes[2]!, nodeKey: "s1:u4", entryId: "u4", parentEntryId: "u2", current: false };
    view.nodes.splice(3, 0, branch);
    view.edges.push({ source: "s1:u2", target: "s1:u4", crossSession: false });
    const layout = layoutProjectChatGraph({ ...view, currentSessionId: "s1" });
    const third = layout.nodes.find((node) => node.nodeKey === "s1:u3");
    const fourth = layout.nodes.find((node) => node.nodeKey === "s1:u4");
    expect(fourth?.x).toBe(third?.x);
    expect(fourth?.lane).toBe(1);
    expect(third?.lane).toBe(0);
    expect(layout.edges.find((edge) => edge.target === "s1:u4")?.lane).toBe(1);
  });

  it("收起分叉点：同会话和跨会话的子孙一起隐藏，x 重新排，节点上记 +N", async () => {
    const view = await graph();
    const layout = layoutProjectChatGraph({ ...view, currentSessionId: "s1" }, new Set(["s1:u2"]));
    expect(layout.nodes.map((node) => node.nodeKey)).toEqual(["s1:u1", "s1:u2"]);
    expect(layout.nodes[1]?.collapsed).toBe(true);
    expect(layout.nodes[1]?.hidden).toBe(4);
    expect(layout.nodes[1]?.branches).toBe(2);
    expect(layout.nodes.map((node) => node.x)).toEqual([projectGraphPad, projectGraphPad + projectGraphStepX]);
    expect(layout.edges).toEqual([
      { source: "s1:u1", target: "s1:u2", lane: 0, crossSession: false, onCurrentBranch: true },
    ]);
    expect(layout.visible).toBe(2);
    expect(layout.total).toBe(6);
    expect(layoutProjectChatGraph(view).nodes).toHaveLength(6);
  });

  it("只有一条子分支的节点收起无效", async () => {
    const layout = layoutProjectChatGraph(await graph(), new Set(["s1:u1"]));
    expect(layout.visible).toBe(6);
    expect(layout.nodes[0]?.collapsed).toBe(false);
  });

  it("摘要中文 5 字、英文 10 字符截断", async () => {
    const layout = layoutProjectChatGraph(await graph());
    expect(layout.nodes.find((node) => node.nodeKey === "s1:u1")?.summary).toBe("这是一个很…");
    expect(layout.nodes.find((node) => node.nodeKey === "s1:u2")?.summary).toBe("Fix the bu…");
  });

  it("没有节点（或空图）时画布是空的", async () => {
    const view: ProjectChatGraphView = { cwd: projectCwd, sessions: [], nodes: [], edges: [], skippedSessions: 0 };
    expect(layoutProjectChatGraph(view)).toEqual({
      nodes: [],
      edges: [],
      width: 0,
      height: 0,
      visible: 0,
      total: 0,
    });
  });
});
