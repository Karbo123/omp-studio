// TSP 任务的会话树：读 omp 会话文件（fixtures/omp-session，omp 18.12.5 真实产出，cwd 已脱敏）建树；
// omp `/tree` 选择器、回溯后的输入框、用户消息卡片的位置，按 omp 自己录的 TSP 流（fixtures/tsp/session-tree.jsonl）逐帧验证。
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildTreeFromEntries,
  findUserEntry,
  fileLeafId,
  parseSessionEntries,
  pruneSessionForFork,
  type LeafOverride,
} from "../src/main/tsp/session-tree-file.ts";
import { applyMessage, createDocument } from "../src/shared/tsp/document.ts";
import {
  SUMMARY_NO,
  findSummaryPicker,
  findComposerEditor,
  findTreePicker,
  findTreeLabelInput,
  hasNavigatedToast,
  userCardFromEnd,
} from "../src/shared/tsp/session-tree.ts";
import { focusIndexFromEnd } from "../src/renderer/src/features/conversation/tree-focus.ts";
import { loadTspFixture, tspDocMessages } from "./tsp-fixtures.ts";

const sessionDir = path.resolve(import.meta.dirname, "..", "fixtures", "omp-session");
const linear = readFileSync(path.join(sessionDir, "linear.jsonl"), "utf8");
const branched = readFileSync(path.join(sessionDir, "branched.jsonl"), "utf8");
const labeled = readFileSync(path.join(sessionDir, "labeled.jsonl"), "utf8");
const buildTreeFromSessionText = (text: string, override?: LeafOverride) =>
  buildTreeFromEntries(parseSessionEntries(text), override);

// linear：两轮对话 ALPHA / BETA（omp 18.12.5 `omp -p` + `--continue -p`）。
const ALPHA = "beac8e08";
const BETA = "b772c2f5";
// branched：同一份会话里在 `/tree` 回到 BETA 之前，再发一句 GAMMA（同一个文件里长出第二条分支）。
const GAMMA = "47b8e31d";

describe("parseSessionEntries", () => {
  it("跳过文件头（title、session），按文件顺序给出带 id 和 parentId 的条目", () => {
    const entries = parseSessionEntries(linear);
    expect(entries.map((entry) => entry.id)).toEqual([
      "c98d384e",
      "7013a55d",
      ALPHA,
      "0ac1f5b8",
      "42095935",
      "a6b4e493",
      BETA,
      "b05cb500",
      "d28e91a6",
    ]);
    expect(entries[0]?.parentId).toBeNull();
    expect(entries[2]?.parentId).toBe("7013a55d");
  });

  it("写到一半的最后一行跳过；中间的坏行说明文件坏了，抛错", () => {
    const lines = linear.trimEnd().split("\n");
    expect(parseSessionEntries(`${lines.join("\n")}\n{"type":"message","id":"zz`)).toHaveLength(9);
    const broken = [...lines.slice(0, 4), "{not json", ...lines.slice(4)].join("\n");
    expect(() => parseSessionEntries(broken)).toThrow(/not valid JSON/);
  });
});

