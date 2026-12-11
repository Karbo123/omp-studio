// TSP 任务的会话树面板、回溯和分叉（docs/architecture/session-tree.md）：假 omp 回放 omp 18.12.5 录的 fixtures/tsp/session-tree.jsonl
// （`/tree` → activate 用户消息 → 清空预填的输入框），会话文件是 omp 真实产出的 fixtures/omp-session/linear.jsonl。
// 假 omp 只有收到和录制一样的 send / activate / edit 才继续回放，所以"输入框里出现那条消息的文字"本身就证明主进程发对了事件。
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { launchApp, openTaskMenu, openTaskRow, type LaunchedApp } from "./launch.ts";

const root = path.resolve(import.meta.dirname, "..", "..");
const fakeOmp = path.join(root, "test", "fake-omp", "fake-tsp-omp.ts");
const BETA_TEXT = "Reply with exactly: BETA. No tools.";

interface Started {
  launched: LaunchedApp;
  /** 任务的会话文件（测试里往它追加条目，模拟 omp 写 label 条目）。 */
  sessionFile: string;
  /** 假 omp 收到的 TSP 事件（send / activate / edit / select / action）。 */
  received(): Promise<Record<string, unknown>[]>;
  cleanup(): Promise<void>;
}

async function start(
  fixture = "session-tree",
  session = "linear",
  {
    cards = 2,
    transform = (text: string) => text,
    env = () => ({}),
  }: {
    cards?: number;
    transform?(text: string, project: string): string;
    /** 再传给假 omp 的环境变量（拿到会话文件路径后算）。 */
    env?(sessionFile: string): Record<string, string>;
  } = {},
): Promise<Started> {
  const work = await mkdtemp(path.join(os.tmpdir(), "omp tsp tree e2e-"));
  const project = path.join(work, "项目 目录");
  await mkdir(project);
  const sessionFile = path.join(work, "agent", "sessions", "--e2e--", "2026-10-21T18-14-31-448Z_linear.jsonl");
  await mkdir(path.dirname(sessionFile), { recursive: true });
  const text = await readFile(path.join(root, "fixtures", "omp-session", `${session}.jsonl`), "utf8");
  await writeFile(sessionFile, transform(text, project));
  const log = path.join(work, "omp-received.jsonl");
  const launched = await launchApp({
    STUDIO_TEST_OMP: JSON.stringify({
      command: process.execPath,
      args: [fakeOmp, fixture, "--speed=20", `--log=${log}`],
    }),
    PI_CODING_AGENT_DIR: path.join(work, "agent"),
    FAKE_TSP_SESSION_FILE: sessionFile,
    ...env(sessionFile),
  });
  await launched.app.evaluate(({ dialog }, dir) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
  }, project);
  await launched.page.getByTestId("sidebar-open-folder").click();
  await expect(launched.page.getByTestId("empty-state")).toHaveAttribute("data-kind", "project");
  const taskId = await launched.page.evaluate(async () => {
    const [first] = await globalThis.studio.listProjects();
    return (await globalThis.studio.createTask({ projectId: first!.id })).id;
  });
  await openTaskRow(launched.page);
  // 录制是 `--resume` 一个会话：默认两轮、两张用户消息卡片画出来（压缩过的会话 omp 只画压缩点之后的内容，没有用户消息卡片）。
  await expect(launched.page.locator('[data-testid="tsp-view"] [data-role="omp.user"]')).toHaveCount(cards, {
    timeout: 30_000,
  });
  // 会话文件是假 omp 开始回放时报的（OSC omp_session_file）；没报之前打开 /tree，面板读到的是空树，之后也不重读。
  // cards 为 0 时上面的等待立刻就过，机器忙时 /tree 会抢在假 omp 起来之前，所以等主进程认到会话文件。
  await expect
    .poll(
      () => launched.page.evaluate(async (id) => (await globalThis.studio.getSessionTree(id)).nodes.length, taskId),
      { timeout: 30_000 },
    )
    .toBeGreaterThan(0);
  return {
    launched,
    sessionFile,
    async received() {
      const text = await readFile(log, "utf8").catch(() => "");
      return text
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line) as { kind: string; body?: Record<string, unknown> })
        .filter((record) => record.kind === "tsp" && record.body !== undefined)
        .map((record) => record.body as Record<string, unknown>)
        .filter((body) => ["send", "activate", "edit", "select", "action"].includes(String(body["ev"])));
    },
    async cleanup() {
      await launched.close();
      await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
}

