// Find path-shaped tokens in prose before asking the main process whether they
// exist. Detection stays deliberately conservative: a token needs a separator,
// a drive/absolute/home prefix, or a file extension. Existence is checked by
// the main process, so a false positive merely stays plain text.
export interface PathCandidate {
  text: string;
  /** UTF-16 offsets into the source text. */
  start: number;
  end: number;
}

const MAX_CANDIDATE = 2048;
/** Opening quote → matching closing quote. Curly quotes are common in Chinese prose. */
const QUOTE_PAIRS: Readonly<Record<string, string>> = { '"': '"', "'": "'", "`": "`", "“": "”", "‘": "’" };
const QUOTE_CHARS = "\"'`“”‘’";
const LEADING = "([{<“‘";
const TRAILING = ".,;:!?)]}。，；：！？）】”’";
// Path candidates often come from tool arguments with a line/range selector:
// :173, :173:5, :173-318, :173-318:raw, :4-12,17-24, #L10-L20.
const LINE_SUFFIX = /(?::\d+(?:[-:,]\d+)*(?:-)?(?::raw)?|#L\d+(?:-L?\d+)?(?:-C\d+)?)$/;
const UNQUOTED = /[^\s"'`“”‘’，。；：！？、,;!?()[\]{}<>]+/g;

/** `C:/…` / `C:\…`, a POSIX/UNC path, `~/…`, or a path with a separator. */
function isPathLike(value: string, allowSpaces = false): boolean {
  if (value.length < 2 || value.length > MAX_CANDIDATE || value.includes("\0")) return false;
  if (!allowSpaces && /\s/.test(value)) return false;
  if (/^[a-z]:[\\/]/i.test(value)) return true;
  if (/^file:\/\//i.test(value)) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return false;
  if (/^~(?=$|[\\/])/.test(value)) return true;
  if (/^\.{1,2}[\\/]/.test(value)) return true;
  if (/^[\\/]/.test(value)) return true;
  if (/[\\/]/.test(value)) return true;
  // Bare filenames such as README.md / package.json. A numeric suffix (3.14,
  // v1.2) does not count as an extension.
  if (/^\.[A-Za-z][A-Za-z0-9._-]*$/.test(value)) return true;
  return /\.[A-Za-z][A-Za-z0-9]{0,15}$/.test(value);
}

function trim(
  value: string,
  start: number,
  end: number,
  allowSpaces = false,
): { text: string; start: number; end: number } | null {
  while (start < end && (LEADING.includes(value[start] ?? "") || value[start] === "@")) start += 1;
  while (end > start && TRAILING.includes(value[end - 1] ?? "")) end -= 1;
  let text = value.slice(start, end).replace(LINE_SUFFIX, "");
  end = start + text.length;
  while (end > start && TRAILING.includes(value[end - 1] ?? "")) end -= 1;
  text = value.slice(start, end);
  if (text.length < 2 || !isPathLike(text, allowSpaces)) return null;
  return { text, start, end };
}

function overlaps(spans: readonly (readonly [number, number])[], start: number, end: number): boolean {
  return spans.some(([left, right]) => start < right && end > left);
}

/** One quoted path as a whole (spaces allowed); later quotes are separate spans, not one greedy span. */
function quotedCandidates(text: string): { found: PathCandidate[]; spans: [number, number][] } {
  const found: PathCandidate[] = [];
  const spans: [number, number][] = [];
  for (let index = 0; index < text.length; index += 1) {
    const opener = text[index] ?? "";
    if (opener === "'" && /\w/.test(text[index - 1] ?? "") && /\w/.test(text[index + 1] ?? "")) continue;
    const close = QUOTE_PAIRS[opener];
    if (close === undefined) continue;
    const start = index + 1;
    const limit = Math.min(text.length, start + MAX_CANDIDATE);
    const end = text.indexOf(close, start);
    if (end === -1 || end > limit) continue;
    const content = text.slice(start, end);
    if (content === "" || content.includes("\n") || QUOTE_CHARS.includes(content[0] ?? "")) continue;
    const candidate = trim(text, start, end, true);
    if (candidate === null) continue;
    found.push(candidate);
    spans.push([index, end + 1]);
    index = end;
  }
  return { found, spans };
}

/** True when `short` is a complete path-prefix of `long` (directory vs file inside it). */
function pathPrefixOf(short: string, long: string): boolean {
  if (long.length <= short.length || !long.startsWith(short)) return false;
  if (/[\\/]$/.test(short)) return true;
  const next = long[short.length];
  return next === "/" || next === "\\";
}

/**
 * Return path candidates in source order. Quoted spans may contain spaces;
 * unquoted paths cannot. Quotes/punctuation/line suffixes stay outside the
 * candidate so only the path itself becomes a link. When the text contains
 * both a folder and a file inside it, the shorter folder candidate is dropped
 * so the resolved link points at the file the user wrote.
 */
export function findPathCandidates(text: string): PathCandidate[] {
  const quoted = quotedCandidates(text);
  const found = [...quoted.found];
  for (const match of text.matchAll(UNQUOTED)) {
    const start = match.index;
    const end = start + match[0].length;
    if (overlaps(quoted.spans, start, end)) continue;
    const candidate = trim(text, start, end);
    if (candidate !== null) found.push(candidate);
  }
  // A quoted candidate and an unquoted match can overlap only if a quote was
  // part of the token; sort and drop any overlapping result.
  found.sort((a, b) => a.start - b.start);
  const out: PathCandidate[] = [];
  for (const candidate of found) {
    if (out.length > 0 && candidate.start < out[out.length - 1]!.end) continue;
    out.push(candidate);
  }
  return out.filter(
    (candidate) => !out.some((other) => other !== candidate && pathPrefixOf(candidate.text, other.text)),
  );
}

/**
 * A whole inline-code / path-only string, allowing spaces and stripping a
 * trailing line selector. Used for backticked paths such as
 * `` `calc space.py` `` and `` `src/a.ts:12-20` ``.
 */
export function findWholePathCandidate(value: string): PathCandidate | null {
  let start = 0;
  let end = value.length;
  while (start < end && /\s/.test(value[start] ?? "")) start += 1;
  while (end > start && /\s/.test(value[end - 1] ?? "")) end -= 1;
  let candidate = trim(value, start, end, true);
  if (candidate === null) return null;
  const close = QUOTE_PAIRS[value[start] ?? ""];
  if (close !== undefined && value[end - 1] === close) {
    candidate = trim(value, start + 1, end - 1, true) ?? candidate;
  }
  return candidate;
}
