import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryKv } from './kv-fixture.js';
import { createDecisionStore } from '../forge-app/src/decisions.js';
import { createApprovedTask } from '../forge-app/src/tasks.js';
import { createSealStore } from '../forge-app/src/seals.js';
import { createReceiptStore } from '../forge-app/src/storage/receipt-store.js';
import { createReceiptHandlers } from '../forge-app/src/resolvers/receipt-handlers.js';
import { createDecisionHandlers } from '../forge-app/src/resolvers/decision-handlers.js';
import { computeOutcome } from '../src/engine/outcome.js';
import { buildReceiptCore, computeDelivery } from '../src/engine/index.js';
import { retention } from './fixtures.js';
import { amendmentDemo } from '../demo/amendment-demo.js';

// #1 Unchecked origins in the acquisition log are withheld, never returned.
test('acquisition log entries beyond the checked origins are withheld', async () => {
  const acq = Array.from({ length: 25 }, (_, i) => ({ at: 't', version: 1, source: { type: 'jira_count', jql: `project = P${i}`, dateField: 'created', bucket: 'day', from: '2026-01-01', to: '2026-01-31', datasetHash: 'h' } }));
  const seen = [];
  const canViewIssues = async () => ({ ok: true, allowed: true });
  canViewIssues.metricSources = async (s) => { seen.push(...s); return { ok: true, allowed: true }; };
  const store = { history: async () => ({ ok: true, receipts: [{ version: 1 }], linked: { complete: true, keys: [] }, sources: [], acquisitions: acq }) };
  const h = createReceiptHandlers({ store, canViewIssues, preview: async () => ({}) });
  const r = await h.getReceiptHistory({ subjectId: 'C1' });
  assert.equal(r.ok, true);
  assert.equal(r.acquisitions.length, 20);
  assert.equal(r.acquisitionsWithheld, 5);
  const checked = new Set(seen.map((s) => s.jql));
  assert.ok(r.acquisitions.every((a) => checked.has(a.source.jql)), 'every returned origin was checked');
});

// #2 Two people recovering the same uncertain task at the same moment create one task, not two.
test('simultaneous recovery of an uncertain task creates exactly one Jira task', async () => {
  const D = 'a'.repeat(64);
  const kv = memoryKv();
  const dec = createDecisionStore(kv);
  await dec.saveInvestigation({ contractId: 'RET-1', investigation: { ok: true, digest: D, receipt: { version: 1 }, gap: {}, findings: [], recovery: null, status: 's', actions: [{ id: 'x', text: 'Other', basedOn: [] }] }, source: 'user', by: 'u', nowIso: 't' });
  await dec.decide({ contractId: 'RET-1', digest: D, actionId: 'x', status: 'approved', by: 'u', nowIso: 't' });
  await createApprovedTask({ decisions: dec, kv, jira: { createIssue: async () => ({ status: 503, text: async () => '' }) }, contractId: 'RET-1', digest: D, actionId: 'x', linkedKeys: ['KAN-1'], by: 'u', nowIso: 't', nowMs: 1000 });
  let creates = 0;
  const jira = {
    findByLabel: async () => { await new Promise((r) => setTimeout(r, 20)); return []; },
    createIssue: async () => { creates += 1; return { status: 201, json: async () => ({ key: `KAN-${creates + 10}`, id: String(creates) }) }; },
  };
  const later = 1000 + 3 * 60 * 1000;
  const run = (who) => createApprovedTask({ decisions: dec, kv, jira, contractId: 'RET-1', digest: D, actionId: 'x', linkedKeys: ['KAN-1'], by: who, nowIso: 't2', nowMs: later });
  const results = await Promise.all([run('a'), run('b'), run('c')]);
  assert.equal(creates, 1);
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.ok(results.filter((r) => !r.ok).every((r) => r.error.code === 'IN_PROGRESS'));
});

