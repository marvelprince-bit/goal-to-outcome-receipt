import { createMetricSourceCheck } from './metric-access.js';
import api, { route } from '@forge/api';
import { generateHypotheses } from './hypotheses.js';
import { createHandlers } from './resolvers/handlers.js';
import { createReceiptHandlers } from './resolvers/receipt-handlers.js';
import { createReceiptStore } from './storage/receipt-store.js';
import { createForgeKv } from './storage/forge-kv.js';
import { createDecisionStore } from './decisions.js';
import { createSealStore } from './seals.js';
import { createDecisionHandlers } from './resolvers/decision-handlers.js';
import { monitorTick } from './monitor.js';

// Runs as the signed-in user, so Jira permissions are enforced per person.
// The fields list is part of the literal route text; only the key is interpolated (and escaped by `route`).
// Status history of one issue, one page. Read only; used to date done issues that have no resolution date.
export const fetchChangelogRaw = (key, startAt) =>
  api.asUser().requestJira(route`/rest/api/3/issue/${key}/changelog?startAt=${startAt}&maxResults=100`, { headers: { Accept: 'application/json' } });

export const fetchIssueRaw = (key) =>
  api
    .asUser()
    .requestJira(route`/rest/api/3/issue/${key}?fields=summary,status,issuetype,resolution,resolutiondate,created,duedate,parent`, {
      headers: { Accept: 'application/json' },
    });

/**
 * Whether the current user can see every given issue. 200 means visible; 401, 403 and 404 mean not visible to this
 * user (Jira answers 404 for issues you may not see). Anything else means the check itself failed.
 */
export async function canViewIssues(keys) {
  const statuses = await Promise.all(
    keys.map((k) =>
      api
        .asUser()
        .requestJira(route`/rest/api/3/issue/${k}?fields=summary`, { headers: { Accept: 'application/json' } })
        .then((r) => r.status)
        .catch(() => 0),
    ),
  );
  if (statuses.some((s) => s !== 200 && ![401, 403, 404].includes(s))) return { ok: false };
  return { ok: true, allowed: statuses.every((s) => s === 200) };
}

// Enhanced JQL search, as the user. The JQL is a query parameter, escaped by `route`.
export const searchIssuesRaw = (jql, maxResults) =>
  api
    .asUser()
    .requestJira(route`/rest/api/3/search/jql?jql=${jql}&maxResults=${maxResults}&fields=summary,status`, {
      headers: { Accept: 'application/json' },
    });

// One page of an enhanced JQL search for the metric source, as the user. Reads one date field only.
export const searchPageRaw = (jql, nextPageToken, field) =>
  nextPageToken
    ? api.asUser().requestJira(route`/rest/api/3/search/jql?jql=${jql}&maxResults=100&fields=${field}&nextPageToken=${nextPageToken}`, { headers: { Accept: 'application/json' } })
    : api.asUser().requestJira(route`/rest/api/3/search/jql?jql=${jql}&maxResults=100&fields=${field}`, { headers: { Accept: 'application/json' } });

// Teamwork Graph (Preview), as the user. Results are permission-filtered by Atlassian.
export const requestGraph = (query, variables) => api.asUser().requestTeamworkGraph(query, variables);

const kv = createForgeKv();
export const store = createReceiptStore(kv);
export const base = createHandlers({ fetchIssueRaw, fetchChangelogRaw, searchIssuesRaw, searchPageRaw, requestGraph, goalCache: kv });
// Receipts whose data was counted from a Jira query are shown only to readers who can reproduce those counts.
canViewIssues.metricSources = createMetricSourceCheck((p) => base.pullMetric(p));
// Untested hypotheses from the Forge LLM, fenced and cached by hypotheses.js. Any failure falls back to nothing.
// The package is loaded on first use: it needs the Forge runtime, and a problem with it must never affect anything else.
const llm = async (prompt) => (await import('@forge/llm')).chat(prompt);
const listModels = async () => (await import('@forge/llm')).list();
export const hypothesize = (inv) => generateHypotheses({ inv, llm, kv, listModels });
export const receipts = createReceiptHandlers({
  hypothesize,
  kv,
  seals: createSealStore(kv),
  preview: (payload) => base.previewAmendedReceipt(payload),
  store,
  canViewIssues,
  // Child work items of an epic, as the user, so the epic's panel can show receipts for its children.
  findChildren: async (key) => {
    const r = await base.findIssues({ epicKey: key });
    return r.ok ? r.keys : [];
  },
});

// Creating a task needs the write:jira-work scope and runs as the person who clicked, so Jira's own permissions apply.
export const jiraWrite = {
  createIssue: (body) =>
    api.asUser().requestJira(route`/rest/api/3/issue`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  // Reconciliation after an uncertain create: ask Jira, as the same person, whether a task with this action's label exists.
  findByLabel: async (projectKey, label) => {
    const jql = `project = "${projectKey}" AND labels = "${label}"`;
    const r = await api.asUser().requestJira(route`/rest/api/3/search/jql?jql=${jql}&fields=summary&maxResults=2`, { headers: { Accept: 'application/json' } });
    if (r.status !== 200) throw new Error(`search ${r.status}`);
    const j = await r.json();
    return (j.issues ?? []).map((i) => ({ key: i.key, id: i.id }));
  },
  getIssueTypes: async (projectKey) => {
    const r = await api.asUser().requestJira(route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes`, { headers: { Accept: 'application/json' } });
    if (r.status !== 200) return [];
    const j = await r.json();
    return j.issueTypes ?? j.values ?? [];
  },
};
export const decisions = createDecisionStore(kv);
export const decisionHandlers = createDecisionHandlers({ store, decisions, kv, canViewIssues, jira: jiraWrite });
// Scheduled monitor: no user, no Jira, no model. Reads saved receipts and records investigations.
// Read only, as the app (there is no user in a scheduled run). It is only used to report that linked work changed.
const fetchIssueAsApp = (key) =>
  api.asApp().requestJira(route`/rest/api/3/issue/${key}?fields=summary,status,issuetype,resolution,resolutiondate,created,duedate,parent`, { headers: { Accept: 'application/json' } });
const fetchChangelogAsApp = (key, startAt) =>
  api.asApp().requestJira(route`/rest/api/3/issue/${key}/changelog?startAt=${startAt}&maxResults=100`, { headers: { Accept: 'application/json' } });
const baseAsApp = createHandlers({ fetchIssueRaw: fetchIssueAsApp, fetchChangelogRaw: fetchChangelogAsApp });
const readLive = (keys, ruleLevel) => baseAsApp.getDeliveryEvidence({ keys, contractDate: '2000-01-01', asOf: new Date().toISOString().slice(0, 10), ruleLevel });
export const runMonitor = () => monitorTick({ store, decisions, readLive });
