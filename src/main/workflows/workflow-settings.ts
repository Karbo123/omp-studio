// omp-dynamic-workflows 的触发设置（`~/.omp/workflows/settings.json`）：Studio 只读写与插件共用的
// 那一段，不另建第二套配置。全局文件总是写；项目覆盖文件已经存在时按同样规则改写
// （与插件的 saveWorkflowSettingsForCwd 一致），不存在时不主动创建。
// 文件缺失 / 损坏按默认值读，绝不因为设置文件把面板或对话拦下来。
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isRecord } from "../../shared/type-guards.ts";
import {
  WORKFLOW_TRIGGER_MODES,
  type WorkflowTriggerMode,
  type WorkflowTriggerSettings,
} from "../../shared/workflows.ts";
import { workflowProjectKey } from "./workflow-watch.ts";

const DEFAULT_WORDS = ["workflow"];
const DEFAULT_SEMANTIC_THRESHOLD = 0.65;
const DEFAULT_HEURISTIC_MIN_CHARS = 24;
const MAX_WORDS = 32;

/** 全局设置文件。 */
function settingsPath(home: string): string {
  return join(home, ".omp", "workflows", "settings.json");
}

/** 本项目的覆盖文件（与插件同一个 cwd 派生 key）。 */
function projectSettingsPath(cwd: string, home: string): string {
  return join(home, ".omp", "workflows", "projects", workflowProjectKey(cwd), "settings.json");
}

