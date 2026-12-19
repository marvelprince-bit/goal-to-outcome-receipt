/**
 * Rule 4 (v69): a done issue with no resolution date is dated from Jira's status history. The date is one Jira recorded,
 * never a guess; when the history cannot be read in full the issue stays undated and is disclosed as such.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { completionFromHistory } from '../forge-app/src/jira/adapter.js';
import { createHandlers } from '../forge-app/src/resolvers/handlers.js';
import { computeDelivery, buildProofPackage, verifyProofPackage, CURRENT_RULE } from '../src/engine/index.js';
import { jiraIssue, respond } from './jira-fixtures.js';

const h = (created, to, from = '1') => ({ created, items: [{ field: 'status', from, to }] });

test('the completion date is the last move into the current status', () => {
  const hist = [h('2026-01-05T09:00:00.000+0000', '2'), h('2026-01-20T09:00:00.000+0000', '3'), h('2026-02-02T09:00:00.000+0000', '2'), h('2026-02-09T12:30:00.000+0000', '3')];
  assert.equal(completionFromHistory(hist, '3'), '2026-02-09T12:30:00.000+0000');
  assert.equal(completionFromHistory(hist, 3), '2026-02-09T12:30:00.000+0000');
});

test('no move into the status, other fields, bad rows and a missing status id give no date', () => {
  assert.equal(completionFromHistory([], '3'), null);
  assert.equal(completionFromHistory([h('2026-01-05T09:00:00.000+0000', '2')], '3'), null);
  assert.equal(completionFromHistory([{ created: '2026-01-05T09:00:00.000+0000', items: [{ field: 'assignee', to: '3' }] }], '3'), null);
  assert.equal(completionFromHistory([{ created: 'not a date', items: [{ field: 'status', to: '3' }] }, null, { items: [] }], '3'), null);
  assert.equal(completionFromHistory([h('2026-01-05T09:00:00.000+0000', '3')], null), null);
  assert.equal(completionFromHistory('nope', '3'), null);
});

const KEYS = ['PROJ-1', 'PROJ-2'];
function jira({ dated = {} } = {}) {
  return async (key) => {
    const body = jiraIssue(key, { category: 'done', created: '2026-01-10T09:00:00.000+0000' });
    delete body.fields.resolutiondate;
    body.fields.status.id = '10002';
    if (dated[key]) body.fields.resolutiondate = dated[key];
    return respond(200, body);
  };
}
const changelog = (pages) => async (key, startAt) => {
  calls.push([key, startAt]);
  const p = pages[key]?.[startAt === 0 ? 0 : 1];
  return p === 'fail' ? respond(500, {}) : respond(200, p);
};
let calls = [];
const args = { keys: KEYS, contractDate: '2026-01-01', asOf: '2026-02-28' };

test('an undated done issue is dated from its status history, and nothing counts as undated', async () => {
  calls = [];
  const cl = changelog({ 'PROJ-1': [{ values: [h('2026-02-01T09:00:00.000+0000', '10002')], isLast: true }], 'PROJ-2': [{ values: [h('2026-02-10T09:00:00.000+0000', '10002')], isLast: true }] });
  const api = createHandlers({ fetchIssueRaw: jira(), fetchChangelogRaw: cl, now: () => new Date('2026-12-19T12:00:00Z') });
  const r = await api.getDeliveryEvidence(args);
  assert.equal(r.ok, true);
  assert.equal(r.delivery.doneDatedFromStatusHistory, 2);
  assert.equal(r.delivery.doneWithoutResolutionDate, undefined);
  assert.equal(r.delivery.status, 'completed');
  assert.ok(r.warnings.some((w) => w.code === 'COMPLETION_DATE_FROM_HISTORY'));
});

test('a date after the assessment date counts that issue as still open on that date', async () => {
  const cl = changelog({ 'PROJ-1': [{ values: [h('2026-03-15T09:00:00.000+0000', '10002')], isLast: true }], 'PROJ-2': [{ values: [h('2026-02-10T09:00:00.000+0000', '10002')], isLast: true }] });
  const api = createHandlers({ fetchIssueRaw: jira(), fetchChangelogRaw: cl, now: () => new Date('2026-12-19T12:00:00Z') });
  const r = await api.getDeliveryEvidence(args);
  assert.equal(r.delivery.done, 1);
  assert.equal(r.delivery.doneAfterAsOf, 1);
  assert.equal(r.delivery.status, 'partial');
});

test('a resolution date Jira gives is used and the history is not read for that issue', async () => {
  calls = [];
  const cl = changelog({ 'PROJ-2': [{ values: [h('2026-02-10T09:00:00.000+0000', '10002')], isLast: true }] });
  const api = createHandlers({ fetchIssueRaw: jira({ dated: { 'PROJ-1': '2026-02-04T09:00:00.000+0000' } }), fetchChangelogRaw: cl, now: () => new Date('2026-12-19T12:00:00Z') });
  const r = await api.getDeliveryEvidence(args);
  assert.deepEqual(calls.map((c) => c[0]), ['PROJ-2']);
  assert.equal(r.delivery.doneDatedFromStatusHistory, 1);
});

test('history that cannot be read leaves the issue undated and says so; nothing is guessed', async () => {
  const cl = changelog({ 'PROJ-1': [{ values: [h('2026-02-01T09:00:00.000+0000', '10002')], isLast: true }], 'PROJ-2': ['fail'] });
  const api = createHandlers({ fetchIssueRaw: jira(), fetchChangelogRaw: cl, now: () => new Date('2026-12-19T12:00:00Z') });
  const r = await api.getDeliveryEvidence(args);
  assert.equal(r.ok, true);
  assert.equal(r.delivery.doneDatedFromStatusHistory, 1);
  assert.equal(r.delivery.doneWithoutResolutionDate, 1);
  assert.ok(r.warnings.some((w) => w.code === 'HISTORY_UNAVAILABLE' && w.key === 'PROJ-2'));
});

test('history that runs past the page cap is treated as unreadable, not as complete', async () => {
  const page = { values: [h('2026-01-01T09:00:00.000+0000', '1')], isLast: false, total: 9999 };
  const api = createHandlers({ fetchIssueRaw: jira(), fetchChangelogRaw: async () => respond(200, page), now: () => new Date('2026-12-19T12:00:00Z') });
  const r = await api.getDeliveryEvidence(args);
  assert.equal(r.delivery.doneWithoutResolutionDate, 2);
  assert.ok(r.warnings.every((w) => w.code !== 'COMPLETION_DATE_FROM_HISTORY'));
});

test('a second page of history is read', async () => {
  calls = [];
  const page0 = { values: [h('2026-01-11T09:00:00.000+0000', '2')], isLast: false, total: 2 };
  const page1 = { values: [h('2026-02-01T09:00:00.000+0000', '10002')], isLast: true, total: 2 };
  const cl = async (key, startAt) => { calls.push([key, startAt]); return respond(200, startAt === 0 ? page0 : page1); };
  const api = createHandlers({ fetchIssueRaw: jira(), fetchChangelogRaw: cl, now: () => new Date('2026-12-19T12:00:00Z') });
  const r = await api.getDeliveryEvidence({ ...args, keys: ['PROJ-1'] });
  assert.deepEqual(calls, [['PROJ-1', 0], ['PROJ-1', 1]]);
  assert.equal(r.delivery.doneDatedFromStatusHistory, 1);
});

test('the monitor reads under the receipt\'s own rule: older rules never read the history', async () => {
  calls = [];
  const cl = changelog({});
  const api = createHandlers({ fetchIssueRaw: jira(), fetchChangelogRaw: cl, now: () => new Date('2026-12-19T12:00:00Z') });
  const r = await api.getDeliveryEvidence({ ...args, ruleLevel: 3 });
  assert.equal(calls.length, 0);
  assert.equal(r.delivery.doneWithoutResolutionDate, 2);
  assert.equal(r.delivery.doneDatedFromStatusHistory, undefined);
});

test('where the date came from is part of the evidence, so swapping the source changes the fingerprint', () => {
  const base = { key: 'A-1', statusCategory: 'done', createdAt: '2026-01-02T00:00:00Z', resolvedAt: '2026-02-01T00:00:00Z' };
  const a = computeDelivery({ issues: [base], contractDate: '2026-01-01', asOf: '2026-02-28', ruleLevel: 4, readOn: '2026-12-19' });
  const b = computeDelivery({ issues: [{ ...base, resolvedAtSource: 'status-history' }], contractDate: '2026-01-01', asOf: '2026-02-28', ruleLevel: 4, readOn: '2026-12-19' });
  assert.notEqual(a.evidence.digest, b.evidence.digest);
  const c3 = computeDelivery({ issues: [{ ...base, resolvedAtSource: 'status-history' }], contractDate: '2026-01-01', asOf: '2026-02-28', ruleLevel: 3, readOn: '2026-12-19' });
  const c3b = computeDelivery({ issues: [base], contractDate: '2026-01-01', asOf: '2026-02-28', ruleLevel: 3, readOn: '2026-12-19' });
  assert.equal(c3.evidence.digest, c3b.evidence.digest, 'rule 3 fingerprints are unchanged');
});

test('a proof made under rule 4 verifies, and relabelling its source breaks the input digest', async () => {
  const { amendmentDemo: d } = await import('../demo/amendment-demo.js');
  const issues = d.issues.map((i) => ({ ...i }));
  issues[0] = { ...issues[0], statusCategory: 'done', resolvedAt: '2026-02-03T10:15:00.000+0000', resolvedAtSource: 'status-history' };
  const mk = (iss) => buildProofPackage({ subject: d.subject, versions: d.versions, rows: d.rows, issues: iss, contractDate: d.contractDate, asOf: d.asOf, dataRecordedAt: d.dataRecordedAt, deliveryRule: CURRENT_RULE, readOn: '2026-12-19' });
  const p = mk(issues);
  assert.equal(verifyProofPackage(p).ok, true);
  const t = JSON.parse(JSON.stringify(p));
  delete t.inputs.issues[0].resolvedAtSource;
  assert.equal(verifyProofPackage(t).ok, false);
});

test('monitor: history dated receipts stay "unchanged" when read again, and an unreadable history is "cannot tell", never "changed"', async () => {
  const { memoryKv } = await import('./kv-fixture.js');
  const { createReceiptStore } = await import('../forge-app/src/storage/receipt-store.js');
  const { createReceiptHandlers } = await import('../forge-app/src/resolvers/receipt-handlers.js');
  const { createDecisionStore } = await import('../forge-app/src/decisions.js');
  const { monitorTick } = await import('../forge-app/src/monitor.js');
  const { amendmentDemo } = await import('../demo/amendment-demo.js');
  const csv = ['date,value', ...amendmentDemo.rows.map((p) => `${p.date},${p.value}`)].join('\n');
  const keys = ['GTOR-71', 'GTOR-72'];
  const good = Object.fromEntries(keys.map((k) => [k, { values: [h('2026-02-01T09:00:00.000+0000', '10002')], isLast: true }]));
  const cl = async (key) => respond(200, good[key]);
  const bad = async () => respond(500, {});
  const fetchIssue = async (key) => {
    const body = jiraIssue(key, { category: 'done', created: '2026-01-10T09:00:00.000+0000' });
    delete body.fields.resolutiondate;
    body.fields.status.id = '10002';
    return respond(200, body);
  };
  const kv = memoryKv();
  const store = createReceiptStore(kv);
  const dec = createDecisionStore(kv);
  const now = () => new Date('2026-12-19T12:00:00Z');
  const base = createHandlers({ fetchIssueRaw: fetchIssue, fetchChangelogRaw: cl, now });
  const save = createReceiptHandlers({ preview: (p) => base.previewAmendedReceipt(p), store });
  const s = await save.saveReceipt({
    subject: { id: 'RET-1', name: 'x' }, versions: amendmentDemo.versions.map(({ approvedAt, contract }) => ({ approvedAt, contract })),
    contractDate: amendmentDemo.contractDate, keys, csvText: csv, asOf: amendmentDemo.asOf, dataRecordedAt: amendmentDemo.dataRecordedAt,
  });
  assert.equal(s.ok, true, JSON.stringify(s).slice(0, 300));
  const reader = (api) => (k, ruleLevel) => api.getDeliveryEvidence({ keys: k, contractDate: '2000-01-01', asOf: '2026-12-18', ruleLevel });
  const same = await monitorTick({ store, decisions: dec, readLive: reader(createHandlers({ fetchIssueRaw: fetchIssue, fetchChangelogRaw: cl, now })) });
  assert.equal(same.liveChecked, 1);
  assert.equal(same.liveChanged, 0);
  const down = await monitorTick({ store, decisions: dec, readLive: reader(createHandlers({ fetchIssueRaw: fetchIssue, fetchChangelogRaw: bad, now })) });
  assert.equal(down.liveChanged, 0);
  assert.equal(down.liveUnreadable, 1);
  assert.equal((await dec.getDrift('RET-1')).unchecked, 'unreadable');
});
