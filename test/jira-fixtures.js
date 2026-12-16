/** Builds a Jira REST v3 issue payload in the shape returned by GET /rest/api/3/issue/{key}?fields=... */
export function jiraIssue(key, { category = 'done', statusName, resolution, summary, issueType = 'Story', created = '2026-03-01T09:00:00.000+0000', duedate = null, omit = [] } = {}) {
  const names = { new: 'To Do', indeterminate: 'In Progress', done: 'Done' };
  const body = {
    expand: 'renderedFields,names,schema,operations',
    id: '10001',
    self: `https://example.atlassian.net/rest/api/3/issue/10001`,
    key,
    fields: {
      summary: summary ?? `Summary of ${key}`,
      status: {
        name: statusName ?? names[category] ?? 'Mystery',
        statusCategory: { id: 3, key: category, colorName: 'green', name: statusName ?? 'Done' },
      },
      issuetype: { name: issueType },
      resolution: resolution === undefined ? (category === 'done' ? { name: 'Done' } : null) : resolution === null ? null : { name: resolution },
      created,
      duedate,
    },
  };
  for (const path of omit) {
    const parts = path.split('.');
    let o = body;
    for (let i = 0; i < parts.length - 1; i++) o = o?.[parts[i]];
    if (o) delete o[parts[parts.length - 1]];
  }
  return body;
}

/** A Response-like object as returned by requestJira. */
export const respond = (status, body) => ({
  status,
  ok: status >= 200 && status < 300,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body ?? {})),
});

/** Fake fetchIssueRaw keyed by issue key. Missing keys answer 404. Records every call. */
export function fakeJira(map = {}) {
  const calls = [];
  const fn = async (key) => {
    calls.push(key);
    const entry = map[key];
    if (entry instanceof Error) throw entry;
    if (entry === undefined) return respond(404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'], errors: {} });
    return entry;
  };
  fn.calls = calls;
  return fn;
}
