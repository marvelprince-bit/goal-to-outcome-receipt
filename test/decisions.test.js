import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryKv } from './kv-fixture.js';
import { createDecisionStore } from '../forge-app/src/decisions.js';
import { createApprovedTask, buildTaskBody, projectKeyOf } from '../forge-app/src/tasks.js';
import { monitorTick } from '../forge-app/src/monitor.js';
import { createDecisionHandlers } from '../forge-app/src/resolvers/decision-handlers.js';
import { createReceiptStore } from '../forge-app/src/storage/receipt-store.js';
import { investigateReceipt } from '../src/engine/index.js';

const D = 'a'.repeat(64);
const inv = (digest = D) => ({ ok: true, digest, receipt: { version: 1 }, gap: { shortfall: 2 }, findings: [{ id: 'f1', title: 'T', detail: 'D' }], recovery: null, status: 'Pending approval.', actions: [{ id: 'collect-data', text: 'Collect the data', basedOn: ['f1'] }, { id: 'x', text: 'Other', basedOn: [] }] });
const setup = async () => {
  const kv = memoryKv();
  const dec = createDecisionStore(kv);
  await dec.saveInvestigation({ contractId: 'RET-1', investigation: inv(), source: 'user', by: 'u1', nowIso: '2026-12-18T00:00:00Z' });
  return { kv, dec };
};

test('investigation record is created once; repeat returns the first', async () => {
  const { dec } = await setup();
  const again = await dec.saveInvestigation({ contractId: 'RET-1', investigation: inv(), source: 'monitor', by: null, nowIso: '2027-01-01T00:00:00Z' });
  assert.equal(again.created, false);
  assert.equal(again.record.source, 'user');
});

test('decisions append, latest wins, history kept', async () => {
  const { dec } = await setup();
  const a = await dec.decide({ contractId: 'RET-1', digest: D, actionId: 'collect-data', status: 'needs_more', by: 'u1', note: 'why', nowIso: 't1' });
  const b = await dec.decide({ contractId: 'RET-1', digest: D, actionId: 'collect-data', status: 'approved', by: 'u2', nowIso: 't2' });
  assert.equal(a.decision.seq, 1);
  assert.equal(b.decision.seq, 2);
  const d = await dec.decisionsFor('RET-1', D);
  assert.equal(d.actions['collect-data'].current.status, 'approved');
  assert.equal(d.actions['collect-data'].history.length, 2);
});

test('decision rejects unknown action, bad status, unknown digest', async () => {
  const { dec } = await setup();
  assert.equal((await dec.decide({ contractId: 'RET-1', digest: D, actionId: 'nope', status: 'approved' })).error.code, 'ACTION_NOT_FOUND');
  assert.equal((await dec.decide({ contractId: 'RET-1', digest: D, actionId: 'x', status: 'maybe' })).error.code, 'DECISION_INVALID');
  assert.equal((await dec.decide({ contractId: 'RET-1', digest: 'b'.repeat(64), actionId: 'x', status: 'approved' })).error.code, 'NOT_FOUND');
});

test('a concurrent decision does not overwrite: both are kept', async () => {
  const { dec } = await setup();
  const [a, b] = await Promise.all([
    dec.decide({ contractId: 'RET-1', digest: D, actionId: 'x', status: 'approved', by: 'u1', nowIso: 't' }),
    dec.decide({ contractId: 'RET-1', digest: D, actionId: 'x', status: 'rejected', by: 'u2', nowIso: 't' }),
  ]);
  assert.ok(a.ok && b.ok);
  assert.notEqual(a.decision.seq, b.decision.seq);
});

const jiraOk = (calls) => ({ createIssue: async (body) => { calls.push(body); return { status: 201, json: async () => ({ key: 'KAN-9', id: '9' }), text: async () => '' }; } });

test('task creation requires approval', async () => {
  const { kv, dec } = await setup();
  const calls = [];
  const r = await createApprovedTask({ decisions: dec, kv, jira: jiraOk(calls), contractId: 'RET-1', digest: D, actionId: 'collect-data', linkedKeys: ['KAN-1'], by: 'u', nowIso: 't' });
  assert.equal(r.error.code, 'NOT_APPROVED');
  assert.equal(calls.length, 0);
});

