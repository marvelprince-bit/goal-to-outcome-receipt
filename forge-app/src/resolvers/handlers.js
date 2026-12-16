import { getIssueGoals } from '../graph/goals.js';
import {
  ContractError,
  buildProofPackage,
  buildReceiptCore,
  computeDelivery,
  computeOutcome,
  parseISODate,
  parseSeriesCsv,
} from '../../../src/engine/index.js';
import { parseIssueKey, toDeliveryEvidence } from '../jira/adapter.js';
import { readIssue } from '../jira/client.js';

export const MAX_ISSUES = 50;
const CHUNK = 5;

/** Integration gates that are deliberately not built yet. Reported as such, never mocked. */
export const INTEGRATION_GATES = Object.freeze([
  { id: 'jira-rest', label: 'Jira issue evidence (REST)', status: 'implemented', note: 'Verified only when a real call succeeds in your site. See the Jira evidence tab.' },
  { id: 'teamwork-graph', label: 'Atlassian goal of an epic (Teamwork Graph, Preview)', status: 'implemented', note: 'Shows the goal an epic contributes to, read as you. Calls Teamwork Graph live, as you. Seen returning a real goal on this site, but the Preview service is intermittent; when it is down, the last goal you were shown is used and labelled with when it was confirmed. Starting from a goal is not built.' },
  { id: 'rovo', label: 'Rovo agent (Outcome Receipt Agent)', status: 'implemented', note: 'Read only. Reports verdicts from verified receipts and never decides one itself. Open it from Ask Rovo.' },
  { id: 'confluence-publish', label: 'Publish receipt to Confluence', status: 'not_implemented', note: 'Gate not passed. No Confluence scope is requested.' },
]);

const fail = (code, message, extra = {}) => ({ ok: false, error: { code, message, ...extra } });
const GOAL_CACHE_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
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

async function readAll(fetchIssueRaw, keys) {
  const results = [];
  for (let i = 0; i < keys.length; i += CHUNK) {
    const chunk = keys.slice(i, i + CHUNK);
    results.push(...(await Promise.all(chunk.map((k) => readIssue(fetchIssueRaw, k)))));
  }
  return results;
}

/**
 * Builds resolver handlers around injected I/O so they can be tested without Forge.
 * @param {{fetchIssueRaw:(key:string)=>Promise<{status:number,text:()=>Promise<string>}>, now?:()=>Date}} deps
 */
export function createHandlers({ fetchIssueRaw, searchIssuesRaw, requestGraph, goalCache = null, goalRetryDelayMs, now = () => new Date() }) {
  return {
    /** Real Jira read of one issue for display. */
    async getIssue({ key } = {}) {
      const r = await readIssue(fetchIssueRaw, key);
      return r.ok ? { ok: true, issue: r.display, warnings: r.warnings } : r;
    },

    /** Reads every key, shows each one, and computes delivery only when ALL issues were read cleanly. */
    async getDeliveryEvidence({ keys, contractDate, asOf } = {}) {
      const k = validateKeys(keys);
      if (!k.ok) return k;
      const results = await readAll(fetchIssueRaw, k.keys);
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
      });
      return { ok: true, issues, delivery, warnings: evidence.warnings };
    },

    /** Parses and hashes a CSV without scoring it. */
    async validateCsv({ csvText } = {}) {
      const parsed = parseSeriesCsv(csvText);
      if (parsed.errors.length) return fail('CSV_INVALID', `The CSV has ${parsed.errors.length} problem(s).`, { problems: parsed.errors });
      return { ok: true, rowCount: parsed.rowCount, hash: parsed.hash, first: parsed.rows[0], last: parsed.rows[parsed.rows.length - 1] };
    },

    /** Full receipt preview. Not stored, not versioned, not published. */
    async previewReceipt({ contract, contractDate, subject, keys, csvText, asOf } = {}) {
      const asOfDate = asOf ?? now().toISOString().slice(0, 10);
      if (!subject || typeof subject.id !== 'string' || subject.id.trim() === '' || typeof subject.name !== 'string' || subject.name.trim() === '') {
        return fail('SUBJECT_MISSING', 'Give the contract an id and a name.');
      }
      const k = validateKeys(keys);
      if (!k.ok) return k;

      const csv = parseSeriesCsv(csvText);
      if (csv.errors.length) return fail('CSV_INVALID', `The CSV has ${csv.errors.length} problem(s).`, { problems: csv.errors });

      const results = await readAll(fetchIssueRaw, k.keys);
      const evidence = toDeliveryEvidence(results);
      if (!evidence.ok) return evidence;

      try {
        const delivery = computeDelivery({ issues: evidence.issues, contractDate, asOf: asOfDate });
        const outcome = computeOutcome({ contract, series: csv.rows, asOf: asOfDate });
        const receipt = buildReceiptCore({
          subject: { type: 'contract', id: subject.id.trim(), name: subject.name.trim() },
          contract,
          delivery,
          outcome,
          dataset: { hash: csv.hash, rowCount: csv.rowCount },
        });
        return { ok: true, preview: true, persisted: false, receipt, warnings: evidence.warnings };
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
    async previewAmendedReceipt({ subject, versions, contractDate, keys, csvText, asOf, dataRecordedAt, previousProofDigest } = {}) {
      const asOfDate = asOf ?? now().toISOString().slice(0, 10);
      if (!subject || typeof subject.id !== 'string' || subject.id.trim() === '' || typeof subject.name !== 'string' || subject.name.trim() === '') {
        return fail('SUBJECT_MISSING', 'Give the contract an id and a name.');
      }
      if (!Array.isArray(versions) || versions.length === 0) {
        return fail('CONTRACT_INVALID', 'The contract needs at least one version.', { problems: ['At least one contract version is required.'] });
      }
      const k = validateKeys(keys);
      if (!k.ok) return k;

      const csv = parseSeriesCsv(csvText);
      if (csv.errors.length) return fail('CSV_INVALID', `The CSV has ${csv.errors.length} problem(s).`, { problems: csv.errors });

      const results = await readAll(fetchIssueRaw, k.keys);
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
        });
        return { ok: true, preview: true, persisted: false, receipt: proof.receipt, proof, warnings: evidence.warnings };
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
