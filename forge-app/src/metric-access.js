/**
 * Whether the person reading a receipt can reproduce the outcome numbers it shows. A receipt whose data the app counted
 * from a Jira query shows figures derived from issues other than the linked work, so the reader must see at least what
 * the counts were made from. The check re-runs the stored query as the reader and compares the result with the receipt's
 * own data fingerprint. Equal means the reader sees the same issues. Anything else hides the receipt: a reader who sees
 * less is refused, and so is one who sees more, because over-refusing is safe and over-showing is not.
 * Which issues differ is never said.
 */
// Each distinct source is one Jira search as the reader. Twenty covers a long history of amendments; past that the check
// fails closed rather than slowly.
const MAX_SOURCES = 20;
// Pull failures that mean "this reader cannot see what the query matches". Anything else means the check itself failed.
const NOT_VISIBLE = new Set(['JQL_INVALID', 'JIRA_FORBIDDEN', 'METRIC_SERIES_INVALID', 'METRIC_SOURCE_INVALID']);

const keyOf = (s) => [s.jql, s.dateField, s.bucket, s.from, s.to, s.asOf ?? '', s.datasetHash ?? ''].join('\u0001');
const asOfOf = (s) => (typeof s.asOf === 'string' && s.asOf ? s.asOf : typeof s.recordedAt === 'string' ? s.recordedAt.slice(0, 10) : undefined);

/** `pullMetric({ metricSource, asOf })` runs as the reader and returns { ok, hash } or a failure with error.code. */
export function createMetricSourceCheck(pullMetric) {
  return async function metricSources(sources) {
    const distinct = new Map();
    for (const s of sources ?? []) if (s && typeof s === 'object') distinct.set(keyOf(s), s);
    if (distinct.size === 0) return { ok: true, allowed: true };
    if (distinct.size > MAX_SOURCES) return { ok: false };
    for (const s of distinct.values()) {
      if (typeof s.datasetHash !== 'string') return { ok: true, allowed: false };
      const asOf = asOfOf(s);
      if (!asOf) return { ok: true, allowed: false };
      let r;
      try {
        r = await pullMetric({ metricSource: { type: s.type, jql: s.jql, dateField: s.dateField, bucket: s.bucket, from: s.from, to: s.to }, asOf });
      } catch {
        return { ok: false };
      }
      if (!r?.ok) {
        if (NOT_VISIBLE.has(r?.error?.code)) return { ok: true, allowed: false };
        return { ok: false };
      }
      if (r.hash !== s.datasetHash) return { ok: true, allowed: false };
    }
    return { ok: true, allowed: true };
  };
}
