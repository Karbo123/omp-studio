// workflow 面板的数据源：run record 按会话过滤，但 fork / 恢复出来的任务要沿会话链往上认父会话的 run；
// 同项目里别的会话（或没有 sessionId 的旧记录）不能混进来。
import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkflowWatch, workflowProjectKey } from "../src/main/workflows/workflow-watch.ts";
import type { WorkflowRunView } from "../src/shared/workflows.ts";

const sessionLine = (id: string, cwd: string, parentSession?: string) =>
  `${JSON.stringify({
    type: "session",
    version: 3,
    id,
    cwd,
    timestamp: "2026-01-01T00:00:00.000Z",
    ...(parentSession === undefined ? {} : { parentSession }),
  })}\n`;

const runRecord = (runId: string, sessionId: string | null) =>
  JSON.stringify({
    runId,
    workflowName: "demo",
    startedAt: "2026-01-01T00:00:00.000Z",
    ...(sessionId === null ? {} : { sessionId }),
  });

async function setup(): Promise<{ home: string; cwd: string; runs: string; sessions: string }> {
  const root = await mkdtemp(join(tmpdir(), "omp-watch-"));
  const home = join(root, "home");
  const cwd = join(root, "project");
  const sessions = join(root, "sessions");
  await mkdir(home, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await mkdir(sessions, { recursive: true });
  const runs = join(home, ".omp", "workflows", "projects", workflowProjectKey(cwd), "runs");
  await mkdir(runs, { recursive: true });
  return { home, cwd, runs, sessions };
}

/** 等构造时那轮首查结束，再手动跑一轮拿快照（不靠 sleep 猜时序）。 */
async function snapshot(
  sessionFile: string,
  home: string,
  cwd: string,
  resolveSessionFile?: (id: string) => Promise<string | null>,
): Promise<readonly WorkflowRunView[]> {
  let latest: readonly WorkflowRunView[] = [];
  const watch = new WorkflowWatch({
    cwd: () => cwd,
    sessionFile: () => sessionFile,
    home,
    intervalMs: 3_600_000,
    ...(resolveSessionFile && { resolveSessionFile }),
    onChange: (runs) => {
      latest = runs;
    },
  });
  try {
    await watch.ready;
    await watch.poll();
    return latest;
  } finally {
    watch.dispose();
  }
}

describe("WorkflowWatch 会话归属", () => {
  it("fork 出来的任务沿 parentSession 认父会话的 run，别的会话与旧记录不进列表", async () => {
    const { home, cwd, runs, sessions } = await setup();
    const parent = join(sessions, "parent.jsonl");
    const child = join(sessions, "child.jsonl");
    await writeFile(parent, sessionLine("parent", cwd), "utf8");
    await writeFile(child, sessionLine("child", cwd, parent), "utf8");
    await writeFile(join(runs, "parent-run.json"), runRecord("parent-run", "parent"), "utf8");
    await writeFile(join(runs, "child-run.json"), runRecord("child-run", "child"), "utf8");
    await writeFile(join(runs, "stranger-run.json"), runRecord("stranger-run", "stranger"), "utf8");
    await writeFile(join(runs, "legacy-run.json"), runRecord("legacy-run", null), "utf8");

    const visible = await snapshot(child, home, cwd);
    expect(visible.map((run) => run.runId).sort()).toEqual(["child-run", "parent-run"]);
  });

  it("parentSession 是会话 id（整会话分叉）时用解析器找到父会话文件", async () => {
    const { home, cwd, runs, sessions } = await setup();
    const parent = join(sessions, "parent.jsonl");
    const child = join(sessions, "child.jsonl");
    await writeFile(parent, sessionLine("parent", cwd), "utf8");
    // omp 的整会话分叉把父会话写成 id，不是路径。
    await writeFile(child, sessionLine("child", cwd, "parent"), "utf8");
    await writeFile(join(runs, "parent-run.json"), runRecord("parent-run", "parent"), "utf8");
    await writeFile(join(runs, "child-run.json"), runRecord("child-run", "child"), "utf8");

    const visible = await snapshot(child, home, cwd, async (id) => (id === "parent" ? parent : null));
    expect(visible.map((run) => run.runId).sort()).toEqual(["child-run", "parent-run"]);
  });

  it("会话文件消失后清空面板，不把旧会话的 run 留在上面", async () => {
    const { home, cwd, runs, sessions } = await setup();
    const child = join(sessions, "child.jsonl");
    await writeFile(child, sessionLine("child", cwd), "utf8");
    await writeFile(join(runs, "child-run.json"), runRecord("child-run", "child"), "utf8");

    let sessionFile: string | null = child;
    let latest: readonly WorkflowRunView[] = [];
    const watch = new WorkflowWatch({
      cwd: () => cwd,
      sessionFile: () => sessionFile,
      home,
      intervalMs: 3_600_000,
      onChange: (next) => {
        latest = next;
      },
    });
    try {
      await watch.ready;
      await watch.poll();
      expect(latest.map((run) => run.runId)).toEqual(["child-run"]);
      sessionFile = null;
      await watch.poll();
      expect(latest).toEqual([]);
    } finally {
      watch.dispose();
    }
  });

  it("会话文件还没有时什么都不返回，不报错", async () => {
    const { home, cwd } = await setup();
    expect(await snapshot(join(home, "missing.jsonl"), home, cwd)).toEqual([]);
  });
});
