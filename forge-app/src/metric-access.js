/**
 * Whether the person reading a receipt can reproduce the outcome numbers it shows. A receipt whose data the app counted
 * from a Jira query shows figures derived from issues other than the linked work, so the reader must see at least what
 * the counts were made from. The check re-runs the stored query as the reader and compares the result with the receipt's
 * own data fingerprint. Equal means the reader sees the same issues. Anything else hides the receipt: a reader who sees
 * less is refused, and so is one who sees more, because over-refusing is safe and over-showing is not.
 * Which issues differ is never said.
 */
import { MAX_SOURCES, sourceIdentity } from './source-limit.js';
// Each distinct source is one Jira search as the reader. The save refuses a source past MAX_SOURCES, so a stored
// history never exceeds it; if one somehow does, the check fails closed rather than slowly.
// Pull failures that mean "this reader cannot see what the query matches". Anything else means the check itself failed.
const NOT_VISIBLE = new Set(['JQL_INVALID', 'JIRA_FORBIDDEN', 'METRIC_SERIES_INVALID', 'METRIC_SOURCE_INVALID']);

const keyOf = sourceIdentity;
const asOfOf = (s) => (typeof s.asOf === 'string' && s.asOf ? s.asOf : typeof s.recordedAt === 'string' ? s.recordedAt.slice(0, 10) : undefined);

/** `pullMetric({ metricSource, asOf })` runs as the reader and returns { ok, hash } or a failure with error.code. */
export function createMetricSourceCheck(pullMetric) {
  return async function metricSources(sources) {
    const distinct = new Map();
    for (const s of sources ?? []) if (s && typeof s === 'object') distinct.set(keyOf(s), s);
    if (distinct.size === 0) return { ok: true, allowed: true };
    if (distinct.size > MAX_SOURCES) return { ok: false };
    // Re-pulled five at a time, so a long history stays within one request's time.
    const one = async (s) => {
      if (typeof s.datasetHash !== 'string') return 'hidden';
      const asOf = asOfOf(s);
      if (!asOf) return 'hidden';
      let r;
      try {
        r = await pullMetric({ metricSource: { type: s.type, jql: s.jql, dateField: s.dateField, bucket: s.bucket, from: s.from, to: s.to }, asOf });
      } catch {
        return 'error';
      }
      if (!r?.ok) return NOT_VISIBLE.has(r?.error?.code) ? 'hidden' : 'error';
      if (r.hash !== s.datasetHash) return 'hidden';
      // Sources saved with an issue fingerprint must match it too: the same counts from different issues are not the
      // same evidence. Sources saved before the fingerprint existed can only be checked by their counts.
      if (typeof s.issueSetHash === 'string' && r.issueSetHash !== s.issueSetHash) return 'hidden';
      return 'same';
    };
    const list = [...distinct.values()];
    for (let i = 0; i < list.length; i += 5) {
      const got = await Promise.all(list.slice(i, i + 5).map(one));
      if (got.includes('error')) return { ok: false };
      if (got.includes('hidden')) return { ok: true, allowed: false };
    }
    return { ok: true, allowed: true };
  };
}
