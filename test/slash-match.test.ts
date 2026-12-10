// 斜杠菜单按使用频率排序（features/composer/slash-usage.ts + slash-match.ts）：
// 两个相关性桶不变（前缀永远在包含前面），桶内按次数降序、最近使用降序，没用过的保持原顺序；别名记到规范命令名上。
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AvailableSlashCommand } from "../src/shared/omp-wire/rpc-wire.generated.ts";
import { matchSlashToken, slashToken, type SlashToken } from "../src/renderer/src/features/composer/slash-match.ts";
import type { SlashUsage } from "../src/renderer/src/features/composer/slash-usage.ts";

const STORAGE_KEY = "omp-studio.slash-usage.v1";

const commands = (...names: string[]): AvailableSlashCommand[] => names.map((name) => ({ name, source: "builtin" }));

const names = (list: readonly AvailableSlashCommand[]): string[] => list.map((command) => command.name);

const token = (text: string): SlashToken => {
  const parsed = slashToken(text, text.length);
  if (parsed === null) throw new Error(`不是命令词：${text}`);
  return parsed;
};

interface MemoryStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function memoryStorage(initial?: Record<string, string>): MemoryStorage {
  const values = new Map(Object.entries(initial ?? {}));
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
}

/** 每个用例一份新的模块（缓存也一起换新），模拟重新打开窗口从 localStorage 读回。 */
async function loadUsage(storage: MemoryStorage) {
  vi.stubGlobal("localStorage", storage);
  vi.resetModules();
  return import("../src/renderer/src/features/composer/slash-usage.ts");
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("斜杠菜单：桶内按使用频率排序", () => {
  it("前缀桶永远在包含桶前面，包含桶用得再多也不越桶", () => {
    const list = commands("compact", "reconnect", "context");
    const usage: SlashUsage = {
      compact: { count: 2, lastUsedAt: 2_000 },
      context: { count: 1, lastUsedAt: 9_000 },
      reconnect: { count: 50, lastUsedAt: 9_999 },
    };
    expect(names(matchSlashToken(list, token("/co"), usage))).toEqual(["compact", "context", "reconnect"]);
  });

  it("桶内次数降序，同次数最近用过的在前", () => {
    const list = commands("alpha", "beta", "gamma", "delta");
    const usage: SlashUsage = {
      alpha: { count: 1, lastUsedAt: 900 },
      beta: { count: 3, lastUsedAt: 50 },
      gamma: { count: 3, lastUsedAt: 200 },
    };
    expect(names(matchSlashToken(list, token("/"), usage))).toEqual(["gamma", "beta", "alpha", "delta"]);
  });

  it("没用过的命令保持原来的顺序", () => {
    const list = commands("one", "two", "three", "four");
    expect(names(matchSlashToken(list, token("/"), {}))).toEqual(["one", "two", "three", "four"]);
    // 用过的排到前面，没用过的四个里其余三个相对顺序不变。
    expect(names(matchSlashToken(list, token("/"), { three: { count: 2, lastUsedAt: 10 } }))).toEqual([
      "three",
      "one",
      "two",
      "four",
    ]);
  });

  it("刚敲 /（query 为空）也按频率排，不是只按原顺序", () => {
    const list = commands("a", "b", "c");
    expect(names(matchSlashToken(list, token("/"), { c: { count: 1, lastUsedAt: 5 } }))).toEqual(["c", "a", "b"]);
  });
});

describe("斜杠命令的使用频率", () => {
  it("别名记到规范命令名下，排序按规范名生效", async () => {
    const usageModule = await loadUsage(memoryStorage());
    usageModule.recordSubmittedSlashCommands("/m now", [{ name: "model", aliases: ["m"] }]);
    const recorded = usageModule.readSlashUsage();
    expect(recorded["model"]?.count).toBe(1);
    expect(recorded["m"]).toBeUndefined();
    expect(names(usageModule.sortSlashMatches(commands("compact", "model"), recorded))).toEqual(["model", "compact"]);
  });

  it("提交文字：行首命令和正文 skill 按出现顺序去重，路径不算", async () => {
    const usageModule = await loadUsage(memoryStorage());
    expect(usageModule.extractSubmittedSlashCommands("/model sonnet")).toEqual(["model"]);
    expect(usageModule.extractSubmittedSlashCommands("   /compact\n第二行")).toEqual(["compact"]);
    expect(usageModule.extractSubmittedSlashCommands("/usr/bin/ls 不是命令")).toEqual([]);
    expect(usageModule.extractSubmittedSlashCommands("看一下 /skill:pdf 和\n/skill:docx")).toEqual([
      "skill:pdf",
      "skill:docx",
    ]);
    expect(usageModule.extractSubmittedSlashCommands("/skill:pdf\n再来一次 /skill:pdf")).toEqual(["skill:pdf"]);
  });

  it("记录后重新载入模块还能读回（次数累加）", async () => {
    const storage = memoryStorage();
    const first = await loadUsage(storage);
    first.recordSlashUsage("model");
    first.recordSlashUsage("model");
    first.recordSlashUsage("compact");
    expect(first.readSlashUsage()["model"]?.count).toBe(2);
    const second = await loadUsage(storage);
    expect(second.readSlashUsage()["model"]?.count).toBe(2);
    expect(second.readSlashUsage()["compact"]?.count).toBe(1);
  });

  it("损坏的 JSON 当作没用过，记录照常", async () => {
    const module = await loadUsage(memoryStorage({ [STORAGE_KEY]: "{not json" }));
    expect(module.readSlashUsage()).toEqual({});
    module.recordSlashUsage("model");
    expect(module.readSlashUsage()["model"]?.count).toBe(1);
  });

  it("超过 200 条时淘汰用得最少、放得最久的", async () => {
    const seeded: Record<string, { count: number; lastUsedAt: number }> = {};
    for (let index = 0; index < 201; index++) seeded[`cmd${index}`] = { count: index, lastUsedAt: 1_000 + index };
    const module = await loadUsage(memoryStorage({ [STORAGE_KEY]: JSON.stringify(seeded) }));
    module.recordSlashUsage("fresh");
    const usage = module.readSlashUsage();
    expect(Object.keys(usage)).toHaveLength(200);
    expect(usage["cmd0"]).toBeUndefined();
    expect(usage["cmd1"]).toBeUndefined();
    expect(usage["cmd2"]?.count).toBe(2);
    expect(usage["fresh"]?.count).toBe(1);
  });

  it("订阅者在记录后收到通知（useSyncExternalStore 用），取消后不再收到", async () => {
    const module = await loadUsage(memoryStorage());
    let calls = 0;
    const unsubscribe = module.subscribeSlashUsage(() => {
      calls += 1;
    });
    module.recordSlashUsage("model");
    expect(calls).toBe(1);
    expect(module.getSlashUsageSnapshot()).toBe(module.readSlashUsage());
    unsubscribe();
    module.recordSlashUsage("model");
    expect(calls).toBe(1);
  });
});