describe("buildTreeFromSessionText", () => {
  it("一条直线的会话：两条用户消息都在第 0 级、都在当前分支，最后一条是当前", () => {
    expect(buildTreeFromSessionText(linear)).toEqual([
      {
        entryId: ALPHA,
        kind: "user",
        text: "Reply with exactly: ALPHA. No tools.",
        fullText: "Reply with exactly: ALPHA. No tools.",
        parent: null,
        indent: 0,
        onCurrentBranch: true,
        current: false,
      },
      {
        entryId: "42095935",
        kind: "assistant",
        text: "ALPHA",
        fullText: "ALPHA",
        firstEntryId: "42095935",
        lastEntryId: "42095935",
        parent: ALPHA,
        indent: 0,
        onCurrentBranch: true,
        current: false,
      },
      {
        entryId: BETA,
        kind: "user",
        text: "Reply with exactly: BETA. No tools.",
        fullText: "Reply with exactly: BETA. No tools.",
        parent: "42095935",
        indent: 0,
        onCurrentBranch: true,
        current: false,
      },
      {
        entryId: "b05cb500",
        kind: "assistant",
        text: "BETA",
        fullText: "BETA",
        firstEntryId: "b05cb500",
        lastEntryId: "b05cb500",
        parent: BETA,
        indent: 0,
        onCurrentBranch: true,
        current: true,
      },
    ]);
  });

  it("文件里的真分叉（/tree 回到 BETA 之前再发 GAMMA）：两条分支缩进一级，叶子所在的 GAMMA 是当前", () => {
    expect(buildTreeFromSessionText(branched)).toEqual([
      {
        entryId: ALPHA,
        kind: "user",
        text: "Reply with exactly: ALPHA. No tools.",
        fullText: "Reply with exactly: ALPHA. No tools.",
        parent: null,
        indent: 0,
        onCurrentBranch: true,
        current: false,
      },
      {
        entryId: "42095935",
        kind: "assistant",
        text: "ALPHA",
        fullText: "ALPHA",
        firstEntryId: "42095935",
        lastEntryId: "42095935",
        parent: ALPHA,
        indent: 0,
        onCurrentBranch: true,
        current: false,
      },
      {
        entryId: BETA,
        kind: "user",
        text: "Reply with exactly: BETA. No tools.",
        fullText: "Reply with exactly: BETA. No tools.",
        parent: "42095935",
        indent: 1,
        onCurrentBranch: false,
        current: false,
      },
      {
        entryId: "b05cb500",
        kind: "assistant",
        text: "BETA",
        fullText: "BETA",
        firstEntryId: "b05cb500",
        lastEntryId: "b05cb500",
        parent: BETA,
        indent: 1,
        onCurrentBranch: false,
        current: false,
      },
      {
        entryId: GAMMA,
        kind: "user",
        text: "Reply with exactly: GAMMA. No tools.",
        fullText: "Reply with exactly: GAMMA. No tools.",
        parent: "42095935",
        indent: 1,
        onCurrentBranch: true,
        current: false,
      },
      {
        entryId: "a395f03a",
        kind: "assistant",
        text: "GAMMA",
        fullText: "GAMMA",
        firstEntryId: "a395f03a",
        lastEntryId: "a395f03a",
        parent: GAMMA,
        indent: 1,
        onCurrentBranch: true,
        current: true,
      },
    ]);
  });

  it("叶子是文件最后一个可显示条目（和 omp /tree 里的 current 一致）", () => {
    expect(fileLeafId(parseSessionEntries(linear))).toBe("b05cb500");
    expect(fileLeafId(parseSessionEntries(branched))).toBe("a395f03a");
    expect(fileLeafId([])).toBeNull();
  });

  it("末尾是 model_change 等无消息父链的元数据时，叶子回到最后一条消息，整条会话不会误判为不在当前分支", () => {
    const withMetadata = `${linear.trimEnd()}\n${JSON.stringify({
      type: "model_change",
      id: "metadata-last",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
    })}`;
    expect(fileLeafId(parseSessionEntries(withMetadata))).toBe("b05cb500");
    expect(buildTreeFromSessionText(withMetadata).every((node) => node.onCurrentBranch)).toBe(true);
  });

  it("回溯空档：文件还没往下长时叶子按 override（回到 BETA 之前 = a6b4e493），文件长了就不再生效", () => {
    const override = { afterEntryId: "d28e91a6", leafId: "a6b4e493" };
    expect(
      buildTreeFromSessionText(linear, override).map((node) => [node.entryId, node.onCurrentBranch, node.current]),
    ).toEqual([
      [ALPHA, true, false],
      ["42095935", true, true],
      [BETA, false, false],
      ["b05cb500", false, false],
    ]);
    // 文件最后一个条目不是 override 记的那个了（发了新消息）：按文件。
    expect(buildTreeFromSessionText(branched, override).find((node) => node.current)?.entryId).toBe("a395f03a");
  });

  it("omp 自己注入的用户消息（attribution=agent）不进树", () => {
    const injected = `${linear.trimEnd()}\n${JSON.stringify({
      type: "message",
      id: "ff000001",
      parentId: "d28e91a6",
      message: { role: "user", content: [{ type: "text", text: "injected" }], attribution: "agent" },
    })}\n`;
    expect(buildTreeFromSessionText(injected).map((node) => node.entryId)).toEqual([
      ALPHA,
      "42095935",
      BETA,
      "b05cb500",
    ]);
  });
});

