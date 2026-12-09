// 项目级 Chat Graph 的端到端：侧栏项目头 / 任务行的悬浮入口、显示屏 90% 宽高的弹窗、右键分叉后画布长出新分支、
// 侧栏把新会话缩进在父会话下面（nestForks 的 data-depth）。
// 会话索引 / 图 / 分叉在主进程里用夹具替换，测试只验证界面和 IPC 参数；跨会话聚合本身在
// test/project-chat-graph-layout.test.ts 里用真实会话文件文本覆盖。
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { launchApp, type LaunchedApp } from "./launch.ts";
import type { ProjectId, TaskId, TaskState } from "../../src/shared/ipc.ts";
import { emptySessionToggles } from "../../src/shared/omp-output/toggles.ts";

const project = { id: "pg", path: "E:\\Graph 项目", name: "Graph 项目", hidden: false };
const now = Date.now();
const minute = 60_000;

const graphTask: TaskState = {
  id: "t1" as TaskId,
  projectId: project.id as ProjectId,
  title: "Graph task",
  status: "needs_you",
  unread: false,
  lastTurn: null,
  error: null,
  createdAt: now - 10 * minute,
  updatedAt: now - 5 * minute,
  model: null,
  thinkingLevel: null,
  thinkingLevels: [],
  contextUsage: null,
  sessionUsage: null,
  dialogs: [],
  todoPhases: [],
  cwd: project.path,
  worktreeBranch: null,
  runStartedAt: null,
  fastMode: { enabled: false, active: false },
  slowMode: { supported: false, enabled: false, scope: null },
  goal: null,
  sessionToggles: emptySessionToggles(),
  workspaceDirs: [],
  fallbackModel: null,
  credentialPins: {},
  revivedSubagents: {},
  agentStartedAt: {},
  restartable: false,
  loaderText: null,
  prNumber: null,
  contextCompaction: null,
  composerMode: null,
  extStatuses: [],
  workflows: [],
};

const sessionS1 = {
  id: "s1",
  title: "Graph root session",
  firstPrompt: "Plan the chat graph",
  lastTurn: "completed",
  cwd: project.path,
  projectId: project.id,
  modifiedAt: now - 5 * minute,
  taskId: "t1" as string | null,
  archived: false,
  parentId: null as string | null,
  pinned: false,
};

const sessionS2 = {
  ...sessionS1,
  id: "s2",
  taskId: null as string | null,
  title: "Forked session",
  firstPrompt: "Forked from here",
  modifiedAt: now,
  parentId: "s1",
};

const graphS1 = {
  id: "s1",
  taskId: "t1" as string | null,
  title: sessionS1.title,
  file: "E:\\sessions\\s1.jsonl",
  cwd: project.path,
  modifiedAt: sessionS1.modifiedAt,
  startedAt: now - 10 * minute,
  parentId: null as string | null,
  lastTurn: "completed",
};
const graphS2 = {
  ...graphS1,
  id: "s2",
  taskId: null as string | null,
  title: sessionS2.title,
  file: "E:\\sessions\\s2.jsonl",
  modifiedAt: sessionS2.modifiedAt,
  startedAt: now,
  parentId: "s1",
};

const graphNode = (
  sessionId: string,
  entryId: string,
  text: string,
  parentEntryId: string | null,
  extra: Record<string, unknown> = {},
) => ({
  nodeKey: `${sessionId}:${entryId}`,
  sessionId,
  taskId: sessionId === "s1" ? "t1" : null,
  entryId,
  timestamp: now - 5 * minute,
  text,
  label: null,
  parentEntryId,
  crossSessionFrom: null,
  onCurrentBranch: true,
  current: false,
  lastTurn: "completed",
  ...extra,
});

const initialGraph = {
  cwd: project.path,
  sessions: [graphS1],
  nodes: [
    graphNode("s1", "u1", "Plan the chat graph", null),
    graphNode("s1", "u2", "Add the sidebar entry", "u1"),
    graphNode("s1", "u3", "Polish the layout", "u2", { current: true }),
    graphNode("s1", "u4", "Keep this branch", "u2"),
  ],
  edges: [
    { source: "s1:u1", target: "s1:u2", crossSession: false },
    { source: "s1:u2", target: "s1:u3", crossSession: false },
    { source: "s1:u2", target: "s1:u4", crossSession: false },
  ],
  skippedSessions: 0,
};

