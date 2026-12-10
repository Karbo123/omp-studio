import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskId } from "../src/shared/ipc.ts";

const mocks = vi.hoisted(() => ({
  cwd: "",
  dirs: [] as string[],
  opened: [] as string[],
}));
vi.mock("electron", () => ({
  shell: {
    openPath: async (file: string) => {
      mocks.opened.push(file);
      return "";
    },
  },
}));
vi.mock("../src/main/tasks/runtime.ts", () => ({
  getTaskPool: async () => ({
    taskCwd: () => mocks.cwd,
    taskWorkspaceDirs: () => mocks.dirs,
  }),
}));

import { pathLinkHandlers } from "../src/main/ipc/path-link-handlers.ts";

let scratch = "";
beforeEach(async () => {
  scratch = await mkdtemp(path.join(os.tmpdir(), "omp-path-menu-"));
  mocks.cwd = path.join(scratch, "task");
  await mkdir(path.join(mocks.cwd, "src"), { recursive: true });
  await writeFile(path.join(mocks.cwd, "src", "a.ts"), "export const a = 1;\n", "utf8");
  mocks.dirs = [];
  mocks.opened = [];
});
afterEach(() => rm(scratch, { recursive: true, force: true, maxRetries: 10 }));

describe("conversation path IPC", () => {
  it("resolves candidates against the task cwd and workspace roots", async () => {
    const [file, folder] = await pathLinkHandlers.resolvePathLinks("t1" as TaskId, ["src/a.ts", "src"]);
    expect(file).toMatchObject({ kind: "file", root: 0, relative: "src/a.ts", previewable: true });
    expect(folder).toMatchObject({ kind: "directory", root: 0, relative: "src" });
  });

  it("resolves every selector form against the task cwd", async () => {
    const [range, columns, parens, plus, hash, raw, crossLine, multi] = await pathLinkHandlers.resolvePathLinks(
      "t1" as TaskId,
      [
        "src/a.ts:2-3",
        "src/a.ts:2:3",
        "src/a.ts(2,3)",
        "src/a.ts:2+3",
        "src/a.ts#L2-L3",
        "src/a.ts:raw:2-3",
        "src/a.ts\n:2-3",
        "src/a.ts:2-3,7-9",
      ],
    );
    for (const item of [range, columns, parens, plus, hash, raw, crossLine, multi]) {
      expect(item).toMatchObject({ kind: "file", path: path.join(mocks.cwd, "src", "a.ts") });
    }
    expect(range).toMatchObject({ line: 2, endLine: 3 });
    expect(columns).toMatchObject({ line: 2, column: 3 });
    expect(parens).toMatchObject({ line: 2, column: 3 });
    expect(plus).toMatchObject({ line: 2, endLine: 4 });
    expect(hash).toMatchObject({ line: 2, endLine: 3 });
    expect(raw).toMatchObject({ line: 2, endLine: 3 });
    expect(crossLine).toMatchObject({ line: 2, endLine: 3 });
    expect(multi).toMatchObject({ line: 2, endLine: 3 });
  });

  it("opens an existing path with the OS default app", async () => {
    const file = path.join(mocks.cwd, "src", "a.ts");
    await pathLinkHandlers.openPathWithSystem(file);
    expect(mocks.opened).toEqual([file]);
  });

  it("rejects network paths and missing paths", async () => {
    await expect(pathLinkHandlers.openPathWithSystem("\\\\server\\share\\x")).rejects.toThrow();
    await expect(pathLinkHandlers.openPathWithSystem(path.join(scratch, "missing.ts"))).rejects.toThrow();
    expect(mocks.opened).toEqual([]);
  });
});