test("/tree：studio 的会话树面板列出会话文件里的用户消息；选一条回到它之前，omp 收到 /tree + activate，文字进输入框", async () => {
  test.setTimeout(120_000);
  const { launched, received, cleanup } = await start();
  try {
    const { page } = launched;
    const input = page.getByTestId("composer-input");
    await input.fill("/tree");
    await page.keyboard.press("Enter");
    const panel = page.getByTestId("session-tree");
    await expect(panel).toBeVisible();
    const nodes = panel.getByTestId("session-tree-node");
    await expect(nodes).toHaveCount(4);
    await expect(nodes.nth(0)).toContainText("Reply with exactly: ALPHA. No tools.");
    await expect(nodes.nth(2)).toContainText(BETA_TEXT);
    await expect(nodes.nth(1)).toHaveAttribute("data-kind", "assistant");
    await expect(nodes.nth(1)).toHaveAttribute("aria-selected", "false");
    // Turn 标签只出现在 User Input 的左上角；同一 Turn 的 User Input / AI Output 共用左侧竖线。
    await expect(panel.getByTestId("session-tree-turn")).toHaveText(["Turn 1", "Turn 2"]);
    await expect(panel.getByTestId("session-tree-turn-rail")).toHaveCount(4);
    // 角色微标区分提问与回答；行尾只保留一个 ⋯，不再平铺标签 / 分叉 / 回溯按钮。
    await expect(panel.getByTestId("session-tree-role-user")).toHaveCount(2);
    await expect(panel.getByTestId("session-tree-role-assistant")).toHaveCount(2);
    await expect(panel.getByTestId("session-tree-more")).toHaveCount(4);
    await expect(panel.getByTestId("session-tree-fork")).toHaveCount(0);
    await expect(panel.getByTestId("session-tree-jump")).toHaveCount(0);
    // 最后一条是当前位置（合并后的 AI Output），光标停在它上面。
    await expect(nodes.nth(3)).toHaveAttribute("data-current", "true");
    await expect(nodes.nth(3)).toHaveAttribute("aria-selected", "true");

    await nodes.nth(2).click();
    await expect.poll(() => launched.app.evaluate(({ clipboard }) => clipboard.readText())).toBe(BETA_TEXT);
    await expect(page.getByTestId("toasts")).toContainText("已复制");
    // ⋯ 菜单收纳完整操作；选择“不包含当前节点”，保留旧的回溯到消息之前行为。
    await nodes.nth(2).hover();
    await nodes.nth(2).getByTestId("session-tree-more").click();
    await expect(page.getByTestId("session-tree-menu")).toBeVisible();
    // User 节点只有“回到此条消息之前”一种回溯：不再提供“包含此条消息”的下拉项。
    await expect(page.getByTestId("session-tree-rewind")).toBeVisible();
    await expect(page.getByTestId("session-tree-rewind-include")).toHaveCount(0);
    await expect(page.getByTestId("session-tree-rewind-exclude")).toHaveCount(0);
    // User 节点只有"回到这条消息之前"一种分叉；含此条消息会把这一轮的 AI 回答带进新会话。
    await expect(page.getByTestId("session-tree-fork")).toBeVisible();
    await expect(page.getByTestId("session-tree-fork-include")).toHaveCount(0);
    await expect(page.getByTestId("session-tree-fork-exclude")).toHaveCount(0);
    await expect(page.getByTestId("session-tree-label-edit")).toBeVisible();
    await expect(page.getByTestId("session-tree-copy-message")).toBeVisible();
    await page.getByTestId("session-tree-rewind").click();
    await expect(panel).toHaveCount(0);
    await expect(input).toHaveValue(BETA_TEXT, { timeout: 2_000 });
    expect(await received()).toEqual([
      { ev: "send", sf: "s:1", id: "j.line/input", text: "/tree" },
      { ev: "activate", sf: "s:1", id: "s.^picker", item: "b772c2f5" },
      { ev: "edit", sf: "s:1", id: "j.line/input", from: 0, to: 35, text: "", cursor: 0, len: 35 },
    ]);
    // omp 回溯后只重画到新叶子：只剩 ALPHA 一张卡片；再打开面板，叶子在 ALPHA 上。
    await expect(page.locator('[data-testid="tsp-view"] [data-role="omp.user"]')).toHaveCount(1);
    await input.fill("/tree");
    await page.keyboard.press("Enter");
    await expect(panel.getByTestId("session-tree-node").nth(1)).toHaveAttribute("data-current", "true");
    await expect(panel.getByTestId("session-tree-node").nth(2)).toHaveAttribute("data-branch", "false");
  } finally {
    await cleanup();
  }
});

