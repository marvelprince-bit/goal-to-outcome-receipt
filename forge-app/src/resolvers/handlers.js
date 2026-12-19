import { createHash } from 'node:crypto';
import { getIssueGoals } from '../graph/goals.js';
import {
  ContractError,
  buildProofPackage,
  buildReceiptCore,
  computeDelivery,
  CURRENT_RULE,
  CURRENT_RULE_LEVEL,
  MAX_METRIC_ISSUES,
  buildCountSeries,
  computeOutcome,
  parseISODate,
  parseSeriesCsv,
  rowsToCsvText,
  toISODate,
  validateMetricSource,
} from '../../../src/engine/index.js';
import { parseIssueKey, toDeliveryEvidence } from '../jira/adapter.js';
import { readCompletionDate, readIssue } from '../jira/client.js';

export const MAX_ISSUES = 50;
const CHUNK = 5;


/**
 * Builds the outcome series from Jira itself. Runs as the person who asked, so it counts only issues they can see;
 * the source note says so. Pages through every match and refuses (never truncates) above MAX_METRIC_ISSUES.
 */
const FUTURE_SLACK_MS = 5 * 60 * 1000;
/** A receipt reports what has been observed, so nothing it states can lie in the future. Returns a problem list. */
function futureProblems({ nowMs, asOf, approvals = [], dataRecordedAt = null }) {
  const problems = [];
  const asOfMs = parseISODate(asOf);
  // One day of slack: someone ahead of UTC may already be on tomorrow's date.
  if (asOfMs !== null && asOfMs > nowMs + 86400000) problems.push(`asOf ${asOf} is in the future. A receipt can only be evaluated as of today or earlier.`);
  approvals.forEach((a, i) => {
    const ms = typeof a === 'string' ? Date.parse(a) : NaN;
    if (!Number.isNaN(ms) && ms > nowMs + FUTURE_SLACK_MS) problems.push(`Version ${i + 1} approvedAt ${a} is in the future.`);
  });
  if (typeof dataRecordedAt === 'string') {
    const ms = Date.parse(dataRecordedAt);
    if (!Number.isNaN(ms) && ms > nowMs + FUTURE_SLACK_MS) problems.push(`dataRecordedAt ${dataRecordedAt} is in the future.`);
  }
  return problems;
}

