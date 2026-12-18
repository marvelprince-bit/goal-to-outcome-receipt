import { DAY_MS, parseISODate, toISODate } from './dates.js';

/**
 * A metric source tells the app to build the outcome series itself from Jira, instead of someone pasting a CSV.
 * The only measure is a count: how many issues matching a JQL query were created (or resolved) in each period.
 * Nothing here touches the network. The caller supplies the dates of the matching issues.
 */
export const METRIC_SOURCE_TYPE = 'jira_count';
export const METRIC_DATE_FIELDS = Object.freeze(['created', 'resolved']);
export const METRIC_BUCKETS = Object.freeze(['day', 'week']);
export const MAX_METRIC_ISSUES = 5000;
export const MAX_METRIC_PERIODS = 400;
const MAX_JQL = 1500;

/** @returns {{ok:true, source:object} | {ok:false, errors:string[]}} */
export function validateMetricSource(src) {
  const errors = [];
  if (src === null || typeof src !== 'object' || Array.isArray(src)) return { ok: false, errors: ['The metric source must be an object.'] };
  if (src.type !== METRIC_SOURCE_TYPE) errors.push(`type must be "${METRIC_SOURCE_TYPE}".`);
  const jql = typeof src.jql === 'string' ? src.jql.trim() : '';
  if (jql === '') errors.push('Give a JQL query.');
  else if (jql.length > MAX_JQL) errors.push(`The JQL is longer than ${MAX_JQL} characters.`);
  else if (/\border\s+by\b/i.test(jql)) errors.push('Remove ORDER BY from the JQL. The app adds its own ordering.');
  if (!METRIC_DATE_FIELDS.includes(src.dateField)) errors.push(`dateField must be one of: ${METRIC_DATE_FIELDS.join(', ')}.`);
  if (!METRIC_BUCKETS.includes(src.bucket)) errors.push(`bucket must be one of: ${METRIC_BUCKETS.join(', ')}.`);
  const from = parseISODate(src.from);
  const to = parseISODate(src.to);
  if (from === null) errors.push('from must be a valid date (YYYY-MM-DD).');
  if (to === null) errors.push('to must be a valid date (YYYY-MM-DD).');
  if (from !== null && to !== null) {
    if (to < from) errors.push('to must not be before from.');
    else if ((to - from) / DAY_MS > MAX_METRIC_PERIODS * (src.bucket === 'week' ? 7 : 1)) errors.push(`The range is longer than ${MAX_METRIC_PERIODS} ${src.bucket === 'week' ? 'weeks' : 'days'}.`);
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, source: { type: METRIC_SOURCE_TYPE, jql, dateField: src.dateField, bucket: src.bucket, from: src.from, to: src.to } };
}

/** Monday on or before the given UTC day. */
const mondayOnOrBefore = (ms) => {
  const dow = new Date(ms).getUTCDay(); // 0 = Sunday
  return ms - ((dow + 6) % 7) * DAY_MS;
};

/**
 * Turns the dates of the matching issues into one row per COMPLETE period inside the range.
 * - Weeks run Monday to Sunday. A period counts only if it lies wholly inside [from, last complete day].
 * - The last complete day is the earlier of `to` and the day before `asOf`, because the day of asOf is not over.
 * - A period with no matching issue is a real zero, but a query that matches nothing at all is refused, since that
 *   is far more likely a wrong query than a measure of zero.
 * - Issue dates are the calendar date Jira returned (the first ten characters of its timestamp).
 * @param {{dates:string[], source:object, asOf:string}} input
 */
export function buildCountSeries({ dates, source, asOf }) {
  const v = validateMetricSource(source);
  if (!v.ok) return { ok: false, errors: v.errors };
  const s = v.source;
  const asOfMs = parseISODate(asOf);
  if (asOfMs === null) return { ok: false, errors: ['asOf must be a valid date (YYYY-MM-DD).'] };
  if (!Array.isArray(dates)) return { ok: false, errors: ['dates must be a list.'] };

  const fromMs = parseISODate(s.from);
  const lastComplete = Math.min(parseISODate(s.to), asOfMs - DAY_MS);
  const size = s.bucket === 'week' ? 7 : 1;
  let first = s.bucket === 'week' ? mondayOnOrBefore(fromMs) : fromMs;
  if (first < fromMs) first += 7 * DAY_MS; // a week that began before `from` is not wholly inside the range

  const counts = new Map();
  let inRange = 0;
  let unreadable = 0;
  for (const d of dates) {
    const day = typeof d === 'string' ? parseISODate(d.slice(0, 10)) : null;
    if (day === null) {
      unreadable += 1;
      continue;
    }
    const start = s.bucket === 'week' ? mondayOnOrBefore(day) : day;
    counts.set(start, (counts.get(start) ?? 0) + 1);
    inRange += 1;
  }
  if (unreadable > 0) return { ok: false, errors: [`${unreadable} issue date(s) could not be read, so the series was not built.`] };
  if (inRange === 0) return { ok: false, errors: ['No issues match this query in this range, so there is nothing to count. Check the JQL and the dates.'] };

  const rows = [];
  for (let start = first; start + (size - 1) * DAY_MS <= lastComplete; start += size * DAY_MS) {
    rows.push({ date: toISODate(start), value: counts.get(start) ?? 0 });
  }
  if (rows.length === 0) return { ok: false, errors: ['The range holds no complete period yet. Move `to` later or use a shorter bucket.'] };

  const used = rows.reduce((n, r) => n + r.value, 0);
  return { ok: true, rows, source: s, issuesMatched: dates.length, issuesCounted: used, issuesOutsideCompletePeriods: dates.length - used };
}

export const rowsToCsvText = (rows) => ['date,value', ...rows.map((r) => `${r.date},${r.value}`)].join('\n') + '\n';