test('task creation after rejection is refused; after approval creates once with label and criteria', async () => {
  const { kv, dec } = await setup();
  await dec.decide({ contractId: 'RET-1', digest: D, actionId: 'collect-data', status: 'rejected', by: 'u', nowIso: 't' });
  const calls = [];
  assert.equal((await createApprovedTask({ decisions: dec, kv, jira: jiraOk(calls), contractId: 'RET-1', digest: D, actionId: 'collect-data', linkedKeys: ['KAN-1'], by: 'u', nowIso: 't' })).error.code, 'NOT_APPROVED');
  await dec.decide({ contractId: 'RET-1', digest: D, actionId: 'collect-data', status: 'approved', by: 'u', nowIso: 't2' });
  const a = await createApprovedTask({ decisions: dec, kv, jira: jiraOk(calls), contractId: 'RET-1', digest: D, actionId: 'collect-data', linkedKeys: ['KAN-1'], by: 'u', nowIso: 't3' });
  const b = await createApprovedTask({ decisions: dec, kv, jira: jiraOk(calls), contractId: 'RET-1', digest: D, actionId: 'collect-data', linkedKeys: ['KAN-1'], by: 'u', nowIso: 't4' });
  assert.equal(a.task.issueKey, 'KAN-9');
  assert.equal(b.alreadyCreated, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].fields.labels, ['outcome-receipt']);
  assert.equal(calls[0].fields.project.key, 'KAN');
  const body = JSON.stringify(calls[0].fields.description);
  assert.match(body, /Acceptance criteria/);
  assert.match(body, new RegExp(D));
  assert.match(body, /No cause has been established/);
  // decision is locked once a task exists
  assert.equal((await dec.decide({ contractId: 'RET-1', digest: D, actionId: 'collect-data', status: 'rejected', by: 'u', nowIso: 't5' })).error.code, 'DECISION_LOCKED');
});

test('concurrent clicks create one task', async () => {
  const { kv, dec } = await setup();
  await dec.decide({ contractId: 'RET-1', digest: D, actionId: 'x', status: 'approved', by: 'u', nowIso: 't' });
  const calls = [];
  const go = () => createApprovedTask({ decisions: dec, kv, jira: jiraOk(calls), contractId: 'RET-1', digest: D, actionId: 'x', linkedKeys: ['KAN-1'], by: 'u', nowIso: 't' });
  await Promise.all([go(), go(), go()]);
  assert.equal(calls.length, 1);
});

test('permission failure releases the marker so it can be retried; network failure does not', async () => {
  const { kv, dec } = await setup();
  await dec.decide({ contractId: 'RET-1', digest: D, actionId: 'x', status: 'approved', by: 'u', nowIso: 't' });
  const denied = { createIssue: async () => ({ status: 403, text: async () => 'no' }) };
  const r1 = await createApprovedTask({ decisions: dec, kv, jira: denied, contractId: 'RET-1', digest: D, actionId: 'x', linkedKeys: ['KAN-1'], by: 'u', nowIso: 't' });
  assert.equal(r1.error.code, 'NOT_PERMITTED');
  const down = { createIssue: async () => { throw new Error('net'); } };
  const r2 = await createApprovedTask({ decisions: dec, kv, jira: down, contractId: 'RET-1', digest: D, actionId: 'x', linkedKeys: ['KAN-1'], by: 'u', nowIso: 't' });
  assert.equal(r2.error.code, 'UNCERTAIN');
  const calls = [];
  const r3 = await createApprovedTask({ decisions: dec, kv, jira: jiraOk(calls), contractId: 'RET-1', digest: D, actionId: 'x', linkedKeys: ['KAN-1'], by: 'u', nowIso: 't', nowMs: Date.now() });
  assert.equal(r3.error.code, 'IN_PROGRESS');
  assert.equal(calls.length, 0);
});

test('project key comes from linked issue keys only', () => {
  assert.equal(projectKeyOf(['ABC-12']), 'ABC');
  assert.equal(projectKeyOf([]), null);
  assert.equal(projectKeyOf(['bad key']), null);
});

test('task body never asserts a cause', () => {
  const rec = { contractId: 'RET-1', version: 1, digest: D, investigation: inv() };
  const b = buildTaskBody({ record: rec, action: rec.investigation.actions[0], decision: { note: '' }, projectKey: 'KAN', issueType: 'Task' });
  assert.doesNotMatch(JSON.stringify(b), /because|caused by|due to/i);
});

test('monitor with no receipts records nothing and writes a heartbeat', async () => {
  const kv = memoryKv();
  const store = createReceiptStore(kv);
  const dec = createDecisionStore(kv);
  const r = await monitorTick({ store, decisions: dec, now: () => new Date('2026-12-18T00:00:00Z') });
  assert.equal(r.ok, true);
  assert.equal((await dec.getHeartbeat()).recorded, 0);
});

