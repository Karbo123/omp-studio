// /context 浮层左侧的详情：六类上下文各自一行，默认全部收起；点一类展开 omp 给该类内容的预览。
// 数据在第一次展开详情时现读（readTspContextDetail），六类之外的 free / buffer 不列。
import { useState } from "react";
import type { ContextDetail } from "../../../../shared/ipc.ts";
import { useT } from "../../i18n/use-t.ts";
import { ChevronDown, ChevronRight, Close } from "../../icons.tsx";
import { IconButton } from "../../ui/controls.tsx";
import { contextPartLabel } from "./ContextBreakdown.tsx";
import { groupContextDetail, groupContextRows } from "./context-groups.ts";
import { formatCount } from "./usage-format.ts";

export function ContextDetails({
  detail,
  loading,
  error,
  onClose,
}: {
  detail: ContextDetail | null;
  loading: boolean;
  error: string | null;
  onClose: () => void;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (key: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const rows =
    detail === null
      ? []
      : groupContextRows(detail.report.rows).filter((row) => row.key !== "free" && row.key !== "buffer");
  const entriesByKey = new Map(
    groupContextDetail(detail?.categories ?? []).map((category) => [category.key, category.entries] as const),
  );
  return (
    <aside className="ctx-detail" data-testid="context-details" aria-label={t("composer.context.details")}>
      <div className="ctx-detail-head">
        <strong>{t("composer.context.details")}</strong>
        <IconButton
          size="sm"
          label={t("composer.context.detailsClose")}
          testId="context-details-close"
          onClick={onClose}
        >
          <Close size={14} />
        </IconButton>
      </div>
      {detail === null && loading && <p className="ctx-note">{t("composer.context.detailReading")}</p>}
      {error !== null && (
        <p className="ctx-note" data-testid="context-details-error">
          {error}
        </p>
      )}
      {detail === null && !loading && error === null && (
        <p className="ctx-note">{t("composer.context.detailReading")}</p>
      )}
      {detail !== null && (
        <div className="ctx-detail-list">
          {rows.map((row) => {
            const open = expanded.has(row.key);
            const entries = entriesByKey.get(row.key) ?? [];
            return (
              <div key={row.key} className="ctx-detail-cat" data-group={row.key}>
                <button
                  type="button"
                  className="ctx-detail-toggle"
                  aria-expanded={open}
                  data-testid="context-detail-category"
                  onClick={() => toggle(row.key)}
                >
                  <span className="ctx-swatch" data-part={row.key} aria-hidden="true" />
                  <span className="ctx-detail-name">{contextPartLabel(t, row)}</span>
                  <span className="ctx-detail-tokens">{formatCount(row.tokens)}</span>
                  {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                </button>
                {open && (
                  <div className="ctx-detail-body">
                    {entries.length === 0 ? (
                      <p className="ctx-note">{t("composer.context.noContent")}</p>
                    ) : (
                      entries.map((entry, index) => (
                        <div
                          className="ctx-detail-entry"
                          key={`${row.key}-${index}`}
                          data-testid="context-detail-entry"
                        >
                          <div className="ctx-detail-entry-label">{entry.label}</div>
                          <pre>
                            {entry.text}
                            {entry.truncated ? "\n…" : ""}
                          </pre>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </aside>
  );
}
