import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getIssueGoals, GOALS_QUERY } from '../forge-app/src/graph/goals.js';
import { createHandlers } from '../forge-app/src/resolvers/handlers.js';
import { fakeJira, jiraIssue, respond } from './jira-fixtures.js';

const CLOUD = '3fba37e9-abbb-4141-b02b-c0c986f2fa6b';
const issue = (key, id, parentKey) => {
  const b = jiraIssue(key);
  b.id = String(id);
  if (parentKey) b.fields.parent = { key: parentKey, id: '1' };
  return b;
};
const goal = (over = {}) => ({ id: 'ari:cloud:townsquare::goal/1', key: 'GOAL-1', name: 'Raise 90-day retention to 80%', url: 'https://home.atlassian.com/goal/1', dueDateEndedAt: '2026-06-30', archived: false, ...over });
const graphReply = (goals) => ({ status: 200, json: async () => ({ data: { jiraWorkItemGoals: { edges: goals.map((node) => ({ node })) } } }) });
const graph = (byAri) => {
  const calls = [];
  const fn = async (query, variables) => {
    calls.push({ query, variables });
    const r = byAri[variables.id];
    if (r instanceof Error) throw r;
    return r ?? graphReply([]);
  };
  fn.calls = calls;
  return fn;
};
const ari = (id) => `ari:cloud:jira:${CLOUD}:issue/${id}`;

