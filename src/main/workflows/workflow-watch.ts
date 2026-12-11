// Reads omp-dynamic-workflows run records for one task session. The workflow
// extension writes one JSON file per run under a cwd-keyed project directory;
// the panel only needs the live subset, so this watcher polls changed files and
// filters by the task's omp session id. Files are small compared with the
// transcript, and mtime gating keeps idle polls cheap.
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { WorkflowRunView } from "../../shared/workflows.ts";
import { workflowRunSessionId, workflowRunView } from "../../shared/workflows.ts";
import { readSessionHeader } from "../session-info/session-header.ts";

const POLL_MS = 1000;
/** 终态 run 文件超过这么久没变，就不再每秒 stat（改成每 10 轮看一次）。 */
const STALE_TERMINAL_MS = 5 * 60_000;
const STALE_CHECK_EVERY = 10;

/** `basename-<sha256(resolve(cwd))[0:12]>`, the layout omp-dynamic-workflows uses. */
export function workflowProjectKey(cwd: string): string {
  const project = resolve(cwd);
  const slug =
    basename(project)
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "project";
  const hash = createHash("sha256").update(project).digest("hex").slice(0, 12);
  return `${slug}-${hash}`;
}

/** Run directories for both the OMP-native port and the Pi-name local port. */
export function workflowRunsDirs(cwd: string, home = homedir()): string[] {
  const key = workflowProjectKey(cwd);
  const dirs = [
    join(home, ".omp", "workflows", "projects", key, "runs"),
    join(home, ".pi", "workflows", "projects", key, "runs"),
  ];
  // The Pi-port writes under getAgentDir()/workflows when a custom agent dir is set.
  const agentDir = process.env["PI_CODING_AGENT_DIR"];
  if (agentDir) dirs.unshift(join(agentDir, "workflows", "projects", key, "runs"));
  return dirs;
}

export interface WorkflowWatchOptions {
  cwd(): string;
  sessionFile(): string | null;
  onChange(runs: readonly WorkflowRunView[]): void;
  /**
   * `parentSession` 是会话 id 而不是文件路径时（omp 的整会话分叉），用会话索引把它换成文件；
   * 没提供时只认路径形态。
   */
  resolveSessionFile?(id: string): Promise<string | null>;
  /** Test hook; defaults to homedir(). */
  home?: string;
  intervalMs?: number;
}

/**
 * 会话链：自己 + `parentSession` 一路往上（最多 8 层）。fork / 恢复出来的任务，
 * 父会话里启动的 run 仍属于同一段对话，面板里也要能看到。
 */
async function sessionLineage(
  header: { id: string; parentSession: string | null },
  resolveSessionFile?: (id: string) => Promise<string | null>,
): Promise<ReadonlySet<string>> {
  const ids = new Set<string>([header.id]);
  let parent = header.parentSession;
  for (let depth = 0; depth < 8 && parent !== null; depth += 1) {
    let next = await readSessionHeader(parent);
    if (next === null && resolveSessionFile !== undefined) {
      // 整会话分叉写的是父会话的 id（omp 文档说它不透明）；按 id 找到文件再读它的头。
      const file = await resolveSessionFile(parent);
      if (file !== null) next = await readSessionHeader(file);
    }
    if (next === null || ids.has(next.id)) break;
    ids.add(next.id);
    parent = next.parentSession;
  }
  return ids;
}

/** Polls the run directories for the owning task session. */
export class WorkflowWatch {
  /** 构造时那轮首查（启动流程和测试都等它，不用 sleep 猜）。 */
  readonly ready: Promise<void>;
  readonly #options: WorkflowWatchOptions;
  readonly #mtimes = new Map<string, number>();
  readonly #known = new Map<string, WorkflowRunView>();
  /** 终态且长时间没变的文件还剩几轮不 stat（每 10 轮才看一次）。 */
  readonly #staleSkips = new Map<string, number>();
  #timer: ReturnType<typeof setInterval> | null = null;
  #running = false;
  #disposed = false;
  #sessionFile: string | null | undefined;
  #sessionId: string | null = null;
  #sessionIds: ReadonlySet<string> = new Set();
  #last = "";

  constructor(options: WorkflowWatchOptions) {
    this.#options = options;
    const interval = options.intervalMs ?? POLL_MS;
    this.#timer = setInterval(() => void this.poll(), interval);
    this.#timer.unref?.();
    this.ready = this.poll();
  }

