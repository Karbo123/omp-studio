// omp /context 分类视图的解析：分类里有多条时读 `…/entries` 列表，一类只有一条时读根下的文字。
import { describe, expect, it } from "vitest";
import { applyMessage, createDocument } from "../src/shared/tsp/document.ts";
import { findContextCategory, findContextEntry, hasContextViewer } from "../src/shared/tsp/context-report.ts";
import type { TspFrame, TspNode } from "../src/shared/tsp/tsp.generated.ts";

type Node = TspNode & { id: string; k: string; p?: Record<string, unknown>; c?: readonly string[] };

const node = (id: string, k: string, p: Record<string, unknown> = {}, c: readonly string[] = []): Node =>
  ({ id, k, p, c }) as unknown as Node;

function openContextViewer(nodes: readonly Node[]): ReturnType<typeof createDocument> {
  const doc = createDocument();
  applyMessage(doc, { verb: "o", body: { id: "s:1", mode: "screen" } });
  const byId = new Map(nodes.map((item) => [item.id, item]));
  const referenced = new Set(nodes.flatMap((item) => item.c ?? []));
  const roots = nodes.filter((item) => !referenced.has(item.id)).map((item) => item.id);
  const wire = (id: string): TspNode => {
    const item = byId.get(id);
    if (item === undefined) throw new Error(`missing test node ${id}`);
    return { id: item.id, k: item.k, p: item.p, c: (item.c ?? []).map(wire) } as unknown as TspNode;
  };
  const context = { id: "o", k: "col", p: { role: "omp.context" }, c: roots.map(wire) };
  const overlay = { id: "layer.ov", k: "overlay", p: { role: "omp.overlay.report" }, c: [context] };
  const ops = [
    ["add", "layer", "s:1", null, node("layer", "col")],
    ["add", "layer.ov", "layer", null, overlay],
  ];
  const frame = { sf: "s:1", s: 1, ops } as unknown as TspFrame;
  applyMessage(doc, { verb: "f", body: frame });
  return doc;
}

describe("findContextCategory", () => {
  it("读分类列表里的每条 head / preview / hint，Back 和 Close 的 action 原样返回", () => {
    const doc = openContextViewer([
      node("o/entries", "list", {}, ["content"]),
      node("content", "row", {}, ["content/list"]),
      node("content/list", "col", {}, ["e1", "e2"]),
      node("e1", "col", {}, ["e1/head", "e1/preview", "e1/hint"]),
      node("e1/head", "text", { spans: [{ t: "[System Block 1] 3,623 tokens" }] }),
      node("e1/preview", "text", { spans: [{ t: "  line one\n  line two" }] }),
      node("e1/hint", "text", { text: "View Content" }),
      node("e2", "col", {}, ["e2/head", "e2/preview"]),
      node("e2/head", "text", { spans: [{ t: "[User Message 2] 1 token" }] }),
      node("e2/preview", "text", { spans: [{ t: "  hello" }] }),
      node("o/actions", "row", {}, ["o/back", "o/close"]),
      node("o/back", "button", { role: "omp.btn", text: "Back", actions: { click: "back" } }),
      node("o/close", "button", { role: "omp.btn", text: "Close", actions: { click: "close" } }),
    ]);
    expect(hasContextViewer(doc)).toBe(true);
    const view = findContextCategory(doc);
    expect(view?.entries).toEqual([
      { label: "System Block 1", text: "line one\nline two", truncated: true },
      { label: "User Message 2", text: "hello" },
    ]);
    expect(view?.back).toEqual({ id: "o/back", act: "back" });
    expect(view?.close).toEqual({ id: "o/close", act: "close" });
  });

  it("一类只有一条时 omp 直接打开单条视图：没有 entries 列表也能读", () => {
    const doc = openContextViewer([
      node("o/header", "text", { spans: [{ t: "[System Block 1] 3,623 tokens" }] }),
      node("o/body", "text", { spans: [{ t: "  the only entry" }] }),
      node("o/back", "button", { role: "omp.btn", text: "Back", actions: { click: "back" } }),
      node("o/close", "button", { role: "omp.btn", text: "Close", actions: { click: "close" } }),
    ]);
    const view = findContextCategory(doc);
    expect(view?.entries).toEqual([{ label: "System Block 1", text: "the only entry" }]);
    expect(view?.back).toEqual({ id: "o/back", act: "back" });
  });

  it("概览（没有 entries、没有 Back）不是分类视图", () => {
    const doc = openContextViewer([
      node("o/entries", "list", {}, []),
      node("o/close", "button", { role: "omp.btn", text: "Close", actions: { click: "close" } }),
    ]);
    expect(findContextCategory(doc)?.entries).toEqual([]);
    expect(findContextCategory(doc)?.back).toBeNull();
  });

  it("整行挂着 dblclick = open-entry 时带上 open 句柄；只有标题没有预览时也标 truncated", () => {
    const doc = openContextViewer([
      node("o/entries", "list", {}, ["content"]),
      node("content", "row", {}, ["content/list"]),
      node("content/list", "col", {}, ["e1"]),
      node("e1", "col", { actions: { click: "select-entry", dblclick: "open-entry" } }, ["e1/head", "e1/hint"]),
      node("e1/head", "text", { spans: [{ t: "[System Block 1] 3,623 tokens" }] }),
      node("e1/hint", "text", { text: "View Content" }),
      node("o/back", "button", { role: "omp.btn", text: "Back", actions: { click: "back" } }),
      node("o/close", "button", { role: "omp.btn", text: "Close", actions: { click: "close" } }),
    ]);
    expect(findContextCategory(doc)?.entries).toEqual([
      {
        label: "System Block 1",
        text: "[System Block 1] 3,623 tokens",
        truncated: true,
        open: { id: "e1", act: "open-entry" },
      },
    ]);
  });
});

describe("findContextEntry", () => {
  it("单条视图读 entry-<id> 下的全部文字，按钮文案不算正文", () => {
    const doc = openContextViewer([
      node("o/entry-42", "col", {}, ["o/entry-42/head", "o/entry-42/meta", "o/entry-42/body", "o/entry-42/copy"]),
      node("o/entry-42/head", "text", { spans: [{ t: "[System Block 1] 3,623 tokens" }] }),
      node("o/entry-42/meta", "text", { dim: true, spans: [{ t: "  dim · 3,623 tokens" }] }),
      node("o/entry-42/body", "text", { spans: [{ t: "  line one\n  line two" }] }),
      node("o/entry-42/copy", "button", { role: "omp.btn", text: "Copy", actions: { click: "copy" } }),
      node("o/back", "button", { role: "omp.btn", text: "Back", actions: { click: "back" } }),
      node("o/close", "button", { role: "omp.btn", text: "Close", actions: { click: "close" } }),
    ]);
    const view = findContextEntry(doc);
    expect(view?.text).toBe("[System Block 1] 3,623 tokens\ndim · 3,623 tokens\nline one\nline two");
    expect(view?.label).toBe("System Block 1");
    expect(view?.back).toEqual({ id: "o/back", act: "back" });
    expect(view?.close).toEqual({ id: "o/close", act: "close" });
  });

  it("不在单条视图时为 null", () => {
    const doc = openContextViewer([
      node("o/header", "text", { spans: [{ t: "used 8.2K" }] }),
      node("o/close", "button", { role: "omp.btn", text: "Close", actions: { click: "close" } }),
    ]);
    expect(findContextEntry(doc)).toBeNull();
  });
});
