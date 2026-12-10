// 项目级 Chat Graph 的端到端：侧栏入口、显示屏 90% 宽高弹窗、宏观看分支曲线、搜索命中刻度后打开卡片并分叉、
// 拖拽端点改长度后重置、侧栏把新会话缩进在父会话下面。
// 会话索引 / 图 / 分叉在主进程里用夹具替换，测试只验证界面和 IPC 参数；跨会话聚合和曲线几何在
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
  kind: "user",
  timestamp: now - 5 * minute,
  text,
  label: null,
  parentEntryId,
  crossSessionFrom: null,
  onCurrentBranch: true,
  current: false,
  hasReply: true,
  lastTurn: "completed",
  ...extra,
});

const initialGraph = {
  cwd: project.path,
  sessions: [graphS1],
  nodes: [
    graphNode("s1", "u1", "Plan the chat graph", null),
    graphNode("s1", "a1", "AI reply", "u1", { kind: "assistant", hasReply: true }),
    graphNode("s1", "u2", "Add the sidebar entry", "a1", { label: "milestone" }),
    graphNode("s1", "u3", "Polish the layout", "u2", { current: true }),
    graphNode("s1", "u4", "Keep this branch", "u2", { onCurrentBranch: false }),
  ],
  edges: [
    { source: "s1:u1", target: "s1:a1", crossSession: false },
    { source: "s1:a1", target: "s1:u2", crossSession: false },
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
        if (sessionId !== "s1" || entryId !== "u2" || mode !== "at-entry")
          throw new Error(`unexpected session fork: ${String(sessionId)} ${String(entryId)} ${String(mode)}`);
        return doFork();
      });
      stub("forkTask", (taskId, entryId, mode) => {
        if (taskId !== "t1" || entryId !== "u2" || mode !== "at-entry")
          throw new Error(`unexpected task fork: ${String(taskId)} ${String(entryId)} ${String(mode)}`);
        return doFork();
      });
      stub("labelTreeEntry", () => undefined);
      stub("branchTask", () => ({ text: "" }));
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
  test(`Chat Graph ${viewport.width}×${viewport.height}：曲线、搜索刻度、卡片分叉、拖拽重置和侧栏入口`, async () => {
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

      // 任务行不再单独放悬浮 Chat Graph 按钮；入口在行尾 ⋯ 菜单里。
      const taskRow = folder.getByTestId("task-row").filter({ hasText: "Graph task" });
      await expect(taskRow).toBeVisible();
      await taskRow.hover();
      await expect(taskRow.getByTestId("task-chat-graph")).toHaveCount(0);
      await taskRow.getByRole("button", { name: "More actions" }).click();
      await page.getByTestId("task-menu-chat-graph").click();
      await expect(dialog).toBeVisible();
      // 初始两条曲线：主线 s1:u1 和 u2 分出的 s1:u4。
      await expect(page.getByTestId("chat-graph-curve")).toHaveCount(2);
      await expect(page.getByTestId("chat-graph-session-title")).toHaveCount(2);
      // 常态只画曲线，不画任何轮次刻度；刻度在选中分支并悬停后才出现。
      await expect(page.getByTestId("chat-graph-tick")).toHaveCount(0);
      await expect(page.getByTestId("chat-graph-node-label")).toContainText("milestone");
      // AI Output 也是图上的节点；点开时卡片标记 assistant。
      await page.getByTestId("chat-graph-search").fill("AI reply");
      const aiTick = page.getByTestId("chat-graph-search-tick");
      await expect(aiTick).toHaveCount(1);
      await aiTick.click({ force: true });
      const aiCard = page.getByTestId("chat-graph-card");
      await expect(aiCard).toHaveAttribute("data-node-kind", "assistant");
      await expect(aiCard.getByTestId("chat-graph-rewind-more")).toBeVisible();
      await expect(aiCard.getByTestId("chat-graph-fork-after-more")).toBeVisible();
      // 活动任务节点的“跳转至此”已足够；打开会话只留给未挂载的历史会话。
      await expect(aiCard.getByTestId("chat-graph-open")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await page.getByTestId("chat-graph-search").fill("");
      const showAll = page.getByTestId("chat-graph-show-all");
      await expect(showAll).toBeVisible();
      // "显示全部"现在是开关式按钮：选中态看 aria-pressed。
      await expect(showAll).toHaveAttribute("aria-pressed", "false");

      // 会话文件的 title 可能为空 / 过期；任务标题优先，且任务标题变化会实时覆盖。
      await expect(page.getByTestId("chat-graph-session-title").first()).toContainText("Graph task");
      const rootCurve = page.locator('[data-testid="chat-graph-curve"][data-curve-id="s1:u1"]');
      const oldBranch = page.locator('[data-testid="chat-graph-curve"][data-curve-id="s1:u4"]');
      await expect(rootCurve).toHaveCount(1);
      await expect(oldBranch).toHaveCount(1);
      // 同 session 的旧 tree 分支：同色、未激活，实线/虚线由 active 决定。
      await expect(rootCurve).toHaveAttribute("data-active", "true");
      await expect(oldBranch).not.toHaveAttribute("data-active");
      expect(await rootCurve.getAttribute("data-color-hue")).toBe(await oldBranch.getAttribute("data-color-hue"));
      const rootDashes = await rootCurve
        .getByTestId("chat-graph-segment")
        .evaluateAll((paths) =>
          paths.map((path) =>
            (path as unknown as { getAttribute(name: string): string | null }).getAttribute("stroke-dasharray"),
          ),
        );
      const oldDashes = await oldBranch
        .getByTestId("chat-graph-segment")
        .evaluateAll((paths) =>
          paths.map((path) =>
            (path as unknown as { getAttribute(name: string): string | null }).getAttribute("stroke-dasharray"),
          ),
        );
      expect(rootDashes.length).toBeGreaterThan(0);
      expect(rootDashes.every((dash) => dash === null)).toBe(true);
      expect(oldDashes.length).toBeGreaterThan(0);
      expect(oldDashes.every((dash) => dash !== null)).toBe(true);
      // 端点常态可见，并覆盖更大的透明拖拽热区。
      const handles = rootCurve.getByTestId("chat-graph-handle");
      const handleHits = rootCurve.getByTestId("chat-graph-handle-hit");
      await expect(handles).toHaveCount(2);
      await expect(handleHits).toHaveCount(2);
      const [visibleRadius, hitRadius] = await Promise.all([
        handles.first().getAttribute("r"),
        handleHits.first().getAttribute("r"),
      ]);
      expect(Number(hitRadius)).toBeGreaterThan(Number(visibleRadius));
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
      const screenBox = (await page.evaluate(
        "({ width: screen.width, height: screen.height, innerWidth: innerWidth, innerHeight: innerHeight })",
      )) as { width: number; height: number; innerWidth: number; innerHeight: number };
      expect(box!.width).toBeCloseTo(Math.min(screenBox.width * 0.9, screenBox.innerWidth - 16), 0);
      expect(box!.height).toBeCloseTo(Math.min(screenBox.height * 0.9, screenBox.innerHeight - 16), 0);
      await expect(page.getByTestId("chat-graph-curve")).toHaveCount(2);

      // 搜索命中刻度绕过鼠标半径常驻显示；点它选中分支、锁定卡片，端点拖拽手柄出现。
      await page.getByTestId("chat-graph-search").fill("Add the sidebar");
      const searchTick = page.getByTestId("chat-graph-search-tick");
      await expect(searchTick).toHaveCount(1);
      await searchTick.click({ force: true });
      await expect(page.locator('[data-testid="chat-graph-curve"][data-curve-id="s1:u1"]')).toHaveAttribute(
        "data-selected",
        "true",
      );
      await expect(page.locator('[data-testid="chat-graph-handle"][data-curve-id="s1:u1"]')).toHaveCount(2);
      const card = page.getByTestId("chat-graph-card");
      await expect(card).toBeVisible();
      await expect(card).toContainText("Turn 2");
      await expect(card.getByTestId("chat-graph-card-text")).toContainText("Add the sidebar entry");
      await expect(card.getByTestId("chat-graph-fork-after")).toBeEnabled();

      // Esc 先关卡片、再取消分支选中；两次都不关闭对话框。
      await page.keyboard.press("Escape");
      await expect(card).toBeHidden();
      await expect(dialog).toBeVisible();
      await expect(page.locator('[data-testid="chat-graph-curve"][data-curve-id="s1:u1"]')).toHaveAttribute(
        "data-selected",
        "true",
      );
      await page.keyboard.press("Escape");
      await expect(page.locator('[data-testid="chat-graph-curve"][data-curve-id="s1:u1"]')).not.toHaveAttribute(
        "data-selected",
        "true",
      );
      await expect(dialog).toBeVisible();
      // 重新选中同一轮，继续验证拖拽与分叉。
      await expect(searchTick).toHaveCount(1);
      await searchTick.click({ force: true });
      await expect(card).toBeVisible();

      // 拖拽主线终点：手动偏移落盘；点「自动布局」清掉偏移并重新 fit。
      const endHandle = page.locator('[data-testid="chat-graph-handle-hit"][data-curve-id="s1:u1"][data-end="end"]');
      const before = await endHandle.boundingBox();
      expect(before).not.toBeNull();
      await page.mouse.move(before!.x + before!.width / 2, before!.y + before!.height / 2);
      await page.mouse.down();
      await page.mouse.move(before!.x + 80, before!.y + before!.height / 2, { steps: 4 });
      await page.mouse.up();
      const autoLayout = page.getByTestId("chat-graph-auto-layout");
      await expect(autoLayout).toBeEnabled();
      await autoLayout.click();

      // 收起子分支：只剩主线曲线和锚点上的 +N 标记；点标记展开。
      await page.getByTestId("chat-graph-more").click();
      await page
        .getByTestId("chat-graph-card-menu")
        .getByText(/Collapse child branches/)
        .click();
      await expect(page.getByTestId("chat-graph-curve")).toHaveCount(1);
      const collapsed = page.getByTestId("chat-graph-collapsed");
      await expect(collapsed).toHaveCount(1);
      await collapsed.click();
      await expect(page.getByTestId("chat-graph-curve")).toHaveCount(2);

      // 卡片分叉（包含当前节点）：新曲线出现，弹窗关闭，侧栏把新会话缩进在 s1 下面。
      await card.getByTestId("chat-graph-fork-after").click();
      await expect(dialog).toBeHidden();
      await expect(folder.locator(".sb-group-toggle")).toBeVisible();
      if ((await folder.getByTestId("sidebar-session").count()) === 0) await folder.locator(".sb-group-toggle").click();
      const forked = folder.getByTestId("sidebar-session").filter({ hasText: "Forked session" });
      await expect(forked).toHaveAttribute("data-depth", "1");

      // 再打开：跨会话子曲线出现在图上；历史会话行入口仍能打开同一张图。
      await graphButton.click();
      await expect(dialog).toBeVisible();
      await expect(page.getByTestId("chat-graph-curve")).toHaveCount(3);
      const forkedCurve = page.locator('[data-testid="chat-graph-curve"][data-curve-id="s2:u1"]');
      await expect(forkedCurve).toHaveCount(1);
      // fork 出的新 session 也是激活路径：实线，颜色与 s1 不同。
      await expect(forkedCurve).toHaveAttribute("data-active", "true");
      const forkedDashes = await forkedCurve
        .getByTestId("chat-graph-segment")
        .evaluateAll((paths) =>
          paths.map((path) =>
            (path as unknown as { getAttribute(name: string): string | null }).getAttribute("stroke-dasharray"),
          ),
        );
      expect(forkedDashes.length).toBeGreaterThan(0);
      expect(forkedDashes.every((dash) => dash === null)).toBe(true);
      expect(await forkedCurve.getAttribute("data-color-hue")).not.toBe(await rootCurve.getAttribute("data-color-hue"));
      await page.getByTestId("chat-graph-dialog-close").click();
      await expect(dialog).toBeHidden();

      await forked.hover();
      const sessionGraph = forked.getByTestId("session-chat-graph");
      await expect(sessionGraph).toBeVisible();
      await sessionGraph.click();
      await expect(dialog).toBeVisible();
      await expect(page.getByTestId("chat-graph-curve")).toHaveCount(3);
    } finally {
      await launched.close();
      await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
}

test("Chat Graph wide：10 条分支的宏观曲线和选中分支卡片不压线", async () => {
  test.setTimeout(90_000);
  const work = await mkdtemp(path.join(os.tmpdir(), "omp chat graph wide e2e-"));
  const launched = await launchApp({ PI_CODING_AGENT_DIR: path.join(work, "agent") });
  const { app, page } = launched;
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
    await stubMain(app);
    const nodes = Array.from({ length: 12 }, (_, index) =>
      graphNode("s1", `u${index + 1}`, `base turn ${index + 1}`, index === 0 ? null : `u${index}`, {
        current: index === 11,
      }),
    );
    const edges = Array.from({ length: 11 }, (_, index) => ({
      source: `s1:u${index + 1}`,
      target: `s1:u${index + 2}`,
      crossSession: false,
    }));
    const sessions = [graphS1];
    for (let branch = 1; branch <= 9; branch += 1) {
      const sessionId = `b${branch}`;
      sessions.push({
        ...graphS1,
        id: sessionId,
        taskId: null,
        title: `Branch ${branch}`,
        file: `E:\\sessions\\${sessionId}.jsonl`,
        parentId: "s1",
        modifiedAt: now + branch,
        startedAt: now + branch,
      });
      nodes.push(
        graphNode(sessionId, "u1", `branch ${branch} turn 1`, null, {
          crossSessionFrom: `u${branch}`,
          onCurrentBranch: false,
          current: false,
        }),
        graphNode(sessionId, "u2", `branch ${branch} turn 2`, "u1", {
          onCurrentBranch: false,
          current: false,
        }),
        graphNode(sessionId, "u3", `branch ${branch} turn 3`, "u2", {
          onCurrentBranch: false,
          current: false,
        }),
      );
      edges.push(
        { source: `s1:u${branch}`, target: `${sessionId}:u1`, crossSession: true },
        { source: `${sessionId}:u1`, target: `${sessionId}:u2`, crossSession: false },
        { source: `${sessionId}:u2`, target: `${sessionId}:u3`, crossSession: false },
      );
    }
    const wide = { cwd: project.path, sessions, nodes, edges, skippedSessions: 0 };
    await app.evaluate(({ ipcMain }, graph) => {
      ipcMain.removeHandler("studio:getProjectChatGraph");
      ipcMain.handle("studio:getProjectChatGraph", () => graph);
    }, wide);
    await page.reload();
    const folder = page.getByTestId("sidebar").getByRole("region", { name: project.name });
    await folder.locator(".sb-group-head").hover();
    await page.getByTestId("sidebar-project-graph").click();
    const dialog = page.getByTestId("chat-graph-dialog");
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId("chat-graph-curve")).toHaveCount(10);
    await page.getByTestId("chat-graph-search").fill("branch 5");
    const tick = page.getByTestId("chat-graph-search-tick");
    await expect(tick).toHaveCount(3);
    await tick.first().click({ force: true });
    await expect(page.getByTestId("chat-graph-card")).toBeVisible();
  } finally {
    await launched.close();
    await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