async function stubMain(app: LaunchedApp["app"]): Promise<void> {
  await app.evaluate(
    ({ ipcMain }, data) => {
      const stub = (name: string, result: (...args: unknown[]) => unknown) => {
        ipcMain.removeHandler(`studio:${name}`);
        ipcMain.handle(`studio:${name}`, (_event, ...args: unknown[]) => result(...args));
      };
      stub("getAppInfo", () => ({
        version: "0.0.0",
        platform: "win32",
        locale: "en",
        isPackaged: false,
        runtime: { electron: "0", chromium: "0", node: "0" },
        chatsDir: "E:\\不存在的 chats",
      }));
      stub("getShellState", () => ({
        sidebarWidth: 288,
        sidebarCollapsed: false,
        historyOrder: "folder",
        terminalHeight: 280,
        conversationWidth: null,
        folderOrder: [],
      }));
      stub("setShellState", () => undefined);
      stub("listProjects", () => data.projects);
      stub("listTasks", () => [data.task]);
      stub("openTask", () => undefined);
      stub("listSessions", () => data.sessions);
      stub("getProjectChatGraph", () => data.graph);
      const doFork = () => {
        if (data.sessions.some((session) => session.id === "s2")) return { task: data.task, text: "" };
        data.sessions.push(data.s2);
        data.graph.sessions.push(data.graphS2);
        data.graph.nodes.push({
          ...data.forkedNode,
          timestamp: Date.now(),
        });
        data.graph.edges.push({ source: "s1:u2", target: "s2:u1", crossSession: true });
        return { task: data.task, text: "" };
      };
      stub("forkSession", (sessionId, entryId, mode) => {
        if (sessionId !== "s1" || entryId !== "u2" || mode !== "after-answer")
          throw new Error(`unexpected session fork: ${String(sessionId)} ${String(entryId)} ${String(mode)}`);
        return doFork();
      });
      stub("forkTask", (taskId, entryId, mode) => {
        if (taskId !== "t1" || entryId !== "u2" || mode !== "after-answer")
          throw new Error(`unexpected task fork: ${String(taskId)} ${String(entryId)} ${String(mode)}`);
        return doFork();
      });
    },
    {
      projects: [project],
      task: graphTask,
      sessions: [sessionS1],
      graph: initialGraph,
      s2: sessionS2,
      graphS2,
      forkedNode: graphNode("s2", "u1", "Forked from here", null, {
        crossSessionFrom: "u2",
        current: true,
      }),
    },
  );
}

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1440, height: 900 },
] as const) {
  test(`Chat Graph ${viewport.width}×${viewport.height}：侧栏入口、显示屏 90% 弹窗、右键分叉长出新分支并缩进侧栏`, async () => {
    test.setTimeout(90_000);
    const work = await mkdtemp(path.join(os.tmpdir(), "omp chat graph e2e-"));
    const launched = await launchApp({ PI_CODING_AGENT_DIR: path.join(work, "agent") });
    const { app, page } = launched;
    try {
      await page.setViewportSize(viewport);
      await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
      await stubMain(app);
      await page.reload();

      const sidebar = page.getByTestId("sidebar");
      const folder = sidebar.getByRole("region", { name: project.name });
      const dialog = page.getByTestId("chat-graph-dialog");
      await expect(folder).toBeVisible();
      // 项目菜单在左、Chat Graph 居中、＋ 新建任务在右。悬浮后才显示。
      await folder.locator(".sb-group-head").hover();
      const graphButton = page.getByTestId("sidebar-project-graph");
      await expect(graphButton).toBeVisible();
      await expect
        .poll(() => graphButton.evaluate((element) => getComputedStyle(element).getPropertyValue("opacity")))
        .toBe("1");
      const more = folder.locator(".sb-group-more");
      const plus = folder.getByTestId("sidebar-project-new");
      const [moreBox, graphBox, plusBox] = await Promise.all([
        more.boundingBox(),
        graphButton.boundingBox(),
        plus.boundingBox(),
      ]);
      expect(moreBox).not.toBeNull();
      expect(graphBox).not.toBeNull();
      expect(plusBox).not.toBeNull();
      expect(moreBox!.x).toBeLessThan(graphBox!.x);
      expect(graphBox!.x).toBeLessThan(plusBox!.x);

      // 任务行也有同一个入口：打开后这个任务的会话在 lane 0（节点高亮）。
      const taskRow = folder.getByTestId("task-row").filter({ hasText: "Graph task" });
      await expect(taskRow).toBeVisible();
      await taskRow.hover();
      const taskGraph = taskRow.getByTestId("task-chat-graph");
      await expect(taskGraph).toBeVisible();
      await expect
        .poll(() => taskGraph.evaluate((element) => getComputedStyle(element).getPropertyValue("opacity")))
        .toBe("1");
      await taskGraph.click();
      await expect(dialog).toBeVisible();
      await expect(
        page.locator('[data-testid="chat-graph-node"][data-session-id="s1"][data-active="true"]'),
      ).toHaveCount(4);
      await page.getByTestId("chat-graph-dialog-close").click();
      await expect(dialog).toBeHidden();
      await taskRow.getByRole("button", { name: "More actions" }).click();
      await expect(page.getByTestId("task-menu-chat-graph")).toBeVisible();
      await page.keyboard.press("Escape");

      await graphButton.click();
      await expect(dialog).toBeVisible();
      const actual = page.viewportSize();
      expect(actual).not.toBeNull();
      const box = await dialog.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.width).toBeGreaterThanOrEqual(actual!.width * 0.85);
      expect(box!.height).toBeGreaterThanOrEqual(actual!.height * 0.85);
      // 尺寸的百分比是相对显示屏（screen），不是应用视口：90% 显示屏，窗口装不下时夹回视口 - 16。
      const screenBox = (await page.evaluate(
        "({ width: screen.width, height: screen.height, innerWidth: innerWidth, innerHeight: innerHeight })",
      )) as { width: number; height: number; innerWidth: number; innerHeight: number };
      expect(box!.width).toBeCloseTo(Math.min(screenBox.width * 0.9, screenBox.innerWidth - 16), 0);
      expect(box!.height).toBeCloseTo(Math.min(screenBox.height * 0.9, screenBox.innerHeight - 16), 0);
      await expect(page.getByTestId("chat-graph-node")).toHaveCount(4);

      // 右键分叉：after-answer；画布多出 s2 的第一轮，侧栏把新会话缩进在 s1 下面。
      await page.locator('[data-testid="chat-graph-node"][data-entry-id="u2"]').click({ button: "right" });
      const menu = page.getByTestId("chat-graph-menu");
      await expect(menu).toBeVisible();
      await menu.getByRole("menuitem", { name: "Fork from here" }).click();
      await expect(page.getByTestId("chat-graph-node")).toHaveCount(5);
      await expect(page.locator('[data-testid="chat-graph-node"][data-node-key="s2:u1"]')).toBeVisible();

      // 弹窗盖着侧栏：先关掉再检查侧栏。
      await page.getByTestId("chat-graph-dialog-close").click();
      await expect(dialog).toBeHidden();
      await expect(folder.locator(".sb-group-toggle")).toBeVisible();
      // 文件夹可能默认折叠：展开后检查新会话行的缩进。
      if ((await folder.getByTestId("sidebar-session").count()) === 0) await folder.locator(".sb-group-toggle").click();
      const forked = folder.getByTestId("sidebar-session").filter({ hasText: "Forked session" });
      await expect(forked).toHaveAttribute("data-depth", "1");
      await expect(forked).toHaveAttribute("data-testid", "sidebar-session");

      // 历史会话行同样有入口：这条会话自己没有任务，也要能打开同一张项目图并占 lane 0。
      await forked.hover();
      const sessionGraph = forked.getByTestId("session-chat-graph");
      await expect(sessionGraph).toBeVisible();
      await sessionGraph.click();
      await expect(dialog).toBeVisible();
      await expect(
        page.locator('[data-testid="chat-graph-node"][data-session-id="s2"][data-active="true"]'),
      ).toHaveCount(1);
      await page.getByTestId("chat-graph-dialog-close").click();
      await expect(dialog).toBeHidden();
    } finally {
      await launched.close();
      await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
}
