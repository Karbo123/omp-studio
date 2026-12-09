// Prose path links: detect path-shaped text, ask the main process which ones
// exist, and only then render the blue underlined link. Ctrl+click opens in
// Studio; Ctrl+right-click shows the two-row Studio/system menu.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { PathCandidate } from "../../../shared/path-links.ts";
import { findPathCandidates, isPathLike } from "../../../shared/path-links.ts";
import type { ResolvedPathLink, TaskId } from "../../../shared/ipc.ts";
import { primaryMod } from "../app/platform-keys.ts";
import { openPathLinkInStudio, openPathLinkWithSystem } from "../features/file-preview/path-link-actions.ts";
import { useT } from "../i18n/use-t.ts";
import { Menu } from "../ui/Menu.tsx";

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
  const fullCandidate = useMemo(
    () => (code && isPathLike(text, true) ? { text, start: 0, end: text.length } : null),
    [text, code],
  );
  const candidates = useMemo(() => {
    const found = findPathCandidates(text);
    return fullCandidate === null || found.length === 0 ? found : [fullCandidate, ...found];
  }, [text, fullCandidate]);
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
          title={t("preview.pathLinkTitle", { path: target.path })}
          data-testid="path-link"
          data-path={target.path}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            if (primaryMod(event)) openPathLinkInStudio(taskId, target);
          }}
          onContextMenu={(event) => {
            if (!primaryMod(event)) return;
            event.preventDefault();
            event.stopPropagation();
            setMenu({ x: event.clientX, y: event.clientY, returnFocus: event.currentTarget, target });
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
      {menuNode}
    </>
  );
}