describe("findUserEntry", () => {
  it("用户消息给出父条目和完整文字；助手消息、标记条目、不存在的 id 都是 null", () => {
    const entries = parseSessionEntries(linear);
    expect(findUserEntry(entries, BETA)).toEqual({
      parentId: "a6b4e493",
      text: "Reply with exactly: BETA. No tools.",
      lastEntryId: "d28e91a6",
    });
    expect(findUserEntry(entries, "b05cb500")).toBeNull();
    expect(findUserEntry(entries, "a6b4e493")).toBeNull();
    expect(findUserEntry(entries, "nope")).toBeNull();
  });

  it("多个文本块用换行连起来，不截断长文字", () => {
    const long = "x".repeat(500);
    const text = JSON.stringify({
      type: "message",
      id: "aa",
      parentId: null,
      message: {
        role: "user",
        content: [{ type: "text", text: long }, { type: "image" }, { type: "text", text: "tail" }],
      },
    });
    expect(findUserEntry(parseSessionEntries(text), "aa")?.text).toBe(`${long}\ntail`);
  });
});

describe("omp 18.12.5 的 /tree 录制（fixtures/tsp/session-tree.jsonl）", () => {
  const fixture = loadTspFixture("session-tree");
  const messages = tspDocMessages(fixture);

  it("录制里的用户操作：send /tree、activate 一条用户消息、edit 清空预填的输入框", () => {
    const events = fixture.filter((line) => line.dir === "in").map((line) => line.body as { ev: string });
    expect(events.filter((event) => event.ev !== "ack")).toEqual([
      { ev: "send", sf: "s:1", id: "j.line/input", text: "/tree" },
      { ev: "activate", sf: "s:1", id: "s.^picker", item: BETA },
      { ev: "edit", sf: "s:1", id: "j.line/input", from: 0, to: 35, text: "", cursor: 0, len: 35 },
    ]);
  });

  it("选择器：layout=tree 的 picker，items 是条目 id，current 是叶子；选完关闭、输入框被预填、出现 Navigated toast，清空后为空", () => {
    const doc = createDocument();
    let pickerSeen = false;
    let navigated = false;
    let prefilled = false;
    let cleared = false;
    for (const { message } of messages) {
      applyMessage(doc, message);
      const picker = findTreePicker(doc);
      if (picker !== null && !pickerSeen) {
        pickerSeen = true;
        expect(picker.items).toEqual([
          "c98d384e",
          "7013a55d",
          ALPHA,
          "0ac1f5b8",
          "42095935",
          "a6b4e493",
          BETA,
          "b05cb500",
          "d28e91a6",
        ]);
        expect(picker.current).toEqual(["d28e91a6"]);
        expect(picker.id).toBe("s.^picker");
      }
      if (pickerSeen && picker === null && hasNavigatedToast(doc)) navigated = true;
      const editor = findComposerEditor(doc);
      if (pickerSeen && picker === null && editor?.text === "Reply with exactly: BETA. No tools.") {
        prefilled = true;
        expect(editor).toMatchObject({ sf: "s:1", id: "j.line/input" });
      }
      if (prefilled && editor?.text === "") cleared = true;
    }
    expect({ pickerSeen, navigated, prefilled, cleared }).toEqual({
      pickerSeen: true,
      navigated: true,
      prefilled: true,
      cleared: true,
    });
  });

  it("模型选择器不是 tree 布局，不会被当成会话树", () => {
    const doc = createDocument();
    for (const { message } of tspDocMessages(loadTspFixture("picker"))) {
      applyMessage(doc, message);
      expect(findTreePicker(doc)).toBeNull();
    }
  });

  it("用户消息卡片：从末尾数第几张（回退图标点的是哪一条）；回溯后 omp 只重画到新叶子，剩下的卡片重新数", () => {
    const doc = createDocument();
    let checkedBefore = false;
    for (const { message } of messages) {
      applyMessage(doc, message);
      if (findTreePicker(doc) !== null && !checkedBefore) {
        checkedBefore = true;
        // 选择器刚打开：ALPHA、BETA 两张卡片。
        expect(userCardFromEnd(doc, "s:1", "q.tools/rewind")).toBe(0);
        expect(userCardFromEnd(doc, "s:1", "o.tools/rewind")).toBe(1);
        expect(userCardFromEnd(doc, "s:1", "o")).toBe(1);
        expect(userCardFromEnd(doc, "s:1", "j.line/input")).toBeNull();
        expect(userCardFromEnd(doc, "s:9", "o")).toBeNull();
      }
    }
    expect(checkedBefore).toBe(true);
    // 回溯到 BETA 之前之后只剩 ALPHA 一张。
    expect(userCardFromEnd(doc, "s:1", "o.tools/rewind")).toBe(0);
    expect(userCardFromEnd(doc, "s:1", "q.tools/rewind")).toBeNull();
  });
});

