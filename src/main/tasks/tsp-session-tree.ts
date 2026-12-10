// 会话树、回溯、分叉（docs/architecture/session-tree.md）。
// 树只读会话文件（tsp/session-tree-file.ts）；回溯 = 驱动 omp 自己的 `/tree`：选择器里 activate 那条用户消息（或回答）。
// 分叉成新任务由池完成（TaskPool.forkTask）：新任务用 `omp --fork=<会话文件>` 起，起来以后在新进程里同样移动叶子。
import type { ForkMode, PreCompactionHistory, RestoredDraft, SessionTreeView } from "../../shared/ipc.ts";
import type { TspDocument } from "../../shared/tsp/document.ts";
import {
  SUMMARY_NO,
  TREE_ACT_LABEL,
  TREE_ACT_LABEL_SAVE,
  findComposerEditor,
  findSummaryPicker,
  findTreeLabelInput,
  findTreePicker,
  hasNavigatedToast,
  type TspTreePicker,
} from "../../shared/tsp/session-tree.ts";
import type { TspSession } from "../tsp/tsp-session.ts";
import {
  buildTreeFromEntries,
  findAnswerEntry,
  findUserEntry,
  isLabellableEntry,
  preCompactionEntries,
  readSessionEntries,
  type AnswerTarget,
  type LeafOverride,
  type RewindTarget,
  type SessionEntry,
} from "../tsp/session-tree-file.ts";
import { log } from "../log/log.ts";
import { CONFIRM_TIMEOUT_MS, ESC_KEY, PICKER_TIMEOUT_MS } from "./tsp-commands.ts";

/** 回溯完成后等 omp 的输入框预填/toast 的上限（等不到不算失败）。 */
const NAVIGATION_SETTLE_MS = 1_500;
/** 回溯时让 omp 摘要被放弃的分支：要调一次模型，实测约 10 秒，留足余量。 */
const SUMMARY_TIMEOUT_MS = 120_000;
/** 切 /tree 过滤标签后等选择器重画的上限；本地重画，不需要等模型。 */
const TREE_FILTER_TIMEOUT_MS = 2_000;

/** 任意树节点（AI Output / 用户消息）的分叉点：停在 entryId 本身。 */
export interface EntryTarget {
  entryId: string;
  atFileLeaf: boolean;
  lastEntryId: string | null;
}

/** prepareFork 的分叉点：回到用户消息之前（文字回输入框）、停在回答上，或停在任意节点本身。 */
export type ForkPoint =
  | { mode: "before-user"; entryId: string; target: RewindTarget }
  | { mode: "after-answer"; answer: AnswerTarget }
  | { mode: "before-entry" | "at-entry"; target: EntryTarget };

/** 任意可回溯 / 分叉节点的落点。用户消息“包含”没有原生 leaf=user 入口，落到它的第一条消息子条目。 */
function entryTarget(entries: readonly SessionEntry[], entryId: string, include: boolean): EntryTarget {
  const entry = entries.find((candidate) => candidate.id === entryId);
  if (entry === undefined) throw new Error("that entry is not in this session");
  const user = findUserEntry(entries, entryId) !== null;
  let leafId: string | null;
  if (user) {
    if (!include) leafId = entry.parentId;
    else {
      const child = entries.find((candidate) => candidate.parentId === entryId && candidate.raw["type"] === "message");
      if (child === undefined) throw new Error("that user message has no following entry to include");
      leafId = child.id;
    }
  } else {
    leafId = include ? entry.id : entry.parentId;
  }
  if (leafId === null) throw new Error("that point is before the first session entry");
  const lastEntryId = entries.at(-1)?.id ?? null;
  return { entryId: leafId, atFileLeaf: leafId === lastEntryId, lastEntryId };
}

