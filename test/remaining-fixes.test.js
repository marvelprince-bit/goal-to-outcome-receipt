import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryKv } from './kv-fixture.js';
import { createSealStore } from '../forge-app/src/seals.js';
import { getIssueGoals } from '../forge-app/src/graph/goals.js';
import { computeOutcome as evaluateOutcome } from "../src/engine/outcome.js";
import { monitorTick } from '../forge-app/src/monitor.js';
import { amendmentDemo } from '../demo/amendment-demo.js';

const contract = amendmentDemo.versions[0].contract;

test('one person cannot use up a contract id seal budget', async () => {
  const seals = createSealStore(memoryKv());
  let blocked = null;
  for (let i = 0; i < 12; i += 1) {
    const c = { ...contract, target: { ...contract.target, value: contract.target.value + i } };
    const r = await seals.seal({ contractId: 'RET-9', versions: [{ contract: c }], by: 'acct-a', nowIso: '2026-03-30T09:00:00.000Z' });
    if (!r.ok) { blocked = r; break; }
  }
  assert.equal(blocked?.error?.code, 'SEAL_LIMIT');
  const other = await seals.seal({ contractId: 'RET-9', versions: [{ contract }], by: 'acct-b', nowIso: '2026-03-30T10:00:00.000Z' });
  assert.equal(other.ok, true, 'another person can still seal');
});

test('a goal whose parent cannot be read is not reported as "no goal"', async () => {
  const issue = (id, parent) => ({ status: 200, text: async () => JSON.stringify({ id, fields: parent ? { parent: { key: parent } } : {} }) });
  const fetchIssueRaw = async (k) => (k === 'AB-1' ? issue('1', 'AB-2') : { status: 404, text: async () => '' });
  const requestGraph = async () => ({ data: { jiraWorkItemGoals: { edges: [] } } });
  const r = await getIssueGoals({ fetchIssueRaw, requestGraph, cloudId: '11111111-1111-1111-1111-111111111111', retryDelayMs: 0 }, 'AB-1');
  assert.equal(r.ok, true);
  assert.equal(r.parentUnchecked, true);
  assert.equal(r.parentKey, 'AB-2');
});

test('the monitor reports what it did not read, never silently', async () => {
  const subjects = ['A', 'B'].map((id) => ({ id }));
  const big = Array.from({ length: 30 }, (_, i) => `X-${i + 1}`);
  const store = {
    listSubjects: async () => ({ ok: true, subjects }),
    history: async () => ({ ok: true, receipts: [{ version: 1, delivery: {} }], integrity: [{ version: 1, ok: true }], proofs: [{ version: 1, ok: true }], chainVerified: true, latestLinked: { complete: true, keys: big } }),
  };
  let beat;
  const r = await monitorTick({ store, decisions: { heartbeat: async (v) => { beat = v; }, saveDrift: async () => {}, saveInvestigation: async () => ({ ok: true }) }, readLive: async () => ({ ok: false }), now: () => new Date(Date.UTC(2026, 11, 18)) });
  assert.equal(r.liveTooLarge, 2);
  assert.equal(r.total, 2);
  assert.equal(beat.liveTooLarge, 2);
});

test('outcome notes warn about uneven readings and short baselines, without changing the verdict', () => {
  const c = { ...contract };
  delete c.baseline.value;
  const rows = amendmentDemo.rows;
  const a = evaluateOutcome({ contract: c, series: rows, asOf: amendmentDemo.asOf, asOfRule: true });
  assert.ok(Array.isArray(a.notes));
  assert.match(a.aggregation, /equal-weighted mean/);
  const dup = evaluateOutcome({ contract: c, series: [...rows, { ...rows[rows.length - 1] }], asOf: amendmentDemo.asOf, asOfRule: true });
  assert.equal(dup.status, a.status);
  assert.ok(dup.notes.some((n) => /count equally|counts equally/.test(n)));
});
