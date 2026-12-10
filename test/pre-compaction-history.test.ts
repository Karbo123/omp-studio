// 压缩前历史（src/main/tsp/session-tree-file.ts 的 preCompactionEntries）：在最后一次压缩的 firstKeptEntryId 处精确切分，
// 保留区间的用户消息补上、保留区间的 AI 回复不重复，本次压缩点排在最后作为分隔。
import { describe, expect, it } from "vitest";
import { parseSessionEntries, preCompactionEntries } from "../src/main/tsp/session-tree-file.ts";

const line = (value: Record<string, unknown>) => JSON.stringify(value);
const header = () =>
  line({ type: "session", version: 3, id: "s1", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp/p" });
const user = (id: string, parentId: string | null, text: string) =>
  line({
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text }] },
  });
const assistant = (id: string, parentId: string, text: string) =>
  line({
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01T00:01:00.000Z",
    message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" },
  });
const compaction = (id: string, parentId: string, firstKeptEntryId: string, tokensBefore: number, summary: string) =>
  line({
    type: "compaction",
    id,
    parentId,
    timestamp: "2026-01-01T00:02:00.000Z",
    firstKeptEntryId,
    tokensBefore,
    summary,
  });

describe("preCompactionEntries", () => {
  it("在最后一次压缩的 firstKeptEntryId 处切分：之前的全要，保留区间的用户消息补上、AI 回复不重复", () => {
    const entries = parseSessionEntries(
      [
        header(),
        user("u1", null, "第一问"),
        assistant("a1", "u1", "第一答"),
        user("u2", "a1", "第二问"),
        assistant("a2", "u2", "第二答"),
        compaction("c1", "a2", "a2", 900, "更早的摘要"),
        user("u3", "c1", "第三问"),
        assistant("a3", "u3", "第三答"),
        compaction("c2", "a3", "u3", 2000, "本次摘要"),
        user("u4", "c2", "第四问"),
        assistant("a4", "u4", "第四答"),
      ].join("\n"),
    );
    expect(preCompactionEntries(entries)).toEqual([
      { entryId: "u1", kind: "user", text: "第一问", timestamp: Date.parse("2026-01-01T00:00:00.000Z") },
      { entryId: "a1", kind: "assistant", text: "第一答", timestamp: Date.parse("2026-01-01T00:01:00.000Z") },
      { entryId: "u2", kind: "user", text: "第二问", timestamp: Date.parse("2026-01-01T00:00:00.000Z") },
      { entryId: "a2", kind: "assistant", text: "第二答", timestamp: Date.parse("2026-01-01T00:01:00.000Z") },
      {
        entryId: "c1",
        kind: "compaction",
        text: "更早的摘要",
        timestamp: Date.parse("2026-01-01T00:02:00.000Z"),
        tokensBefore: 900,
      },
      // 保留区间 [u3, c2) 里的用户消息补出来；a3 是保留的 AI 回复，omp 会重画，这里不重复。
      { entryId: "u3", kind: "user", text: "第三问", timestamp: Date.parse("2026-01-01T00:00:00.000Z"), kept: true },
      {
        entryId: "c2",
        kind: "compaction",
        text: "本次摘要",
        timestamp: Date.parse("2026-01-01T00:02:00.000Z"),
        tokensBefore: 2000,
      },
    ]);
  });

  it("保留区间从 AI 回复开始时不再补用户消息（没有可补的）", () => {
    const entries = parseSessionEntries(
      [
        header(),
        user("u1", null, "第一问"),
        assistant("a1", "u1", "第一答"),
        user("u2", "a1", "第二问"),
        assistant("a2", "u2", "第二答"),
        compaction("c1", "a2", "a2", 1200, "摘要"),
      ].join("\n"),
    );
    expect(preCompactionEntries(entries).map((node) => node.entryId)).toEqual(["u1", "a1", "u2", "c1"]);
  });

  it("没压缩过的会话返回空数组", () => {
    const entries = parseSessionEntries([header(), user("u1", null, "只有一轮")].join("\n"));
    expect(preCompactionEntries(entries)).toEqual([]);
  });
});

describe("preCompactionEntries 同一轮合并", () => {
  it("连续的助手文本合并成一条（用户消息是轮界），保留区间的用户消息打 kept 标", () => {
    const entries = parseSessionEntries(
      [
        header(),
        user("u1", null, "第一问"),
        assistant("a1", "u1", "第一段"),
        assistant("a2", "a1", "第二段"),
        user("u2", "a2", "第二问"),
        assistant("a3", "u2", "第二答"),
        compaction("c1", "a3", "u2", 100, "摘要"),
        user("u4", "c1", "第四问"),
        assistant("a4", "u4", "第四答"),
      ].join("\n"),
    );
    const ts = (value: string) => Date.parse(value);
    expect(preCompactionEntries(entries)).toEqual([
      { entryId: "u1", kind: "user", text: "第一问", timestamp: ts("2026-01-01T00:00:00.000Z") },
      {
        entryId: "a1",
        kind: "assistant",
        text: "第一段\n\n第二段",
        timestamp: ts("2026-01-01T00:01:00.000Z"),
      },
      { entryId: "u2", kind: "user", text: "第二问", timestamp: ts("2026-01-01T00:00:00.000Z"), kept: true },
      {
        entryId: "c1",
        kind: "compaction",
        text: "摘要",
        timestamp: ts("2026-01-01T00:02:00.000Z"),
        tokensBefore: 100,
      },
    ]);
  });
});