describe("打标签（omp 18.12.6 实测，fixtures/tsp/session-tree-label.jsonl + fixtures/omp-session/labeled.jsonl）", () => {
  const LABELED = "93021031";
  const fixture = loadTspFixture("session-tree-label");

  it("录制里的用户操作：send /tree → select 条目 → action label → edit 填字（输入框节点 t）→ action label-save", () => {
    const events = fixture.filter((line) => line.dir === "in" && (line.body as { ev?: string }).ev !== "ack");
    expect(events.map((line) => line.body)).toEqual([
      { ev: "send", sf: "s:1", id: "j.line/input", text: "/tree" },
      { ev: "select", sf: "s:1", id: "s.^picker", item: LABELED },
      { ev: "action", sf: "s:1", id: "s.^picker", act: "label" },
      { ev: "edit", sf: "s:1", id: "t", from: 0, to: 0, text: "my label", cursor: 8, len: 0 },
      { ev: "action", sf: "s:1", id: "s.^picker", act: "label-save" },
      "\u001b",
    ]);
  });

  it("选择器进入打标签状态时 actions 变成 label-save / close 并多出 input 节点；填字后 text 跟着变；保存后回到 switch 等动作", () => {
    const doc = createDocument();
    const seen: { actions: string[]; label: string | null }[] = [];
    for (const { message } of tspDocMessages(fixture)) {
      applyMessage(doc, message);
      const picker = findTreePicker(doc);
      if (picker === null) continue;
      const input = findTreeLabelInput(doc);
      const last = seen.at(-1);
      const label = input === null ? null : input.text;
      if (last === undefined || last.actions.join() !== picker.actions.join() || last.label !== label)
        seen.push({ actions: picker.actions, label });
    }
    expect(seen).toEqual([
      { actions: ["switch", "summarize", "label", "filter", "close"], label: null },
      { actions: ["label-save", "close"], label: "" },
      { actions: ["label-save", "close"], label: "my label" },
      { actions: ["switch", "summarize", "label", "filter", "close"], label: null },
    ]);
    // 标签输入框归选择器所有：发 action label-save 的目标是选择器节点，edit 的目标是输入框节点。
    const probe = createDocument();
    for (const { message } of tspDocMessages(fixture)) {
      applyMessage(probe, message);
      const input = findTreeLabelInput(probe);
      if (input !== null) {
        expect(input).toMatchObject({ sf: "s:1", pickerId: "s.^picker", id: "t" });
        break;
      }
    }
  });

  it("会话文件里的 label 条目打在用户消息上（树里带 label），没有 label 条目时没有这个字段；条目 id 在选择器 items 里", () => {
    const labeled = readFileSync(path.join(sessionDir, "labeled.jsonl"), "utf8");
    const withoutLabel = labeled
      .split("\n")
      .filter((row) => !row.includes('"type":"label"'))
      .join("\n");
    const [node] = buildTreeFromSessionText(labeled);
    expect(node).toMatchObject({ entryId: LABELED, kind: "user", label: "my label", current: false });
    expect(buildTreeFromSessionText(withoutLabel)[0]).not.toHaveProperty("label");
    const doc = createDocument();
    for (const { message } of tspDocMessages(fixture)) {
      applyMessage(doc, message);
      const picker = findTreePicker(doc);
      if (picker !== null) {
        expect(picker.items).toContain(LABELED);
        expect(picker.actions).toContain("label");
        break;
      }
    }
    // label 条目（挂在叶子下）成为文件最后一个条目：叶子仍在当前分支上，用户消息仍是"当前"。
    expect(fileLeafId(parseSessionEntries(labeled))).toBe("78e6f270");
  });
});

