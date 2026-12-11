// TSP 任务的会话树、回溯、分叉（docs/architecture/session-tree.md）：任务池 + TspRunner + 假 omp（fake-tsp-omp 回放 omp 18.12.5 录的
// fixtures/tsp/session-tree.jsonl：`/tree` → activate 用户消息 → 清空预填的输入框）。会话文件是 fixtures/omp-session 里 omp 真实产出的那份。
import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ProjectId, StudioSettings, TaskId, TaskState } from "../src/shared/ipc.ts";
import { TaskPool } from "../src/main/tasks/task-pool.ts";
import { TaskRegistry, type TaskRecord } from "../src/main/tasks/task-registry.ts";
import { buildTspArgs } from "../src/main/omp/launch-args.ts";
import { parseSessionEntries } from "../src/main/tsp/session-tree-file.ts";
import { TspSessionTree, type TspSessionTreeHost } from "../src/main/tasks/tsp-session-tree.ts";
import type { TspSession } from "../src/main/tsp/tsp-session.ts";
import type { TspTreePicker } from "../src/shared/tsp/session-tree.ts";

const root = path.resolve(import.meta.dirname, "..");
const fakeTsp = path.join(root, "test", "fake-omp", "fake-tsp-omp.ts");
const ALPHA = "beac8e08";
const BETA = "b772c2f5";
let scratch: string;
let projectDir: string;

beforeAll(async () => {
  scratch = await mkdtemp(path.join(os.tmpdir(), "omp-studio-tsp-tree-"));
  projectDir = path.join(scratch, "project");
  await mkdir(projectDir);
});
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

const settings: StudioSettings = {
  locale: "zh-CN",
  theme: "system",
  reduceMotion: false,
  enterWhileRunning: "steer",
  soundOnDone: false,
  copyOnSelect: true,
  toolHeadsOnly: false,
  groupToolCalls: true,
  showPreCompactionHistory: true,
  terminalShell: null,
  proxy: null,
  fontSize: 15,
  yoloConfirmed: false,
  petEnabled: false,
  petTalk: false,
  promptEnhance: { style: "polish", customInstruction: "", includeHistory: true, includeGit: false },
  backdrop: "theme",
  backdropStrength: "medium",
  customBackdrop: null,
  glass: false,
};

interface Launch {
  taskId: TaskId;
  sessionFile: string | null;
  forkFrom: string | null;
  args: string[];
}

interface Harness {
  pool: TaskPool;
  registry: TaskRegistry;
  projectId: ProjectId;
  launches: Launch[];
  log: string;
  /** 假 omp 报告的会话文件（FAKE_TSP_SESSION_FILE）；null = 不报告。 */
  sessionFile: { current: string | null };
  /** 假 omp 回放的录制（fixtures/tsp/<名字>.jsonl）。 */
  fixture: { current: string };
  states: TaskState[];
  /** 再传给假 omp 的环境变量（如回溯换到的文件 FAKE_TSP_REWIND_FILE）。 */
  env: { current: Record<string, string> };
}

const pools: TaskPool[] = [];
let counter = 0;

async function harness(): Promise<Harness> {
  counter += 1;
  const states: TaskState[] = [];
  const registry = new TaskRegistry(path.join(await mkdtemp(path.join(scratch, "ud-")), "tasks.json"));
  const launches: Launch[] = [];
  const log = path.join(scratch, `omp-log-${counter}.jsonl`);
  const sessionFile: { current: string | null } = { current: null };
  const fixture = { current: "session-tree" };
  const env: { current: Record<string, string> } = { current: {} };
  const pool = new TaskPool({
    registry,
    getSettings: async () => settings,
    events: {
      state: (state) => states.push(state),
      notice: () => {},
      taskRemoved: () => {},
      tspBatch: () => {},
    },
    listModels: async () => [],
    newTaskDefaults: async () => ({ model: null, thinkingLevel: null, ompDefault: null }),
    tsp: {
      buildLaunch: async (record: TaskRecord, project) => {
        launches.push({
          taskId: record.id,
          sessionFile: record.sessionFile,
          forkFrom: record.forkFrom ?? null,
          // 和 runtime.ts 里同一个参数拼法：恢复用 --resume，分叉用 --fork。
          args: buildTspArgs({
            cwd: project.path,
            resumeSessionFile: record.sessionFile,
            forkSessionFile: record.forkFrom ?? null,
          }),
        });
        // 真 omp 报的是它自己打开的会话文件：--resume 的那个（分叉出来的新文件也是它），
        // 没有会话文件的任务才用夹具里的固定路径模拟"omp 新建了一个文件"。
        const reported = record.sessionFile ?? sessionFile.current;
        return {
          command: process.execPath,
          args: [fakeTsp, fixture.current, "--speed=100", `--log=${log}`],
          cwd: record.worktreePath ?? project.path,
          env: {
            ...process.env,
            ...(reported !== null && { FAKE_TSP_SESSION_FILE: reported }),
            ...env.current,
          },
        };
      },
      session: {
        appVersion: "9.9.9",
        appearance: () => ({ dark: true, reduceMotion: false }),
        assignJob: () => () => undefined,
      },
    },
  });
  pools.push(pool);
  await pool.init();
  const project = await pool.ensureProject(projectDir);
  return { pool, registry, projectId: project.id, launches, log, sessionFile, fixture, states, env };
}

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.shutdown()));
});