describe('Atlassian goals for an issue (Teamwork Graph)', () => {
  it('reads the epic\'s goals by its work item ARI, as the user', async () => {
    const g = graph({ [ari(10050)]: graphReply([goal()]) });
    const r = await getIssueGoals({ fetchIssueRaw: fakeJira({ 'RET-10': respond(200, issue('RET-10', 10050)) }), requestGraph: g, cloudId: CLOUD }, 'ret-10');
    assert.equal(r.ok, true);
    assert.equal(g.calls[0].variables.id, ari(10050));
    assert.equal(g.calls[0].query, GOALS_QUERY);
    assert.deepEqual(r.goals, [{ id: goal().id, key: 'GOAL-1', name: 'Raise 90-day retention to 80%', url: goal().url, dueDate: '2026-06-30', archived: false }]);
    assert.equal(r.via, null);
  });

  it('falls back to the parent epic for a story, and says so', async () => {
    const g = graph({ [ari(10051)]: graphReply([]), [ari(10050)]: graphReply([goal()]) });
    const jira = fakeJira({ 'RET-11': respond(200, issue('RET-11', 10051, 'RET-10')), 'RET-10': respond(200, issue('RET-10', 10050)) });
    const r = await getIssueGoals({ fetchIssueRaw: jira, requestGraph: g, cloudId: CLOUD }, 'RET-11');
    assert.equal(r.via, 'RET-10');
    assert.equal(r.goals[0].name, 'Raise 90-day retention to 80%');
  });

  it('an issue with no goal and no parent gets an empty list, not an error', async () => {
    const r = await getIssueGoals({ fetchIssueRaw: fakeJira({ 'RET-12': respond(200, issue('RET-12', 10052)) }), requestGraph: graph({}), cloudId: CLOUD }, 'RET-12');
    assert.equal(r.ok, true);
    assert.deepEqual(r.goals, []);
  });

  it('a Teamwork Graph error is reported with its message, never as "no goals"', async () => {
    const errs = { status: 200, json: async () => ({ errors: [{ message: 'Missing scope read:graph:goal:atlassian' }] }) };
    const r = await getIssueGoals({ fetchIssueRaw: fakeJira({ 'RET-10': respond(200, issue('RET-10', 10050)) }), requestGraph: graph({ [ari(10050)]: errs }), cloudId: CLOUD }, 'RET-10');
    assert.equal(r.error.code, 'GRAPH_ERROR');
    assert.match(r.error.message, /Missing scope/);
  });

  it('maps every other failure to an explicit error', async () => {
    const jira = fakeJira({ 'RET-10': respond(200, issue('RET-10', 10050)) });
    const base = { fetchIssueRaw: jira, cloudId: CLOUD };
    assert.equal((await getIssueGoals({ ...base, requestGraph: graph({ [ari(10050)]: new Error('net') }) }, 'RET-10')).error.code, 'GRAPH_UNAVAILABLE');
    assert.equal((await getIssueGoals({ ...base, requestGraph: graph({ [ari(10050)]: { status: 200, json: async () => ({ data: {} }) } }) }, 'RET-10')).error.code, 'GRAPH_ERROR');
    assert.equal((await getIssueGoals({ ...base, requestGraph: graph({ [ari(10050)]: { status: 502, json: async () => { throw new Error('html'); } } }) }, 'RET-10')).error.code, 'GRAPH_ERROR');
    assert.equal((await getIssueGoals({ ...base, requestGraph: undefined }, 'RET-10')).error.code, 'GRAPH_UNAVAILABLE');
    assert.equal((await getIssueGoals({ ...base, requestGraph: graph({}), cloudId: undefined }, 'RET-10')).error.code, 'GRAPH_UNAVAILABLE');
    assert.equal((await getIssueGoals({ ...base, requestGraph: graph({}) }, 'RET-99')).error.code, 'ISSUE_NOT_FOUND');
    assert.equal((await getIssueGoals({ ...base, requestGraph: graph({}) }, 'bad key')).error.code, 'INVALID_ISSUE_KEY');
  });

  it('retries once when Teamwork Graph says permission checks are temporarily unavailable', async () => {
    let n = 0;
    const flaky = async () => (++n === 1
      ? { status: 200, json: async () => ({ errors: [{ message: 'Permission checks are temporarily unavailable. Please retry after a short delay.' }] }) }
      : graphReply([goal()]));
    const r = await getIssueGoals({ fetchIssueRaw: fakeJira({ 'RET-10': respond(200, issue('RET-10', 10050)) }), requestGraph: flaky, cloudId: CLOUD, retryDelayMs: 1 }, 'RET-10');
    assert.equal(n, 2);
    assert.equal(r.ok, true);
    assert.equal(r.goals.length, 1);
  });

  it('gives up after two retries and marks the error as temporary; other errors are not retried', async () => {
    let n = 0;
    const down = async () => { n += 1; return { status: 200, json: async () => ({ errors: [{ message: 'Permission checks are temporarily unavailable. Please retry after a short delay.' }] }) }; };
    const base = { fetchIssueRaw: fakeJira({ 'RET-10': respond(200, issue('RET-10', 10050)) }), cloudId: CLOUD, retryDelayMs: 1 };
    const r = await getIssueGoals({ ...base, requestGraph: down }, 'RET-10');
    assert.equal(n, 3, 'first try plus two retries');
    assert.equal(r.error.transient, true);
    let m = 0;
    const hard = async () => { m += 1; return { status: 200, json: async () => ({ errors: [{ message: 'Missing scope' }] }) }; };
    const h = await getIssueGoals({ ...base, requestGraph: hard }, 'RET-10');
    assert.equal(m, 1);
    assert.equal(h.error.transient, undefined);
  });

  it('skips malformed nodes and marks archived goals', async () => {
    const g = graph({ [ari(10050)]: graphReply([goal({ archived: true }), null, { id: 'x' }]) });
    const r = await getIssueGoals({ fetchIssueRaw: fakeJira({ 'RET-10': respond(200, issue('RET-10', 10050)) }), requestGraph: g, cloudId: CLOUD }, 'RET-10');
    assert.equal(r.goals.length, 1);
    assert.equal(r.goals[0].archived, true);
  });

  it('the resolver passes the site id from the Forge context', async () => {
    const g = graph({ [ari(10050)]: graphReply([goal()]) });
    const h = createHandlers({ fetchIssueRaw: fakeJira({ 'RET-10': respond(200, issue('RET-10', 10050)) }), requestGraph: g });
    assert.equal((await h.getIssueGoals({ issueKey: 'RET-10' }, { cloudId: CLOUD })).goals.length, 1);
    assert.equal((await h.getIssueGoals({ issueKey: 'RET-10' })).error.code, 'GRAPH_UNAVAILABLE');
  });

  it('the query asks only for goal fields, and the goal is never written into a receipt', async () => {
    assert.match(GOALS_QUERY, /jiraWorkItemGoals\(id: \$id\)/);
    // Teamwork Graph rejects operation names not shaped [company]_[operation] (company >= 3, operation >= 4, max 100).
    const name = /^query ([A-Za-z0-9_]+)\(/.exec(GOALS_QUERY)[1];
    assert.match(name, /^[A-Za-z0-9]{3,}_[A-Za-z0-9]{4,}$/);
    assert.ok(name.length <= 100);
    assert.match(GOALS_QUERY, /\.\.\. on AtlassianGoal \{ id key name url dueDateEndedAt archived \}/);
    const fs = await import('node:fs');
    for (const f of ['../src/engine/receipt.js', '../src/engine/amendments.js', '../forge-app/src/storage/receipt-store.js']) {
      assert.doesNotMatch(fs.readFileSync(new URL(f, import.meta.url), 'utf8'), /getIssueGoals|jiraWorkItemGoals/);
    }
  });

  it('findIssues reports the epic it loaded, so the UI can show its goal', async () => {
    const h = createHandlers({ fetchIssueRaw: fakeJira({}), searchIssuesRaw: async () => respond(200, { issues: [jiraIssue('RET-11')], isLast: true }) });
    assert.equal((await h.findIssues({ epicKey: 'ret-10' })).epicKey, 'RET-10');
    assert.equal((await h.findIssues({ jql: 'project = RET' })).epicKey, null);
  });
});

describe('goal line when Teamwork Graph is temporarily down', () => {
  const DOWN = { status: 200, json: async () => ({ errors: [{ message: 'Permission checks are temporarily unavailable. Please retry after a short delay.' }] }) };
  function setup() {
    const store = new Map();
    const goalCache = { get: async (k) => store.get(k), set: async (k, v) => { store.set(k, v); } };
    let up = true;
    let t = Date.UTC(2026, 11, 16, 12);
    const h = createHandlers({
      fetchIssueRaw: fakeJira({ 'RET-10': respond(200, issue('RET-10', 10050)) }),
      requestGraph: async () => (up ? graphReply([goal()]) : DOWN),
      goalCache,
      goalRetryDelayMs: 1,
      now: () => new Date(t),
    });
    return { h, store, setUp: (v) => { up = v; }, advance: (ms) => { t += ms; } };
  }
  const ctx = (accountId) => ({ cloudId: CLOUD, accountId });

  it('shows the goal this user was last shown, labelled with when it was confirmed', async () => {
    const s = setup();
    assert.equal((await s.h.getIssueGoals({ issueKey: 'RET-10' }, ctx('u1'))).cached, undefined);
    s.setUp(false);
    s.advance(3600e3);
    const r = await s.h.getIssueGoals({ issueKey: 'RET-10' }, ctx('u1'));
    assert.equal(r.ok, true);
    assert.equal(r.cached, true);
    assert.equal(r.confirmedAt, '2026-12-16T12:00:00.000Z');
    assert.equal(r.goals[0].key, 'GOAL-1');
    assert.equal(r.liveError.transient, true);
  });

  it('never shows one person\'s goals to another, because results are permission filtered per user', async () => {
    const s = setup();
    await s.h.getIssueGoals({ issueKey: 'RET-10' }, ctx('u1'));
    s.setUp(false);
    const r = await s.h.getIssueGoals({ issueKey: 'RET-10' }, ctx('u2'));
    assert.equal(r.ok, false);
    assert.equal(r.error.transient, true);
  });

  it('stops using a confirmation older than seven days', async () => {
    const s = setup();
    await s.h.getIssueGoals({ issueKey: 'RET-10' }, ctx('u1'));
    s.setUp(false);
    s.advance(8 * 24 * 3600e3);
    assert.equal((await s.h.getIssueGoals({ issueKey: 'RET-10' }, ctx('u1'))).ok, false);
  });

  it('does not hide a real error behind the cache, and works without a user id', async () => {
    const s = setup();
    await s.h.getIssueGoals({ issueKey: 'RET-10' }, ctx('u1'));
    const hard = createHandlers({ fetchIssueRaw: fakeJira({ 'RET-10': respond(200, issue('RET-10', 10050)) }), requestGraph: async () => ({ status: 200, json: async () => ({ errors: [{ message: 'Missing scope' }] }) }), goalCache: { get: async () => ({ goals: [goal()], confirmedAt: new Date().toISOString() }), set: async () => {} } });
    assert.equal((await hard.getIssueGoals({ issueKey: 'RET-10' }, ctx('u1'))).ok, false);
    assert.equal((await s.h.getIssueGoals({ issueKey: 'RET-10' }, { cloudId: CLOUD })).ok, true);
  });
});
