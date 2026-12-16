import api, { route } from '@forge/api';
import { createHandlers } from './resolvers/handlers.js';
import { createReceiptHandlers } from './resolvers/receipt-handlers.js';
import { createReceiptStore } from './storage/receipt-store.js';
import { createForgeKv } from './storage/forge-kv.js';

// Runs as the signed-in user, so Jira permissions are enforced per person.
// The fields list is part of the literal route text; only the key is interpolated (and escaped by `route`).
export const fetchIssueRaw = (key) =>
  api
    .asUser()
    .requestJira(route`/rest/api/3/issue/${key}?fields=summary,status,issuetype,resolution,created,duedate,parent`, {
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

// Teamwork Graph (Preview), as the user. Results are permission-filtered by Atlassian.
export const requestGraph = (query, variables) => api.asUser().requestTeamworkGraph(query, variables);

const kv = createForgeKv();
export const store = createReceiptStore(kv);
export const base = createHandlers({ fetchIssueRaw, searchIssuesRaw, requestGraph, goalCache: kv });
export const receipts = createReceiptHandlers({
  preview: (payload) => base.previewAmendedReceipt(payload),
  store,
  canViewIssues,
  // Child work items of an epic, as the user, so the epic's panel can show receipts for its children.
  findChildren: async (key) => {
    const r = await base.findIssues({ epicKey: key });
    return r.ok ? r.keys : [];
  },
});
