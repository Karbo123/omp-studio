// 子代理面板的历史合并：omp 聚焦到某个子代理 / 压缩删掉旧卡片时，列表不能跟着清空；
// 消失时还在跑的按结束算，重新出现时以实时数据为准。
import { describe, expect, it } from "vitest";
import type { HubAgent } from "../src/shared/tsp/agent-hub.ts";
import { mergeAgentHistory } from "../src/renderer/src/features/agents/agents-history.ts";
import type { TaskId } from "../src/shared/ipc.ts";

function agent(name: string, status: HubAgent["status"]): HubAgent {
  return {
    name,
    agent: "task",
    task: `${name} task`,
    assignment: null,
    status,
    model: null,
    thinking: null,
    tool: null,
    stats: {
      tools: null,
      requests: null,
      tokens: null,
      context: null,
      contextLabel: null,
      cost: null,
      age: null,
      took: null,
      done: null,
    },
    background: false,
    depth: 0,
    revived: null,
  };
}

const task = (id: string) => `task-${id}` as TaskId;

describe("mergeAgentHistory", () => {
  it("消失的子代理留在列表里，还在跑的按结束算", () => {
    const id = task("a");
    expect(mergeAgentHistory(id, [agent("Alpha", "running")])).toEqual([agent("Alpha", "running")]);
    const after = mergeAgentHistory(id, []);
    expect(after).toHaveLength(1);
    expect(after[0]!.name).toBe("Alpha");
    expect(after[0]!.status).toBe("done");
    // 再调一次不会重复，也不会把已结束的改回运行中。
    expect(mergeAgentHistory(id, [])).toEqual(after);
  });

  it("重新出现时实时数据覆盖历史，不产生重复项", () => {
    const id = task("b");
    mergeAgentHistory(id, [agent("Alpha", "running")]);
    mergeAgentHistory(id, []);
    const merged = mergeAgentHistory(id, [agent("Alpha", "failed"), agent("Beta", "done")]);
    expect(merged.map((item) => `${item.name}:${item.status}`)).toEqual(["Alpha:failed", "Beta:done"]);
  });

  it("任务之间互不影响", () => {
    mergeAgentHistory(task("c"), [agent("Alpha", "running")]);
    expect(mergeAgentHistory(task("d"), [])).toEqual([]);
  });
});
