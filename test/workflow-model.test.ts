import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { readWorkflowSettings, writeWorkflowSettings } from "../src/main/workflows/workflow-settings.ts";
import { WorkflowWatch, workflowProjectKey, workflowRunsDirs } from "../src/main/workflows/workflow-watch.ts";
import { buildTurns } from "../src/renderer/src/features/conversation/model.ts";
import { buildWorkflowTurns } from "../src/renderer/src/features/workflows/workflows-model.ts";
import type { AgentMessage } from "../src/shared/omp-wire/rpc-wire.generated.ts";
import {
  workflowRunSessionId,
  workflowRunView,
  type WorkflowAgentView,
  type WorkflowHistoryEntry,
  type WorkflowRunView,
} from "../src/shared/workflows.ts";

const run = {
  runId: "run-1",
  workflowName: "auth_audit",
  sessionId: "session-1",
  status: "running",
  currentPhase: "Review",
  phases: ["Scan", "Review"],
  startedAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:05.000Z",
  tokenUsage: { total: 1200, cost: 0.02 },
  agents: [
    {
      id: 1,
      label: "scan",
      prompt: "# Target\nInspect routes",
      status: "done",
      model: "provider/model",
      tokens: 800,
      history: [
        { role: "user", kind: "text", text: "Inspect routes", timestamp: 1 },
        { role: "assistant", kind: "toolCall", toolName: "read", text: '{"path":"routes.ts"}' },
        { role: "tool", kind: "toolResult", toolName: "read", text: "route table", isError: false },
        { role: "assistant", kind: "text", text: "Done" },
      ],
    },
    {
      id: 2,
      label: "review",
      phase: "Review",
      prompt: "Review findings",
      status: "running",
      resultPreview: "partial",
    },
  ],
};

describe("workflow run records", () => {
  it("maps the persisted record shape used by both workflow ports", () => {
    expect(workflowRunView(run)).toEqual({
      runId: "run-1",
      name: "auth_audit",
      status: "running",
      phase: "Review",
      phases: ["Scan", "Review"],
      graph: null,
      agents: [
        {
          id: 1,
          label: "scan",
          phase: null,
          graphId: null,
          prompt: "# Target\nInspect routes",
          status: "done",
          model: "provider/model",
          tokens: 800,
          startedAt: null,
          endedAt: null,
          error: null,
          resultPreview: null,
          history: [
            {
              role: "user",
              kind: "text",
              text: "Inspect routes",
              toolName: null,
              toolCallId: null,
              arguments: null,
              details: null,
              path: null,
              diff: null,
              isError: false,
              timestamp: 1,
            },
            {
              role: "assistant",
              kind: "toolCall",
              text: '{"path":"routes.ts"}',
              toolName: "read",
              toolCallId: null,
              arguments: null,
              details: null,
              path: null,
              diff: null,
              isError: false,
              timestamp: null,
            },
            {
              role: "tool",
              kind: "toolResult",
              text: "route table",
              toolName: "read",
              toolCallId: null,
              arguments: null,
              details: null,
              path: null,
              diff: null,
              isError: false,
              timestamp: null,
            },
            {
              role: "assistant",
              kind: "text",
              text: "Done",
              toolName: null,
              toolCallId: null,
              arguments: null,
              details: null,
              path: null,
              diff: null,
              isError: false,
              timestamp: null,
            },
          ],
        },
        {
          id: 2,
          label: "review",
          phase: "Review",
          graphId: null,
          prompt: "Review findings",
          status: "running",
          model: null,
          tokens: null,
          startedAt: null,
          endedAt: null,
          error: null,
          resultPreview: "partial",
          history: [],
        },
      ],
      startedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:05.000Z",
      completedAt: null,
      durationMs: null,
      tokens: 1200,
      cost: 0.02,
    });
  });

  it("maps the agent-centric meta.graph and drops dangling edges", () => {
    const view = workflowRunView({
      ...run,
      graph: {
        nodes: [
          { id: "scan", label: "Scan files" },
          { id: "gate", label: "Enough?", kind: "decision", phase: "Review" },
          { id: "scan", label: "duplicate" },
        ],
        edges: [
          { from: "scan", to: "gate", label: "next" },
          { from: "gate", to: "scan", label: "true", kind: "loop" },
          { from: "gate", to: "missing" },
        ],
      },
      agents: [
        { ...run.agents[0], graphId: "scan" },
        { ...run.agents[1], graphId: "gate" },
      ],
    });
    expect(view?.graph).toEqual({
      nodes: [
        { id: "scan", label: "Scan files", kind: "work", phase: null },
        { id: "gate", label: "Enough?", kind: "decision", phase: "Review" },
      ],
      edges: [
        { id: "scan->gate#0", from: "scan", to: "gate", label: "next", kind: "flow" },
        { id: "gate->scan#1", from: "gate", to: "scan", label: "true", kind: "loop" },
      ],
    });
    expect(view?.agents.map((agent) => agent.graphId)).toEqual(["scan", "gate"]);
  });

  it("rejects records that are not workflow runs", () => {
    expect(workflowRunView({ format: "pi-workflow-run-v2", summary: {} })).toBeNull();
    expect(workflowRunSessionId(run)).toBe("session-1");
    expect(workflowRunSessionId({})).toBeNull();
  });

  it("derives the same cwd-keyed project directory as the workflow extension", () => {
    const previous = process.env["PI_CODING_AGENT_DIR"];
    delete process.env["PI_CODING_AGENT_DIR"];
    try {
      const key = workflowProjectKey("C:/Users/Karbo/omp-studio/chats");
      expect(key).toMatch(/^chats-[0-9a-f]{12}$/);
      expect(workflowProjectKey("C:/Users/Karbo/omp-studio/chats")).toBe(key);
      expect(
        workflowRunsDirs("C:/Users/Karbo/omp-studio/chats", "C:/home").map((dir) => dir.replaceAll("\\", "/")),
      ).toEqual([`C:/home/.omp/workflows/projects/${key}/runs`, `C:/home/.pi/workflows/projects/${key}/runs`]);
    } finally {
      if (previous !== undefined) process.env["PI_CODING_AGENT_DIR"] = previous;
    }
  });
});

