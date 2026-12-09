// 右上角的 workflow 面板入口只在装了 omp-dynamic-workflows 插件时出现（没装时面板永远是空的）。
// 判据是 omp 自己的插件登记文件（只读，不改；omp-boundaries.md「和终端版共用，只读可以」）：
// 用户范围 <home>/<PI_CONFIG_DIR 或 .omp>/plugins/、项目范围 <项目>/<同名目录>/plugins/ 下的
// omp-plugins.lock.json（npm / link 装的）和 installed_plugins.json（市场装的）。
// 文件不存在、解析不了、格式变了都当没装：按钮不出现，不抛错、不拦启动。
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

/** 插件的包名 / 市场里的名字；市场安装的 id 带 `@<市场>` 后缀，npm 的键可能是 `@scope/name`。 */
export const workflowPluginName = "omp-dynamic-workflows";

/** 两个登记文件：lockfile 管 npm / link 插件，installed_plugins 管市场安装。 */
const registryFiles = ["omp-plugins.lock.json", "installed_plugins.json"];
/** 递归找名字的深度上限：登记文件是两三层的对象，再深就不是插件登记了。 */
const maxDepth = 4;

/** 登记文件里的键 / 名字归一：`@scope/name`、`name@marketplace`、`name` → `name`（小写）。 */
function normalizedName(value: string): string {
  const unscoped = value.slice(value.lastIndexOf("/") + 1);
  return unscoped.split("@")[0]?.toLowerCase() ?? "";
}

/** 这一项自己没说停用（omp 只在停用时写 `enabled: false`）。 */
function enabled(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return true;
  return "enabled" in value ? value.enabled !== false : true;
}

function mentions(value: unknown, name: string, depth: number): boolean {
  if (depth > maxDepth || value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => mentions(item, name, depth + 1));
  // 数组里的一项（`[{ name: "omp-dynamic-workflows", … }]`）自己带名字。
  if ("name" in value && typeof value.name === "string" && normalizedName(value.name) === name && enabled(value))
    return true;
  for (const [key, child] of Object.entries(value)) {
    // 以插件名当键的登记表（lockfile 的 `plugins`、市场的 `name@marketplace`）。
    if (normalizedName(key) === name && enabled(child)) return true;
    if (mentions(child, name, depth + 1)) return true;
  }
  return false;
}

/** 一个登记文件（JSON 文本）里有没有装了并启用的 `name` 插件；解析不了为 false。 */
export function registryInstallsWorkflows(text: string, name = workflowPluginName): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  return mentions(parsed, name.toLowerCase(), 0);
}

/**
 * 这个项目（用户范围 + 项目范围）装了 omp-dynamic-workflows 吗。`home` / `env` 是测试用的注入口。
 * 只读文件：读不到就继续看下一个，最后都没有就是没装。
 */
export async function workflowPluginInstalled(
  projectDir: string,
  { home = homedir(), env = process.env }: { home?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<boolean> {
  const configured = env["PI_CONFIG_DIR"];
  const configDir = configured !== undefined && configured !== "" ? configured : ".omp";
  for (const root of [path.resolve(home, configDir), path.resolve(projectDir, configDir)]) {
    for (const file of registryFiles) {
      const text = await readFile(path.join(root, "plugins", file), "utf8").catch(() => null);
      if (text !== null && registryInstallsWorkflows(text)) return true;
    }
  }
  return false;
}
