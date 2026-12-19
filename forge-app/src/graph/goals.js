/**
 * Atlassian goals an issue contributes to, read through Teamwork Graph as the current user. Teamwork Graph requires
 * the operation name to be shaped [company]_[operation] (found on the live site, 2026-12-16). Results are
 * permission-filtered by Atlassian, so two people can see different goals for the same epic.
 *
 * The goal is shown next to the receipt, live. It is never written into a receipt, so a later change to the goal
 * cannot alter a receipt's fingerprint, and the receipt never depends on a Preview API.
 */
import { parseIssueKey } from '../jira/adapter.js';

const fail = (code, message, extra = {}) => ({ ok: false, error: { code, message, ...extra } });

export const GOALS_QUERY = `query outcomereceipt_issueGoals($id: ID!) {
  jiraWorkItemGoals(id: $id) {
    edges {
      node {
        ... on AtlassianGoal { id key name url dueDateEndedAt archived }
      }
    }
  }
}`;

const issueAri = (cloudId, issueId) => `ari:cloud:jira:${cloudId}:issue/${issueId}`;
const CLOUD_ID = /^[0-9a-f-]{36}$/i;

async function readIdAndParent(fetchIssueRaw, key) {
  let res;
  try {
    res = await fetchIssueRaw(key);
  } catch (e) {
    return fail('JIRA_UNREACHABLE', 'Jira could not be reached.', { detail: e instanceof Error ? e.message : String(e) });
  }
  if (res?.status !== 200) return fail('ISSUE_NOT_FOUND', `${key} does not exist, or you cannot see it.`);
  let body;
  try {
    body = JSON.parse(await res.text());
  } catch {
    return fail('JIRA_ERROR', 'Jira returned a response that could not be read.');
  }
  if (typeof body?.id !== 'string' && typeof body?.id !== 'number') return fail('JIRA_ERROR', 'Jira did not return the issue id.');
  return { ok: true, id: String(body.id), parentKey: typeof body?.fields?.parent?.key === 'string' ? body.fields.parent.key : null };
}

const TRANSIENT = /temporarily unavailable|retry after/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Retries, as Teamwork Graph asks, when it reports a temporary failure; at most two, so the panel stays fast. */
async function goalsFor(requestGraph, ari, { retryDelayMs = 1000 } = {}) {
  let last = await goalsOnce(requestGraph, ari);
  // Seen live: the permission service answers intermittently. Two retries with backoff (1s, then 3s).
  for (const wait of [retryDelayMs, retryDelayMs * 3]) {
    if (last.ok || !TRANSIENT.test(last.error?.message ?? '')) return last;
    await sleep(wait);
    last = await goalsOnce(requestGraph, ari);
  }
  return last.ok ? last : { ...last, error: { ...last.error, transient: TRANSIENT.test(last.error?.message ?? ''), retried: true } };
}

async function goalsOnce(requestGraph, ari) {
  let res;
  try {
    res = await requestGraph(GOALS_QUERY, { id: ari });
  } catch (e) {
    return fail('GRAPH_UNAVAILABLE', 'Teamwork Graph could not be reached.', { detail: e instanceof Error ? e.message : String(e) });
  }
  let body = res;
  if (res && typeof res.json === 'function') {
    try {
      body = await res.json();
    } catch {
      return fail('GRAPH_ERROR', 'Teamwork Graph returned a response that could not be read.', { status: res.status });
    }
  }
  if (Array.isArray(body?.errors) && body.errors.length) {
    const message = String(body.errors[0]?.message ?? 'Teamwork Graph returned an error.');
    return fail('GRAPH_ERROR', message, { status: res?.status, errors: body.errors.slice(0, 3) });
  }
  const edges = body?.data?.jiraWorkItemGoals?.edges;
  if (!Array.isArray(edges)) return fail('GRAPH_ERROR', 'Teamwork Graph returned no goal list.', { status: res?.status });
  return {
    ok: true,
    goals: edges
      .map((e) => e?.node)
      .filter((n) => n && typeof n.name === 'string')
      .map((n) => ({ id: n.id ?? null, key: n.key ?? null, name: n.name, url: typeof n.url === 'string' ? n.url : null, dueDate: n.dueDateEndedAt ?? null, archived: n.archived === true })),
  };
}

/**
 * Goals for one issue. If the issue itself is linked to none, its parent (usually the epic) is checked, and the result
 * says so. Errors are returned, never thrown, and never shown as "no goals".
 */
export async function getIssueGoals({ fetchIssueRaw, requestGraph, cloudId, retryDelayMs }, issueKeyInput) {
  const p = parseIssueKey(issueKeyInput);
  if (!p.ok) return fail('INVALID_ISSUE_KEY', p.error);
  if (typeof requestGraph !== 'function') return fail('GRAPH_UNAVAILABLE', 'Teamwork Graph is not available in this version.');
  if (typeof cloudId !== 'string' || !CLOUD_ID.test(cloudId)) return fail('GRAPH_UNAVAILABLE', 'The site id is not known, so goals cannot be looked up.');

  const issue = await readIdAndParent(fetchIssueRaw, p.key);
  if (!issue.ok) return issue;
  const own = await goalsFor(requestGraph, issueAri(cloudId, issue.id), { retryDelayMs });
  if (!own.ok) return own;
  if (own.goals.length > 0 || !issue.parentKey) return { ok: true, issueKey: p.key, goals: own.goals, via: null };

  const parent = await readIdAndParent(fetchIssueRaw, issue.parentKey);
  // The parent could not be read, so "no goal" would be a guess. Say that the parent was not checked.
  if (!parent.ok) return { ok: true, issueKey: p.key, goals: [], via: null, parentUnchecked: true, parentKey: issue.parentKey };
  const inherited = await goalsFor(requestGraph, issueAri(cloudId, parent.id), { retryDelayMs });
  if (!inherited.ok) return inherited;
  return { ok: true, issueKey: p.key, goals: inherited.goals, via: inherited.goals.length ? issue.parentKey : null };
}