const entry = (overrides: Partial<WorkflowHistoryEntry>): WorkflowHistoryEntry => ({
  role: "assistant",
  kind: "text",
  text: "",
  toolName: null,
  toolCallId: null,
  arguments: null,
  details: null,
  path: null,
  diff: null,
  isError: false,
  timestamp: null,
  ...overrides,
});

const agent = (overrides: Partial<WorkflowAgentView>): WorkflowAgentView => ({
  id: 1,
  label: "agent",
  phase: null,
  graphId: null,
  prompt: "",
  status: "done",
  model: null,
  tokens: null,
  startedAt: null,
  endedAt: null,
  error: null,
  resultPreview: null,
  history: [],
  ...overrides,
});

describe("workflow transcript turns", () => {
  it("dedupes the prompt, maps thinking, pairs a call with its result and keeps the final answer", () => {
    const turns = buildWorkflowTurns(
      agent({
        prompt: "Audit the repo",
        history: [
          entry({ role: "user", kind: "text", text: "Audit the repo" }),
          entry({ kind: "thinking", text: "plan" }),
          entry({ kind: "text", text: "Looking at routes" }),
          entry({
            kind: "toolCall",
            toolName: "read",
            toolCallId: "c1",
            arguments: { path: "routes.ts" },
            text: '{"path":"routes.ts"}',
          }),
          entry({ role: "tool", kind: "toolResult", toolName: "read", toolCallId: "c1", text: "route table" }),
          entry({ kind: "text", text: "Scan complete" }),
        ],
      }),
    );

    expect(turns).toHaveLength(1);
    expect(turns[0]?.user).toEqual({ kind: "user", text: "Audit the repo" });
    expect(turns[0]?.steps).toEqual([
      { kind: "thinking", key: "wf:1", text: "plan" },
      { kind: "narration", key: "wf:2", text: "Looking at routes" },
      {
        kind: "tool",
        key: "wf:3",
        name: "read",
        intent: null,
        args: { path: "routes.ts" },
        status: "done",
        output: "route table",
        result: { content: [{ type: "text", text: "route table" }], details: {} },
      },
    ]);
    expect(turns[0]?.answer).toBe("Scan complete");
  });

  it("pairs old records by adjacent tool name and parses the JSON arguments", () => {
    const turns = buildWorkflowTurns(
      agent({
        prompt: "Change it",
        history: [
          entry({ kind: "toolCall", toolName: "edit", text: '{"path":"a.ts","old":"a","new":"b"}' }),
          entry({ role: "tool", kind: "toolResult", toolName: "edit", text: "ok", diff: "@@ -1 +1 @@" }),
          entry({ kind: "text", text: "Done" }),
        ],
      }),
    );

    expect(turns[0]?.steps).toEqual([
      {
        kind: "tool",
        key: "wf:0",
        name: "edit",
        intent: null,
        args: { path: "a.ts", old: "a", new: "b" },
        status: "done",
        output: "ok",
        result: { content: [{ type: "text", text: "ok" }], details: { diff: "@@ -1 +1 @@" } },
      },
    ]);
    expect(turns[0]?.answer).toBe("Done");
  });

  it("keeps failed results and standalone errors visible as error steps", () => {
    const turns = buildWorkflowTurns(
      agent({
        prompt: "Try it",
        status: "error",
        history: [
          entry({ kind: "toolCall", toolName: "bash", text: '{"command":"false"}' }),
          entry({ role: "tool", kind: "error", toolName: "bash", text: "exit 1", isError: true }),
          entry({ kind: "error", text: "model failed", isError: true }),
        ],
      }),
    );

    expect(turns[0]?.steps).toEqual([
      {
        kind: "tool",
        key: "wf:0",
        name: "bash",
        intent: null,
        args: { command: "false" },
        status: "error",
        output: "exit 1",
        result: { content: [{ type: "text", text: "exit 1" }], details: {} },
      },
      {
        kind: "tool",
        key: "wf:2",
        name: "error",
        intent: null,
        args: null,
        status: "error",
        output: "model failed",
        result: undefined,
      },
    ]);
  });

  it("falls back to resultPreview when the compacted history has no final text", () => {
    const turns = buildWorkflowTurns(agent({ prompt: "Do it", resultPreview: "partial summary" }));
    expect(turns).toHaveLength(1);
    expect(turns[0]?.answer).toBe("partial summary");
  });
});

