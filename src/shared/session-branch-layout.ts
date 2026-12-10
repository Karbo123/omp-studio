// 会话消息摘要（Chat Graph / 会话树共用）：空白折成一个空格，按"中文 1 个字、其他半个字"截断。
/** 圆圈旁的摘要最多几个字：中文按 1 个字、其他按半个字算。 */
const branchSummaryWidth = 5;
/** 这个码位往上（CJK、全角标点）按一个"字"算，其余按半个。 */
const wideCharFrom = 0x2e80;

/** 消息 → 节点上的摘要：空白折成一个空格，超过 `width` 个字截断加 "…"。 */
export function sessionBranchSummary(text: string, width = branchSummaryWidth): string {
  const flat = text.replace(/\s+/g, " ").trim();
  let used = 0;
  let end = 0;
  for (const char of flat) {
    const size = (char.codePointAt(0) ?? 0) >= wideCharFrom ? 1 : 0.5;
    if (used + size > width) return `${flat.slice(0, end)}…`;
    used += size;
    end += char.length;
  }
  return flat;
}