export interface TspSessionTreeHost {
  /** 当前会话文件；还没有为 null。 */
  sessionFile(): string | null;
  /** 回溯和分叉要求这一轮已经结束：没结束时抛错。 */
  assertTurnFinished(): void;
  /** 起进程并等握手完成（已在运行时立即返回）。 */
  start(): Promise<void>;
  /** 当前会话；没有进程为 null。 */
  session(): TspSession | null;
  /** 当前会话；没有进程时抛错。 */
  liveSession(): TspSession;
  /** 等输入框就绪（不往审批里发）。 */
  awaitComposer(): Promise<{ sf: string; id: string }>;
  awaitDocument<T>(check: (document: TspDocument) => T | null, timeoutMs: number, timeoutMessage: string): Promise<T>;
  /** 任务的界面操作队列（一次只做一个）。 */
  exclusive<T>(job: () => Promise<T>): Promise<T>;
  /** 取走 omp 输入框里的草稿并清空它；本来就空返回 null。 */
  takeEditorText(session: TspSession): Promise<RestoredDraft | null>;
}

export class TspSessionTree {
  readonly #host: TspSessionTreeHost;
  /**
   * 回溯之后、文件还没有新条目之前的叶子位置（`/tree` 在进程内移动叶子，不写文件），连同它所在的会话文件：
   * omp 19.2 起 Edit / Retry / Undo 等会把任务搬到别的文件，换了文件这个位置就不算了（条目 id 在复制出的新文件里还在，不能只看 id）。
   * 记下时还不知道文件（刚分叉的新任务）为 null，第一次读到文件时认定是它。
   */
  #leaf: { file: string | null; override: LeafOverride } | null = null;

  constructor(host: TspSessionTreeHost) {
    this.#host = host;
  }