describe("focusIndexFromEnd", () => {
  it("当前分支上倒数第 N 条用户消息在节点列表里的下标（不在分支上的分叉不数）", () => {
    const nodes = buildTreeFromSessionText(branched);
    // 节点顺序 ALPHA、BETA（另一条分支）、GAMMA；当前分支 = ALPHA、GAMMA。
    expect(focusIndexFromEnd(nodes, 0)).toBe(4);
    expect(focusIndexFromEnd(nodes, 1)).toBe(0);
    expect(focusIndexFromEnd(nodes, 2)).toBeNull();
  });
});

describe("branch_summary 条目和压缩条目", () => {
  const read = (name: string) => readFileSync(path.join(sessionDir, `${name}.jsonl`), "utf8");

  it("回溯时摘要（omp 18.12.5 实测）在文件末尾追加 branch_summary，挂在新叶子下：树里多一个摘要节点（叶子所在），用户节点不变", () => {
    const nodes = buildTreeFromSessionText(read("summarized"));
    expect(nodes.map((node) => [node.entryId, node.kind, node.onCurrentBranch, node.current])).toEqual([
      ["5bc4a7a2", "user", true, false],
      ["1afe6781", "assistant", true, false],
      ["6f8bf37c", "user", false, false],
      ["60097944", "assistant", false, false],
      ["a3351bfc", "branch_summary", true, true],
    ]);
    expect(nodes[4]?.text).toBe('The user requested a single, exact response: "BETA".');
    expect(fileLeafId(parseSessionEntries(read("summarized")))).toBe("a3351bfc");
  });

  it("压缩过的会话：compaction 条目挂在叶子下，是树里的分隔节点（带压缩前 token 数），压缩点之前的用户消息仍在树里", () => {
    const nodes = buildTreeFromSessionText(read("compacted"));
    expect(nodes.map((node) => [node.entryId, node.kind, node.current])).toEqual([
      ["5bc4a7a2", "user", false],
      ["1afe6781", "assistant", false],
      ["6f8bf37c", "user", false],
      ["60097944", "assistant", false],
      ["7e4ee1fd", "compaction", true],
    ]);
    expect(nodes[4]).toMatchObject({ tokensBefore: 8934, text: "" });
  });

  it("摘要提示录制：Summarize branch? 的 picker 在选了用户消息之后出现，答 0（No summary）后消失；树选择器带 summarize 动作", () => {
    const doc = createDocument();
    let treeActions: string[] = [];
    let prompt: { sf: string; id: string } | null = null;
    let promptGone = false;
    for (const { message } of tspDocMessages(loadTspFixture("session-tree-prompt"))) {
      applyMessage(doc, message);
      const tree = findTreePicker(doc);
      if (tree !== null) treeActions = tree.actions;
      const found = findSummaryPicker(doc);
      if (found !== null) prompt = found;
      else if (prompt !== null) promptGone = true;
    }
    expect(treeActions).toEqual(["switch", "summarize", "label", "filter", "close"]);
    expect(prompt).toEqual({ sf: "s:1", id: "t.^picker" });
    expect(SUMMARY_NO).toBe("0");
    expect(promptGone).toBe(true);
  });

  it("摘要选择器认 title + items 0,1,2，会话树和模型选择器都不是它", () => {
    const doc = createDocument();
    for (const { message } of tspDocMessages(loadTspFixture("session-tree"))) {
      applyMessage(doc, message);
      expect(findSummaryPicker(doc)).toBeNull();
    }
  });
});