async function until<T>(read: () => T | null | undefined | false, what: string): Promise<T> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    // 假 omp 在另一个进程里，它的收件记录只能轮询文件（同 task-tsp.test.ts）。
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** 假 omp（另一个进程）的收件记录里用户操作（不含 ack）。 */
function received(log: string): Record<string, unknown>[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { kind: string; body?: Record<string, unknown> })
    .filter((record) => record.kind === "tsp" && record.body !== undefined)
    .map((record) => record.body as Record<string, unknown>)
    .filter((body) => ["send", "activate", "edit", "select", "action"].includes(String(body["ev"])));
}

/** 起一个有会话文件的 TSP 任务：会话文件是 omp 产出的 linear.jsonl 的副本（放在假 agent 目录里）。 */
async function taskWithSession(h: Harness, session = "linear"): Promise<{ id: TaskId; file: string }> {
  const file = path.join(scratch, `agent-${counter}`, "sessions", "--e2e--", "2026-10-21T18-14-31-448Z_linear.jsonl");
  await mkdir(path.dirname(file), { recursive: true });
  await copyFile(path.join(root, "fixtures", "omp-session", `${session}.jsonl`), file);
  h.sessionFile.current = file;
  const created = await h.pool.createTask({ projectId: h.projectId });
  await until(() => h.states.findLast((s) => s.id === created.id && s.status === "idle"), "the task to be idle");
  await until(() => h.registry.findTask(created.id)?.sessionFile === file, "the session file to be recorded");
  return { id: created.id, file };
}

