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
const QUOTE_CHARS = "\"'`";
const LEADING = "([{<“‘";
const TRAILING = ".,;:!?)]}。，；：！？）】";
const LINE_SUFFIX = /(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?(?:-C\d+)?)$/;

/** `C:/…` / `C:\…`, a POSIX/UNC path, `~/…`, or a path with a separator. */
export function isPathLike(value: string, allowSpaces = false): boolean {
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

/**
 * Return path candidates in source order. Quoted spans may contain spaces;
 * unquoted paths cannot. Quotes/punctuation/line suffixes stay outside the
 * candidate so only the path itself becomes a link.
 */
export function findPathCandidates(text: string): PathCandidate[] {
  const found: PathCandidate[] = [];
  const quoted: [number, number][] = [];
  for (const match of text.matchAll(/(["'`])([^\n]{1,2048})\1/g)) {
    const whole = match[0];
    const content = match[2] ?? "";
    const start = match.index + 1;
    if (QUOTE_CHARS.includes(content[0] ?? "") || content === "") continue;
    const candidate = trim(text, start, start + content.length, true);
    if (candidate === null) continue;
    found.push(candidate);
    quoted.push([match.index, match.index + whole.length]);
  }
  for (const match of text.matchAll(/[^\s"'`，。；：！？、,;!?()[\]{}<>]+/g)) {
    const start = match.index;
    const end = start + match[0].length;
    if (overlaps(quoted, start, end)) continue;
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
  return out;
}
