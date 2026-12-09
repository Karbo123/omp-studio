// 右上角 workflow 入口的显示条件（src/main/workflows/plugin-status.ts）：从 omp 的插件登记文件判断装没装
// omp-dynamic-workflows。样本形状取自本机 ~/.omp/plugins 和 docs/architecture/plugins.md 里记的市场安装结构。
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  registryInstallsWorkflows,
  workflowPluginName,
  workflowPluginInstalled,
} from "../src/main/workflows/plugin-status.ts";

const tempDirs: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** 在 `<root>/plugins/<file>` 写一份登记文件。 */
async function writeRegistry(root: string, file: string, value: unknown): Promise<void> {
  const dir = path.join(root, "plugins");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, file), typeof value === "string" ? value : JSON.stringify(value), "utf8");
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("registryInstallsWorkflows", () => {
  it("npm / link 的 lockfile：plugins 下以包名为键，装了且启用就是 true", () => {
    const text = JSON.stringify({ plugins: { "omp-dynamic-workflows": { version: "0.1.0", enabled: true } } });
    expect(registryInstallsWorkflows(text)).toBe(true);
    expect(workflowPluginName).toBe("omp-dynamic-workflows");
  });

  it("停用的插件不算（omp 只在停用时写 enabled: false）", () => {
    const text = JSON.stringify({ plugins: { "omp-dynamic-workflows": { version: "0.1.0", enabled: false } } });
    expect(registryInstallsWorkflows(text)).toBe(false);
  });

  it("npm 的 scoped 名字和市场的 name@marketplace 键都认", () => {
    expect(registryInstallsWorkflows(JSON.stringify({ plugins: { "@me/omp-dynamic-workflows": {} } }))).toBe(true);
    expect(
      registryInstallsWorkflows(
        JSON.stringify({ "omp-dynamic-workflows@local-mk": { scope: "user", installPath: "/x", enabled: true } }),
      ),
    ).toBe(true);
  });

  it("数组里带 name 的条目也认（市场安装的另一种形状）", () => {
    expect(registryInstallsWorkflows(JSON.stringify([{ name: "omp-dynamic-workflows", version: "0.1.0" }]))).toBe(true);
  });

  it("别的插件、空文件、坏 JSON 都是 false（按钮不出现，不报错）", () => {
    expect(registryInstallsWorkflows(JSON.stringify({ plugins: { "other-plugin": { enabled: true } } }))).toBe(false);
    expect(registryInstallsWorkflows("{}")).toBe(false);
    expect(registryInstallsWorkflows("")).toBe(false);
    expect(registryInstallsWorkflows("{ not json")).toBe(false);
  });
});

describe("workflowPluginInstalled", () => {
  it("用户范围：<home>/.omp/plugins 里的登记文件", async () => {
    const home = await tempDir("omp plugin home-");
    const project = await tempDir("omp plugin project-");
    await writeRegistry(path.join(home, ".omp"), "omp-plugins.lock.json", {
      plugins: { "omp-dynamic-workflows": { enabled: true } },
    });
    expect(await workflowPluginInstalled(project, { home, env: {} })).toBe(true);
  });

  it("PI_CONFIG_DIR 换掉配置目录名（用户范围和项目范围都跟着换）", async () => {
    const home = await tempDir("omp plugin home-");
    const project = await tempDir("omp plugin project-");
    await writeRegistry(path.join(project, "omp-alt"), "omp-plugins.lock.json", {
      plugins: { "omp-dynamic-workflows": {} },
    });
    expect(await workflowPluginInstalled(project, { home, env: { PI_CONFIG_DIR: "omp-alt" } })).toBe(true);
    expect(await workflowPluginInstalled(project, { home, env: {} })).toBe(false);
  });

  it("市场装的登记在 installed_plugins.json 里，项目范围也算", async () => {
    const home = await tempDir("omp plugin home-");
    const project = await tempDir("omp plugin project-");
    await writeRegistry(path.join(project, ".omp"), "installed_plugins.json", {
      "omp-dynamic-workflows@local-mk": { scope: "project", installPath: "/x", version: "0.1.0" },
    });
    expect(await workflowPluginInstalled(project, { home, env: {} })).toBe(true);
  });

  it("什么都没有时 false（目录不存在也不抛错）", async () => {
    const home = await tempDir("omp plugin home-");
    const project = await tempDir("omp plugin project-");
    expect(await workflowPluginInstalled(path.join(project, "missing"), { home, env: {} })).toBe(false);
  });
});
