// 项目会话图（Chat Graph）：跨会话聚合（parentSession、坏文件容错）和曲线布局（分支、刻度、分叉锚点、收起、拖拽）。
// 数据全部是内存里的会话文件文本，不读 ~/.omp；会话文件格式和 session-index.test.ts / session-branch-layout.test.ts 一致。
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ProjectChatGraphView, TaskId } from "../src/shared/ipc.ts";
import type { IndexedSession } from "../src/main/history/session-index.ts";
import {
  buildProjectGraphCubic,
  layoutProjectChatGraph,
  projectGraphCurveControls,
  projectGraphCurveLead,
  projectGraphCurveWidth,
  projectGraphLaneHeight,
  projectGraphMinCurveLength,
  projectGraphPad,
  projectGraphPointAtLength,
  projectGraphTangentAtLength,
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
    expect(view.nodes.map((node) => [node.entryId, node.hasReply])).toEqual([
      ["u1", false],
      ["u2", true],
      ["u3", false],
    ]);
  });
});

describe("layoutProjectChatGraph", () => {
  it("每条连续分支一条曲线：根曲线、跨会话子曲线、lane 和精确分叉锚点", async () => {
    const view = await graph();
    const layout = layoutProjectChatGraph({ ...view, currentSessionId: "s1" });
    expect(layout.nodes.map((node) => node.nodeKey)).toEqual(["s1:u1", "s1:u2", "s1:u3", "s2:u1", "s2:u2", "s2:u5"]);
    expect(layout.nodes.map((node) => node.lane)).toEqual([0, 0, 0, 1, 1, 1]);
    expect(layout.nodes.map((node) => node.turn)).toEqual([1, 2, 3, 1, 2, 3]);
    expect(layout.nodes.map((node) => node.turnIndex)).toEqual([1, 2, 3, 1, 2, 3]);
    expect(layout.curves.map((curve) => curve.id)).toEqual(["s1:u1", "s2:u1"]);

    const root = layout.curves[0]!;
    const child = layout.curves[1]!;
    expect(root.nodeKeys).toEqual(["s1:u1", "s1:u2", "s1:u3"]);
    expect(root.parentCurveId).toBeNull();
    expect(child.nodeKeys).toEqual(["s2:u1", "s2:u2", "s2:u5"]);
    expect(child.parentCurveId).toBe(root.id);
    expect(child.anchorNodeKey).toBe("s1:u2");
    expect(child.crossSession).toBe(true);
    // 子曲线起点 = 父曲线第 2 轮刻度坐标（不是近似、不是父曲线端点）。
    const anchor = root.ticks.find((tick) => tick.nodeKey === "s1:u2")!;
    expect(child.p0.x).toBeCloseTo(anchor.point.x, 6);
    expect(child.p0.y).toBeCloseTo(anchor.point.y, 6);
    expect(child.ticks[0]!.u * child.length).toBeCloseTo(projectGraphCurveLead, 3);
    expect(child.ticks.at(-1)!.u * child.length).toBeCloseTo(child.length - 12, 3);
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
    expect(layout.visible).toBe(6);
    expect(layout.total).toBe(6);
  });

  it("同会话分叉另起一条子曲线，父曲线沿当前分支继续；兄弟曲线不会挤在同一 lane", async () => {
    const view = await graph();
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
    expect(layout.nodes.find((node) => node.nodeKey === "s2:u1")?.lane).toBe(2);
  });

  it("收起分叉点：子曲线一起隐藏，父曲线收在锚点；节点记 +N", async () => {
    const view = await graph();
    const layout = layoutProjectChatGraph({ ...view, currentSessionId: "s1" }, new Set(["s1:u2"]));
    expect(layout.nodes.map((node) => node.nodeKey)).toEqual(["s1:u1", "s1:u2"]);
    expect(layout.nodes[1]?.collapsed).toBe(true);
    expect(layout.nodes[1]?.hidden).toBe(4);
    expect(layout.nodes[1]?.branches).toBe(2);
    expect(layout.curves).toHaveLength(1);
    expect(layout.curves[0]?.nodeKeys).toEqual(["s1:u1", "s1:u2"]);
    expect(layout.curves[0]?.ticks).toHaveLength(2);
    expect(layout.visible).toBe(2);
    expect(layout.total).toBe(6);
    expect(layoutProjectChatGraph(view).nodes).toHaveLength(6);
  });

  it("只有一条子分支的节点收起无效", async () => {
    const layout = layoutProjectChatGraph(await graph(), new Set(["s1:u1"]));
    expect(layout.visible).toBe(6);
    expect(layout.nodes[0]?.collapsed).toBe(false);
  });

  it("拖拽只改视图长度：最小跨度生效，父曲线变化后子曲线锚点实时跟随", async () => {
    const view = await graph();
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
    expect(squeezed.curves[0]!.p1.x - squeezed.curves[0]!.p0.x).toBeGreaterThanOrEqual(projectGraphMinCurveLength);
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
      curves: [],
      width: 0,
      height: 0,
      visible: 0,
      total: 0,
    });
  });
});

describe("project graph cubic geometry", () => {
  it("64 段弧长 LUT、水平退化、点/切线参数化", () => {
    const cubic = buildProjectGraphCubic({ x: 0, y: 20 }, { x: 100, y: 20 });
    expect(cubic.samples).toHaveLength(65);
    expect(cubic.length).toBeCloseTo(100, 4);
    expect(projectGraphPointAtLength(cubic, 0)).toEqual({ x: 0, y: 20 });
    const middle = projectGraphPointAtLength(cubic, 50);
    expect(middle.x).toBeCloseTo(50, 4);
    expect(middle.y).toBeCloseTo(20, 4);
    const tangent = projectGraphTangentAtLength(cubic, 50);
    expect(tangent.x).toBeCloseTo(1, 4);
    expect(tangent.y).toBeCloseTo(0, 4);
    const controls = projectGraphCurveControls({ x: 0, y: 100 }, { x: 100, y: 0 });
    expect(controls.c1).toEqual({ x: 22, y: 0 });
    expect(controls.c2).toEqual({ x: 65, y: 0 });
    // 终点在起点上方：起点切向量先向上（屏幕坐标 y 减小），不是先平行一段。
    const bent = buildProjectGraphCubic({ x: 0, y: 100 }, { x: 100, y: 0 });
    expect(projectGraphTangentAtLength(bent, 0).y).toBeLessThan(0);
  });

  it("曲线初始跨度随轮次亚线性增长，并在上下限内", () => {
    expect(projectGraphCurveWidth(1)).toBe(120);
    expect(projectGraphCurveWidth(100)).toBeCloseTo(360, 5);
    expect(projectGraphCurveWidth(10_000)).toBe(640);
  });
});