test("⋯ 菜单的「跳转至此」包含当前节点：AI Output 回溯 activate 它自己，不把消息文字放回输入框", async () => {
  test.setTimeout(120_000);
  const { launched, received, cleanup } = await start("session-tree-answer");
  try {
    const { page } = launched;
    await page.getByTestId("composer-input").fill("/tree");
    await page.keyboard.press("Enter");
    const panel = page.getByTestId("session-tree");
    const nodes = panel.getByTestId("session-tree-node");
    await expect(nodes).toHaveCount(4);
    await nodes.nth(1).hover();
    await nodes.nth(1).getByTestId("session-tree-more").click();
    // AI Output 只保留「含这条回答」的回溯；不含回答要操作它上面的 User 节点。
    await expect(page.getByTestId("session-tree-rewind-include")).toBeVisible();
    await expect(page.getByTestId("session-tree-rewind-exclude")).toHaveCount(0);
    await expect(page.getByTestId("session-tree-rewind")).toHaveCount(0);
    // AI Output 保留两项分叉：含这条回答 / 不含这条回答。
    await expect(page.getByTestId("session-tree-fork-include")).toBeVisible();
    await expect(page.getByTestId("session-tree-fork-exclude")).toBeVisible();
    await expect(page.getByTestId("session-tree-fork")).toHaveCount(0);
    await page.getByTestId("session-tree-rewind-include").click();
    await expect(panel).toHaveCount(0, { timeout: 30_000 });
    await expect(page.getByTestId("composer-input")).toHaveValue("");
    expect((await received()).map((event) => event["ev"])).toEqual(["send", "activate"]);
    expect((await received())[1]).toMatchObject({ item: "42095935" });
  } finally {
    await cleanup();
  }
});

test("复制多行 User Input：点击行复制完整原文，保留换行而不只复制第一行", async () => {
  test.setTimeout(120_000);
  const { launched, cleanup } = await start("session-tree", "linear", {
    transform: (text) =>
      text.replace('"text":"Reply with exactly: ALPHA. No tools."', '"text":"First line\\nSecond line"'),
  });
  try {
    const { page } = launched;
    await page.getByTestId("composer-input").fill("/tree");
    await page.keyboard.press("Enter");
    const panel = page.getByTestId("session-tree");
    await panel.getByTestId("session-tree-node").nth(0).click();
    await expect.poll(() => launched.app.evaluate(({ clipboard }) => clipboard.readText())).toContain("First line");
    const copied = await launched.app.evaluate(({ clipboard }) => clipboard.readText());
    expect(copied).toContain("\nSecond line");
  } finally {
    await cleanup();
  }
});

test("用户消息上 omp 的回退图标：studio 接管，打开会话树面板并对准那条消息，不把 rewind 发给 omp", async () => {
  test.setTimeout(120_000);
  const { launched, received, cleanup } = await start();
  try {
    const { page } = launched;
    const first = page.locator('[data-testid="tsp-view"] [data-role="omp.user"]').nth(0);
    await first.hover();
    await first.locator('[data-role="omp.user.tool"][title^="Rewind"]').click();
    const panel = page.getByTestId("session-tree");
    await expect(panel).toBeVisible();
    // 点的是第一张卡片：光标在第一条用户消息（不是最后一条）。
    await expect(panel.getByTestId("session-tree-node").nth(0)).toHaveAttribute("aria-selected", "true");
    expect(await received()).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
  } finally {
    await cleanup();
  }
});

test("任务菜单（顶栏 ⋯）里的会话树：打开当前任务的会话树面板，光标在最后一条用户消息，不给 omp 发事件", async () => {
  test.setTimeout(120_000);
  const { launched, received, cleanup } = await start();
  try {
    const { page } = launched;
    await expect(page.locator('[data-testid="tsp-view"] [data-role="omp.user"]')).toHaveCount(2, { timeout: 30_000 });
    await openTaskMenu(page);
    await page.getByRole("menuitem", { name: "会话树" }).click();
    const panel = page.getByTestId("session-tree");
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId("session-tree-node").nth(3)).toHaveAttribute("aria-selected", "true");
    expect(await received()).toEqual([]);
  } finally {
    await cleanup();
  }
});