test('a recovery that crashed while holding the lock can be retried in the next window', async () => {
  const D = 'b'.repeat(64);
  const kv = memoryKv();
  const dec = createDecisionStore(kv);
  await dec.saveInvestigation({ contractId: 'RET-1', investigation: { ok: true, digest: D, receipt: { version: 1 }, gap: {}, findings: [], recovery: null, status: 's', actions: [{ id: 'x', text: 'Other', basedOn: [] }] }, source: 'user', by: 'u', nowIso: 't' });
  await dec.decide({ contractId: 'RET-1', digest: D, actionId: 'x', status: 'approved', by: 'u', nowIso: 't' });
  await createApprovedTask({ decisions: dec, kv, jira: { createIssue: async () => ({ status: 503, text: async () => '' }) }, contractId: 'RET-1', digest: D, actionId: 'x', linkedKeys: ['KAN-1'], by: 'u', nowIso: 't', nowMs: 1000 });
  // A recovery takes the lock and dies (its Jira search throws).
  const dead = await createApprovedTask({ decisions: dec, kv, jira: { findByLabel: async () => { throw new Error('down'); }, createIssue: async () => { throw new Error('never'); } }, contractId: 'RET-1', digest: D, actionId: 'x', linkedKeys: ['KAN-1'], by: 'u', nowIso: 't', nowMs: 1000 + 3 * 60 * 1000 });
  assert.equal(dead.error.code, 'UNCERTAIN');
  let creates = 0;
  const jira = { findByLabel: async () => [], createIssue: async () => { creates += 1; return { status: 201, json: async () => ({ key: 'KAN-20', id: '20' }) }; } };
  const r = await createApprovedTask({ decisions: dec, kv, jira, contractId: 'RET-1', digest: D, actionId: 'x', linkedKeys: ['KAN-1'], by: 'u', nowIso: 't', nowMs: 1000 + 5 * 60 * 1000 });
  assert.equal(r.ok, true);
  assert.equal(creates, 1);
});

// #3 A baseline with half its periods missing is not trusted.
const c3 = { direction: 'increase', cadence: 'monthly', baseline: { start: '2025-01-01', end: '2025-12-31' }, observation: { start: '2026-01-01', end: '2026-03-31' }, target: { value: 80 } };
const base6 = ['2025-01-01', '2025-02-01', '2025-03-01', '2025-04-01', '2025-05-01', '2025-06-01'].map((d) => ({ date: d, value: 70 }));
const obs3 = ['2026-01-01', '2026-02-01', '2026-03-01'].map((d) => ({ date: d, value: 81 }));
test('six missing months in a twelve-month baseline give insufficient evidence, with the reason', () => {
  const r = computeOutcome({ contract: c3, series: [...base6, ...obs3], asOf: '2026-04-15', ruleLevel: 2 });
  assert.equal(r.status, 'insufficient_evidence');
  assert.ok(r.reasons.some((x) => /6 of 12 expected baseline months have no data/.test(x)));
  assert.equal(r.baseline.expected, 12);
  const legacy = computeOutcome({ contract: c3, series: [...base6, ...obs3], asOf: '2026-04-15' });
  assert.equal(legacy.status, 'achieved', 'receipts made before the rule keep their verdict, so their proofs replay');
});

// #8 Repeated readings in one period cannot hide missing periods (pinned; already correct).
test('three readings in one month count as one month of coverage', () => {
  const full = Array.from({ length: 12 }, (_, i) => ({ date: `2025-${String(i + 1).padStart(2, '0')}-01`, value: 70 }));
  const r = computeOutcome({ contract: c3, series: [...full, ...['2026-01-01', '2026-01-10', '2026-01-20'].map((d) => ({ date: d, value: 81 }))], asOf: '2026-04-15', ruleLevel: 2 });
  assert.equal(r.observation.periodsCovered, 1);
  assert.equal(r.status, 'insufficient_evidence');
});

