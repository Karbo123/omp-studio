// 插件按会话写出的 web console 地址（带进程内 token）：只认会话匹配、进程还活着、http(s) 的地址。
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { workflowProjectKey } from "../src/main/workflows/workflow-watch.ts";
import { readWorkflowWebConsole } from "../src/main/workflows/workflow-web-console.ts";

const tempDirs: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** 写 `<home>/.omp/workflows/projects/<key>/web/<session>.json`，和插件的落盘位置一致。 */
async function writeHandle(home: string, cwd: string, sessionId: string, value: unknown): Promise<void> {
  const dir = path.join(home, ".omp", "workflows", "projects", workflowProjectKey(cwd), "web");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${sessionId}.json`), JSON.stringify(value), "utf8");
}

const handle = (overrides: Record<string, unknown> = {}) => ({
  url: "http://127.0.0.1:43123/?token=test-token",
  port: 43123,
  pid: process.pid,
  sessionId: "session-1",
  cwd: "C:/project",
  startedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("readWorkflowWebConsole", () => {
  it("匹配会话、进程还活着时返回地址", async () => {
    const home = await tempDir("omp web home-");
    const cwd = await tempDir("omp web project-");
    await writeHandle(home, cwd, "session-1", handle());
    expect(await readWorkflowWebConsole(cwd, "session-1", home)).toEqual({
      url: "http://127.0.0.1:43123/?token=test-token",
    });
  });

  it("会话不匹配、pid 已经退出、地址不是 http(s) 都不返回", async () => {
    const home = await tempDir("omp web home-");
    const cwd = await tempDir("omp web project-");
    await writeHandle(home, cwd, "session-1", handle({ sessionId: "another-session" }));
    expect(await readWorkflowWebConsole(cwd, "session-1", home)).toBeNull();

    await writeHandle(home, cwd, "session-1", handle({ pid: 2_147_483_647 }));
    expect(await readWorkflowWebConsole(cwd, "session-1", home)).toBeNull();

    await writeHandle(home, cwd, "session-1", handle({ url: "file:///C:/secret" }));
    expect(await readWorkflowWebConsole(cwd, "session-1", home)).toBeNull();
  });

  it("没有会话 id、文件不存在、坏 JSON 都是 null（不抛错）", async () => {
    const home = await tempDir("omp web home-");
    const cwd = await tempDir("omp web project-");
    expect(await readWorkflowWebConsole(cwd, null, home)).toBeNull();
    expect(await readWorkflowWebConsole(cwd, "session-1", home)).toBeNull();

    const dir = path.join(home, ".omp", "workflows", "projects", workflowProjectKey(cwd), "web");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "session-1.json"), "{ not json", "utf8");
    expect(await readWorkflowWebConsole(cwd, "session-1", home)).toBeNull();
  });
});