  async poll(): Promise<void> {
    if (this.#disposed || this.#running) return;
    this.#running = true;
    try {
      const sessionFile = this.#options.sessionFile();
      // A new session file is written lazily: keep retrying the header read
      // until it exists, then cache the id for this file.
      if (sessionFile !== this.#sessionFile || (sessionFile !== null && this.#sessionId === null)) {
        this.#sessionFile = sessionFile;
        const header = sessionFile === null ? null : await readSessionHeader(sessionFile);
        const nextSessionId = header?.id ?? null;
        const hadSession = this.#sessionId !== null;
        // 上一次已经公布过非空列表：会话丢掉/换到一个还没有会话文件的会话时，得把面板清空，
        // 否则旧会话的 run 会一直挂着。
        const published = hadSession && this.#last !== "" && this.#last !== "[]";
        if (nextSessionId !== this.#sessionId) {
          this.#known.clear();
          this.#mtimes.clear();
          this.#staleSkips.clear();
          this.#last = "";
        }
        this.#sessionId = nextSessionId;
        this.#sessionIds = header === null ? new Set() : await sessionLineage(header, this.#options.resolveSessionFile);
        if (this.#sessionIds.size === 0) {
          if (published) {
            this.#known.clear();
            this.#mtimes.clear();
            this.#staleSkips.clear();
            this.#last = "";
            this.#options.onChange([]);
          }
          return;
        }
      }
      const runs = await this.#readRuns(this.#sessionIds);
      const serialized = JSON.stringify(runs);
      if (serialized === this.#last) return;
      this.#last = serialized;
      this.#options.onChange(runs);
    } catch {
      // A workflow run file can be mid-write; the next poll retries. Never
      // surface watcher failures as task errors.
    } finally {
      this.#running = false;
    }
  }

  async #readRuns(sessionIds: ReadonlySet<string>): Promise<WorkflowRunView[]> {
    const dirs = workflowRunsDirs(this.#options.cwd(), this.#options.home);
    const seen = new Set<string>();
    const listed = new Set<string>();
    const runs = new Map<string, WorkflowRunView>();
    for (const dir of dirs) {
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        continue;
      }
      listed.add(dir);
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        const file = join(dir, name);
        if (seen.has(file)) continue;
        seen.add(file);
        const cached = this.#known.get(file);
        const mtime = this.#mtimes.get(file);
        if (
          cached !== undefined &&
          mtime !== undefined &&
          (cached.status === "completed" || cached.status === "failed" || cached.status === "aborted") &&
          Date.now() - mtime > STALE_TERMINAL_MS
        ) {
          const skips = this.#staleSkips.get(file) ?? 0;
          if (skips > 0) {
            this.#staleSkips.set(file, skips - 1);
            runs.set(cached.runId, cached);
            continue;
          }
        }
        try {
          const info = await stat(file);
          // Unchanged files are still part of the snapshot. Skipping them
          // entirely made every quiet poll publish an empty list.
          if (cached !== undefined && mtime === info.mtimeMs) {
            runs.set(cached.runId, cached);
            if (
              (cached.status === "completed" || cached.status === "failed" || cached.status === "aborted") &&
              Date.now() - info.mtimeMs > STALE_TERMINAL_MS
            )
              this.#staleSkips.set(file, STALE_CHECK_EVERY - 1);
            continue;
          }
          this.#mtimes.set(file, info.mtimeMs);
          const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
          const owner = workflowRunSessionId(parsed);
          if (owner === null || !sessionIds.has(owner)) {
            this.#known.delete(file);
            this.#mtimes.delete(file);
            this.#staleSkips.delete(file);
            continue;
          }
          const run = workflowRunView(parsed);
          if (run !== null) {
            this.#known.set(file, run);
            const terminal = run.status === "completed" || run.status === "failed" || run.status === "aborted";
            if (terminal && Date.now() - info.mtimeMs > STALE_TERMINAL_MS)
              this.#staleSkips.set(file, STALE_CHECK_EVERY - 1);
            else this.#staleSkips.delete(file);
            runs.set(run.runId, run);
          } else if (cached !== undefined) {
            // Valid JSON but not a run record (possibly a torn/partial shape):
            // keep the last good snapshot and retry on the next mtime change.
            this.#mtimes.delete(file);
            runs.set(cached.runId, cached);
          }
        } catch {
          // Mid-write or stat/read failure: retain the last good snapshot
          // instead of dropping the run from the panel. The uncached mtime
          // makes the next poll retry.
          this.#mtimes.delete(file);
          if (cached !== undefined) runs.set(cached.runId, cached);
        }
      }
    }
    // Only prune files whose directory was successfully listed. A transient
    // readdir failure must not erase known runs.
    for (const file of this.#known.keys()) {
      if (!seen.has(file) && listed.has(dirname(file))) {
        this.#known.delete(file);
        this.#mtimes.delete(file);
        this.#staleSkips.delete(file);
      }
    }
    return [...runs.values()].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
  }
}
