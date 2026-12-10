// 插件和市场（设置 → 插件）：`omp plugin …` CLI，逻辑在 src/main/plugins/plugin-cli.ts。
// 用户范围在 userData/service 里跑；项目范围（`--scope project`，以及要看到项目范围的安装列表）在项目目录里跑——
// 目录取自主进程的项目记录，渲染进程只传 projectId。
import type { HandlerGroup } from "../../shared/ipc.ts";
import { parseMarketplaceName, parsePluginAction, parsePluginName } from "../../shared/omp-output/plugins.ts";
import { WORKFLOW_TRIGGER_MODES, type WorkflowTriggerSettings } from "../../shared/workflows.ts";
import { readyOmp } from "../omp-manager/index.ts";
import { discoverPlugins, listPlugins, readPluginConfig, runPluginAction } from "../plugins/plugin-cli.ts";
import { readSessionHeader } from "../session-info/session-header.ts";
import { serviceCwd } from "../service/service-omp.ts";
import { getTaskPool } from "../tasks/runtime.ts";
import { runOmpCommand } from "../usage/usage-service.ts";
import { workflowPluginInstalled } from "../workflows/plugin-status.ts";
import { readWorkflowSettings, writeWorkflowSettings } from "../workflows/workflow-settings.ts";
import { readWorkflowWebConsole } from "../workflows/workflow-web-console.ts";
import {
  IpcValidationError,
  parseBoolean,
  parseOneOf,
  parseProjectId,
  parseRecord,
  parseString,
  parseTaskId,
} from "./validate.ts";

/** 安装要拉仓库、装依赖，比查询慢得多；超时会杀掉进程并报错。 */
const READ_TIMEOUT_MS = 2 * 60 * 1000;
const ACTION_TIMEOUT_MS = 10 * 60 * 1000;

/** cwd：projectId 非空时是该项目的目录（项目必须存在），否则 userData/service。 */
async function omp(timeoutMs: number, projectId: unknown = null) {
  const status = readyOmp();
  let cwd: string;
  if (projectId !== null && projectId !== undefined) {
    const id = parseProjectId(projectId);
    const project = (await getTaskPool()).listProjects().find((candidate) => candidate.id === id);
    if (!project) throw new IpcValidationError(`unknown project ${id}`);
    cwd = project.path;
  } else {
    cwd = await serviceCwd();
  }
  return runOmpCommand(status.path, cwd, timeoutMs);
}

/** 动作校验失败统一成 IpcValidationError。 */
function validated<T>(parse: (value: unknown) => T, value: unknown): T {
  try {
    return parse(value);
  } catch (error) {
    throw new IpcValidationError(error instanceof Error ? error.message : String(error));
  }
}

function parseNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new IpcValidationError(`${name} 必须是数字`);
  return value;
}

/** 触发设置补丁：只认已知字段，未知字段忽略；越界的数值交给主进程按插件规则夹紧。 */
function parseWorkflowSettingsPatch(value: unknown): Partial<WorkflowTriggerSettings> {
  const raw = parseRecord(value, "patch");
  const patch: Partial<WorkflowTriggerSettings> = {};
  if (raw["enabled"] !== undefined) patch.enabled = parseBoolean(raw["enabled"], "enabled");
  if (raw["mode"] !== undefined) patch.mode = parseOneOf(raw["mode"], "mode", WORKFLOW_TRIGGER_MODES);
  if (raw["words"] !== undefined) {
    if (!Array.isArray(raw["words"])) throw new IpcValidationError("words 必须是数组");
    patch.words = raw["words"].map((word, index) => parseString(word, `words[${index}]`, 64));
  }
  if (raw["semanticModel"] !== undefined) {
    patch.semanticModel =
      raw["semanticModel"] === null
        ? null
        : parseString(raw["semanticModel"], "semanticModel", 500, { allowEmpty: true });
  }
  if (raw["semanticThreshold"] !== undefined) {
    patch.semanticThreshold = parseNumber(raw["semanticThreshold"], "semanticThreshold");
  }
  if (raw["heuristicMinChars"] !== undefined) {
    patch.heuristicMinChars = parseNumber(raw["heuristicMinChars"], "heuristicMinChars");
  }
  return patch;
}

export const pluginHandlers: HandlerGroup<
  | "listPlugins"
  | "discoverPlugins"
  | "getPluginConfig"
  | "runPluginAction"
  | "workflowsAvailable"
  | "getWorkflowWebConsole"
  | "getWorkflowSettings"
  | "saveWorkflowSettings"
> = {
  // 右上角的 workflow 入口要不要出现：只读 omp 的插件登记文件，看有没有装了并启用的 omp-dynamic-workflows。
  workflowsAvailable: async (taskId) => workflowPluginInstalled((await getTaskPool()).taskCwd(parseTaskId(taskId))),
  // 面板里的 Web 控制台按钮：读插件按会话写出的地址，校验会话和 pid；没有或过期时为 null。
  getWorkflowWebConsole: async (taskId) => {
    const pool = await getTaskPool();
    const id = parseTaskId(taskId);
    const sessionFile = pool.sessionFileOf(id);
    if (sessionFile === null) return null;
    const header = await readSessionHeader(sessionFile);
    return (await readWorkflowWebConsole(pool.taskCwd(id), header?.id ?? null))?.url ?? null;
  },
  // 触发设置与插件共用 settings.json：读全局 + 项目覆盖，写全局并同步已存在的项目覆盖。
  getWorkflowSettings: async (taskId) => {
    const pool = await getTaskPool();
    return readWorkflowSettings(pool.taskCwd(parseTaskId(taskId)));
  },
  saveWorkflowSettings: async (taskId, patch) => {
    const pool = await getTaskPool();
    return writeWorkflowSettings(pool.taskCwd(parseTaskId(taskId)), validated(parseWorkflowSettingsPatch, patch));
  },
  listPlugins: async (projectId) => listPlugins(await omp(READ_TIMEOUT_MS, projectId)),
  discoverPlugins: async (marketplace) =>
    discoverPlugins(await omp(READ_TIMEOUT_MS), validated(parseMarketplaceName, marketplace)),
  getPluginConfig: async (plugin) => readPluginConfig(await omp(READ_TIMEOUT_MS), validated(parsePluginName, plugin)),
  runPluginAction: async (action, projectId) => {
    const parsed = validated(parsePluginAction, action);
    const project = "scope" in parsed && parsed.scope === "project" ? projectId : null;
    // `--scope project` 必须在项目目录里跑；没有 projectId 就拒绝，不悄悄装到别处。
    if ("scope" in parsed && parsed.scope === "project" && (projectId === null || projectId === undefined))
      throw new IpcValidationError("project scope needs a projectId");
    return runPluginAction(await omp(ACTION_TIMEOUT_MS, project), parsed);
  },
};
