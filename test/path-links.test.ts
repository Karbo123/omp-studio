import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { findPathCandidates } from "../src/shared/path-links.ts";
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
    expect(normalizePathInput("/mnt/c/Users/karbo/a.ts", { cwd: "C:\\work", platform: "win32" })).toBe(
      "C:\\Users\\karbo\\a.ts",
    );
    expect(normalizePathInput("/C:/Users/karbo/a.ts", { cwd: "C:\\work", platform: "win32" })).toBe(
      "C:\\Users\\karbo\\a.ts",
    );
    expect(normalizePathInput("file:///mnt/c/Users/karbo/a.ts", { cwd: "C:\\work", platform: "win32" })).toBe(
      "C:\\Users\\karbo\\a.ts",
    );
  });

  it("stats files and folders and marks previewable text", async () => {
    const root = await mkdtemp(join(tmpdir(), "studio-path-links-"));
    const cwd = join(root, "project");
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src", "a.ts"), "export const a = 1;\n", "utf8");
    await writeFile(join(cwd, "blob.bin"), Buffer.from([0, 1, 2]));
    try {
      const [file, folder, binary, missing] = await resolvePathLinks(
        cwd,
        [cwd],
        ["src/a.ts", "src", "blob.bin", "missing.ts"],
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
