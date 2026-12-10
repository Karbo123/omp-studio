// Find path-shaped tokens in prose before asking the main process whether they
// exist. Detection stays deliberately conservative: a token needs a separator,
// a drive/absolute/home prefix, or a file extension. Existence is checked by
// the main process, so a false positive merely stays plain text.
export interface PathSelector {
  /** The exact selector suffix, including the leading `:` or `#L`. */
  selector: string;
  line?: number;
  endLine?: number;
  column?: number;
}

export interface PathCandidate extends Partial<PathSelector> {
  text: string;
  /** UTF-16 offsets into the source text. */
  start: number;
  end: number;
}

const MAX_CANDIDATE = 2048;
/** Opening quote → matching closing quote. Curly quotes are common in Chinese prose. */
const QUOTE_PAIRS: Readonly<Record<string, string>> = { '"': '"', "'": "'", "`": "`", "“": "”", "‘": "’" };
const QUOTE_CHARS = "\"'`“”‘’";
const LEADING = "([{<“‘（【";
const TRAILING = ".,;:!?)]}。，；：！？）】”’";
// Path candidates often come from tool arguments with a line/range selector:
// :173, :173:5, :173-318, :173-318:raw, :4-12,17-24, #L10-L20.
const LINE_SUFFIX = /(?::\d+(?:[-:,]\d+)*(?:-)?(?::raw)?|#L\d+(?:-L?\d+)?(?:-C\d+)?)$/;
const UNQUOTED = /[^\s"'`“”‘’，。；：！？、,;!?()[\]{}<>]+/g;

/** Parse a `:12`, `:12-14`, `:12:7`, `:4-12,17-24`, `#L10-L20` or `#L10-C5` selector. */
export function parsePathSelector(suffix: string): PathSelector | null {
  const selector = suffix.replace(/:raw$/i, "");
  const hash = /^#L(\d+)(?:-L?(\d+))?(?:-C(\d+))?$/i.exec(selector);
  if (hash !== null) {
    const line = Number(hash[1]);
    const endLine = hash[2] === undefined ? undefined : Number(hash[2]);
    const column = hash[3] === undefined ? undefined : Number(hash[3]);
    return {
      selector: suffix,
      line,
      ...(endLine === undefined ? {} : { endLine }),
      ...(column === undefined ? {} : { column }),
    };
  }
  const colon = /^:(\d+)(?:-(\d+))?(?::(\d+))?/.exec(selector);
  if (colon === null) return null;
  const line = Number(colon[1]);
  const endLine = colon[2] === undefined ? undefined : Number(colon[2]);
  const column = colon[3] === undefined ? undefined : Number(colon[3]);
  return {
    selector: suffix,
    line,
    ...(endLine === undefined ? {} : { endLine }),
    ...(column === undefined ? {} : { column }),
  };
}

/** `~` alone is also a path: the user's home directory. */
function isPathLike(value: string, allowSpaces = false): boolean {
  if (value === "~") return true;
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

/** 去掉把整段包住的 Markdown 粗体/斜体星号（`**路径**`、`*路径*`）；路径自身的 `*` 不配对时不动。 */
function stripEmphasis(value: string, start: number, end: number): { start: number; end: number } {
  let left = start;
  let right = end;
  for (;;) {
    const twoLeft = value.slice(left, left + 2);
    const twoRight = value.slice(right - 2, right);
    const oneLeft = value[left] ?? "";
    const oneRight = value[right - 1] ?? "";
    const pair = twoLeft === "**" && twoRight === "**" ? 2 : oneLeft === "*" && oneRight === "*" ? 1 : 0;
    if (pair === 0) break;
    left += pair;
    right -= pair;
    while (left < right && /\s/.test(value[left] ?? "")) left += 1;
    while (right > left && /\s/.test(value[right - 1] ?? "")) right -= 1;
  }
  return { start: left, end: right };
}

function trim(
  value: string,
  start: number,
  end: number,
  allowSpaces = false,
): (PathCandidate & { text: string }) | null {
  while (start < end && (LEADING.includes(value[start] ?? "") || value[start] === "@")) start += 1;
  while (end > start && TRAILING.includes(value[end - 1] ?? "")) end -= 1;
  ({ start, end } = stripEmphasis(value, start, end));
  const raw = value.slice(start, end);
  const selector = LINE_SUFFIX.exec(raw)?.[0] ?? "";
  let text = raw.replace(LINE_SUFFIX, "");
  end = start + text.length;
  while (end > start && TRAILING.includes(value[end - 1] ?? "")) end -= 1;
  text = value.slice(start, end);
  if (!isPathLike(text, allowSpaces)) return null;
  const parsed = selector === "" ? null : parsePathSelector(selector);
  return { text, start, end, ...(parsed === null ? {} : parsed) };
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
  const folder = short.replace(/\\/g, "/");
  const file = long.replace(/\\/g, "/");
  if (file.length <= folder.length || !file.startsWith(folder)) return false;
  if (folder.endsWith("/")) return true;
  return file[folder.length] === "/";
}

/**
 * Folder candidates that are prefixes of a longer candidate. Markdown emphasis
 * or TSP spans can put the full file and its folder in separate text nodes, so
 * each node's `findPathCandidates` cannot see the other; callers pass this set
 * down to suppress the shorter folder link.
 */
export function suppressedPathPrefixes(candidates: readonly PathCandidate[]): ReadonlySet<string> {
  const texts = candidates.map((candidate) => candidate.text);
  const suppressed = new Set<string>();
  for (const text of texts) {
    if (texts.some((other) => other !== text && pathPrefixOf(text, other))) suppressed.add(text);
  }
  return suppressed;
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
