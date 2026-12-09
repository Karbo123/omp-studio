// Prose path links: detect path-shaped text, ask the main process which ones
// exist, and only then render the blue underlined link. A plain click copies
// the resolved absolute path; the primary modifier (Ctrl/Cmd) opens it in
// Studio (or the system default app when Studio cannot preview it). A plain
// right click shows the two-row Studio/system menu; primary+right opens it.
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { PathCandidate } from "../../../shared/path-links.ts";
import { findPathCandidates, findWholePathCandidate } from "../../../shared/path-links.ts";
import type { ResolvedPathLink, TaskId } from "../../../shared/ipc.ts";
import { primaryMod, shortcutLabel } from "../app/platform-keys.ts";
import { openPathLinkInStudio, openPathLinkWithSystem } from "../features/file-preview/path-link-actions.ts";
import { useT } from "../i18n/use-t.ts";
import { useCopy } from "../ui/CopyGlyph.tsx";
import { Menu } from "../ui/Menu.tsx";

const NO_SUPPRESSED_PATHS: ReadonlySet<string> = new Set();
/** 外层把「同一段文字里另一个更长路径的前缀文件夹」传下来（跨 Markdown token / TSP span）。 */
export const PathLinkSuppressions = createContext<ReadonlySet<string>>(NO_SUPPRESSED_PATHS);

function useResolvedPaths(taskId: TaskId, candidates: readonly PathCandidate[]): ReadonlyMap<string, ResolvedPathLink> {
  const [resolved, setResolved] = useState<ReadonlyMap<string, ResolvedPathLink>>(new Map());
  const paths = useMemo(() => [...new Set(candidates.map((candidate) => candidate.text))], [candidates]);
  const key = paths.join("\0");
  useEffect(() => {
    if (paths.length === 0) {
      setResolved(new Map());
      return;
    }
    let cancelled = false;
    window.studio.resolvePathLinks(taskId, paths).then(
      (list) => {
        if (cancelled) return;
        setResolved(new Map(list.map((item) => [item.input, item])));
      },
      () => {
        if (!cancelled) setResolved(new Map());
      },
    );
    return () => {
      cancelled = true;
    };
  }, [taskId, key, paths]);
  return resolved;
}

function plainOrNode(renderPlain: ((text: string) => ReactNode) | undefined, text: string): ReactNode {
  return renderPlain === undefined ? text : renderPlain(text);
}

export function PathText({
  text,
  taskId,
  renderPlain,
  code = false,
}: {
  text: string;
  taskId: TaskId;
  renderPlain?: ((text: string) => ReactNode) | undefined;
  code?: boolean;
}) {
  const t = useT();
  const { copied, copy } = useCopy();
  const suppressed = useContext(PathLinkSuppressions);
  // Cmd on mac, Ctrl elsewhere; the same label is used in the hover title.
  const mod = shortcutLabel("Ctrl");
  const fullCandidate = useMemo(() => {
    if (!code) return null;
    const candidate = findWholePathCandidate(text);
    return candidate !== null && !suppressed.has(candidate.text) ? candidate : null;
  }, [text, code, suppressed]);
  const candidates = useMemo(() => {
    const found = findPathCandidates(text).filter((candidate) => !suppressed.has(candidate.text));
    if (fullCandidate === null) return found;
    if (found.some((candidate) => candidate.start === fullCandidate.start && candidate.end === fullCandidate.end)) {
      return found;
    }
    return [fullCandidate, ...found];
  }, [text, fullCandidate, suppressed]);
  const resolved = useResolvedPaths(taskId, candidates);
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    returnFocus: HTMLElement;
    target: ResolvedPathLink;
  } | null>(null);
  if (candidates.length === 0) return <>{plainOrNode(renderPlain, text)}</>;

  const fullResolved = fullCandidate === null ? undefined : resolved.get(fullCandidate.text);
  const visibleCandidates =
    fullCandidate !== null && (fullResolved === undefined ? /\s/.test(text) : fullResolved.kind !== "missing")
      ? [fullCandidate]
      : candidates.filter((candidate) => candidate !== fullCandidate);
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const candidate of visibleCandidates) {
    if (candidate.start > cursor) parts.push(plainOrNode(renderPlain, text.slice(cursor, candidate.start)));
    const target = resolved.get(candidate.text);
    if (target === undefined || target.kind === "missing") {
      parts.push(plainOrNode(renderPlain, candidate.text));
    } else {
      parts.push(
        <a
          key={`${candidate.start}:${candidate.end}`}
          className={code ? "md-path-link md-path-link-code" : "md-path-link"}
          href="#"
          title={t("preview.pathLinkTitle", { mod, path: target.path })}
          data-testid="path-link"
          data-path={target.path}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            if (primaryMod(event) || event.detail === 0) openPathLinkInStudio(taskId, target);
            else copy(target.path);
          }}
          onKeyDown={(event) => {
            // Keyboard activation still opens (a plain click now copies).
            if (event.key !== "Enter") return;
            event.preventDefault();
            event.stopPropagation();
            openPathLinkInStudio(taskId, target);
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
            if (primaryMod(event)) openPathLinkInStudio(taskId, target);
            else setMenu({ x: event.clientX, y: event.clientY, returnFocus: event.currentTarget, target });
          }}
        >
          {candidate.text}
        </a>,
      );
    }
    cursor = candidate.end;
  }
  if (cursor < text.length) parts.push(plainOrNode(renderPlain, text.slice(cursor)));
  const menuNode =
    menu === null ? null : (
      <Menu
        anchor={{ x: menu.x, y: menu.y, returnFocus: menu.returnFocus }}
        label={t("preview.pathMenu")}
        testId="path-link-menu"
        onClose={() => setMenu(null)}
        items={[
          {
            id: "studio",
            label: t("preview.pathOpenStudio"),
            testId: "path-link-menu-studio",
            onSelect: () => openPathLinkInStudio(taskId, menu.target, true),
          },
          {
            id: "system",
            label: t("preview.pathOpenSystem"),
            testId: "path-link-menu-system",
            onSelect: () => openPathLinkWithSystem(menu.target.path),
          },
        ]}
      />
    );
  return (
    <>
      {parts}
      <span className="sr-only" aria-live="polite">
        {copied ? t("common.copied") : ""}
      </span>
      {menuNode}
    </>
  );
}