  /** 当前会话文件上的叶子位置；记下之后 omp 换了会话文件就作废。 */
  #leafOverride(): LeafOverride | null {
    const leaf = this.#leaf;
    if (leaf === null) return null;
    const file = this.#host.sessionFile();
    if (leaf.file === null && file !== null) leaf.file = file;
    if (leaf.file === file) return leaf.override;
    this.#leaf = null;
    return null;
  }

  /** 当前会话文件上的叶子位置（含文件）；没有页内回溯、或文件已经换掉时为 null。 */
  leafOverrideForFile(): { file: string; override: LeafOverride } | null {
    const override = this.#leafOverride();
    const file = this.#host.sessionFile();
    return override === null || file === null ? null : { file, override };
  }

  #setLeafOverride(override: LeafOverride | null): void {
    this.#leaf = override === null ? null : { file: this.#host.sessionFile(), override };
  }

  async #readTreeEntries(): Promise<SessionEntry[]> {
    const file = this.#host.sessionFile();
    return file === null ? [] : await readSessionEntries(file);
  }

  /**
   * omp 的 `/tree` 默认 `treeFilterMode=branches`：会话一旦分叉，选择器就开成 Branches 图，`items` 只有每条分支的叶子。
   * 目标是旧分支中间的用户消息时它不在 `items` 里，直接 activate 会被 omp 忽略；先切到 All（或按一次 filter）让条目列表出来。
   * 目标本来就在 `items` 里（还没分叉、或选择器开在条目列表）时什么都不发。
   */
  async #showTreeEntry(session: TspSession, picker: TspTreePicker, entryId: string): Promise<TspTreePicker> {
    if (picker.items.includes(entryId)) return picker;
    const actions: { act: string; value?: string }[] = [];
    if (picker.tabs.includes("all")) actions.push({ act: "tab", value: "all" });
    if (picker.actions.includes("filter")) actions.push({ act: "filter" });
    for (const action of actions) {
      session.sendEvent({ ev: "action", sf: picker.sf, id: picker.id, ...action });
      try {
        return await this.#host.awaitDocument(
          (document) => {
            const next = findTreePicker(document);
            return next !== null && next.items.includes(entryId) ? next : null;
          },
          TREE_FILTER_TIMEOUT_MS,
          "omp's session tree did not show that entry",
        );
      } catch {
        // 这个过滤动作没让目标出现，试下一个；都不行就按原来的错误处理。
      }
    }
    return picker;
  }

  /** 会话树面板的数据；还没有会话文件时 nodes 为空。 */
  async getSessionTree(): Promise<SessionTreeView> {
    return { nodes: buildTreeFromEntries(await this.#readTreeEntries(), this.#leafOverride()) };
  }

  /**
   * 当前分支上最后一次压缩之前的历史；没压缩过、没有会话文件、文件坏了都返回空（读失败不能挡住主对话）。
   */
  async getPreCompactionHistory(): Promise<PreCompactionHistory> {
    try {
      const file = this.#host.sessionFile();
      if (file === null) {
        // 会话还没落盘：不是错误，但留一条痕迹，免得历史区为空看起来像解析失败。
        log.info("pre-compaction history skipped: no session file yet");
        return { nodes: [] };
      }
      return { nodes: preCompactionEntries(await readSessionEntries(file), this.#leafOverride()) };
    } catch (error) {
      log.warn("reading pre-compaction history failed", String(error));
      return { nodes: [] };
    }
  }

  /**
   * 分叉前的检查：这一轮已结束，`entryId`（null = 当前分支最后一条用户消息）是这个会话的用户消息。
   * 返回要分叉的会话文件和分叉点（omp 的 `--fork` 复制整份文件，条目 id 不变，新进程里直接用它们移动）：
   * `before-user` = 那条消息和回溯目标；`after-answer` = 它在当前分支上的回答（这一轮最后一条助手消息）。
   */
  async prepareFork(entryId: string | null, mode: ForkMode): Promise<{ sourceFile: string; point: ForkPoint }> {
    this.#host.assertTurnFinished();
    const file = this.#host.sessionFile();
    const entries = await this.#readTreeEntries();
    if (file === null || entries.length === 0) throw new Error("this task has no session file yet");
    const id =
      entryId ??
      buildTreeFromEntries(entries, this.#leafOverride()).findLast(
        (node) => node.kind === "user" && node.onCurrentBranch,
      )?.entryId;
    if (id === undefined) throw new Error("the session has no user message to fork from");
    if (mode === "before-entry" || mode === "at-entry") {
      return { sourceFile: file, point: { mode, target: entryTarget(entries, id, mode === "at-entry") } };
    }
    const target = findUserEntry(entries, id);
    if (target === null) throw new Error("that is not a user message of this session");
    if (mode === "before-user") return { sourceFile: file, point: { mode, entryId: id, target } };
    const answer = findAnswerEntry(entries, id, this.#leafOverride());
    if (answer === null) throw new Error("that message has no answer on the current branch");
    return { sourceFile: file, point: { mode, answer } };
  }

  /**
   * 就地回到一条用户消息之前：omp 的 `/tree` → 选择器里 activate 它（同一个会话文件里移动叶子，不新建文件；实测 omp 18.12.5）。
   * omp 会把这条消息填进它自己的输入框；这里把输入框清空（omp 只在输入框为空时才预填，留着会让下一次回溯拿不到文字）
   * 并返回消息的完整文字（取自会话文件），由渲染进程放进 studio 的输入框。
   * `known`：调用方已经从会话文件里查好的目标（新分叉的任务：它的会话文件路径要等 omp 报告，不一定已经到了）；不传就读本任务的会话文件。
   * `summarize`：让 omp 给被放弃的分支写摘要再移动（选择器的 `summarize` 动作 = Shift+Enter，不管 `branchSummary.enabled` 开没开都直接摘要，
   * 会调一次模型，最长等 SUMMARY_TIMEOUT_MS）；不摘要时如果 omp 开着 `branchSummary.enabled` 并弹出"Summarize branch?"，答 No summary。
   */
  rewindTo(entryId: string, known?: RewindTarget, summarize = false): Promise<{ text: string; summarized: boolean }> {
    return this.#host.exclusive(async () => {
      const target = known ?? findUserEntry(await this.#readTreeEntries(), entryId);
      if (target === null) throw new Error("that is not a user message of this session");
      await this.#moveLeaf(entryId, summarize);
      this.#setLeafOverride(
        target.lastEntryId === null ? null : { afterEntryId: target.lastEntryId, leafId: target.parentId },
      );
      return { text: target.text, summarized: summarize };
    });
  }

  /**
   * 回到任意树节点：`include` 为真时历史包含该节点本身，否则停在它之前。
   * 用户消息的“包含”在 omp /tree 里没有原生 leaf=user 的入口，因此用它的第一条后续条目（通常是助手回答）作为落点；
   * AI Output 则直接 activate 合并区间最后一条助手文本。返回需要放回输入框的用户文字（AI / 包含模式为空串）。
   */
  rewindAt(entryId: string, include: boolean, summarize = false): Promise<{ text: string; summarized: boolean }> {
    return this.#host.exclusive(async () => {
      const entries = await this.#readTreeEntries();
      const user = findUserEntry(entries, entryId);
      // 用户消息的“不包含”沿用 omp /tree 的 activate 用户消息：叶子移到父条目，文字回输入框。
      if (user !== null && !include) {
        await this.#moveLeaf(entryId, summarize);
        this.#setLeafOverride(
          user.lastEntryId === null ? null : { afterEntryId: user.lastEntryId, leafId: user.parentId },
        );
        return { text: user.text, summarized: summarize };
      }
      const target = entryTarget(entries, entryId, include);
      if (!target.atFileLeaf) {
        await this.#moveLeaf(target.entryId, summarize);
        this.#setLeafOverride(
          target.lastEntryId === null ? null : { afterEntryId: target.lastEntryId, leafId: target.entryId },
        );
      }
      return { text: "", summarized: summarize };
    });
  }

  /**
   * 把叶子移到一条回答上（分叉出的新任务，`after-answer`）：omp 的 `/tree` 里 activate 助手消息，叶子移到它本身、输入框不预填
   * （实测 omp 18.18.2，见 session-tree.md）。`--fork` 后叶子已经停在这条回答（`atFileLeaf`）时什么都不发。
   */
  moveToAnswer(answer: AnswerTarget): Promise<void> {
    return this.moveToEntry(answer);
  }

  /** 把叶子移到任意条目（AI Output 分叉 / 用户“包含”落到第一条后续条目）；已经在文件叶子上时什么都不发。 */
  moveToEntry(target: EntryTarget): Promise<void> {
    if (target.atFileLeaf) return Promise.resolve();
    return this.#host.exclusive(async () => {
      await this.#moveLeaf(target.entryId, false);
      this.#setLeafOverride(
        target.lastEntryId === null ? null : { afterEntryId: target.lastEntryId, leafId: target.entryId },
      );
    });
  }

  /**
   * `/tree` → activate（`summarize` 时 select + action summarize）`entryId` → 等选择器关闭 → 清空 omp 在输入框里的预填。
   * 调用方已在 #exclusive 里。
   */
  async #moveLeaf(entryId: string, summarize: boolean): Promise<void> {
    await this.#host.start();
    this.#host.assertTurnFinished();
    const composer = await this.#host.awaitComposer();
    const session = this.#host.liveSession();
    await this.#host.takeEditorText(session);
    session.sendEvent({ ev: "send", sf: composer.sf, id: composer.id, text: "/tree" });
    let picker = await this.#host.awaitDocument(
      (document) => findTreePicker(document),
      PICKER_TIMEOUT_MS,
      "omp's session tree did not open in time",
    );
    picker = await this.#showTreeEntry(session, picker, entryId);
    if (!picker.items.includes(entryId) || (summarize && !picker.actions.includes("summarize"))) {
      session.sendKeys(ESC_KEY);
      throw new Error("omp's session tree does not offer that");
    }
    if (summarize) {
      session.sendEvent({ ev: "select", sf: picker.sf, id: picker.id, item: entryId });
      session.sendEvent({ ev: "action", sf: picker.sf, id: picker.id, act: "summarize" });
      try {
        await this.#host.awaitDocument(
          (document) => (findTreePicker(document) === null && findSummaryPicker(document) === null ? true : null),
          SUMMARY_TIMEOUT_MS,
          "omp did not finish summarizing the abandoned branch",
        );
      } catch (error) {
        session.sendKeys(ESC_KEY);
        throw error;
      }
    } else {
      session.sendEvent({ ev: "activate", sf: picker.sf, id: picker.id, item: entryId });
      try {
        const outcome = await this.#host.awaitDocument(
          (document) => (findSummaryPicker(document) ? "prompt" : findTreePicker(document) === null ? "closed" : null),
          CONFIRM_TIMEOUT_MS,
          "omp did not move to that message",
        );
        const prompt = outcome === "prompt" ? findSummaryPicker(session.document) : null;
        if (prompt !== null) {
          session.sendEvent({ ev: "activate", sf: prompt.sf, id: prompt.id, item: SUMMARY_NO });
          await this.#host.awaitDocument(
            (document) => (findSummaryPicker(document) === null ? true : null),
            CONFIRM_TIMEOUT_MS,
            "omp did not leave its summary prompt",
          );
        }
      } catch (error) {
        session.sendKeys(ESC_KEY);
        throw error;
      }
    }
    // 选择器关了；输入框的预填（或 toast）可能晚一帧到。等不到不算失败：文字取自会话文件。
    await this.#host
      .awaitDocument(
        (document) => (hasNavigatedToast(document) || (findComposerEditor(document)?.text ?? "") !== "" ? true : null),
        NAVIGATION_SETTLE_MS,
        "omp did not report the navigation",
      )
      .catch((error: unknown) => {
        if (this.#host.session() !== session) throw error;
      });
    await this.#host.takeEditorText(session);
  }

  /**
   * 给会话树里的一个条目打标签 / 清掉标签（`label` 为 null 或空串 = 清除）：omp 的 `/tree` 选择器里 `select` 这个条目 → `action label`（Shift+L）→
   * 选择器预览里出现输入框 → `edit` 填字（整段替换）→ `action label-save`（Enter）→ omp 往会话文件追加一个 `label` 条目 → Esc 关选择器。
   * 标签不动叶子，也不动对话。要求这一轮已结束。条目必须是会话里存在的用户消息 / 压缩点 / 分支摘要，且 omp 的选择器里列着它。
   */
  labelEntry(entryId: string, label: string | null): Promise<void> {
    return this.#host.exclusive(async () => {
      if (!isLabellableEntry(await this.#readTreeEntries(), entryId)) throw new Error("that entry cannot be labelled");
      const text = label === null ? "" : label.trim();
      await this.#host.start();
      this.#host.assertTurnFinished();
      const composer = await this.#host.awaitComposer();
      const session = this.#host.liveSession();
      await this.#host.takeEditorText(session);
      session.sendEvent({ ev: "send", sf: composer.sf, id: composer.id, text: "/tree" });
      let picker = await this.#host.awaitDocument(
        (document) => findTreePicker(document),
        PICKER_TIMEOUT_MS,
        "omp's session tree did not open in time",
      );
      picker = await this.#showTreeEntry(session, picker, entryId);
      if (!picker.items.includes(entryId) || !picker.actions.includes(TREE_ACT_LABEL)) {
        session.sendKeys(ESC_KEY);
        throw new Error("omp's session tree does not offer that");
      }
      try {
        session.sendEvent({ ev: "select", sf: picker.sf, id: picker.id, item: entryId });
        session.sendEvent({ ev: "action", sf: picker.sf, id: picker.id, act: TREE_ACT_LABEL });
        const input = await this.#host.awaitDocument(
          (document) => findTreeLabelInput(document),
          CONFIRM_TIMEOUT_MS,
          "omp did not open its label box",
        );
        if (input.text !== text) {
          session.sendEvent({
            ev: "edit",
            sf: input.sf,
            id: input.id,
            from: 0,
            to: input.text.length,
            text,
            cursor: text.length,
            len: input.text.length,
          });
          await this.#host.awaitDocument(
            (document) => (findTreeLabelInput(document)?.text === text ? true : null),
            CONFIRM_TIMEOUT_MS,
            "omp's label box did not take the text",
          );
        }
        session.sendEvent({ ev: "action", sf: input.sf, id: input.pickerId, act: TREE_ACT_LABEL_SAVE });
        await this.#host.awaitDocument(
          (document) => (findTreeLabelInput(document) === null ? true : null),
          CONFIRM_TIMEOUT_MS,
          "omp did not save the label",
        );
      } finally {
        // 不管成败都把选择器关掉：它是 modal，开着会挡住别的操作。
        session.sendKeys(ESC_KEY);
      }
      await this.#host.awaitDocument(
        (document) => (findTreePicker(document) === null ? true : null),
        CONFIRM_TIMEOUT_MS,
        "omp did not close its session tree",
      );
    });
  }
}
