// Turn prose path candidates into concrete local paths, then stat them. The
// renderer only receives existence/type metadata; file contents stay in the
// existing preview IPC. Relative paths resolve against the task cwd, `~`
// against the user's home, and WSL /mnt/<drive> paths against the matching
// Windows drive.
import { open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ResolvedPathLink } from "../../shared/ipc.ts";
import { LINE_SUFFIX, parsePathSelector, stripPathSelector } from "../../shared/path-links.ts";
import { assertLocalFilePath } from "../ipc/task-file-path.ts";

const MAX_INPUT = 2048;
const MAX_BATCH = 64;
const previewTextMaxBytes = 2 * 1024 * 1024;
const previewImageMaxBytes = 20 * 1024 * 1024;
const imageExtensions: Readonly<Record<string, true>> = {
  ".png": true,
  ".jpg": true,
  ".jpeg": true,
  ".gif": true,
  ".webp": true,
  ".bmp": true,
  ".ico": true,
  ".svg": true,
};
const htmlExtensions: Readonly<Record<string, true>> = { ".html": true, ".htm": true };
const binaryExtensions: Readonly<Record<string, true>> = {
  ".pdf": true,
  ".docx": true,
  ".xlsx": true,
  ".pptx": true,
  ".zip": true,
  ".gz": true,
  ".tar": true,
  ".7z": true,
  ".rar": true,
  ".exe": true,
  ".dll": true,
  ".bin": true,
  ".woff": true,
  ".woff2": true,
  ".ttf": true,
  ".otf": true,
  ".mp3": true,
  ".mp4": true,
  ".mov": true,
  ".avi": true,
  ".mkv": true,
  ".wasm": true,
  ".class": true,
  ".jar": true,
  ".pyc": true,
};
const previewableCache = new Map<string, boolean>();

export interface NormalizePathOptions {
  cwd: string;
  home?: string;
  platform?: NodeJS.Platform;
}

/**
 * Normalize one path as it may appear in prose. Returns an absolute local path
 * or null for something that is not a local path (URL, network share, device).
 * Windows and POSIX behavior is selected by `platform` so this stays testable
 * on either host.
 */
export function normalizePathInput(input: string, options: NormalizePathOptions): string | null {
  const platform = options.platform ?? process.platform;
  const win = platform === "win32";
  let value = input.trim();
  if (value.length === 0 || value.length > MAX_INPUT) return null;
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'")) ||
    (value.startsWith("`") && value.endsWith("`")) ||
    (value.startsWith("“") && value.endsWith("”")) ||
    (value.startsWith("‘") && value.endsWith("’"))
  ) {
    value = value.slice(1, -1).trim();
  }
  if (value === "") return null;
  value = stripPathSelector(value);
  if (value === "") return null;

  if (/^file:\/\//i.test(value)) {
    try {
      value = fileURLToPath(value);
    } catch {
      // Windows rejects file:///mnt/c; keep the pathname so the WSL mapping below can handle it.
      try {
        const url = new URL(value);
        if (url.protocol !== "file:" || url.host !== "" || url.pathname === "") return null;
        value = decodeURIComponent(url.pathname);
      } catch {
        return null;
      }
    }
  } else {
    try {
      value = decodeURIComponent(value);
    } catch {
      // Not percent-encoded; use the original text.
    }
  }

  const home = options.home ?? homedir();
  if (value === "~" || /^~[\\/]/.test(value)) {
    const rest = value === "~" ? "" : value.slice(1).replace(/^[\\/]+/, "");
    value = rest === "" ? home : win ? path.win32.join(home, rest) : path.join(home, rest);
  }

  if (win) {
    // WSL's Windows-drive mount: /mnt/c/Users/... -> C:\Users\...
    const mount = /^[\\/]mnt[\\/]([a-zA-Z])(?=[\\/]|$)/i.exec(value);
    if (mount) value = `${mount[1]!.toUpperCase()}:${value.slice(mount[0].length) || "\\"}`;
    // file URL paths on Windows can be /C:/...; more generally accept /C:/...
    if (/^[\\/][a-zA-Z]:[\\/]/.test(value)) value = value.slice(1);
    if (/^[a-zA-Z]:(?![\\/])/.test(value)) return null;
    value = path.win32.normalize(value);
    return path.win32.isAbsolute(value) ? value : path.win32.resolve(options.cwd, value);
  }

  value = path.normalize(value);
  return path.isAbsolute(value) ? value : path.resolve(options.cwd, value);
}