// #4 The to-do list says how far it checked and can go further.
test('needs attention pages within its time budget without revealing how many receipts exist', async () => {
  const subjects = Array.from({ length: 35 }, (_, i) => ({ id: `C${i}` }));
  const slow = async () => { await new Promise((r) => setTimeout(r, 3)); return { ok: true, receipts: [] }; };
  const store = { listSubjects: async () => ({ ok: true, subjects }), history: slow };
  const h = createDecisionHandlers({ store, decisions: { getHeartbeat: async () => ({ at: 't', checked: 35, total: 35, liveTooLarge: 2 }) }, kv: memoryKv(), canViewIssues: async () => ({ ok: true, allowed: true }), jira: {}, listBudgetMs: 20 });
  const a = await h.listNeedsAttention({}, { accountId: 'u1' });
  assert.ok(typeof a.next === 'string' && a.more === true, 'stopped within the budget');
  assert.equal('total' in a || 'checked' in a, false, 'no count of receipts the reader may not see');
  assert.deepEqual(a.monitor, { at: 't' }, 'site-wide monitor statistics are not returned');
  let next = a.next;
  for (let i = 0; i < 40 && next; i += 1) next = (await h.listNeedsAttention({ cursor: next }, { accountId: 'u1' })).next;
  assert.equal(next, null, 'every receipt is reached in the end');
});

// #5 Completion without a resolution date is disclosed.
test('done work with no resolution date is counted but disclosed', () => {
  const d = computeDelivery({ issues: [{ key: 'A-1', statusCategory: 'done', resolution: 'Done', createdAt: '2026-01-02' }], contractDate: '2026-01-01', asOf: '2026-03-31', ruleLevel: 2 });
  assert.equal(d.done, 1);
  assert.equal(d.doneWithoutResolutionDate, 1);
  const legacy = computeDelivery({ issues: [{ key: 'A-1', statusCategory: 'done', resolution: 'Done' }], contractDate: '2026-01-01', asOf: '2026-03-31' });
  assert.equal('doneWithoutResolutionDate' in legacy, false);
});

// #6 A full acquisition log says so instead of claiming the entry was kept.
test('when the acquisition log is full, the warning says the change was not recorded', async () => {
  const kv = memoryKv();
  const store = createReceiptStore(kv);
  const core = () => buildReceiptCore({ subject: { type: 'contract', id: 'RET-1', name: 'R' }, contract: retention.contract, delivery: computeDelivery({ issues: [{ key: 'PROJ-1', statusCategory: 'done', resolution: 'Done' }], contractDate: '2026-01-01', asOf: retention.asOf }), outcome: computeOutcome({ contract: retention.contract, series: retention.series, asOf: retention.asOf }), dataset: { hash: 'h1', rowCount: retention.series.length } });
  const jq = (q) => ({ type: 'jira', jql: q, dateField: 'created', bucket: 'month', from: '2026-01-01', to: '2026-03-31', datasetHash: 'h1' });
  await store.append(core(), '2026-04-01T00:00:00Z', null, jq('project = A'));
  for (let n = 1; n <= 200; n += 1) await kv.set(`receipt:contract:RET-1:acq:${String(n).padStart(6, '0')}`, { at: 't', version: 1, source: { description: 'x' } });
  const before = (await store.history({ type: 'contract', id: 'RET-1' })).acquisitions.length;
  const r = await store.append(core(), '2026-04-02T00:00:00Z', null, jq('project = Z'));
  assert.equal(r.created, false);
  const w = (r.warnings ?? []).join(' ');
  assert.doesNotMatch(w, /is kept in the evidence acquisition log/);
  assert.match(w, /log is full \(200 entries\), so this change of origin was not recorded|could not record/);
  assert.ok(before > 0, 'the prefilled log is the one the store reads');
});

// #7 Simultaneous seals cannot exceed the per-person limit.
test('thirty simultaneous seals by one person store at most ten', async () => {
  const s = createSealStore(memoryKv());
  const k = amendmentDemo.versions[0].contract;
  const rs = await Promise.all(Array.from({ length: 30 }, (_, i) => s.seal({ contractId: 'C1', versions: [{ contract: { ...k, target: { ...k.target, value: k.target.value + i } } }], by: 'a', nowIso: '2026-01-01T00:00:00Z' })));
  assert.equal(rs.filter((x) => x.ok).length, 10);
  assert.ok(rs.filter((x) => !x.ok).every((x) => x.error.code === 'SEAL_LIMIT'));
  const other = await s.seal({ contractId: 'C1', versions: [{ contract: k }], by: 'b', nowIso: '2026-01-01T00:00:00Z' });
  assert.equal(other.ok, true, 'another person is not blocked');
});
