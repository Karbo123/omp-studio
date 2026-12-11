// 进程里唯一的会话索引：历史列表、会话索引查询、任务面板的父会话链都读它（别各建一份缓存）。
import { readFile } from "node:fs/promises";
import path from "node:path";
import { app } from "electron";
import { writeFileAtomic } from "../tasks/atomic-write.ts";
import { log } from "../log/log.ts";
import { SessionIndex } from "./session-index.ts";

export const sessionIndex = new SessionIndex(undefined, {
  stamp: app.getVersion(),
  load: () =>
    readFile(path.join(app.getPath("userData"), "session-index.json"), "utf8").catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        log.warn("reading session-index.json failed", String(error));
      return null;
    }),
  save: (text) =>
    writeFileAtomic(path.join(app.getPath("userData"), "session-index.json"), text, String(process.pid)).catch(
      (error: unknown) => {
        log.warn("saving session-index.json failed", String(error));
        throw error;
      },
    ),
});

/** 会话头 id → 会话文件的绝对路径；找不到为 null（父会话已删除、索引还没扫到……）。 */
export async function resolveSessionFileById(id: string): Promise<string | null> {
  return (await sessionIndex.findById(id))?.file ?? null;
}