test('handler: contracts the reader cannot see are not decidable', async () => {
  const { kv, dec } = await setup();
  const store = { history: async () => ({ ok: true, receipts: [{ version: 1 }], integrity: [{ version: 1, ok: true }], proofs: [{ version: 1, ok: true }], linked: { keys: ['KAN-1'], complete: true } }) };
  const h = createDecisionHandlers({ store, decisions: dec, kv, canViewIssues: async () => ({ ok: true, allowed: false }), jira: {} });
  const r = await h.decideAction({ subjectId: 'RET-1', digest: D, actionId: 'x', status: 'approved' }, { accountId: 'u' });
  assert.equal(r.ok, false);
  assert.equal((await dec.decisionsFor('RET-1', D)).actions.x, undefined);
});

import { createHandlers } from '../forge-app/src/resolvers/handlers.js';
import { createReceiptHandlers } from '../forge-app/src/resolvers/receipt-handlers.js';
import { amendmentDemo } from '../demo/amendment-demo.js';
import { fakeJira, jiraIssue, respond } from './jira-fixtures.js';

test('monitor on real saved receipts: records once, repeat run adds nothing, handlers list it for attention', async () => {
  const KEYS = ['GTOR-51', 'GTOR-52', 'GTOR-53'];
  const csv = ['date,value', ...amendmentDemo.rows.map((p) => `${p.date},${p.value}`)].join('\n');
  const kv = memoryKv();
  const store = createReceiptStore(kv);
  const dec = createDecisionStore(kv);
  const jira = fakeJira(Object.fromEntries(KEYS.map((k) => [k, respond(200, jiraIssue(k, { created: '2026-01-10T09:00:00.000+0000' }))])));
  const base = createHandlers({ fetchIssueRaw: jira });
  const save = createReceiptHandlers({ preview: (p) => base.previewAmendedReceipt(p), store });
  const s = await save.saveReceipt({
    subject: { id: 'RET-1', name: 'x' },
    versions: amendmentDemo.versions.map(({ approvedAt, contract }) => ({ approvedAt, contract })),
    contractDate: amendmentDemo.contractDate, keys: KEYS, csvText: csv, asOf: amendmentDemo.asOf, dataRecordedAt: amendmentDemo.dataRecordedAt,
  });
  assert.equal(s.ok, true);
  const a = await monitorTick({ store, decisions: dec });
  const b = await monitorTick({ store, decisions: dec });
  assert.equal(a.checked, 1);
  assert.equal(a.recorded, 1);
  assert.equal(b.recorded, 0);
  const h = createDecisionHandlers({ store, decisions: dec, kv, canViewIssues: async () => ({ ok: true, allowed: true }), jira: jiraOk([]) });
  const att = await h.listNeedsAttention();
  assert.equal(att.items.length, 1);
  assert.equal(att.items[0].source, 'monitor');
  assert.ok(att.monitor.at);
  // the saved receipt itself is untouched: still version 1 only
  assert.equal((await store.history({ type: 'contract', id: 'RET-1' })).receipts.length, 1);
  // deciding every action removes it from the list
  const rec = (await dec.listInvestigations('RET-1')).records[0];
  for (const act of rec.investigation.actions) await h.decideAction({ subjectId: 'RET-1', digest: rec.digest, actionId: act.id, status: 'rejected' }, { accountId: 'u' });
  assert.equal((await h.listNeedsAttention()).items.length, 0);
  // approve one action and create its task through the real store shapes
  const first = rec.investigation.actions[0];
  await h.decideAction({ subjectId: 'RET-1', digest: rec.digest, actionId: first.id, status: 'approved' }, { accountId: 'u' });
  const callsReal = [];
  const h2 = createDecisionHandlers({ store, decisions: dec, kv, canViewIssues: async () => ({ ok: true, allowed: true }), jira: jiraOk(callsReal) });
  const made = await h2.createTask({ subjectId: 'RET-1', digest: rec.digest, actionId: first.id }, { accountId: 'u' });
  assert.equal(made.ok, true);
  assert.equal(callsReal[0].fields.project.key, 'GTOR');
  // open a digest the evidence no longer matches
  assert.equal((await h.openInvestigation({ subjectId: 'RET-1', digest: 'c'.repeat(64) })).error.code, 'STALE');
});
