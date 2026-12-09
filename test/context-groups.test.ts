// /context 的六类视图：omp 的明细类别合并成固定六类，颜色和详情面板共用同一套 key。
import { describe, expect, it } from "vitest";
import {
  groupContextDetail,
  groupContextRows,
  isContextGroupKey,
} from "../src/renderer/src/features/composer/context-groups.ts";

const row = (key: string, tokens: number, label = key) => ({ key, label, tokens });

describe("groupContextRows", () => {
  it("合并 systemPrompt + systemContext、instructionFiles 进记忆文件，六类按固定顺序补齐", () => {
    const grouped = groupContextRows([
      row("systemContext", 20, "System context"),
      row("systemPrompt", 100, "System prompt"),
      row("systemTools", 50, "System tools"),
      row("instructionFiles", 30, "Instruction files"),
      row("skills", 10, "Skills"),
      row("messages", 40, "Messages"),
      row("free", 1000, "Free space"),
      row("buffer", 100, "Auto-compact buffer"),
    ]);
    expect(grouped.map(({ key, tokens }) => [key, tokens])).toEqual([
      ["systemPrompt", 120],
      ["systemTools", 50],
      ["memoryFiles", 30],
      ["skills", 10],
      ["messages", 40],
      ["customAgents", 0],
      ["free", 1000],
      ["buffer", 100],
    ]);
    expect(grouped.every((item) => isContextGroupKey(item.key) || item.key === "free" || item.key === "buffer")).toBe(
      true,
    );
  });

  it("保留 omp 未来新增的未知类别，并排在六类之后", () => {
    const grouped = groupContextRows([row("futureThing", 7, "Future thing")]);
    expect(grouped.map(({ key }) => key)).toEqual([
      "systemPrompt",
      "systemTools",
      "memoryFiles",
      "skills",
      "messages",
      "customAgents",
      "futureThing",
    ]);
    expect(grouped.at(-1)).toEqual({ key: "futureThing", label: "Future thing", tokens: 7 });
  });
});

describe("groupContextDetail", () => {
  it("合并同一组的条目，token 相加，条目按 omp 的顺序保留", () => {
    const grouped = groupContextDetail([
      { key: "systemPrompt", label: "System prompt", tokens: 100, entries: [{ label: "A", text: "a" }] },
      { key: "systemContext", label: "System context", tokens: 20, entries: [{ label: "B", text: "b" }] },
      { key: "instructionFiles", label: "Instruction files", tokens: 30, entries: [{ label: "C", text: "c" }] },
    ]);
    expect(grouped).toEqual([
      {
        key: "systemPrompt",
        label: "System prompt",
        tokens: 120,
        entries: [
          { label: "A", text: "a" },
          { label: "B", text: "b" },
        ],
      },
      {
        key: "memoryFiles",
        label: "Instruction files",
        tokens: 30,
        entries: [{ label: "C", text: "c" }],
      },
    ]);
  });
});