describe("pruneSessionForFork（分叉时按 root → 分叉点 裁剪新会话文件）", () => {
  const sourceFile = "C:/agent/sessions/--e2e--/2026-10-21T18-14-31-448Z_branched.jsonl";
  const now = "2026-12-11T00:00:00.000Z";
  const newId = "01a26aaa-1111-7000-8000-000000000000";
  const prune = (leafId: string | null) => pruneSessionForFork(branched, { newId, sourceFile, leafId, now });

  it("只保留 root → 分叉点的单链：另一条分支的条目一条都不进新文件", () => {
    // 47b8e31d（GAMMA）之前 = a6b4e493：BETA 那一整支（b772c2f5 / b05cb500 / d28e91a6）都是旁支。
    const pruned = prune("a6b4e493");
    expect(pruned.entries).toBe(6);
    expect(parseSessionEntries(pruned.text).map((entry) => entry.id)).toEqual([
      "c98d384e",
      "7013a55d",
      "beac8e08",
      "0ac1f5b8",
      "42095935",
      "a6b4e493",
    ]);
    expect(pruned.text).not.toContain("b772c2f5");
    expect(pruned.text).not.toContain("d28e91a6");
    expect(pruned.text).not.toContain("47b8e31d");
  });

  it("标题槽保持定宽、只换更新时间；会话头写新 id、父会话文件、分叉点", () => {
    const lines = prune("a6b4e493").text.trimEnd().split("\n");
    // omp 的"256 字节标题槽"含行尾换行：行本身 255 字节，裁剪后保持同一宽度。
    expect(Buffer.byteLength(`${lines[0] as string}\n`, "utf8")).toBe(256);
    expect(JSON.parse(lines[0] as string)).toMatchObject({ type: "title", updatedAt: now });
    expect(JSON.parse(lines[1] as string)).toMatchObject({
      type: "session",
      id: newId,
      timestamp: now,
      parentSession: sourceFile,
      forkTrigger: "edit",
      branchOf: "01a15fac-0518-70e8-83a4-c77fcf32657b",
      providerPromptCacheKey: "01a15fac-0518-70e8-83a4-c77fcf32657b",
      forkedAt: "a6b4e493",
    });
  });

  it("裁剪出来的会话树是一条直线：没有缩进，全部在当前分支", () => {
    const tree = buildTreeFromEntries(parseSessionEntries(prune("b05cb500").text));
    expect(tree.map((node) => [node.entryId, node.indent, node.onCurrentBranch, node.current])).toEqual([
      ["beac8e08", 0, true, false],
      ["42095935", 0, true, false],
      ["b772c2f5", 0, true, false],
      ["b05cb500", 0, true, true],
    ]);
    // 回答之后的废弃尾段（d28e91a6）和另一条分支（GAMMA）都不在。
    expect(parseSessionEntries(prune("b05cb500").text)).toHaveLength(8);
  });

  it("分叉点在第一条消息之前：只留标题槽、会话头和链上的初始化条目", () => {
    const pruned = prune("7013a55d");
    expect(pruned.entries).toBe(2);
    expect(parseSessionEntries(pruned.text).map((entry) => entry.id)).toEqual(["c98d384e", "7013a55d"]);
    // null = 连初始化条目都不要，只有头两行。
    const bare = prune(null);
    expect(bare.entries).toBe(0);
    expect(bare.text.trimEnd().split("\n")).toHaveLength(2);
    expect(parseSessionEntries(bare.text)).toEqual([]);
  });

  it("断链时把链头的 parentId 接到 null；分叉点不在文件里直接抛错", () => {
    const text = [
      JSON.stringify({ type: "session", version: 3, id: "s", timestamp: now, cwd: "C:/p" }),
      JSON.stringify({ type: "message", id: "u1", parentId: "ghost", message: { role: "user", content: "hi" } }),
    ].join("\n");
    const pruned = pruneSessionForFork(text, { newId, sourceFile, leafId: "u1", now });
    expect(parseSessionEntries(pruned.text).map((entry) => [entry.id, entry.parentId])).toEqual([["u1", null]]);
    expect(() => prune("nope")).toThrow(/not in this session/);
    expect(() => pruneSessionForFork("not json", { newId, sourceFile, leafId: null, now })).toThrow(/session header/);
  });

  it("最后一条非空行写到一半时忽略；中间的坏行仍然抛错", () => {
    const header = JSON.stringify({ type: "session", version: 3, id: "s", timestamp: now, cwd: "C:/p" });
    const message = JSON.stringify({
      type: "message",
      id: "u1",
      parentId: null,
      message: { role: "user", content: "hi" },
    });
    const torn = pruneSessionForFork(`${header}\n${message}\n{"type":"mess`, {
      newId,
      sourceFile,
      leafId: "u1",
      now,
    });
    expect(parseSessionEntries(torn.text).map((entry) => entry.id)).toEqual(["u1"]);
    const broken = `${header}\n${message}\n{not json\n${message.replace('"u1"', '"u2"')}`;
    expect(() => pruneSessionForFork(broken, { newId, sourceFile, leafId: "u2", now })).toThrow(/not valid JSON/);
  });

  it("旧标题行没有 pad 时不再强行撑宽首行", () => {
    const title = { type: "title", title: "旧标题" };
    const text = [
      JSON.stringify(title),
      JSON.stringify({ type: "session", version: 3, id: "s", timestamp: now, cwd: "C:/p" }),
      JSON.stringify({
        type: "message",
        id: "u1",
        parentId: null,
        message: { role: "user", content: "hi" },
      }),
    ].join("\n");
    const first = pruneSessionForFork(text, { newId, sourceFile, leafId: "u1", now }).text.split("\n")[0] as string;
    const slot = JSON.parse(first) as Record<string, unknown>;
    expect(slot).not.toHaveProperty("pad");
    expect(first).toBe(JSON.stringify({ ...title, updatedAt: now }));
  });

  it("标签不在 root → 分叉点链上时重接到链尾：新文件仍是单链，树里保留标签", () => {
    const pruned = pruneSessionForFork(labeled, { newId, sourceFile, leafId: "75661b9c", now });
    const entries = parseSessionEntries(pruned.text);
    // label 78e6f270 挂在打标当时的叶子 75661b9c 下，不在祖先链上：追加到链尾，父链不断。
    expect(entries.map((entry) => [entry.id, entry.parentId])).toEqual([
      ["a3840a79", null],
      ["3044fbb4", "a3840a79"],
      ["93021031", "3044fbb4"],
      ["8537bc1c", "93021031"],
      ["75661b9c", "8537bc1c"],
      ["78e6f270", "75661b9c"],
    ]);
    const tree = buildTreeFromEntries(entries);
    expect(tree.find((node) => node.entryId === "93021031")?.label).toBe("my label");
  });

  it("分叉点比标签还早：标签照样追加在裁剪后的链尾，链上每条都闭合", () => {
    const pruned = pruneSessionForFork(labeled, { newId, sourceFile, leafId: "93021031", now });
    const entries = parseSessionEntries(pruned.text);
    expect(entries.map((entry) => [entry.id, entry.parentId])).toEqual([
      ["a3840a79", null],
      ["3044fbb4", "a3840a79"],
      ["93021031", "3044fbb4"],
      ["78e6f270", "93021031"],
    ]);
    expect(buildTreeFromEntries(entries).find((node) => node.entryId === "93021031")?.label).toBe("my label");
  });

  it("后续被空标签清除的节点分叉后不复活旧标签；链上留着的旧标签会被清除条目盖掉", () => {
    const clear = JSON.stringify({
      type: "label",
      id: "label-clear",
      parentId: "78e6f270",
      targetId: "93021031",
      label: "",
      timestamp: "2026-10-23T15:41:00.000Z",
    });
    // 空标签和旧标签都不在链上：两个都不追加，新文件里没有这个目标的标签。
    const dropped = pruneSessionForFork(`${labeled.trimEnd()}\n${clear}\n`, {
      newId,
      sourceFile,
      leafId: "75661b9c",
      now,
    });
    expect(dropped.text).not.toContain("78e6f270");
    expect(dropped.text).not.toContain("label-clear");
    expect(
      buildTreeFromEntries(parseSessionEntries(dropped.text)).find((node) => node.entryId === "93021031"),
    ).not.toHaveProperty("label");
    // 旧标签本身在链上（分叉点就是它）：追加清除条目，树里不再带标签。
    const cleared = pruneSessionForFork(`${labeled.trimEnd()}\n${clear}\n`, {
      newId,
      sourceFile,
      leafId: "78e6f270",
      now,
    });
    expect(cleared.text).toContain("label-clear");
    expect(
      buildTreeFromEntries(parseSessionEntries(cleared.text)).find((node) => node.entryId === "93021031"),
    ).not.toHaveProperty("label");
  });
});
