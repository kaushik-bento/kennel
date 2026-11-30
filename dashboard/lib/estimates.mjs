// Shapes kennel's /estimates body for the browser: tolerant of missing fields, no comparables detail.
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v, max = 160) => (typeof v === "string" && v ? v.slice(0, max) : null);
const STAT_KEYS = ["count", "withActual", "medianAbsErrorMinutes", "meanAbsErrorMinutes", "meanErrorMinutes", "p80Coverage", "medianRatio"];
export const ROW_LIMIT = 50;

function stats(s) {
  if (!s || typeof s !== "object") return null;
  return Object.fromEntries(STAT_KEYS.map((k) => [k, num(s[k])]));
}

export function shapeEstimates(body) {
  const rawRows = Array.isArray(body?.rows) ? body.rows : [];
  const rows = rawRows
    .filter((r) => r && typeof r === "object")
    .map((r) => {
      const p50 = num(r.p50Minutes), actual = num(r.actualActiveMinutes);
      const err = num(r.errorMinutes) ?? (p50 != null && actual != null ? actual - p50 : null);
      return {
        id: str(r.id, 80),
        createdAt: str(r.createdAt, 40),
        source: str(r.source, 20),
        briefLabel: str(r.briefLabel),
        repo: str(r.repo, 120),
        agent: str(r.agent, 40),
        p50Minutes: p50,
        p80Minutes: num(r.p80Minutes),
        complexity: typeof r.complexity === "number" || typeof r.complexity === "string" ? r.complexity : null,
        comparables: Array.isArray(r.comparables) ? r.comparables.length : null,
        actualActiveMinutes: actual,
        actualStatus: str(r.actualStatus, 40),
        errorMinutes: err,
        withinP80: typeof r.withinP80 === "boolean" ? r.withinP80 : null,
      };
    })
    .sort((a, b) => (Date.parse(b.createdAt ?? "") || 0) - (Date.parse(a.createdAt ?? "") || 0))
    .slice(0, ROW_LIMIT);
  const s = body?.summary ?? {};
  return { available: true, summary: { live: stats(s.live), backfill: stats(s.backfill), all: stats(s.all) }, rows, totalRows: rawRows.length };
}