/** 同 taskWithSession，但会话文件内容由测试直接给（工具调用链等 omp 录制里没有的形状）。 */
async function taskWithSessionText(h: Harness, text: string): Promise<{ id: TaskId; file: string }> {
  counter += 1;
  const file = path.join(scratch, `agent-${counter}`, "sessions", "--e2e--", "2026-12-11T00-00-00-000Z_tool.jsonl");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${text}\n`);
  h.sessionFile.current = file;
  const created = await h.pool.createTask({ projectId: h.projectId });
  await until(() => h.states.findLast((s) => s.id === created.id && s.status === "idle"), "the task to be idle");
  await until(() => h.registry.findTask(created.id)?.sessionFile === file, "the session file to be recorded");
  return { id: created.id, file };
}

describe("getSessionTree（TSP：只读会话文件）", () => {
  it("读 omp 的会话文件建树，不拉起进程也行；还没有会话文件时 nodes 为空", async () => {
    const h = await harness();
    const { id } = await taskWithSession(h);
    const { nodes } = await h.pool.getSessionTree(id);
    expect(nodes.map((node) => [node.entryId, node.indent, node.current])).toEqual([
      [ALPHA, 0, false],
      ["42095935", 0, false],
      [BETA, 0, false],
      ["b05cb500", 0, true],
    ]);

    // 没有会话文件的任务（omp 没报告文件）：空树，不报错。
    h.sessionFile.current = null;
    const blank = await h.pool.createTask({ projectId: h.projectId });
    expect(await h.pool.getSessionTree(blank.id)).toEqual({ nodes: [] });
  }, 60_000);
});

describe("branchTask（TSP：驱动 omp 自己的 /tree）", () => {
  it("send /tree → activate 那条用户消息 → 清空 omp 预填的输入框；返回会话文件里的完整文字；之后树里的当前位置跟着变", async () => {
    const h = await harness();
    const { id } = await taskWithSession(h);
    const result = await h.pool.branchTask(id, BETA);
    expect(result).toEqual({ text: "Reply with exactly: BETA. No tools.", summarized: false });
    expect(received(h.log)).toEqual([
      { ev: "send", sf: "s:1", id: "j.line/input", text: "/tree" },
      { ev: "activate", sf: "s:1", id: "s.^picker", item: BETA },
      { ev: "edit", sf: "s:1", id: "j.line/input", from: 0, to: 35, text: "", cursor: 0, len: 35 },
    ]);
    // 回溯不新建会话文件，任务仍记原来的。
    expect(h.registry.findTask(id)?.sessionFile).toBe(h.sessionFile.current);
    // 叶子在 BETA 的父条目（ALPHA 的回答）：BETA 不在当前分支，ALPHA 的回答是当前。
    const { nodes } = await h.pool.getSessionTree(id);
    expect(
      nodes.filter((node) => node.kind === "user").map((node) => [node.entryId, node.onCurrentBranch, node.current]),
    ).toEqual([
      [ALPHA, true, false],
      [BETA, false, false],
    ]);
  }, 60_000);

  it("选择器默认开在 Branches 图时，目标用户消息不在 items 里：切到 All 再 activate", async () => {
    const h = await harness();
    h.fixture.current = "session-tree-branches";
    const { id } = await taskWithSession(h);
    expect(await h.pool.branchTask(id, BETA)).toEqual({
      text: "Reply with exactly: BETA. No tools.",
      summarized: false,
    });
    expect(received(h.log)).toEqual([
      { ev: "send", sf: "s:1", id: "j.line/input", text: "/tree" },
      { ev: "action", sf: "s:1", id: "s.^picker", act: "tab", value: "all" },
      { ev: "activate", sf: "s:1", id: "s.^picker", item: BETA },
      { ev: "edit", sf: "s:1", id: "j.line/input", from: 0, to: 35, text: "", cursor: 0, len: 35 },
    ]);
    const { nodes } = await h.pool.getSessionTree(id);
    expect(nodes.filter((node) => node.kind === "user").map((node) => [node.entryId, node.current])).toEqual([
      [ALPHA, false],
      [BETA, false],
    ]);
  }, 60_000);

  it("不在这个会话里的条目被拒绝，不往 omp 发任何东西", async () => {
    const h = await harness();
    const { id } = await taskWithSession(h);
    await expect(h.pool.branchTask(id, "nope")).rejects.toThrow(/not in this session/);
    expect(received(h.log)).toEqual([]);
  }, 60_000);
});

describe("工具调用链：User → Assistant(toolCall) → toolResult → Assistant(text)", () => {
  const TOOL_TEXT = "Reply with exactly: BETA. No tools.";
  const sessionText = (): string =>
    [
      {
        type: "session",
        version: 3,
        id: "01a27000-0000-7000-8000-000000000000",
        timestamp: "2026-12-11T00:00:00.000Z",
        cwd: projectDir,
      },
      {
        type: "model_change",
        id: "m1",
        parentId: null,
        timestamp: "2026-12-11T00:00:00.000Z",
        model: "deepseek/deepseek-v4-flash",
      },
      {
        type: "message",
        id: BETA,
        parentId: "m1",
        timestamp: "2026-12-11T00:00:01.000Z",
        message: { role: "user", content: [{ type: "text", text: TOOL_TEXT }] },
      },
      {
        type: "message",
        id: "tc1",
        parentId: BETA,
        timestamp: "2026-12-11T00:00:02.000Z",
        message: { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }] },
      },
      {
        type: "message",
        id: "tr1",
        parentId: "tc1",
        timestamp: "2026-12-11T00:00:03.000Z",
        message: { role: "toolResult", content: [{ type: "toolResult", toolCallId: "call-1", content: [] }] },
      },
      {
        type: "message",
        id: "at1",
        parentId: "tr1",
        timestamp: "2026-12-11T00:00:04.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "done" }] },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n");

  it("before-entry 停在整轮回答之前的用户消息上，不把工具调用 / 工具结果留在新文件末尾", async () => {
    const h = await harness();
    const { id } = await taskWithSessionText(h, sessionText());
    const { task } = await h.pool.forkTask(id, "at1", "before-entry");
    const newFile = h.registry.findTask(task.id)?.sessionFile ?? "";
    expect(parseSessionEntries(readFileSync(newFile, "utf8")).map((entry) => entry.id)).toEqual(["m1", BETA]);
  }, 60_000);

  it("at-entry 仍保留整轮回答；不存在的条目在 at-entry / before-entry 都拒绝", async () => {
    const h = await harness();
    const { id } = await taskWithSessionText(h, sessionText());
    const included = await h.pool.forkTask(id, "at1", "at-entry");
    const includedFile = h.registry.findTask(included.task.id)?.sessionFile ?? "";
    expect(parseSessionEntries(readFileSync(includedFile, "utf8")).map((entry) => entry.id)).toEqual([
      "m1",
      BETA,
      "tc1",
      "tr1",
      "at1",
    ]);
    const before = h.registry.listTasks().length;
    await expect(h.pool.forkTask(id, "nope", "at-entry")).rejects.toThrow(/not in this session/);
    await expect(h.pool.forkTask(id, "nope", "before-entry")).rejects.toThrow(/not in this session/);
    expect(h.registry.listTasks()).toHaveLength(before);
  }, 60_000);

  it("AI Output 只接受 include=true（不含回答要操作 User 节点）；User 节点 include=true 直接拒绝", async () => {
    const h = await harness();
    const { id } = await taskWithSessionText(h, sessionText());
    await expect(h.pool.branchTask(id, BETA, false, true)).rejects.toThrow(/include=false/);
    await expect(h.pool.branchTask(id, "at1", false, false)).rejects.toThrow(/include=true/);
    expect(received(h.log)).toEqual([]);
  }, 60_000);
});

describe("labelTreeEntry（TSP：驱动 omp /tree 的 Shift+L 打标签，omp 18.12.6 录制）", () => {
  const LABELED = "93021031";

  it("send /tree → select → action label → edit 填字 → action label-save → Esc 关选择器；omp 写 label 条目后树里带标签", async () => {
    const h = await harness();
    h.fixture.current = "session-tree-label";
    const { id, file } = await taskWithSession(h, "labeled");
    // 录制是打标签之前的状态：去掉文件里的 label 条目（omp 在 label-save 时才写它）。
    const full = readFileSync(file, "utf8");
    const rows = full.split("\n");
    const labelRow = rows.find((row) => row.includes('"type":"label"')) as string;
    await writeFile(file, rows.filter((row) => row !== labelRow).join("\n"));
    expect((await h.pool.getSessionTree(id)).nodes[0]).not.toHaveProperty("label");

    await h.pool.labelTreeEntry(id, LABELED, " my label ");
    expect(received(h.log)).toEqual([
      { ev: "send", sf: "s:1", id: "j.line/input", text: "/tree" },
      { ev: "select", sf: "s:1", id: "s.^picker", item: LABELED },
      { ev: "action", sf: "s:1", id: "s.^picker", act: "label" },
      { ev: "edit", sf: "s:1", id: "t", from: 0, to: 0, text: "my label", cursor: 8, len: 0 },
      { ev: "action", sf: "s:1", id: "s.^picker", act: "label-save" },
    ]);
    expect(readFileSync(h.log, "utf8")).toContain('"kind":"keys"');

    await writeFile(file, full);
    expect((await h.pool.getSessionTree(id)).nodes[0]).toMatchObject({ entryId: LABELED, label: "my label" });
  }, 60_000);

  it("不存在的条目被拒绝，不往 omp 发任何东西", async () => {
    const h = await harness();
    const { id } = await taskWithSession(h);
    await expect(h.pool.labelTreeEntry(id, "nope", "x")).rejects.toThrow(/cannot be labelled/);
    expect(received(h.log)).toEqual([]);
  }, 60_000);
});

describe("回溯时的摘要提示、摘要、压缩过的会话（omp 18.12.5 录制）", () => {
  const SPROMPT_A = "5bc4a7a2";
  const SPROMPT_B = "6f8bf37c";

  it('branchSummary.enabled 打开：选了用户消息后 omp 弹"Summarize branch?"，studio 答 No summary（item 0），不超时', async () => {
    const h = await harness();
    h.fixture.current = "session-tree-prompt";
    const { id } = await taskWithSession(h, "prompt");
    expect(await h.pool.branchTask(id, SPROMPT_B)).toEqual({
      text: "Reply with exactly: BETA. No tools.",
      summarized: false,
    });
    expect(received(h.log)).toEqual([
      { ev: "send", sf: "s:1", id: "j.line/input", text: "/tree" },
      { ev: "activate", sf: "s:1", id: "s.^picker", item: SPROMPT_B },
      { ev: "activate", sf: "s:1", id: "t.^picker", item: "0" },
      { ev: "edit", sf: "s:1", id: "j.line/input", from: 0, to: 35, text: "", cursor: 0, len: 35 },
    ]);
  }, 60_000);

  it("summarize=true：选择器里 select + action summarize（omp 的 Shift+Enter），不走摘要提示；返回 summarized:true", async () => {
    const h = await harness();
    h.fixture.current = "session-tree-summarize";
    const { id } = await taskWithSession(h, "prompt");
    expect(await h.pool.branchTask(id, SPROMPT_B, true)).toEqual({
      text: "Reply with exactly: BETA. No tools.",
      summarized: true,
    });
    expect(received(h.log)).toEqual([
      { ev: "send", sf: "s:1", id: "j.line/input", text: "/tree" },
      { ev: "select", sf: "s:1", id: "s.^picker", item: SPROMPT_B },
      { ev: "action", sf: "s:1", id: "s.^picker", act: "summarize" },
      { ev: "edit", sf: "s:1", id: "j.line/input", from: 0, to: 35, text: "", cursor: 0, len: 35 },
    ]);
  }, 60_000);

  it("压缩过的会话：回溯到压缩点之前的消息照常成功；树里列出压缩前后所有用户消息", async () => {
    const h = await harness();
    h.fixture.current = "session-tree-compacted";
    const { id } = await taskWithSession(h, "compacted");
    expect(
      (await h.pool.getSessionTree(id)).nodes
        .filter((node) => node.kind !== "assistant")
        .map((node) => [node.entryId, node.kind, node.current]),
    ).toEqual([
      [SPROMPT_A, "user", false],
      [SPROMPT_B, "user", false],
      ["7e4ee1fd", "compaction", true],
    ]);
    expect(await h.pool.branchTask(id, SPROMPT_A)).toMatchObject({ text: "Reply with exactly: ALPHA. No tools." });
    expect(received(h.log).map((event) => event["ev"])).toEqual(["send", "activate", "edit"]);
  }, 60_000);
});

describe("rewindAt：AI Output 的 include 约束与已有叶子覆盖", () => {
  let treeCase = 0;

  /** 只验证 TspSessionTree 的决策：/tree 的文档等待用预设回复，不启动 omp。 */
  function harness(file: string) {
    const events: Record<string, unknown>[] = [];
    const picker: TspTreePicker = {
      sf: "s:1",
      id: "s.^picker",
      items: ["u1", "a1"],
      current: ["a1"],
      actions: [],
      tabs: [],
    };
    const replies: unknown[] = [picker, "closed", true, picker, "closed", true];
    const session = {
      sendEvent: (event: Record<string, unknown>) => events.push(event),
      sendKeys: () => undefined,
      document: {},
    } as unknown as TspSession;
    const host: TspSessionTreeHost = {
      sessionFile: () => file,
      assertTurnFinished: () => undefined,
      start: async () => undefined,
      session: () => session,
      liveSession: () => session,
      awaitComposer: async () => ({ sf: "s:1", id: "input" }),
      awaitDocument: async <T>(_check: unknown, _timeoutMs: number, _timeoutMessage: string): Promise<T> =>
        replies.shift() as T,
      exclusive: (job) => job(),
      takeEditorText: async () => null,
    };
    return { tree: new TspSessionTree(host), events };
  }

  async function sessionFile(): Promise<string> {
    treeCase += 1;
    const file = path.join(scratch, `rewind-ai-${treeCase}.jsonl`);
    const timestamp = "2026-12-11T00:00:00.000Z";
    await writeFile(
      file,
      [
        { type: "session", version: 3, id: `tree-${treeCase}`, timestamp, cwd: projectDir },
        {
          type: "message",
          id: "u1",
          parentId: null,
          timestamp,
          message: { role: "user", content: [{ type: "text", text: "hello" }] },
        },
        {
          type: "message",
          id: "a1",
          parentId: "u1",
          timestamp,
          message: { role: "assistant", content: [{ type: "text", text: "hi" }] },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n") + "\n",
    );
    return file;
  }

  it("AI Output 传 include=false 直接拒绝，不发 /tree", async () => {
    const h = harness(await sessionFile());
    await expect(h.tree.rewindAt("a1", false)).rejects.toThrow(/include=true/);
    expect(h.events).toEqual([]);
  });

  it("先回溯到旧节点留下 leafOverride，再点回文件末尾的回答必须真的移动叶子", async () => {
    const h = harness(await sessionFile());
    await h.tree.rewindAt("u1", false);
    expect(h.tree.leafOverrideForFile()).not.toBeNull();
    await h.tree.rewindAt("a1", true);
    // 两次都发了 /tree 并 activate（不是被 atFileLeaf 静默跳过）。
    expect(h.events.filter((event) => event["ev"] === "send")).toHaveLength(2);
    expect(h.events.filter((event) => event["ev"] === "activate")).toHaveLength(2);
    // 回到文件末尾后不再需要页内覆盖。
    expect(h.tree.leafOverrideForFile()).toBeNull();
  });
});

describe("forkTask（TSP：裁剪出新会话文件，用 --resume 起新任务）", () => {
  it("新任务用 --resume=<裁剪后的新文件> 起；返回原文；原文件一个字节没变；不发 /tree", async () => {
    const h = await harness();
    const { id, file } = await taskWithSession(h);
    const original = readFileSync(file, "utf8");
    const result = await h.pool.forkTask(id, BETA, "before-user");
    expect(result.text).toBe("Reply with exactly: BETA. No tools.");
    expect(result.task.id).not.toBe(id);
    expect(result.task).toMatchObject({ projectId: h.projectId });

    const forked = h.registry.findTask(result.task.id);
    const newFile = forked?.sessionFile ?? null;
    expect(newFile).not.toBeNull();
    expect(newFile).not.toBe(file);
    // 和原父文件同目录、同 omp 命名；任务记录直接指着它，不再有 forkFrom。
    expect(path.dirname(newFile as string)).toBe(path.dirname(file));
    expect(path.basename(newFile as string)).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_[0-9a-f-]{36}\.jsonl$/,
    );
    expect(forked?.forkFrom ?? null).toBeNull();
    expect(h.launches.find((launch) => launch.taskId === result.task.id)).toMatchObject({
      sessionFile: newFile,
      forkFrom: null,
      args: [`--resume=${newFile}`],
    });
    // 原会话文件一个字节没变。
    expect(readFileSync(file, "utf8")).toBe(original);
    // 新文件只到 BETA 之前：ALPHA 那一轮和它的回答，加上链上的 custom 条目。
    expect(parseSessionEntries(readFileSync(newFile as string, "utf8")).map((entry) => entry.id)).toEqual([
      "c98d384e",
      "7013a55d",
      "beac8e08",
      "0ac1f5b8",
      "42095935",
      "a6b4e493",
    ]);
    expect(JSON.parse(readFileSync(newFile as string, "utf8").split("\n")[1] as string)).toMatchObject({
      parentSession: file,
      branchOf: "01a15fac-0518-70e8-83a4-c77fcf32657b",
      forkedAt: "a6b4e493",
    });
    // 原任务只启动过一次、没有被动过：新进程什么都不收（不再发 /tree）。
    expect(h.launches.filter((launch) => launch.taskId === id)).toHaveLength(1);
    expect(received(h.log)).toEqual([]);
    expect(h.registry.findTask(id)?.sessionFile).toBe(file);
  }, 60_000);

  it("不带条目（null）= 当前分支最后一条用户消息", async () => {
    const h = await harness();
    const { id } = await taskWithSession(h);
    const { task, text } = await h.pool.forkTask(id, null, "before-user");
    expect(text).toBe("Reply with exactly: BETA. No tools.");
    const newFile = h.registry.findTask(task.id)?.sessionFile ?? "";
    expect(parseSessionEntries(readFileSync(newFile, "utf8")).map((entry) => entry.id)).toEqual([
      "c98d384e",
      "7013a55d",
      "beac8e08",
      "0ac1f5b8",
      "42095935",
      "a6b4e493",
    ]);
  }, 60_000);

  it("没有会话文件、指的不是用户消息、或 User 消息走 at-entry 时拒绝，不建任务", async () => {
    const h = await harness();
    h.sessionFile.current = null;
    const blank = await h.pool.createTask({ projectId: h.projectId });
    await expect(h.pool.forkTask(blank.id, null, "before-user")).rejects.toThrow(/no session file yet/);

    const { id } = await taskWithSession(h);
    const before = h.registry.listTasks().length;
    await expect(h.pool.forkTask(id, "b05cb500", "before-user")).rejects.toThrow(/not a user message/);
    await expect(h.pool.forkTask(id, "b05cb500", "after-answer")).rejects.toThrow(/not a user message/);
    // User 消息只能 before-user：at-entry 会落到它的回答上，把 AI 回答带进新会话。
    await expect(h.pool.forkTask(id, BETA, "at-entry")).rejects.toThrow(/before-user/);
    expect(h.registry.listTasks()).toHaveLength(before);
  }, 60_000);
});

describe("forkTask after-answer / AI Output（到这条回答为止、停在它之前）", () => {
  it("当前分支最后一条回答：新文件保留整条链（废弃尾段不在链上），返回空文字", async () => {
    const h = await harness();
    const { id } = await taskWithSession(h);
    const result = await h.pool.forkTask(id, BETA, "after-answer");
    expect(result.text).toBe("");
    expect(result.task.id).not.toBe(id);
    const newFile = h.registry.findTask(result.task.id)?.sessionFile ?? "";
    expect(h.launches.find((launch) => launch.taskId === result.task.id)).toMatchObject({
      args: [`--resume=${newFile}`],
    });
    // d28e91a6（回答之后的 custom 条目）不在这条链上：新会话里没有它的任何痕迹。
    expect(parseSessionEntries(readFileSync(newFile, "utf8")).map((entry) => entry.id)).toEqual([
      "c98d384e",
      "7013a55d",
      "beac8e08",
      "0ac1f5b8",
      "42095935",
      "a6b4e493",
      "b772c2f5",
      "b05cb500",
    ]);
    expect(received(h.log)).toEqual([]);
    expect((await h.pool.forkTask(id, null, "after-answer")).text).toBe("");
  }, 60_000);

  it("更早的回答：新任务的会话树里只剩到这条回答为止的两个节点", async () => {
    const h = await harness();
    const { id } = await taskWithSession(h);
    const result = await h.pool.forkTask(id, ALPHA, "after-answer");
    expect(result.text).toBe("");
    expect(received(h.log)).toEqual([]);
    const { nodes } = await h.pool.getSessionTree(result.task.id);
    expect(nodes.map((node) => [node.entryId, node.kind, node.current])).toEqual([
      [ALPHA, "user", false],
      ["42095935", "assistant", true],
    ]);
  }, 60_000);

  it("AI Output 节点：at-entry 留到这条回答，before-entry 停在它之前（firstEntryId 的父条目）", async () => {
    const h = await harness();
    const { id } = await taskWithSession(h);
    const included = await h.pool.forkTask(id, "42095935", "at-entry");
    const includedFile = h.registry.findTask(included.task.id)?.sessionFile ?? "";
    expect(parseSessionEntries(readFileSync(includedFile, "utf8")).map((entry) => entry.id)).toEqual([
      "c98d384e",
      "7013a55d",
      "beac8e08",
      "0ac1f5b8",
      "42095935",
    ]);
    const excluded = await h.pool.forkTask(id, "42095935", "before-entry");
    const excludedFile = h.registry.findTask(excluded.task.id)?.sessionFile ?? "";
    expect(parseSessionEntries(readFileSync(excludedFile, "utf8")).map((entry) => entry.id)).toEqual([
      "c98d384e",
      "7013a55d",
      "beac8e08",
      "0ac1f5b8",
    ]);
  }, 60_000);

  it("不在当前分支上的消息没有可分叉的回答：拒绝，不建任务", async () => {
    const h = await harness();
    const { id } = await taskWithSession(h);
    await h.pool.branchTask(id, BETA);
    const before = h.registry.listTasks().length;
    await expect(h.pool.forkTask(id, BETA, "after-answer")).rejects.toThrow(/no answer on the current branch/);
    expect(h.registry.listTasks()).toHaveLength(before);
  }, 60_000);
});

describe("启动参数", () => {
  it("分叉任务第一次启动用 --fork=<路径>；已有会话文件时 --resume 优先（forkFrom 残留也不会再次分叉）", () => {
    expect(buildTspArgs({ cwd: "C:/p", forkSessionFile: "C:/a b/x.jsonl" })).toEqual(["--fork=C:/a b/x.jsonl"]);
    expect(buildTspArgs({ cwd: "C:/p", resumeSessionFile: "C:/r.jsonl", forkSessionFile: "C:/a.jsonl" })).toEqual([
      "--resume=C:/r.jsonl",
    ]);
    expect(buildTspArgs({ cwd: "C:/p", forkSessionFile: null })).toEqual([]);
  });
});

/** taskWithSession 放会话文件的目录（每个 harness 一个）。 */
const sessionDirOf = () => path.join(scratch, `agent-${counter}`, "sessions", "--e2e--");

/** 一份"回溯出的新文件"：会话头带 parentSession（omp 19.2.1 写原文件路径）；`until` = 只留到这个条目之前。 */
async function rewoundCopy(original: string, file: string, until?: string): Promise<void> {
  const lines = readFileSync(original, "utf8").trimEnd().split("\n");
  const header = JSON.parse(lines[1]!) as Record<string, unknown>;
  const end = until === undefined ? lines.length : lines.findIndex((line) => line.includes(`"id":"${until}"`));
  const head = JSON.stringify({ ...header, id: `${String(header["id"])}-r`, parentSession: original });
  await writeFile(file, [lines[0], head, ...lines.slice(2, end)].join("\n") + "\n");
}

describe("omp 19.2 的回溯换新会话文件", () => {
  it("Edit 回溯到新文件、Undo 回到原文件（omp 19.2.1 录制 rewind-19）：任务跟着换文件，离开的文件记进 leftSessionFiles", async () => {
    const h = await harness();
    const rewound = path.join(sessionDirOf(), "2026-10-21T18-20-00-000Z_rewound.jsonl");
    h.fixture.current = "rewind-19";
    h.env.current = { FAKE_TSP_REWIND_FILE: rewound };
    const { id, file } = await taskWithSession(h);
    // omp 在 Edit 时才建这个文件。
    await rewoundCopy(file, rewound, BETA);
    for (const word of ["ALPHA", "BETA"]) {
      await h.pool.sendPrompt(id, { text: `Reply with exactly the word ${word}. No tools.`, whenBusy: "steer" });
    }
    h.pool.sendTspEvent(id, { ev: "action", sf: "s:1", id: "main/5/tools/edit", act: "edit-turn" });
    await until(() => h.registry.findTask(id)?.sessionFile === rewound, "the task to follow the rewound file");
    expect(h.registry.findTask(id)?.leftSessionFiles).toEqual([file]);
    // 树读新文件：只剩 ALPHA。
    expect(
      (await h.pool.getSessionTree(id)).nodes.filter((node) => node.kind === "user").map((node) => node.entryId),
    ).toEqual([ALPHA]);
    h.pool.sendTspEvent(id, { ev: "action", sf: "s:1", id: "main/5~1", act: "undo" });
    await until(() => h.registry.findTask(id)?.sessionFile === file, "the task to return to the original file");
    expect(h.registry.findTask(id)?.leftSessionFiles).toEqual([rewound]);
    expect(h.pool.listSessionLinks()).toEqual([
      expect.objectContaining({ id, sessionFile: file, leftSessionFiles: [rewound] }),
    ]);
  }, 60_000);

  it("studio 的 /tree 回溯记下的叶子位置跟着会话文件：omp 之后换到别的文件（复制出的条目 id 一样）就不再套用", async () => {
    const h = await harness();
    const other = path.join(sessionDirOf(), "2026-10-21T18-20-00-000Z_other.jsonl");
    // session-tree 录制回放完（/tree → activate → 清空输入框）之后，omp 换到另一个文件：整份复制，最后一个条目和原文件一样。
    const rows = readFileSync(path.join(root, "fixtures", "tsp", "session-tree.jsonl"), "utf8")
      .trimEnd()
      .split("\n");
    const last = JSON.parse(rows.at(-1)!) as { t: number };
    // 回放 --speed=100：录制里 200 秒之后 = 回放 2 秒之后，回溯和第一次读树早就做完。
    const osc = {
      t: last.t + 200_000,
      dir: "out",
      verb: "osc",
      body: "1337;SetUserVar=omp_session_file=${b64:FAKE_TSP_REWIND_FILE}",
    };
    const fixture = path.join(scratch, `session-tree-switch-${counter}.jsonl`);
    await writeFile(fixture, [...rows, JSON.stringify(osc)].join("\n") + "\n");
    h.fixture.current = fixture;
    h.env.current = { FAKE_TSP_REWIND_FILE: other };
    const { id, file } = await taskWithSession(h);
    await rewoundCopy(file, other);
    await h.pool.branchTask(id, BETA);
    expect(
      (await h.pool.getSessionTree(id)).nodes
        .filter((node) => node.kind === "user")
        .map((node) => [node.entryId, node.current]),
    ).toEqual([
      [ALPHA, false],
      [BETA, false],
    ]);
    await until(() => h.registry.findTask(id)?.sessionFile === other, "omp to switch files");
    // 新文件的叶子是它最后一个条目（BETA 那一轮），不是在原文件里回溯到的位置。
    expect(
      (await h.pool.getSessionTree(id)).nodes
        .filter((node) => node.kind === "user")
        .map((node) => [node.entryId, node.current]),
    ).toEqual([
      [ALPHA, false],
      [BETA, false],
    ]);
  }, 60_000);
});