async function pullMetricSeries({ searchPageRaw, metricSource, asOf }) {
  if (typeof searchPageRaw !== 'function') return fail('BACKEND_UNAVAILABLE', 'Pulling a metric from Jira is not available.');
  const v = validateMetricSource(metricSource);
  if (!v.ok) return fail('METRIC_SOURCE_INVALID', 'The metric source is not valid.', { problems: v.errors });
  const s = v.source;
  // Jira reads a bare date as midnight at the START of that day, so the last day is included with an exclusive bound
  // on the day after. Writing <= "to" would silently drop every issue made on the last day.
  const dayAfterTo = toISODate(parseISODate(s.to) + 86400000);
  const jql = `(${s.jql}) AND ${s.dateField} >= "${s.from}" AND ${s.dateField} < "${dayAfterTo}" ORDER BY ${s.dateField} ASC`;
  const field = s.dateField === 'created' ? 'created' : 'resolutiondate';
  const dates = [];
  const ids = [];
  let token = null;
  for (let page = 0; page < 60; page += 1) {
    let res;
    try {
      res = await searchPageRaw(jql, token, field);
    } catch (e) {
      return fail('JIRA_UNREACHABLE', 'Jira could not be reached.', { detail: e instanceof Error ? e.message : String(e) });
    }
    let body = null;
    try {
      body = JSON.parse(await res.text());
    } catch {
      body = null;
    }
    if (res.status === 400) return fail('JQL_INVALID', Array.isArray(body?.errorMessages) && body.errorMessages.length ? body.errorMessages.join(' ') : 'Jira rejected the query.');
    if (res.status === 401 || res.status === 403) return fail('JIRA_FORBIDDEN', 'You do not have permission to search Jira.');
    if (res.status !== 200 || !Array.isArray(body?.issues)) return fail('JIRA_ERROR', `Jira answered with status ${res.status}.`);
    for (const i of body.issues) {
      dates.push(i?.fields?.[field] ?? null);
      ids.push(i?.id === undefined || i?.id === null ? null : String(i.id));
    }
    if (dates.length > MAX_METRIC_ISSUES) return fail('METRIC_TOO_LARGE', `More than ${MAX_METRIC_ISSUES} issues match. Narrow the query or the date range.`);
    if (body.isLast === true || !body.nextPageToken) {
      token = null;
      break;
    }
    token = body.nextPageToken;
  }
  if (token) return fail('METRIC_TOO_LARGE', 'The query has too many pages to read. Narrow the query or the date range.');
  const built = buildCountSeries({ dates, source: s, asOf });
  if (!built.ok) return fail('METRIC_SERIES_INVALID', built.errors[0], { problems: built.errors });
  const csvText = rowsToCsvText(built.rows);
  // Which issues were counted, not only how many: a fingerprint of the sorted issue ids. Two people whose queries match
  // different issues can get identical counts; the counts alone would let one of them read a receipt built from issues
  // they cannot see. Only the fingerprint is kept, never the ids.
  const issueSetHash = ids.every((x) => typeof x === 'string' && x !== '')
    ? createHash('sha256').update(JSON.stringify([...ids].sort())).digest('hex')
    : null;
  return {
    ok: true,
    csvText,
    dataSource: {
      type: s.type,
      jql: s.jql,
      dateField: s.dateField,
      bucket: s.bucket,
      from: s.from,
      to: s.to,
      asOf,
      issuesMatched: built.issuesMatched,
      issuesCounted: built.issuesCounted,
      periods: built.rows.length,
      lastPeriod: built.rows[built.rows.length - 1].date,
      issueSetHash,
      note: 'Counted by Jira as the person who ran it, so issues they cannot see are not in the count. The last incomplete period is left out.',
    },
  };
}

/** Integration gates that are deliberately not built yet. Reported as such, never mocked. */
export const INTEGRATION_GATES = Object.freeze([
  { id: 'jira-rest', label: 'Jira issue evidence (REST)', status: 'implemented', note: 'Verified only when a real call succeeds in your site. See the Jira evidence tab.' },
  { id: 'teamwork-graph', label: 'Atlassian goal of an epic (Teamwork Graph, Preview)', status: 'implemented', note: 'Shows the goal an epic contributes to, read as you. Calls Teamwork Graph live, as you. Seen returning a real goal on this site, but the Preview service is intermittent; when it is down, the last goal you were shown is used and labelled with when it was confirmed. Starting from a goal is not built.' },
  { id: 'rovo', label: 'Rovo agent (Outcome Receipt Agent)', status: 'implemented', note: 'Read only. Reports verdicts from verified receipts and never decides one itself. Open it from Ask Rovo.' },
  { id: 'confluence-publish', label: 'Publish receipt to Confluence', status: 'not_implemented', note: 'Gate not passed. No Confluence scope is requested.' },
]);

const fail = (code, message, extra = {}) => ({ ok: false, error: { code, message, ...extra } });
// Short on purpose: a goal the person could see last week may no longer be visible to them.
const GOAL_CACHE_MAX_AGE_MS = 24 * 3600 * 1000;
const GOAL_CACHE_KEY_PART = /^[A-Za-z0-9:._-]{1,128}$/;

function validateKeys(keys) {
  if (!Array.isArray(keys) || keys.length === 0) {
    return fail('NO_ISSUES_PROVIDED', 'No Jira issues were provided. An empty list is not treated as zero work; add the linked issue keys.');
  }
  const seen = new Set();
  const clean = [];
  const bad = [];
  for (const k of keys) {
    const p = parseIssueKey(k);
    if (!p.ok) bad.push(p.error);
    else if (!seen.has(p.key)) {
      seen.add(p.key);
      clean.push(p.key);
    }
  }
  if (bad.length) return fail('INVALID_ISSUE_KEY', `${bad.length} issue keys are invalid.`, { problems: bad });
  if (clean.length > MAX_ISSUES) return fail('TOO_MANY_ISSUES', `At most ${MAX_ISSUES} issues per receipt in this version.`);
  return { ok: true, keys: clean };
}

