// 会话消息摘要（src/shared/session-branch-layout.ts）：Chat Graph 和会话树共用的截断规则。
import { describe, expect, it } from "vitest";
import { sessionBranchSummary } from "../src/shared/session-branch-layout.ts";

describe("sessionBranchSummary", () => {
  it("中文 5 个字截断加省略号", () => {
    expect(sessionBranchSummary("分析会话历史")).toBe("分析会话历…");
    expect(sessionBranchSummary("修复分叉")).toBe("修复分叉");
  });

  it("英文按半个字算：10 个字符", () => {
    expect(sessionBranchSummary("Fix the bug in parser now")).toBe("Fix the bu…");
    expect(sessionBranchSummary("Fix bug")).toBe("Fix bug");
  });

  it('空白折成一个空格；空消息是空串（界面换成 "（图片）"）', () => {
    expect(sessionBranchSummary("  a\n\nb\t c ")).toBe("a b c");
    expect(sessionBranchSummary("")).toBe("");
  });
});