describe("conversation turns keep the user input", () => {
  it("stores a normal user message and a bash execution on the turn", () => {
    const user = buildTurns(
      [{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 }] as unknown as AgentMessage[],
      false,
    );
    expect(user[0]?.user).toEqual({ kind: "user", text: "hello" });

    const bash = buildTurns(
      [
        {
          role: "bashExecution",
          command: "ls -la",
          output: "a.ts",
          cancelled: false,
          truncated: false,
          timestamp: 2,
        },
      ] as unknown as AgentMessage[],
      false,
    );
    expect(bash[0]?.user).toEqual({ kind: "bash", text: "!ls -la", command: "ls -la", output: "a.ts" });
  });
});

describe("workflow trigger settings", () => {
  it("merges the project override and rewrites both files without dropping unknown fields", async () => {
    const root = await mkdtemp(join(tmpdir(), "studio-workflow-settings-"));
    try {
      const cwd = join(root, "project");
      const home = join(root, "home");
      const globalFile = join(home, ".omp", "workflows", "settings.json");
      const projectFile = join(home, ".omp", "workflows", "projects", workflowProjectKey(cwd), "settings.json");
      await mkdir(dirname(globalFile), { recursive: true });
      await mkdir(dirname(projectFile), { recursive: true });
      await writeFile(
        globalFile,
        JSON.stringify({
          keywordTriggerEnabled: false,
          triggerMode: "heuristic",
          heuristicTrigger: { minChars: 40, minActionSignals: 3 },
          semanticTrigger: { model: "fast/model", threshold: 0.8, timeoutMs: 9000 },
          keepMe: "global",
        }),
        "utf8",
      );
      await writeFile(projectFile, JSON.stringify({ triggerMode: "semantic", projectOnly: true }), "utf8");

      expect(await readWorkflowSettings(cwd, home)).toEqual({
        enabled: false,
        mode: "semantic",
        words: ["workflow"],
        semanticModel: "fast/model",
        semanticThreshold: 0.8,
        heuristicMinChars: 40,
      });

      const saved = await writeWorkflowSettings(
        cwd,
        { words: ["audit", "review"], semanticThreshold: 1, heuristicMinChars: 0 },
        home,
      );
      expect(saved.words).toEqual(["audit", "review"]);
      expect(saved.semanticThreshold).toBe(0.95);
      expect(saved.heuristicMinChars).toBe(1);

      const global = JSON.parse(await readFile(globalFile, "utf8")) as Record<string, unknown>;
      expect(global["keepMe"]).toBe("global");
      expect(global["keywordTriggerWord"]).toBe("audit");
      expect(global["semanticTrigger"]).toMatchObject({ model: "fast/model", timeoutMs: 9000, threshold: 0.95 });
      expect(global["heuristicTrigger"]).toMatchObject({ minActionSignals: 3, minChars: 1 });

      const project = JSON.parse(await readFile(projectFile, "utf8")) as Record<string, unknown>;
      expect(project["projectOnly"]).toBe(true);
      expect(project["triggerMode"]).toBe("semantic");
      expect(project["keywordTriggerWords"]).toEqual(["audit", "review"]);
      expect(project["heuristicTrigger"]).toMatchObject({ minChars: 1 });
      expect(project["semanticTrigger"]).toMatchObject({ threshold: 0.95 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("workflow watcher", () => {
  it("picks up a run record for the task session and ignores other sessions", async () => {
    const root = await mkdtemp(join(tmpdir(), "studio-workflow-"));
    const project = join(root, "project");
    const home = join(root, "home");
    const session = join(root, "session.jsonl");
    await mkdir(project, { recursive: true });
    await writeFile(session, `${JSON.stringify({ type: "session", id: "session-1", cwd: project })}\n`, "utf8");
    const runsDir = join(home, ".omp", "workflows", "projects", workflowProjectKey(project), "runs");
    await mkdir(runsDir, { recursive: true });
    await writeFile(
      join(runsDir, "run-1.json"),
      JSON.stringify({
        runId: "run-1",
        workflowName: "audit",
        sessionId: "session-1",
        status: "running",
        startedAt: "2026-01-01T00:00:00.000Z",
        phases: [],
        agents: [],
      }),
      "utf8",
    );
    await writeFile(
      join(runsDir, "other.json"),
      JSON.stringify({
        runId: "other",
        workflowName: "other",
        sessionId: "session-2",
        status: "running",
        startedAt: "2026-01-01T00:00:00.000Z",
        phases: [],
        agents: [],
      }),
      "utf8",
    );
    const runs = await new Promise<readonly { runId: string }[]>((resolve) => {
      const watch = new WorkflowWatch({
        cwd: () => project,
        sessionFile: () => session,
        home,
        intervalMs: 20,
        onChange: (next) => {
          if (next.length > 0) {
            watch.dispose();
            resolve(next);
          }
        },
      });
      setTimeout(() => {
        watch.dispose();
        resolve([]);
      }, 2000);
    });
    await rm(root, { recursive: true, force: true });
    expect(runs.map((run) => run.runId)).toEqual(["run-1"]);
  });

  // WorkflowWatch owns a real polling interval; these waits exercise the
  // platform clock and its async file reads, so fake timers cannot drive it.
  it("keeps the last snapshot when a quiet poll sees no changes and when a write is torn", async () => {
    const root = await mkdtemp(join(tmpdir(), "studio-workflow-stable-"));
    const project = join(root, "project");
    const home = join(root, "home");
    const session = join(root, "session.jsonl");
    const runsDir = join(home, ".omp", "workflows", "projects", workflowProjectKey(project), "runs");
    const file = join(runsDir, "run-1.json");
    await mkdir(project, { recursive: true });
    await mkdir(runsDir, { recursive: true });
    await writeFile(session, `${JSON.stringify({ type: "session", id: "session-1", cwd: project })}\n`, "utf8");
    const record = (count: number) =>
      JSON.stringify({
        runId: "run-1",
        workflowName: "audit",
        sessionId: "session-1",
        status: "running",
        startedAt: "2026-01-01T00:00:00.000Z",
        phases: ["Scan"],
        agents: Array.from({ length: count }, (_, id) => ({
          id,
          label: `agent-${id}`,
          phase: "Scan",
          prompt: "work",
          status: "running",
        })),
      });
    await writeFile(file, record(1), "utf8");
    const changes: (readonly WorkflowRunView[])[] = [];
    let watch: { dispose(): void } | null = null;
    try {
      watch = new WorkflowWatch({
        cwd: () => project,
        sessionFile: () => session,
        home,
        intervalMs: 20,
        onChange: (next) => {
          changes.push(next);
        },
      });
      const deadline = Date.now() + 2000;
      while ((changes.at(-1)?.[0]?.agents.length ?? 0) !== 1 && Date.now() < deadline) {
        await sleep(20);
      }
      expect(changes.at(-1)?.[0]?.agents).toHaveLength(1);

      // Several quiet polls must keep the run, not publish an empty list.
      await sleep(120);
      expect(changes.every((next) => next.length === 1)).toBe(true);
      expect(changes.at(-1)?.[0]?.agents).toHaveLength(1);

      // A torn write must retain the last good snapshot until a valid update.
      await writeFile(file, '{"runId":"run-1","workflowName":"audit","agents":[', "utf8");
      await sleep(120);
      expect(changes.at(-1)?.[0]?.agents).toHaveLength(1);

      await writeFile(file, record(2), "utf8");
      const updateDeadline = Date.now() + 2000;
      while ((changes.at(-1)?.[0]?.agents.length ?? 0) !== 2 && Date.now() < updateDeadline) {
        await sleep(20);
      }
      expect(changes.at(-1)?.[0]?.agents).toHaveLength(2);
      expect(changes.every((next) => next.length === 1)).toBe(true);
    } finally {
      watch?.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
});