async function readAll(fetchIssueRaw, keys, history = null) {
  const results = [];
  for (let i = 0; i < keys.length; i += CHUNK) {
    const chunk = keys.slice(i, i + CHUNK);
    results.push(...(await Promise.all(chunk.map((k) => readIssue(fetchIssueRaw, k)))));
  }
  if (history) {
    // From rule 4: a done issue with no resolution date gets the date Jira's status history shows it last moved into
    // its current status. If the history cannot be read in full, the issue stays undated (and is disclosed as such).
    await Promise.all(results.map(async (r) => {
      if (!r.ok || r.evidence.statusCategory !== 'done' || r.evidence.resolvedAt !== undefined) return;
      const h = await readCompletionDate(history.fetchChangelogRaw, r.evidence.key, r.statusId);
      if (h.ok && h.date) {
        r.evidence.resolvedAt = h.date;
        r.evidence.resolvedAtSource = 'status-history';
        r.warnings.push({ code: 'COMPLETION_DATE_FROM_HISTORY', key: r.evidence.key, message: `${r.evidence.key} has no resolution date in Jira, so its completion date is the day it last moved into its current status, from its status history.` });
      } else {
        r.warnings.push({ code: h.ok ? 'NO_COMPLETION_DATE_IN_HISTORY' : 'HISTORY_UNAVAILABLE', key: r.evidence.key, message: `${r.evidence.key} has no resolution date and ${h.ok ? 'its status history shows no move into its current status' : 'its status history could not be read'}, so when it was completed is not established.` });
      }
    }));
  }
  return results;
}

/**
 * Builds resolver handlers around injected I/O so they can be tested without Forge.
 * @param {{fetchIssueRaw:(key:string)=>Promise<{status:number,text:()=>Promise<string>}>, now?:()=>Date}} deps
 */
