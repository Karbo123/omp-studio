// Conversation path links: resolve candidates and open a local path with the
// OS default app. The Studio-owned context menu lives in the renderer; the
// renderer never reads path contents through this module.
import { stat } from "node:fs/promises";
import { app, shell } from "electron";
import type { HandlerGroup, ResolvedPathLink } from "../../shared/ipc.ts";
import { getTaskPool } from "../tasks/runtime.ts";
import { normalizePathInput, resolvePathLinks as resolveLinks } from "../files/path-links.ts";
import { assertLocalFilePath } from "./task-file-path.ts";
import { parseString, parseTaskId } from "./validate.ts";

const maxCandidates = 64;

function parsePathList(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error("paths must be an array");
  if (value.length > maxCandidates) throw new Error(`at most ${maxCandidates} paths`);
  return value.map((path) => parseString(path, "path", 2048));
}

function existingPath(value: unknown): string {
  const input = parseString(value, "path", 2048);
  const file = normalizePathInput(input, { cwd: process.cwd() });
  if (file === null) throw new Error("invalid local path");
  assertLocalFilePath(file);
  return file;
}

export const pathLinkHandlers: HandlerGroup<"resolvePathLinks" | "openPathWithSystem" | "getPathIcon"> = {
  async resolvePathLinks(taskId, inputs) {
    const id = parseTaskId(taskId);
    const pool = await getTaskPool();
    const cwd = pool.taskCwd(id);
    const roots = [cwd, ...pool.taskWorkspaceDirs(id)];
    return resolveLinks(cwd, roots, parsePathList(inputs)) as Promise<ResolvedPathLink[]>;
  },

  async openPathWithSystem(input) {
    const file = existingPath(input);
    const info = await stat(file).catch(() => null);
    if (info === null) throw new Error("path does not exist");
    const error = await shell.openPath(file);
    if (error !== "") throw new Error(error);
  },

  async getPathIcon(input) {
    const file = existingPath(input);
    const info = await stat(file).catch(() => null);
    if (info === null) return null;
    const icon = await app.getFileIcon(file, { size: "normal" }).catch(() => null);
    return icon === null || icon.isEmpty() ? null : icon.toDataURL();
  },
};