async function readObject(file: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

async function writeObject(file: string, value: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function isMode(value: unknown): value is WorkflowTriggerMode {
  return typeof value === "string" && (WORKFLOW_TRIGGER_MODES as readonly string[]).includes(value);
}

/** 触发词：非空、无空格、不以 `/` 开头；大小写不敏感去重，最多 32 个（与插件一致）。 */
function normalizeWords(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const words: string[] = [];
  const seen = new Set<string>();
  for (const candidate of value) {
    const word = typeof candidate === "string" ? candidate.trim() : "";
    if (word === "" || word.startsWith("/") || /\s/.test(word)) continue;
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    words.push(word);
    if (words.length >= MAX_WORDS) break;
  }
  return words;
}

function normalizeWord(value: unknown): string | null {
  return normalizeWords([value])[0] ?? null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** 一个设置文件里与触发有关的部分（未给的字段不出现，合并时才能让全局值漏下来）。 */
interface TriggerFileSettings {
  enabled?: boolean;
  mode?: WorkflowTriggerMode;
  words?: string[];
  heuristic?: { minChars?: number; minActionSignals?: number };
  semantic?: { model?: string | null; threshold?: number };
}

function normalizeFile(raw: Record<string, unknown> | null): TriggerFileSettings {
  if (raw === null) return {};
  const settings: TriggerFileSettings = {};
  if (typeof raw["keywordTriggerEnabled"] === "boolean") settings.enabled = raw["keywordTriggerEnabled"];
  if (isMode(raw["triggerMode"])) settings.mode = raw["triggerMode"];

  const words = normalizeWords(raw["keywordTriggerWords"]);
  const single = normalizeWord(raw["keywordTriggerWord"]);
  if (words.length > 0) settings.words = words;
  else if (single !== null) settings.words = [single];

  const heuristic = isRecord(raw["heuristicTrigger"]) ? raw["heuristicTrigger"] : null;
  if (heuristic !== null) {
    const value: { minChars?: number; minActionSignals?: number } = {};
    const minChars = finite(heuristic["minChars"]);
    if (minChars !== null) value.minChars = clamp(Math.floor(minChars), 1, 2000);
    const minActionSignals = finite(heuristic["minActionSignals"]);
    if (minActionSignals !== null) value.minActionSignals = clamp(Math.floor(minActionSignals), 1, 10);
    if (Object.keys(value).length > 0) settings.heuristic = value;
  }

  const semantic = isRecord(raw["semanticTrigger"]) ? raw["semanticTrigger"] : null;
  if (semantic !== null) {
    const value: { model?: string | null; threshold?: number } = {};
    if (semantic["model"] === null) value.model = null;
    else if (typeof semantic["model"] === "string") value.model = semantic["model"].trim() || null;
    const threshold = finite(semantic["threshold"]);
    if (threshold !== null) value.threshold = clamp(threshold, 0.1, 0.95);
    if (Object.keys(value).length > 0) settings.semantic = value;
  }

  return settings;
}

/** 全局设置 + 项目覆盖（顶层对象替换，与插件的 `{...global, ...project}` 一致）。 */
function mergeSettings(
  globalRaw: Record<string, unknown> | null,
  projectRaw: Record<string, unknown> | null,
): WorkflowTriggerSettings {
  const merged = { ...normalizeFile(globalRaw), ...normalizeFile(projectRaw) };
  return {
    enabled: merged.enabled ?? true,
    mode: merged.mode ?? "keyword",
    words: merged.words ?? [...DEFAULT_WORDS],
    semanticModel: merged.semantic?.model ?? null,
    semanticThreshold: merged.semantic?.threshold ?? DEFAULT_SEMANTIC_THRESHOLD,
    heuristicMinChars: merged.heuristic?.minChars ?? DEFAULT_HEURISTIC_MIN_CHARS,
  };
}

export async function readWorkflowSettings(cwd: string, home = homedir()): Promise<WorkflowTriggerSettings> {
  return mergeSettings(await readObject(settingsPath(home)), await readObject(projectSettingsPath(cwd, home)));
}

/** 把补丁合并进一个已有对象：未知字段、未知的嵌套字段全部原样保留。 */
function applyPatch(raw: Record<string, unknown>, patch: Partial<WorkflowTriggerSettings>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...raw };
  if (patch.enabled !== undefined) next["keywordTriggerEnabled"] = patch.enabled;
  if (patch.mode !== undefined && isMode(patch.mode)) next["triggerMode"] = patch.mode;

  if (patch.words !== undefined) {
    const words = normalizeWords(patch.words);
    if (words.length > 0) {
      next["keywordTriggerWords"] = words;
      // 旧读者 / 旧 omp 只认单数形式：首词始终同步过去。
      next["keywordTriggerWord"] = words[0];
    }
  }
  // 不管这次改没改触发词，写完都保持复数和单数一致（旧文件可能只有其中一个）。
  const currentWords = normalizeWords(next["keywordTriggerWords"]);
  const currentSingle = normalizeWord(next["keywordTriggerWord"]);
  if (currentWords.length > 0) {
    next["keywordTriggerWords"] = currentWords;
    next["keywordTriggerWord"] = currentWords[0];
  } else if (currentSingle !== null) {
    next["keywordTriggerWords"] = [currentSingle];
    next["keywordTriggerWord"] = currentSingle;
  }

  const heuristicRaw = isRecord(raw["heuristicTrigger"]) ? raw["heuristicTrigger"] : null;
  if (patch.heuristicMinChars !== undefined) {
    next["heuristicTrigger"] = {
      ...heuristicRaw,
      minChars: clamp(Math.floor(patch.heuristicMinChars), 1, 2000),
    };
  }

  const semanticRaw = isRecord(raw["semanticTrigger"]) ? raw["semanticTrigger"] : null;
  const semantic: Record<string, unknown> = { ...semanticRaw };
  let semanticChanged = false;
  if (patch.semanticModel !== undefined) {
    semantic["model"] = patch.semanticModel === null ? null : patch.semanticModel.trim() || null;
    semanticChanged = true;
  }
  if (patch.semanticThreshold !== undefined) {
    semantic["threshold"] = clamp(patch.semanticThreshold, 0.1, 0.95);
    semanticChanged = true;
  }
  if (semanticChanged) next["semanticTrigger"] = semantic;

  return next;
}

/**
 * 保存触发设置：先合并进全局文件，再对已存在的项目覆盖文件做同样的合并（不新建覆盖文件）。
 * 返回保存后实际生效的设置（项目覆盖可能让返回值与补丁不同，例如项目只覆盖了模式）。
 */
export async function writeWorkflowSettings(
  cwd: string,
  patch: Partial<WorkflowTriggerSettings>,
  home = homedir(),
): Promise<WorkflowTriggerSettings> {
  const globalFile = settingsPath(home);
  await writeObject(globalFile, applyPatch((await readObject(globalFile)) ?? {}, patch));

  const projectFile = projectSettingsPath(cwd, home);
  if (await exists(projectFile)) {
    await writeObject(projectFile, applyPatch((await readObject(projectFile)) ?? {}, patch));
  }

  return readWorkflowSettings(cwd, home);
}
