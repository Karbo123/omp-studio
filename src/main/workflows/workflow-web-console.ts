// omp-dynamic-workflows 把每个会话的 web console 地址（带进程内 bearer token）写在
// <agent>/workflows/projects/<key>/web/<sessionId>.json。这里只读它，并校验会话、pid 和 http(s)：
// 进程已经退出（崩溃、正常关掉）或换成别的会话时，按钮不出现，不把过期地址交给 openExternal。
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isRecord } from "../../shared/type-guards.ts";
import { parseExternalUrl } from "../ipc/validate.ts";
import { workflowRunsDirs } from "./workflow-watch.ts";

export interface WorkflowWebConsole {
  url: string;
}

/** EPERM 也说明进程还在（Windows 上对某些进程信号 0 会这样返回）。 */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * 这个会话的 web console 地址；没有、过期、地址不合法或 pid 已经不在时返回 null。
 * `workflowRunsDirs` 同时覆盖 `~/.omp`、`~/.pi` 和 `PI_CODING_AGENT_DIR`，与 run record 的查找范围一致。
 */
export async function readWorkflowWebConsole(
  cwd: string,
  sessionId: string | null,
  home = homedir(),
): Promise<WorkflowWebConsole | null> {
  if (sessionId === null || sessionId === "") return null;
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128) || "session";
  for (const runsDir of workflowRunsDirs(cwd, home)) {
    const text = await readFile(join(dirname(runsDir), "web", `${safe}.json`), "utf8").catch(() => null);
    if (text === null) continue;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      continue;
    }
    if (!isRecord(value)) continue;
    const url = typeof value.url === "string" ? value.url : null;
    const pid = typeof value.pid === "number" && Number.isInteger(value.pid) ? value.pid : null;
    const owner = typeof value.sessionId === "string" ? value.sessionId : null;
    if (url === null || pid === null || owner !== sessionId || !processAlive(pid)) continue;
    try {
      return { url: parseExternalUrl(url) };
    } catch {
      // 只接受 http(s)；坏地址当作没有，继续看下一个 agent 目录。
    }
  }
  return null;
}