test("窗口很矮时任务菜单不出窗：最高到窗口底，最后一项滚过去能点到", async () => {
  test.setTimeout(120_000);
  const { launched, cleanup } = await start();
  try {
    const { page } = launched;
    await expect(page.locator('[data-testid="tsp-view"] [data-role="omp.user"]')).toHaveCount(2, { timeout: 30_000 });
    await page.setViewportSize({ width: 1000, height: 300 });
    await openTaskMenu(page);
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    const box = (await menu.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(300);
    const last = menu.getByRole("menuitem").last();
    await last.scrollIntoViewIfNeeded();
    const lastBox = (await last.boundingBox())!;
    expect(lastBox.y + lastBox.height).toBeLessThanOrEqual(300);
  } finally {
    await cleanup();
  }
});

test('分叉：⋯ 菜单里点"从这里新建会话"新建任务并选中，新会话文件只到分叉点（不带废弃分支），文字在新任务的输入框里；原任务还在', async () => {
  test.setTimeout(120_000);
  const { launched, received, cleanup, sessionFile } = await start();
  try {
    const { page } = launched;
    const input = page.getByTestId("composer-input");
    const original = await readFile(sessionFile, "utf8");
    await input.fill("/tree");
    await page.keyboard.press("Enter");
    const panel = page.getByTestId("session-tree");
    await expect(panel).toBeVisible();
    await panel.getByTestId("session-tree-node").nth(2).hover();
    await panel.getByTestId("session-tree-node").nth(2).getByTestId("session-tree-more").click();
    await page.getByTestId("session-tree-fork").click();
    await expect(panel).toHaveCount(0, { timeout: 30_000 });
    await expect(page.getByTestId("task-row")).toHaveCount(2);
    await expect(page.getByTestId("composer-input")).toHaveValue(BETA_TEXT, { timeout: 20_000 });
    // 被选中的是新任务（侧栏第二行之外的那个）：它的标题记着分叉。
    await expect(page.locator('[data-testid="task-row"][data-selected="true"]')).toHaveCount(1);
    // 新进程不用再移动叶子：studio 起进程前就写好了裁剪过的会话文件，omp 一个 /tree 都没收到
    // （composer 里的 /tree 是 studio 自己的命令，不发给 omp）。
    expect(await received()).toEqual([]);
    // 原会话文件一个字节没变；新文件在同一目录里，只保留到 BETA 之前。
    expect(await readFile(sessionFile, "utf8")).toBe(original);
    const dir = path.dirname(sessionFile);
    const created = (await readdir(dir)).filter((name) => name !== path.basename(sessionFile));
    expect(created).toHaveLength(1);
    const forked = await readFile(path.join(dir, created[0] as string), "utf8");
    expect(forked).not.toContain("b772c2f5");
    expect(JSON.parse(forked.split("\n")[1] as string)).toMatchObject({
      parentSession: sessionFile,
      forkedAt: "a6b4e493",
    });
  } finally {
    await cleanup();
  }
});

test("分叉：用户消息悬停按钮行里 studio 加的分叉按钮，和面板里的分叉同一条路（新任务选中、文字进输入框、omp 不收 /tree）", async () => {
  test.setTimeout(120_000);
  const { launched, received, cleanup } = await start();
  try {
    const { page } = launched;
    const second = page.locator('[data-testid="tsp-view"] [data-role="omp.user"]').nth(1);
    await second.hover();
    // 按钮排在 omp 自己的复制、回退后面。
    const fork = second.getByTestId("tsp-user-fork");
    await expect(fork).toBeVisible();
    await fork.click();
    await expect(page.getByTestId("task-row")).toHaveCount(2, { timeout: 30_000 });
    await expect(page.getByTestId("composer-input")).toHaveValue(BETA_TEXT, { timeout: 20_000 });
    await expect(page.locator('[data-testid="task-row"][data-selected="true"]')).toHaveCount(1);
    expect(await received()).toEqual([]);
  } finally {
    await cleanup();
  }
});

test("编辑：用户消息悬停按钮行里 studio 加的编辑按钮，只把文字放进输入框、焦点在输入框；不回溯（omp 不收任何事件），对话和任务都不变", async () => {
  test.setTimeout(120_000);
  const { launched, received, cleanup } = await start();
  try {
    const { page } = launched;
    const cards = page.locator('[data-testid="tsp-view"] [data-role="omp.user"]');
    const second = cards.nth(1);
    await second.hover();
    const edit = second.getByTestId("tsp-user-edit");
    await expect(edit).toBeVisible();
    await expect(edit).not.toHaveAttribute("aria-disabled", "true");
    await edit.focus();
    await page.keyboard.press("Enter");
    const input = page.getByTestId("composer-input");
    await expect(input).toHaveValue(BETA_TEXT);
    await expect(input).toBeFocused();
    // 不回溯：两条用户消息都还在，omp 什么也没收到，还是原来的任务，面板没打开。
    await expect(cards).toHaveCount(2);
    expect(await received()).toEqual([]);
    await expect(page.getByTestId("task-row")).toHaveCount(1);
    await expect(page.getByTestId("session-tree")).toHaveCount(0);
  } finally {
    await cleanup();
  }
});

test("回答下方用量行上 studio 的分叉（一直显示）：最后一条回答 = 新会话文件保留整条链，新进程不收任何事件；新任务选中、输入框空着", async () => {
  test.setTimeout(120_000);
  const { launched, received, cleanup } = await start();
  try {
    const { page } = launched;
    // 录制是 --resume：两轮的用量行都是 studio 补的，每行复制图标后面跟着纯文本、分叉两个按钮，不用悬停也看得见。
    const usage = page.locator('[data-testid="tsp-view"] [data-role="omp.turn.usage"]');
    await expect(usage).toHaveCount(2, { timeout: 30_000 });
    await expect(usage.nth(1).locator('[data-role="omp.turn.copy"] + [data-studio-answer="copy-plain"]')).toBeVisible();
    const fork = usage.nth(1).getByTestId("tsp-answer-fork");
    await expect(fork).toBeVisible();
    await expect(fork).toHaveAttribute("aria-label", "从这条回答之后分叉出新任务");
    await expect(fork).not.toHaveAttribute("aria-disabled", "true");
    await fork.click();
    await expect(page.getByTestId("task-row")).toHaveCount(2, { timeout: 30_000 });
    await expect(page.locator('[data-testid="task-row"][data-selected="true"]')).toHaveCount(1);
    await expect(page.getByTestId("composer-input")).toHaveValue("");
    // 新进程里两轮都在（--fork 整份复制，叶子就在这条回答上）。
    await expect(page.locator('[data-testid="tsp-view"] [data-role="omp.user"]')).toHaveCount(2, { timeout: 30_000 });
    expect(await received()).toEqual([]);
  } finally {
    await cleanup();
  }
});

test("回答下方用量行上的分叉：更早的回答 → 新会话文件只到这条回答，输入框空着、omp 不收 /tree", async () => {
  test.setTimeout(120_000);
  const { launched, received, cleanup, sessionFile } = await start("session-tree-answer");
  try {
    const { page } = launched;
    const usage = page.locator('[data-testid="tsp-view"] [data-role="omp.turn.usage"]');
    await expect(usage).toHaveCount(2, { timeout: 30_000 });
    await usage.nth(0).getByTestId("tsp-answer-fork").click();
    await expect(page.getByTestId("task-row")).toHaveCount(2, { timeout: 30_000 });
    await expect(page.locator('[data-testid="task-row"][data-selected="true"]')).toHaveCount(1);
    await expect(page.getByTestId("composer-input")).toHaveValue("");
    // 新会话文件只保留到 ALPHA 的回答（42095935）：BETA 那一轮不在里面，进程也不用再 /tree。
    const dir = path.dirname(sessionFile);
    const created = async () =>
      (await readdir(dir)).filter((name) => name.endsWith(".jsonl") && name !== path.basename(sessionFile));
    await expect.poll(async () => (await created()).length).toBe(1);
    const forked = await readFile(path.join(dir, (await created())[0] as string), "utf8");
    expect(forked).not.toContain("b772c2f5");
    expect(JSON.parse(forked.split("\n")[1] as string)).toMatchObject({ forkedAt: "42095935" });
    expect(await received()).toEqual([]);
  } finally {
    await cleanup();
  }
});

test("回溯并摘要：勾选面板底部的开关再选一条消息，omp 收到 select + action summarize（它自己的 Shift+Enter），文字进输入框", async () => {
  test.setTimeout(120_000);
  const { launched, received, cleanup } = await start("session-tree-summarize", "prompt");
  try {
    const { page } = launched;
    const input = page.getByTestId("composer-input");
    await input.fill("/tree");
    await page.keyboard.press("Enter");
    const panel = page.getByTestId("session-tree");
    await expect(panel).toBeVisible();
    await panel.getByTestId("session-tree-summarize").check();
    await panel.getByTestId("session-tree-node").nth(2).hover();
    await panel.getByTestId("session-tree-node").nth(2).getByTestId("session-tree-more").click();
    await page.getByTestId("session-tree-rewind").click();
    await expect(panel).toHaveCount(0, { timeout: 30_000 });
    await expect(input).toHaveValue(BETA_TEXT, { timeout: 20_000 });
    expect((await received()).map((event) => event["ev"])).toEqual(["send", "select", "action", "edit"]);
  } finally {
    await cleanup();
  }
});

test("压缩过的会话：压缩点是分隔节点（带压缩前 token 数、不能回溯）；悬停一条用户消息提示会离开几轮；搜索框按文字过滤，Esc 先清搜索再关面板", async () => {
  test.setTimeout(120_000);
  // omp 18.12.5 录的 compaction.keepRecentTokens=5 + /compact：重新 --resume 后 omp 只画压缩点之后的内容，没有用户消息卡片。
  const { launched, received, cleanup } = await start("session-tree-compacted", "compacted", { cards: 0 });
  try {
    const { page } = launched;
    await page.getByTestId("composer-input").fill("/tree");
    await page.keyboard.press("Enter");
    const panel = page.getByTestId("session-tree");
    await expect(panel).toBeVisible();
    const nodes = panel.getByTestId("session-tree-node");
    await expect(nodes).toHaveCount(5);
    const compaction = nodes.nth(4);
    await expect(compaction).toHaveAttribute("data-kind", "compaction");
    await expect(compaction).toHaveAttribute("data-current", "true");
    await expect(compaction).toContainText("8,934");
    // 两条用户消息 + 两条 AI Output + 压缩点都只有一个 ⋯；点压缩点什么也不发生。
    await expect(panel.getByTestId("session-tree-more")).toHaveCount(5);
    await compaction.click();
    await expect(panel).toBeVisible();
    expect(await received()).toEqual([]);

    // 回溯提示：回到 ALPHA 之前，当前对话里 ALPHA、BETA 两轮离开；回到 BETA 之前只有 BETA。
    const discard = panel.getByTestId("session-tree-discard");
    await nodes.nth(0).hover();
    await expect(discard).toHaveAttribute("data-count", "2");
    await nodes.nth(2).hover();
    await expect(discard).toHaveAttribute("data-count", "1");

    // 搜索：按消息文字过滤（不分大小写）；没有匹配时提示；Esc 先清搜索。
    const search = panel.getByTestId("session-tree-search");
    await search.fill("beta");
    await expect(nodes).toHaveCount(2);
    await expect(nodes.first()).toContainText(BETA_TEXT);
    await search.fill("zzz");
    await expect(panel.getByTestId("session-tree-nomatch")).toBeVisible();
    await search.press("Escape");
    await expect(search).toHaveValue("");
    await expect(nodes).toHaveCount(5);
    await expect(panel).toBeVisible();
    await search.press("Escape");
    await expect(panel).toHaveCount(0);
  } finally {
    await cleanup();
  }
});

// 同一份录制里 omp 回溯（activate ALPHA）后整段重画对话：旧节点全删，"Session compacted 1 time" 跟着没了，
// 新的状态行 "Navigated to selected point" 停在重画后的位置。原来锚点没了的状态行被挪到对话最底下、一直挂着。
test("回溯重画对话后，之前的 omp 状态行随旧节点消失，不挂到对话最底下", async () => {
  test.setTimeout(120_000);
  const { launched, cleanup } = await start("session-tree-compacted", "compacted", { cards: 0 });
  try {
    const { page } = launched;
    const notes = page.getByTestId("tsp-status-note");
    await expect(notes).toHaveText(["Session compacted 1 time"]);
    const input = page.getByTestId("composer-input");
    await input.fill("/tree");
    await page.keyboard.press("Enter");
    const panel = page.getByTestId("session-tree");
    await panel.getByTestId("session-tree-node").nth(0).hover();
    await panel.getByTestId("session-tree-node").nth(0).getByTestId("session-tree-more").click();
    await page.getByTestId("session-tree-rewind").click();
    await expect(panel).toHaveCount(0, { timeout: 30_000 });
    await expect(notes).toHaveText(["Navigated to selected point"]);
  } finally {
    await cleanup();
  }
});

test("回溯时摘要过的会话：branch_summary 是树里的摘要节点（徽标 + 摘要第一句），不能回溯；搜索也搜得到它", async () => {
  test.setTimeout(120_000);
  const { launched, cleanup } = await start("session-tree-summarize", "summarized");
  try {
    const { page } = launched;
    await page.getByTestId("composer-input").fill("/tree");
    await page.keyboard.press("Enter");
    const panel = page.getByTestId("session-tree");
    const nodes = panel.getByTestId("session-tree-node");
    await expect(nodes).toHaveCount(5);
    const summary = nodes.nth(4);
    await expect(summary).toHaveAttribute("data-kind", "branch_summary");
    await expect(summary.getByTestId("session-tree-summary-badge")).toBeVisible();
    await expect(summary).toContainText('The user requested a single, exact response: "BETA".');
    await panel.getByTestId("session-tree-search").fill("exact response");
    await expect(nodes).toHaveCount(1);
    await expect(nodes.first()).toHaveAttribute("data-kind", "branch_summary");
  } finally {
    await cleanup();
  }
});

test("打标签（omp 18.12.6 录制）：⋯ 菜单里的标签 → 输入框 Enter，omp 收到 /tree → select → label → edit → label-save，之后树里那条消息带标签；搜索也搜标签", async () => {
  test.setTimeout(120_000);
  const labeled = await readFile(path.join(root, "fixtures", "omp-session", "labeled.jsonl"), "utf8");
  const labelRow = labeled.split("\n").find((row) => row.includes('"type":"label"')) as string;
  const { launched, sessionFile, received, cleanup } = await start("session-tree-label", "labeled", {
    cards: 0,
    // 录制是打标签之前的状态：会话文件里还没有 label 条目（omp 在 label-save 时才写它）。
    transform: (text) =>
      text
        .split("\n")
        .filter((row) => !row.includes('"type":"label"'))
        .join("\n"),
  });
  try {
    const { page } = launched;
    await page.getByTestId("composer-input").fill("/tree");
    await page.keyboard.press("Enter");
    const panel = page.getByTestId("session-tree");
    const nodes = panel.getByTestId("session-tree-node");
    await expect(nodes).toHaveCount(2);
    await expect(panel.getByTestId("session-tree-label")).toHaveCount(0);
    await nodes.first().hover();
    await nodes.first().getByTestId("session-tree-more").click();
    await page.getByTestId("session-tree-label-edit").click();
    const input = panel.getByTestId("session-tree-label-input");
    await expect(input).toBeFocused();
    await input.fill("my label");
    // 假 omp 不会写会话文件：模拟 omp 在 label-save 时追加 label 条目（面板在主进程驱动完之后重读树）。
    await appendFile(sessionFile, `${labelRow}\n`);
    await input.press("Enter");
    await expect(panel.getByTestId("session-tree-label")).toHaveText("my label", { timeout: 30_000 });
    await expect(input).toHaveCount(0);
    expect(await received()).toEqual([
      { ev: "send", sf: "s:1", id: "j.line/input", text: "/tree" },
      { ev: "select", sf: "s:1", id: "s.^picker", item: "93021031" },
      { ev: "action", sf: "s:1", id: "s.^picker", act: "label" },
      { ev: "edit", sf: "s:1", id: "t", from: 0, to: 0, text: "my label", cursor: 8, len: 0 },
      { ev: "action", sf: "s:1", id: "s.^picker", act: "label-save" },
    ]);
    await panel.getByTestId("session-tree-search").fill("my lab");
    await expect(nodes).toHaveCount(1);
  } finally {
    await cleanup();
  }
});

// omp 19.2.1 实测录制（fixtures/tsp/rewind-19.jsonl）：两轮 ALPHA / BETA 之后点 omp 自己的"Edit & resend"（BETA 卡片上的
// `edit-turn` 图标）：omp 把会话搬到一个新文件（头里 parentSession = 原文件路径，OSC omp_session_file 报新文件），状态行
// "Rewound 1 turn in a new session" 带 Undo 按钮；点 Undo 发 `action undo`，omp 回到原文件（再报一次 OSC）。
// 侧栏里这个任务始终只有一行：离开的文件记在任务上，不另列成历史会话。
test("omp 19 的回溯换新会话文件：状态行带 Undo 按钮，点了发 action undo；前后侧栏只有任务这一行，离开的文件不另列", async () => {
  test.setTimeout(120_000);
  let original = "";
  let rewindFile = "";
  const sessionText = { current: "" };
  const { launched, received, cleanup } = await start("rewind-19", "linear", {
    cards: 0,
    transform: (text, project) => {
      sessionText.current = text.replace('"cwd":"C:/work/project"', `"cwd":${JSON.stringify(project)}`);
      return sessionText.current;
    },
    env: (sessionFile) => {
      original = sessionFile;
      rewindFile = path.join(path.dirname(sessionFile), "2026-10-21T18-20-00-000Z_rewound.jsonl");
      return { FAKE_TSP_REWIND_FILE: rewindFile };
    },
  });
  try {
    const { page } = launched;
    const input = page.getByTestId("composer-input");
    const cards = page.locator('[data-testid="tsp-view"] [data-role="omp.user"]');
    for (const [word, count] of [
      ["ALPHA", 1],
      ["BETA", 2],
    ] as const) {
      await input.fill(`Reply with exactly the word ${word}. No tools.`);
      await page.keyboard.press("Enter");
      await expect(cards).toHaveCount(count, { timeout: 30_000 });
    }
    // omp 回溯时才建新文件：只留 ALPHA 那一轮，头里 parentSession 是原文件路径（omp 19.2.1 实测的格式）。
    const lines = sessionText.current.trimEnd().split("\n");
    const header = JSON.parse(lines[1]!) as Record<string, unknown>;
    await writeFile(
      rewindFile,
      [
        lines[0],
        JSON.stringify({ ...header, id: "01a15fac-0518-70e8-83a4-c77fcf3265ff", parentSession: original }),
        ...lines.slice(
          2,
          lines.findIndex((line) => line.includes('"id":"b772c2f5"')),
        ),
      ].join("\n") + "\n",
    );
    const taskId = await page.evaluate(async () => (await globalThis.studio.listTasks())[0]!.id);
    const sessions = page.getByTestId("sidebar-session");
    await expect(page.getByTestId("task-row")).toHaveCount(1);

    await cards.nth(1).hover();
    await page.locator('[data-testid="tsp-view"] [data-id="main/5/tools/edit"]').click();
    const undo = page
      .getByTestId("tsp-status-note")
      .filter({ hasText: "Rewound 1 turn in a new session" })
      .getByTestId("tsp-status-note-action");
    await expect(undo).toHaveText("Undo", { timeout: 30_000 });
    // 任务跟到了 omp 报的文件，并且会话列表按这之后的记录重扫过（任务的会话在列表里）时：没有没挂在任务上的会话。
    const followed = (file: string) =>
      page.evaluate(
        async ([id, wanted]) => {
          if ((await globalThis.studio.getTaskSessionRef(id))?.sessionFile !== wanted) return "not followed";
          const all = await globalThis.studio.listSessions(null);
          return all
            .filter((s) => s.taskId !== id && !s.archived)
            .map((s) => s.firstPrompt ?? s.id)
            .join(" | ");
        },
        [taskId, file] as const,
      );
    await expect.poll(() => followed(rewindFile), { timeout: 30_000 }).toBe("");
    await expect(page.getByTestId("task-row")).toHaveCount(1);
    await expect(sessions).toHaveCount(0);

    await undo.click();
    await expect(undo).toHaveCount(0);
    await expect(page.getByTestId("tsp-status-note").filter({ hasText: "Rewind undone" })).toHaveCount(1, {
      timeout: 30_000,
    });
    expect((await received()).filter((event) => event["ev"] === "action")).toEqual([
      { ev: "action", sf: "s:1", id: "main/5/tools/edit", act: "edit-turn" },
      { ev: "action", sf: "s:1", id: "main/5~1", act: "undo" },
    ]);
    // 回到原文件；刚才的新文件同样不另列。
    await expect.poll(() => followed(original), { timeout: 30_000 }).toBe("");
    await expect(page.getByTestId("task-row")).toHaveCount(1);
    await expect(sessions).toHaveCount(0);
  } finally {
    await cleanup();
  }
});
