// 分支图布局（src/shared/session-branch-layout.ts）：lane、坐标、收起、摘要。树来自真实会话文件（fixtures/omp-session）；
// 深分叉和坏数据用合成节点。
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { SessionTreeNode, SessionTreeNodeKind } from "../src/shared/ipc.ts";
import {
  branchLaneHeight,
  branchPad,
  branchStepX,
  layoutSessionBranch,
  sessionBranchSummary,
} from "../src/shared/session-branch-layout.ts";
import { buildTreeFromEntries, parseSessionEntries } from "../src/main/tsp/session-tree-file.ts";

const read = (name: string) =>
  readFileSync(path.resolve(import.meta.dirname, "..", "fixtures", "omp-session", `${name}.jsonl`), "utf8");
const tree = (name: string) => buildTreeFromEntries(parseSessionEntries(read(name)));
const ids = (nodes: readonly { entryId: string }[]) => nodes.map((node) => node.entryId);
const ALPHA = "beac8e08";
const BETA = "b772c2f5";
const GAMMA = "47b8e31d";

const node = (
  entryId: string,
  parent: string | null,
  kind: SessionTreeNodeKind = "user",
  extra: Partial<SessionTreeNode> = {},
): SessionTreeNode => ({
  entryId,
  parent,
  kind,
  text: entryId,
  indent: 0,
  onCurrentBranch: true,
  current: false,
  ...extra,
});

describe("layoutSessionBranch", () => {
  it("直线对话：一条 lane，x 按轮依次拉开，从前往后的节点连成一条当前分支", () => {
    const layout = layoutSessionBranch(tree("linear"));
    expect(ids(layout.nodes)).toEqual([ALPHA, BETA]);
    expect(layout.nodes.map((item) => item.turn)).toEqual([1, 2]);
    expect(layout.nodes.map((item) => item.lane)).toEqual([0, 0]);
    expect(layout.nodes.map((item) => item.x)).toEqual([branchPad, branchPad + branchStepX]);
    expect(layout.nodes.map((item) => item.y)).toEqual([branchPad, branchPad]);
    expect(layout.edges).toEqual([{ source: ALPHA, target: BETA, lane: 0, onCurrentBranch: true }]);
    expect(layout.nodes[0]?.branches).toBe(1);
    expect(layout.nodes[1]?.current).toBe(true);
    expect(layout.visible).toBe(2);
    expect(layout.total).toBe(2);
  });

  it("分叉：当前分支接在父节点的 lane 上，被放弃的分支另开一条 lane，只有它离开主线", () => {
    // branched = ALPHA →（BETA 另一支 / GAMMA 当前分支）。
    const layout = layoutSessionBranch(tree("branched"));
    expect(ids(layout.nodes)).toEqual([ALPHA, BETA, GAMMA]);
    expect(layout.nodes.map((item) => item.lane)).toEqual([0, 1, 0]);
    expect(layout.nodes[0]?.branches).toBe(2);
    expect(layout.edges).toEqual([
      { source: ALPHA, target: BETA, lane: 1, onCurrentBranch: false },
      { source: ALPHA, target: GAMMA, lane: 0, onCurrentBranch: true },
    ]);
    // GAMMA 在第二列，lane 0：和 ALPHA 同一条水平线。
    expect(layout.nodes[2]?.y).toBe(branchPad);
    expect(layout.nodes[1]?.y).toBe(branchPad + branchLaneHeight);
  });

  it("跳过压缩点：只画用户消息，脉络接在上一条用户消息上", () => {
    // compacted = ALPHA → BETA → 压缩点（叶子）。
    const layout = layoutSessionBranch(tree("compacted"));
    expect(ids(layout.nodes)).toEqual(["5bc4a7a2", "6f8bf37c"]);
    expect(layout.edges).toEqual([{ source: "5bc4a7a2", target: "6f8bf37c", lane: 0, onCurrentBranch: true }]);
    expect(layout.total).toBe(2);
  });

  it("跳过分支摘要：摘要节点不成节点，它不占 lane 也不让父节点变成分叉点", () => {
    const layout = layoutSessionBranch(tree("summarized"));
    expect(ids(layout.nodes)).toEqual(["5bc4a7a2", "6f8bf37c"]);
    expect(layout.nodes.map((item) => item.lane)).toEqual([0, 0]);
    expect(layout.nodes[0]?.branches).toBe(1);
  });

  it("收起分叉点：子孙都不画、时间轴重新排 x，节点上记着藏了几条", () => {
    const branch = tree("branched");
    const collapsed = layoutSessionBranch(branch, new Set([ALPHA]));
    expect(ids(collapsed.nodes)).toEqual([ALPHA]);
    expect(collapsed.nodes[0]?.collapsed).toBe(true);
    expect(collapsed.nodes[0]?.hidden).toBe(2);
    expect(collapsed.edges).toEqual([]);
    expect(collapsed.visible).toBe(1);
    expect(collapsed.total).toBe(3);
    // 展开（空集合）恢复原样。
    expect(ids(layoutSessionBranch(branch, new Set()).nodes)).toEqual([ALPHA, BETA, GAMMA]);
    expect(layoutSessionBranch(branch).nodes[0]?.collapsed).toBe(false);
  });

  it("只有一条子分支的节点收起无效（不是分叉点）", () => {
    const layout = layoutSessionBranch(tree("linear"), new Set([ALPHA]));
    expect(ids(layout.nodes)).toEqual([ALPHA, BETA]);
    expect(layout.nodes[0]?.collapsed).toBe(false);
    expect(layout.nodes[0]?.hidden).toBe(0);
  });

  it("多个分叉点各占一条 lane；第二个根另起一条", () => {
    // A 分成 B / C / D 三支，E 是另一个根。
    const layout = layoutSessionBranch([
      node("A", null),
      node("B", "A"),
      node("C", "A"),
      node("D", "A"),
      node("E", null),
    ]);
    expect(layout.nodes.map((item) => item.lane)).toEqual([0, 0, 1, 2, 3]);
    expect(layout.nodes.map((item) => item.y)).toEqual(
      [0, 0, 1, 2, 3].map((lane) => branchPad + lane * branchLaneHeight),
    );
    expect(layout.nodes[0]?.branches).toBe(3);
    expect(layout.edges.filter((edge) => edge.source === "A").map((edge) => edge.target)).toEqual(["B", "C", "D"]);
    expect(layout.edges.some((edge) => edge.source === "E")).toBe(false);
  });

  it("父链成环时不死循环：节点照画（真实会话文件不会有环）", () => {
    const layout = layoutSessionBranch([node("A", "B"), node("B", "A")]);
    expect(layout.nodes.map((item) => item.entryId)).toEqual(["A", "B"]);
  });

  it("没有用户消息（或空列表）：空的画布", () => {
    const layout = layoutSessionBranch([node("c", null, "compaction")]);
    expect(layout).toEqual({ nodes: [], edges: [], width: 0, height: 0, visible: 0, total: 0 });
  });

  it("画布大小按最后一列、最后一条 lane 算（留白两边都有）", () => {
    const layout = layoutSessionBranch(tree("branched"));
    expect(layout.height).toBe(branchPad * 2 + branchLaneHeight + 44);
    expect(layout.width).toBe(branchPad * 2 + branchStepX * 2 + 148);
  });
});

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
