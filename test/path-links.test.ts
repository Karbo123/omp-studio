import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { findPathCandidates, findWholePathCandidate, suppressedPathPrefixes } from "../src/shared/path-links.ts";
import { normalizePathInput, resolvePathLinks } from "../src/main/files/path-links.ts";

describe("conversation path candidates", () => {
  it("finds Windows, POSIX, home and relative paths without swallowing line suffixes", () => {
    const text = "See C:\\work\\a.ts:12, ~/notes.md, /mnt/c/Users/x.txt and ./src/b.ts.";
    expect(findPathCandidates(text).map((item) => item.text)).toEqual([
      "C:\\work\\a.ts",
      "~/notes.md",
      "/mnt/c/Users/x.txt",
      "./src/b.ts",
    ]);
  });

  it("supports quoted paths with spaces and bare filenames", () => {
    expect(
      findPathCandidates('Open "C:\\Program Files\\App\\readme.txt" or package.json.').map((item) => item.text),
    ).toEqual(["C:\\Program Files\\App\\readme.txt", "package.json"]);
  });

  it("ignores URLs and non-path prose", () => {
    expect(findPathCandidates("https://example.com/a and use src/a.ts and v1.2").map((item) => item.text)).toEqual([
      "src/a.ts",
    ]);
  });

  it("strips leading mentions and trailing Chinese punctuation", () => {
    const text = "请看 @src/a.ts，以及 src/b.ts。";
    expect(findPathCandidates(text).map((item) => item.text)).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("keeps each quoted path separate and prefers the full file over its parent folder", () => {
    const full = "../../dev-omp-studio-dynamic-workflows/omp-studio/test/workflow-model.test.ts";
    const folder = "../../dev-omp-studio-dynamic-workflows/omp-studio/test";
    for (const quote of ['"', "“", "`"]) {
      const close = quote === "“" ? "”" : quote;
      const text = `路径 ${quote}${full}${close} 你会匹配到 ${quote}${folder}${close}`;
      expect(findPathCandidates(text).map((item) => item.text)).toEqual([full]);
    }
  });

  it("strips Markdown emphasis wrapped around a path", () => {
    const full = "../../dev-omp-studio-dynamic-workflows/omp-studio/test/workflow-model.test.ts";
    expect(findPathCandidates(`**${full}**`).map((item) => item.text)).toEqual([full]);
  });

  it("suppresses a parent folder when the full file is a separate Markdown/TSP text node", () => {
    const full = "../../dev-omp-studio-dynamic-workflows/omp-studio/test/workflow-model.test.ts";
    const folder = "../../dev-omp-studio-dynamic-workflows/omp-studio/test";
    const candidates = [...findPathCandidates(full), ...findPathCandidates(folder)];
    expect([...suppressedPathPrefixes(candidates)]).toEqual([folder]);
  });

  it("strips line/range selectors and keeps their line metadata", () => {
    const full = "../../dev-omp-studio-dynamic-workflows/omp-studio/test/workflow-model.test.ts";
    expect(findWholePathCandidate(`${full}:173-318:raw`)).toMatchObject({
      text: full,
      start: 0,
      end: full.length,
      line: 173,
      endLine: 318,
    });
    expect(findWholePathCandidate(`"${full}:40:7"`)).toMatchObject({ text: full, line: 40, column: 7 });
    expect(findPathCandidates(`\`${full}:173-318\``).map((item) => item.text)).toEqual([full]);
    expect(findPathCandidates(`(${full}:12-14)`)[0]).toMatchObject({ text: full, line: 12, endLine: 14 });
  });

  it("supports full-width parentheses, bare home and fenced-code paths", () => {
    expect(findPathCandidates("（C:/Users/Karbo/omp-studio/chats）").map((item) => item.text)).toEqual([
      "C:/Users/Karbo/omp-studio/chats",
    ]);
    expect(findWholePathCandidate("~")).toMatchObject({ text: "~" });
    expect(findPathCandidates("```\nC:/work/a.ts:12\n```").map((item) => item.text)).toEqual(["C:/work/a.ts"]);
  });
});

describe("path-link resolution", () => {
  it("normalizes file URLs, home, and WSL Windows-drive paths", () => {
    const file = pathToFileURL("C:\\work\\a b.ts").href;
    expect(normalizePathInput(file, { cwd: "C:\\work", home: "C:\\Users\\karbo", platform: "win32" })).toBe(
      "C:\\work\\a b.ts",
    );
    expect(normalizePathInput("~/notes.md", { cwd: "C:\\work", home: "C:\\Users\\karbo", platform: "win32" })).toBe(
      "C:\\Users\\karbo\\notes.md",
    );
    expect(normalizePathInput("~", { cwd: "C:\\work", home: "C:\\Users\\karbo", platform: "win32" })).toBe(
      "C:\\Users\\karbo",
    );
    expect(normalizePathInput("/mnt/c/Users/karbo/a.ts", { cwd: "C:\\work", platform: "win32" })).toBe(
      "C:\\Users\\karbo\\a.ts",
    );
    expect(normalizePathInput("/C:/Users/karbo/a.ts", { cwd: "C:\\work", platform: "win32" })).toBe(
      "C:\\Users\\karbo\\a.ts",
    );
    expect(normalizePathInput("file:///mnt/c/Users/karbo/a.ts", { cwd: "C:\\work", platform: "win32" })).toBe(
      "C:\\Users\\karbo\\a.ts",
    );
    expect(
      normalizePathInput(
        "“../../dev-omp-studio-dynamic-workflows/omp-studio/test/workflow-model.test.ts:173-318:raw”",
        {
          cwd: "C:\\Users\\karbo\\omp-studio\\chats",
          platform: "win32",
        },
      ),
    ).toBe("C:\\Users\\karbo\\dev-omp-studio-dynamic-workflows\\omp-studio\\test\\workflow-model.test.ts");
  });

  it("resolves the full file when the text also names its parent folder", async () => {
    const root = await mkdtemp(join(tmpdir(), "studio-path-full-"));
    const parent = join(root, "karbo");
    const cwd = join(parent, "omp-studio", "chats");
    const folder = join(parent, "dev-omp-studio-dynamic-workflows", "omp-studio", "test");
    const file = join(folder, "workflow-model.test.ts");
    await mkdir(cwd, { recursive: true });
    await mkdir(folder, { recursive: true });
    await writeFile(file, "export const value = 1;\n", "utf8");
    try {
      const relative = join(
        "..",
        "..",
        "dev-omp-studio-dynamic-workflows",
        "omp-studio",
        "test",
        "workflow-model.test.ts",
      );
      const parentRelative = join("..", "..", "dev-omp-studio-dynamic-workflows", "omp-studio", "test");
      const text = `“${relative}” 和 “${parentRelative}”`;
      const candidates = findPathCandidates(text);
      expect(candidates.map((candidate) => candidate.text)).toEqual([relative]);
      const [resolved] = await resolvePathLinks(
        cwd,
        [cwd],
        candidates.map((candidate) => candidate.text),
      );
      expect(resolved).toMatchObject({ kind: "file", path: file, previewable: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stats files and folders and marks previewable text", async () => {
    const root = await mkdtemp(join(tmpdir(), "studio-path-links-"));
    const cwd = join(root, "project");
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src", "a.ts"), "export const a = 1;\n", "utf8");
    await writeFile(join(cwd, "blob.bin"), Buffer.from([0, 1, 2]));
    try {
      const [file, folder, binary, missing, selected] = await resolvePathLinks(
        cwd,
        [cwd],
        ["src/a.ts", "src", "blob.bin", "missing.ts", "src/a.ts:2-3"],
      );
      expect(file).toMatchObject({
        kind: "file",
        root: 0,
        relative: "src/a.ts",
        previewable: true,
      });
      expect(folder).toMatchObject({ kind: "directory", root: 0, relative: "src", previewable: false });
      expect(binary).toMatchObject({ kind: "file", previewable: false });
      expect(missing?.kind).toBe("missing");
      expect(selected).toMatchObject({ kind: "file", path: join(cwd, "src", "a.ts"), line: 2, endLine: 3 });

      const outsideFile = join(root, "outside.txt");
      await writeFile(outsideFile, "outside", "utf8");
      const [absolute, outside] = await resolvePathLinks(cwd, [cwd], [join(cwd, "src", "a.ts"), outsideFile]);
      expect(absolute).toMatchObject({ kind: "file", root: 0, relative: "src/a.ts", previewable: true });
      expect(outside).toMatchObject({ kind: "file", root: null, relative: null, previewable: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