export function createHandlers({ fetchIssueRaw, fetchChangelogRaw = null, searchIssuesRaw, searchPageRaw = null, requestGraph, goalCache = null, goalRetryDelayMs, now = () => new Date() }) {
  return {
    /** Real Jira read of one issue for display. */
    async getIssue({ key } = {}) {
      const r = await readIssue(fetchIssueRaw, key);
      return r.ok ? { ok: true, issue: r.display, warnings: r.warnings } : r;
    },

    /** Reads every key, shows each one, and computes delivery only when ALL issues were read cleanly. */
    async getDeliveryEvidence({ keys, contractDate, asOf, ruleLevel } = {}) {
      const k = validateKeys(keys);
      if (!k.ok) return k;
      const level = [0, 1, 1.5, 2, 3, 4].includes(ruleLevel) ? ruleLevel : CURRENT_RULE_LEVEL;
      const results = await readAll(fetchIssueRaw, k.keys, level >= 4 && fetchChangelogRaw ? { fetchChangelogRaw } : null);
      const issues = results.map((r) => (r.ok ? { ok: true, issue: r.display } : { ok: false, error: r.error }));
      const evidence = toDeliveryEvidence(results);
      if (!evidence.ok) return { ...evidence, issues };
      if (parseISODate(contractDate) === null || parseISODate(asOf ?? now().toISOString().slice(0, 10)) === null) {
        return { ...fail('INVALID_DATE', 'contractDate and asOf must be valid dates (YYYY-MM-DD).'), issues };
      }
      const delivery = computeDelivery({
        issues: evidence.issues,
        contractDate,
        asOf: asOf ?? now().toISOString().slice(0, 10),
        // The monitor asks for a receipt's own rule, so its live fingerprint is comparable with the stored one.
        ruleLevel: level,
        readOn: now().toISOString().slice(0, 10),
      });
      return { ok: true, issues, delivery, warnings: evidence.warnings };
    },

    /** Parses and hashes a CSV without scoring it. */
    async validateCsv({ csvText } = {}) {
      const parsed = parseSeriesCsv(csvText);
      if (parsed.errors.length) return fail('CSV_INVALID', `The CSV has ${parsed.errors.length} problem(s).`, { problems: parsed.errors });
      return { ok: true, rowCount: parsed.rowCount, hash: parsed.hash, first: parsed.rows[0], last: parsed.rows[parsed.rows.length - 1] };
    },

    /** Builds the outcome series from Jira and shows it, without scoring anything. */
    async pullMetric({ metricSource, asOf } = {}) {
      const asOfDate = asOf ?? now().toISOString().slice(0, 10);
      const m = await pullMetricSeries({ searchPageRaw, metricSource, asOf: asOfDate });
      if (!m.ok) return m;
      const parsed = parseSeriesCsv(m.csvText);
      if (parsed.errors.length) return fail('CSV_INVALID', parsed.errors[0], { problems: parsed.errors });
      return { ok: true, dataSource: m.dataSource, rows: parsed.rows, hash: parsed.hash, issueSetHash: m.dataSource.issueSetHash ?? null, rowCount: parsed.rowCount };
    },

    /** Full receipt preview. Not stored, not versioned, not published. */
    async previewReceipt({ contract, contractDate, subject, keys, csvText, metricSource, asOf } = {}) {
      const asOfDate = asOf ?? now().toISOString().slice(0, 10);
      if (!subject || typeof subject.id !== 'string' || subject.id.trim() === '' || typeof subject.name !== 'string' || subject.name.trim() === '') {
        return fail('SUBJECT_MISSING', 'Give the contract an id and a name.');
      }
      const k = validateKeys(keys);
      if (!k.ok) return k;
      const future = futureProblems({ nowMs: now().getTime(), asOf: asOfDate });
      if (future.length) return fail('DATE_IN_FUTURE', future[0], { problems: future });

      let dataSource = null;
      let seriesText = csvText;
      if (metricSource) {
        const m = await pullMetricSeries({ searchPageRaw, metricSource, asOf: asOfDate });
        if (!m.ok) return m;
        seriesText = m.csvText;
        dataSource = m.dataSource;
      }
      const csv = parseSeriesCsv(seriesText);
      if (csv.errors.length) return fail('CSV_INVALID', `The CSV has ${csv.errors.length} problem(s).`, { problems: csv.errors });

      const results = await readAll(fetchIssueRaw, k.keys, CURRENT_RULE_LEVEL >= 4 && fetchChangelogRaw ? { fetchChangelogRaw } : null);
      const evidence = toDeliveryEvidence(results);
      if (!evidence.ok) return evidence;

      try {
        const delivery = computeDelivery({ issues: evidence.issues, contractDate, asOf: asOfDate, ruleLevel: CURRENT_RULE_LEVEL, readOn: now().toISOString().slice(0, 10) });
        const outcome = computeOutcome({ contract, series: csv.rows, asOf: asOfDate, ruleLevel: CURRENT_RULE_LEVEL });
        const receipt = buildReceiptCore({
          subject: { type: 'contract', id: subject.id.trim(), name: subject.name.trim() },
          contract,
          delivery,
          outcome,
          dataset: { hash: csv.hash, rowCount: csv.rowCount },
          ruleLevel: CURRENT_RULE_LEVEL,
        });
        return { ok: true, preview: true, persisted: false, receipt, dataSource, warnings: evidence.warnings };
      } catch (e) {
        if (e instanceof ContractError) return fail('CONTRACT_INVALID', e.message, { problems: e.errors });
        throw e;
      }
    },

    /**
     * Receipt preview with contract versions (amendments) and a replayable proof package.
     * versions: [{ approvedAt, contract }] in the order they were approved. Version numbers are assigned here.
     * Approval and recording times are inputs. They are reported as supplied and are not proven true.
     */
    async previewAmendedReceipt({ subject, versions, contractDate, keys, csvText, metricSource, asOf, dataRecordedAt, previousProofDigest } = {}) {
      const asOfDate = asOf ?? now().toISOString().slice(0, 10);
      if (!subject || typeof subject.id !== 'string' || subject.id.trim() === '' || typeof subject.name !== 'string' || subject.name.trim() === '') {
        return fail('SUBJECT_MISSING', 'Give the contract an id and a name.');
      }
      if (!Array.isArray(versions) || versions.length === 0) {
        return fail('CONTRACT_INVALID', 'The contract needs at least one version.', { problems: ['At least one contract version is required.'] });
      }
      const k = validateKeys(keys);
      if (!k.ok) return k;
      const future = futureProblems({ nowMs: now().getTime(), asOf: asOfDate, approvals: versions.map((v) => v?.approvedAt), dataRecordedAt });
      if (future.length) return fail('DATE_IN_FUTURE', future[0], { problems: future });

      let dataSource = null;
      let seriesText = csvText;
      if (metricSource) {
        const m = await pullMetricSeries({ searchPageRaw, metricSource, asOf: asOfDate });
        if (!m.ok) return m;
        seriesText = m.csvText;
        dataSource = m.dataSource;
      }
      const csv = parseSeriesCsv(seriesText);
      if (csv.errors.length) return fail('CSV_INVALID', `The CSV has ${csv.errors.length} problem(s).`, { problems: csv.errors });

      const results = await readAll(fetchIssueRaw, k.keys, CURRENT_RULE_LEVEL >= 4 && fetchChangelogRaw ? { fetchChangelogRaw } : null);
      const evidence = toDeliveryEvidence(results);
      if (!evidence.ok) return evidence;

      try {
        const proof = buildProofPackage({
          subject: { type: 'contract', id: subject.id.trim(), name: subject.name.trim() },
          versions: versions.map((v, i) => ({ version: i + 1, approvedAt: v?.approvedAt, contract: v?.contract })),
          rows: csv.rows,
          issues: evidence.issues,
          contractDate,
          asOf: asOfDate,
          dataRecordedAt: dataRecordedAt || null,
          previousProofDigest: previousProofDigest || null,
          deliveryRule: CURRENT_RULE,
          readOn: now().toISOString().slice(0, 10),
        });
        const bo = proof.receipt?.outcome?.baseline;
        const minP = Number.isInteger(proof.receipt?.contract?.minPoints) ? proof.receipt.contract.minPoints : 3;
        const baseWarn = bo?.source === 'contract' && Number.isFinite(bo.periodsCovered) && bo.periodsCovered < minP
          ? [`The baseline is taken from the contract. The data has values in ${bo.periodsCovered} baseline period${bo.periodsCovered === 1 ? '' : 's'}, fewer than ${minP}, so it does not confirm that starting level.`]
          : [];
        return { ok: true, preview: true, persisted: false, receipt: proof.receipt, proof, dataSource, warnings: [...(evidence.warnings ?? []), ...baseWarn] };
      } catch (e) {
        if (e instanceof ContractError) return fail('CONTRACT_INVALID', e.message, { problems: e.errors });
        throw e;
      }
    },

    /**
     * Finds linked work so nobody has to type issue keys: the children of an epic, or any JQL. Runs as the user, so it
     * returns only issues they can see. More than MAX_ISSUES matches is reported, never silently cut.
     */
    async findIssues({ epicKey, jql } = {}) {
      let query;
      if (typeof epicKey === 'string' && epicKey.trim()) {
        const p = parseIssueKey(epicKey);
        if (!p.ok) return fail('INVALID_ISSUE_KEY', p.error);
        query = `parent = ${p.key} ORDER BY key ASC`;
      } else if (typeof jql === 'string' && jql.trim()) {
        if (jql.length > 2000) return fail('JQL_INVALID', 'The JQL is longer than 2000 characters.');
        query = jql.trim();
      } else {
        return fail('NO_QUERY', 'Give an epic key or a JQL query.');
      }
      if (typeof searchIssuesRaw !== 'function') return fail('BACKEND_UNAVAILABLE', 'Issue search is not available.');
      let res;
      try {
        res = await searchIssuesRaw(query, MAX_ISSUES + 1);
      } catch (e) {
        return fail('JIRA_UNREACHABLE', 'Jira could not be reached.', { detail: e instanceof Error ? e.message : String(e) });
      }
      let body = null;
      try {
        body = JSON.parse(await res.text());
      } catch {
        body = null;
      }
      if (res.status === 400) {
        const msg = Array.isArray(body?.errorMessages) && body.errorMessages.length ? body.errorMessages.join(' ') : 'Jira rejected the query.';
        return fail('JQL_INVALID', msg);
      }
      if (res.status === 401 || res.status === 403) return fail('JIRA_FORBIDDEN', 'You do not have permission to search Jira.');
      if (res.status !== 200 || !Array.isArray(body?.issues)) return fail('JIRA_ERROR', `Jira answered with status ${res.status}.`);
      const all = body.issues.filter((i) => typeof i?.key === 'string');
      const truncated = all.length > MAX_ISSUES || body.isLast === false;
      const issues = all.slice(0, MAX_ISSUES).map((i) => ({
        key: i.key,
        summary: i.fields?.summary ?? '',
        status: i.fields?.status?.name ?? '',
        statusCategory: i.fields?.status?.statusCategory?.key ?? '',
      }));
      return {
        ok: true,
        query,
        epicKey: typeof epicKey === 'string' && epicKey.trim() ? parseIssueKey(epicKey).key : null,
        keys: issues.map((i) => i.key),
        issues,
        truncated,
        warnings: [
          ...(truncated ? [`More than ${MAX_ISSUES} issues match. Only the first ${MAX_ISSUES} are shown; narrow the query, because a receipt holds at most ${MAX_ISSUES}.`] : []),
          ...(issues.length === 0 ? ['No issues match, or none that you can see.'] : []),
        ],
      };
    },

    /** Atlassian goals the issue (or its parent epic) contributes to, live from Teamwork Graph, as the user. */
    async getIssueGoals({ issueKey } = {}, context = {}) {
      const started = Date.now();
      const r = await getIssueGoals({ fetchIssueRaw, requestGraph, cloudId: context?.cloudId, retryDelayMs: goalRetryDelayMs }, issueKey);
      if (!r.ok) {
        // Visible in `forge logs`. Codes and Atlassian's own message only: no user data, no tokens.
        console.warn(`[goals] ${String(issueKey ?? '')} ${r.error?.code}: ${r.error?.message} (transient=${r.error?.transient === true}, ${Date.now() - started} ms)`);
      }
      // Teamwork Graph's permission service is intermittently unavailable (Preview). When it is, show the goal this
      // same person was last shown for this issue, labelled with when it was confirmed. Cached per user, because goal
      // results are permission filtered per user; never shared between people.
      const who = typeof context?.accountId === 'string' ? context.accountId : '';
      const key = r.ok ? r.issueKey : typeof issueKey === 'string' ? issueKey.trim().toUpperCase() : '';
      if (!goalCache || !who || !GOAL_CACHE_KEY_PART.test(who) || !/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/.test(key)) return r;
      const cacheKey = `goalcache:${who}:${key}`;
      if (r.ok) {
        try {
          await goalCache.set(cacheKey, { goals: r.goals, via: r.via, confirmedAt: now().toISOString() });
        } catch {
          // A cache write failure never affects the live answer.
        }
        return r;
      }
      if (!r.error?.transient) return r;
      let c;
      try {
        c = await goalCache.get(cacheKey);
      } catch {
        return r;
      }
      const age = c ? now().getTime() - Date.parse(c.confirmedAt) : Infinity;
      if (!c || !Array.isArray(c.goals) || !(age >= 0 && age <= GOAL_CACHE_MAX_AGE_MS)) return r;
      return { ok: true, issueKey: key, goals: c.goals, via: c.via ?? null, cached: true, confirmedAt: c.confirmedAt, liveError: r.error };
    },

    async getIntegrationGates() {
      return { ok: true, gates: INTEGRATION_GATES };
    },
  };
}