function rootOf(file: string, roots: readonly string[]): { root: number; relative: string } | null {
  let best: { root: number; relative: string } | null = null;
  for (const [index, root] of roots.entries()) {
    const relative = path.relative(root, file);
    if (relative !== "" && (relative.startsWith("..") || path.isAbsolute(relative))) continue;
    if (best === null || root.length > roots[best.root]!.length) {
      best = { root: index, relative: relative.split(path.sep).join("/") };
    }
  }
  return best;
}

async function previewable(file: string, size: number, mtimeMs: number, ext: string): Promise<boolean> {
  if (size > previewTextMaxBytes) return false;
  if (Object.hasOwn(imageExtensions, ext)) return size <= previewImageMaxBytes;
  if (Object.hasOwn(htmlExtensions, ext)) return size <= previewTextMaxBytes;
  if (Object.hasOwn(binaryExtensions, ext)) return false;
  const key = `${file}\0${size}\0${mtimeMs}`;
  const cached = previewableCache.get(key);
  if (cached !== undefined) return cached;
  let value = false;
  try {
    const handle = await open(file, "r");
    try {
      const buffer = Buffer.allocUnsafe(Math.min(8000, size));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      value = !buffer.subarray(0, bytesRead).includes(0);
    } finally {
      await handle.close();
    }
  } catch {
    value = false;
  }
  if (previewableCache.size >= 500) previewableCache.clear();
  previewableCache.set(key, value);
  return value;
}

function selectorOf(input: string): Pick<ResolvedPathLink, "line" | "endLine" | "column"> {
  const value = input.trim().replace(/^["'`“‘]|["'`”’]$/g, "");
  const match = LINE_SUFFIX.exec(value);
  // `file.ts:12:30:45` is a path followed by a timestamp, not `:30:45`.
  if (match === null || (match[0].startsWith(":") && /\d/.test(value[match.index - 1] ?? ""))) return {};
  const parsed = parsePathSelector(match[0]);
  return parsed === null
    ? {}
    : {
        ...(parsed.line === undefined ? {} : { line: parsed.line }),
        ...(parsed.endLine === undefined ? {} : { endLine: parsed.endLine }),
        ...(parsed.column === undefined ? {} : { column: parsed.column }),
      };
}

async function resolveOne(input: string, cwd: string, roots: readonly string[]): Promise<ResolvedPathLink> {
  const missing: ResolvedPathLink = {
    input,
    path: "",
    kind: "missing",
    root: null,
    relative: null,
    previewable: false,
    ...selectorOf(input),
  };
  const absolute = normalizePathInput(input, { cwd });
  if (absolute === null) return missing;
  try {
    assertLocalFilePath(absolute);
  } catch {
    return missing;
  }
  let info;
  try {
    info = await stat(absolute);
  } catch {
    return { ...missing, path: absolute };
  }
  if (!info.isDirectory() && !info.isFile()) return { ...missing, path: absolute };
  const rootInfo = rootOf(absolute, roots);
  if (!info.isFile()) {
    return { ...missing, path: absolute, kind: "directory", ...rootInfo };
  }
  const ext = path.extname(absolute).toLowerCase();
  return {
    input,
    path: absolute,
    kind: "file",
    root: rootInfo?.root ?? null,
    relative: rootInfo?.relative ?? null,
    previewable: await previewable(absolute, info.size, info.mtimeMs, ext),
    ...selectorOf(input),
  };
}

export async function resolvePathLinks(
  cwd: string,
  roots: readonly string[],
  inputs: readonly string[],
): Promise<ResolvedPathLink[]> {
  if (inputs.length > MAX_BATCH) throw new Error(`at most ${MAX_BATCH} path candidates per request`);
  return Promise.all(inputs.map((input) => resolveOne(input.slice(0, MAX_INPUT), cwd, roots)));
}
