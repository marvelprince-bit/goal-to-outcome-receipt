import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryKv } from './kv-fixture.js';
import { createDecisionStore } from '../forge-app/src/decisions.js';
import { createApprovedTask } from '../forge-app/src/tasks.js';
import { createSealStore, contractHash } from '../forge-app/src/seals.js';
import { computeDelivery, computeOutcome, evaluateClaim, buildReceiptCore, investigateReceipt } from '../src/engine/index.js';
import { createReceiptHandlers } from '../forge-app/src/resolvers/receipt-handlers.js';
import { amendmentDemo } from '../demo/amendment-demo.js';

const D = 'c'.repeat(64);
async function uncertainTask() {
  const kv = memoryKv();
  const dec = createDecisionStore(kv);
  await dec.saveInvestigation({ contractId: 'RET-1', investigation: { ok: true, digest: D, receipt: { version: 1 }, gap: {}, findings: [], recovery: null, status: 's', actions: [{ id: 'x', text: 'Other', basedOn: [] }] }, source: 'user', by: 'u', nowIso: 't' });
  await dec.decide({ contractId: 'RET-1', digest: D, actionId: 'x', status: 'approved', by: 'u', nowIso: 't' });
  await createApprovedTask({ decisions: dec, kv, jira: { createIssue: async () => ({ status: 503, text: async () => '' }) }, contractId: 'RET-1', digest: D, actionId: 'x', linkedKeys: ['KAN-1'], by: 'u', nowIso: 't', nowMs: 1000 });
  return { kv, dec };
}

test('two recoveries two milliseconds apart, either side of a two-minute boundary, create one task', async () => {
  const { kv, dec } = await uncertainTask();
  let creates = 0;
  const jira = { findByLabel: async () => { await new Promise((r) => setTimeout(r, 15)); return []; }, createIssue: async () => { creates += 1; return { status: 201, json: async () => ({ key: `KAN-${creates}`, id: '1' }) }; } };
  const boundary = 1000 + 2 * 2 * 60 * 1000; // exactly where the old window number changed
  const run = (who, ms) => createApprovedTask({ decisions: dec, kv, jira, contractId: 'RET-1', digest: D, actionId: 'x', linkedKeys: ['KAN-1'], by: who, nowIso: 't', nowMs: ms });
  const results = await Promise.all([run('a', boundary - 1), run('b', boundary + 1)]);
  assert.equal(creates, 1);
  assert.equal(results.filter((r) => r.ok).length, 1);
});

test('two takeovers of the same stale lock still create one task', async () => {
  const { kv, dec } = await uncertainTask();
  // A recovery takes the lock and dies.
  await createApprovedTask({ decisions: dec, kv, jira: { findByLabel: async () => { throw new Error('down'); } }, contractId: 'RET-1', digest: D, actionId: 'x', linkedKeys: ['KAN-1'], by: 'u', nowIso: 't', nowMs: 1000 + 3 * 60 * 1000 });
  let creates = 0;
  const jira = { findByLabel: async () => { await new Promise((r) => setTimeout(r, 15)); return []; }, createIssue: async () => { creates += 1; return { status: 201, json: async () => ({ key: 'KAN-9', id: '9' }) }; } };
  const later = 1000 + 9 * 60 * 1000;
  const run = (who, ms) => createApprovedTask({ decisions: dec, kv, jira, contractId: 'RET-1', digest: D, actionId: 'x', linkedKeys: ['KAN-1'], by: who, nowIso: 't', nowMs: ms });
  const results = await Promise.all([run('a', later), run('b', later + 2), run('c', later + 3)]);
  assert.equal(creates, 1);
  assert.equal(results.filter((r) => r.ok).length, 1);
});

test('the same promise sealed many times at once uses one slot', async () => {
  const s = createSealStore(memoryKv());
  const k = amendmentDemo.versions[0].contract;
  const rs = await Promise.all(Array.from({ length: 15 }, () => s.seal({ contractId: 'C1', versions: [{ contract: k }], by: 'a', nowIso: '2026-01-01T00:00:00Z' })));
  assert.ok(rs.every((r) => r.ok), JSON.stringify(rs.filter((r) => !r.ok)));
  assert.equal(new Set(rs.map((r) => r.seals[0].sealedAt)).size, 1);
  // Nine more different promises still fit within the person's ten.
  const more = [];
  for (let i = 1; i <= 9; i += 1) more.push(await s.seal({ contractId: 'C1', versions: [{ contract: { ...k, target: { ...k.target, value: k.target.value + i } } }], by: 'a', nowIso: '2026-01-01T00:00:00Z' }));
  assert.ok(more.every((r) => r.ok));
  const eleventh = await s.seal({ contractId: 'C1', versions: [{ contract: { ...k, target: { ...k.target, value: k.target.value + 50 } } }], by: 'a', nowIso: '2026-01-01T00:00:00Z' });
  assert.equal(eleventh.error.code, 'SEAL_LIMIT');
});

test('seals stored before slots existed still count toward the limit after the upgrade', async () => {
  const kv = memoryKv();
  const k = amendmentDemo.versions[0].contract;
  // Eight seals written by the earlier version: no slot records, no slotted flag.
  for (let i = 0; i < 8; i += 1) {
    const c = { ...k, target: { ...k.target, value: k.target.value + 100 + i } };
    const h = contractHash(c);
    await kv.set(`seal:C1:${h}`, { schema: 'outcome-seal/1', contractId: 'C1', hash: h, sealedAt: '2026-01-01T00:00:00Z', sealedBy: 'a' });
  }
  const s = createSealStore(kv);
  const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => s.seal({ contractId: 'C1', versions: [{ contract: { ...k, target: { ...k.target, value: k.target.value + i } } }], by: 'a', nowIso: '2026-02-01T00:00:00Z' })));
  assert.equal(rs.filter((r) => r.ok).length, 2, 'only two of the ten remain');
});

test('a seal that crashed after claiming the promise does not block it forever', async () => {
  const kv = memoryKv();
  const k = amendmentDemo.versions[0].contract;
  await kv.set(`sealpending:C1:${contractHash(k)}:0`, { atMs: Date.parse('2026-01-01T00:00:00Z') });
  const s = createSealStore(kv);
  const r = await s.seal({ contractId: 'C1', versions: [{ contract: k }], by: 'a', nowIso: '2026-01-01T00:05:00Z' });
  assert.equal(r.ok, true);
});

test('the Claim Gate does not verify completion when completion dates are unknown', () => {
  const delivery = computeDelivery({ issues: [{ key: 'A-1', statusCategory: 'done', resolution: 'Done', createdAt: '2026-01-02' }], contractDate: '2026-01-01', asOf: '2026-03-31', ruleLevel: 2, readOn: '2026-12-19' });
  const outcome = computeOutcome({ contract: amendmentDemo.versions[0].contract, series: amendmentDemo.rows, asOf: amendmentDemo.asOf, ruleLevel: 2 });
  const receipt = buildReceiptCore({ subject: { type: 'contract', id: 'C1', name: 'n' }, contract: amendmentDemo.versions[0].contract, delivery, outcome, dataset: { hash: 'h', rowCount: 1 }, ruleLevel: 2 });
  const c = evaluateClaim({ receipt, claim: { workCompleted: true }, receiptVerified: true });
  const row = c.claims.find((r) => r.claim === 'workCompleted');
  assert.equal(row.verdict, 'unknown');
  assert.match(row.evidence, /no resolution date/);
  assert.ok(receipt.limitations.some((l) => /no resolution date in Jira/.test(l)), 'the receipt says so too');
  const inv = investigateReceipt({ receipt: { ...receipt, version: 1 }, receiptVerified: true });
  assert.equal(inv.findings.some((f) => f.title === 'Linked work is complete'), false, 'the investigation does not state it as fact');
});

test('read on the assessment date itself, a missing resolution date does not matter', () => {
  const d = computeDelivery({ issues: [{ key: 'A-1', statusCategory: 'done', resolution: 'Done', createdAt: '2026-01-02' }], contractDate: '2026-01-01', asOf: '2026-03-31', ruleLevel: 2, readOn: '2026-03-31' });
  assert.equal('doneWithoutResolutionDate' in d, false);
});

test('receipt limitations count missing periods, not readings', () => {
  const c = { direction: 'increase', cadence: 'monthly', baseline: { start: '2025-01-01', end: '2025-03-31' }, observation: { start: '2026-01-01', end: '2026-06-30' }, target: { value: 80 }, maxMissingRatio: 0.6 };
  const series = [...['2025-01-01', '2025-02-01', '2025-03-01'].map((d) => ({ date: d, value: 70 })), ...['2026-01-01', '2026-01-05', '2026-01-09', '2026-02-01', '2026-02-05', '2026-03-01'].map((d) => ({ date: d, value: 81 }))];
  const outcome = computeOutcome({ contract: c, series, asOf: '2026-07-15', ruleLevel: 2 });
  const delivery = computeDelivery({ issues: [], contractDate: '2025-12-01', asOf: '2026-07-15', ruleLevel: 2 });
  const r = buildReceiptCore({ subject: { type: 'contract', id: 'C', name: 'n' }, contract: c, delivery, outcome, dataset: { hash: 'h', rowCount: series.length }, ruleLevel: 2 });
  assert.ok(r.limitations.some((l) => /3 of 6 expected observation periods have no data/.test(l)), JSON.stringify(r.limitations));
  const legacy = buildReceiptCore({ subject: { type: 'contract', id: 'C', name: 'n' }, contract: c, delivery, outcome: computeOutcome({ contract: c, series, asOf: '2026-07-15' }), dataset: { hash: 'h', rowCount: series.length } });
  assert.equal(legacy.limitations.some((l) => /expected observation (data points|periods)/.test(l)), false, 'the old wording, kept for old receipts, missed it: six readings for six months');
});

test('the saved list never reports how many receipts exist', async () => {
  const subjects = Array.from({ length: 35 }, (_, i) => ({ id: `C${i}` }));
  const slow = async () => { await new Promise((r) => setTimeout(r, 3)); return { ok: true, receipts: [] }; };
  const h = createReceiptHandlers({ store: { listSubjects: async () => ({ ok: true, subjects }), history: slow }, canViewIssues: async () => ({ ok: true, allowed: true }), preview: async () => ({}), listBudgetMs: 20, kv: memoryKv() });
  const r = await h.listSavedReceipts({}, { accountId: 'u1' });
  assert.equal('total' in r, false);
  assert.ok(typeof r.next === 'string');
  const all = await createReceiptHandlers({ store: { listSubjects: async () => ({ ok: true, subjects }), history: async () => ({ ok: true, receipts: [] }) }, canViewIssues: async () => ({ ok: true, allowed: true }), preview: async () => ({}) }).listSavedReceipts({});
  assert.equal(all.next, null, 'with time to spare, the whole list is checked in one request');
});

// ---------- round 4 (v66) ----------


test('the Claim Gate summary does not call completed work incomplete when only the target is claimed', () => {
  const delivery = computeDelivery({ issues: ['A-1', 'A-2', 'A-3'].map((k) => ({ key: k, statusCategory: 'done', resolution: 'Done', createdAt: '2026-01-02', resolvedAt: '2026-02-01' })), contractDate: '2026-01-01', asOf: '2026-03-31', ruleLevel: 3, readOn: '2026-12-19' });
  const outcome = computeOutcome({ contract: amendmentDemo.versions[0].contract, series: amendmentDemo.rows, asOf: amendmentDemo.asOf, ruleLevel: 3 });
  const receipt = buildReceiptCore({ subject: { type: 'contract', id: 'C1', name: 'n' }, contract: amendmentDemo.versions[0].contract, delivery, outcome, dataset: { hash: 'h', rowCount: 1 }, ruleLevel: 3 });
  const c = evaluateClaim({ receipt, claim: { targetAchieved: true }, receiptVerified: true });
  assert.doesNotMatch(c.supportedStatement, /not fully completed/);
  assert.match(c.supportedStatement, /The linked work was completed \(3 of 3 issues done\)/);
});

test('an excluded duplicate without a resolution date does not make delivered work uncertain (rule 3)', () => {
  const issues = [
    { key: 'A-1', statusCategory: 'done', resolution: 'Done', createdAt: '2026-01-02', resolvedAt: '2026-02-01' },
    { key: 'A-2', statusCategory: 'done', resolution: 'Duplicate', createdAt: '2026-01-02' },
  ];
  const d3 = computeDelivery({ issues, contractDate: '2026-01-01', asOf: '2026-03-31', ruleLevel: 3, readOn: '2026-12-19' });
  assert.equal(d3.status, 'completed');
  assert.equal('doneWithoutResolutionDate' in d3, false);
  const d2 = computeDelivery({ issues, contractDate: '2026-01-01', asOf: '2026-03-31', ruleLevel: 2, readOn: '2026-12-19' });
  assert.equal(d2.doneWithoutResolutionDate, 1, 'rule 2 receipts keep the calculation they were made with');
});

test('moving a resolution date changes the evidence fingerprint under rule 3, and only there', () => {
  const at = (r) => [{ key: 'A-1', statusCategory: 'done', resolution: 'Done', createdAt: '2026-01-02', resolvedAt: r }];
  const a = computeDelivery({ issues: at('2026-02-01'), contractDate: '2026-01-01', asOf: '2026-03-31', ruleLevel: 3 });
  const b = computeDelivery({ issues: at('2026-03-01'), contractDate: '2026-01-01', asOf: '2026-03-31', ruleLevel: 3 });
  assert.notEqual(a.evidence.digest, b.evidence.digest);
  const a2 = computeDelivery({ issues: at('2026-02-01'), contractDate: '2026-01-01', asOf: '2026-03-31', ruleLevel: 2 });
  const b2 = computeDelivery({ issues: at('2026-03-01'), contractDate: '2026-01-01', asOf: '2026-03-31', ruleLevel: 2 });
  assert.equal(a2.evidence.digest, b2.evidence.digest, 'older receipts keep their fingerprint recipe');
});

test('the monitor compares each receipt under its own rule, so an old receipt is not reported as changed', async () => {
  const { monitorTick } = await import('../forge-app/src/monitor.js');
  const issues = [{ key: 'A-1', statusCategory: 'done', resolution: 'Done', createdAt: '2026-01-02', resolvedAt: '2026-02-01' }];
  const stored2 = computeDelivery({ issues, contractDate: '2026-01-01', asOf: '2026-03-31', ruleLevel: 2 });
  const asked = [];
  const readLive = async (keys, level) => { asked.push(level); return { ok: true, delivery: computeDelivery({ issues, contractDate: '2000-01-01', asOf: '2026-12-19', ruleLevel: level }) }; };
  const drifts = [];
  const store = {
    listSubjects: async () => ({ ok: true, subjects: [{ id: 'C1' }] }),
    history: async () => ({ ok: true, latestRule: 'as-of-2', receipts: [{ version: 1, delivery: stored2 }], integrity: [{ version: 1, ok: true }], proofs: [{ version: 1, ok: true }], chainVerified: true, latestLinked: { complete: true, keys: ['A-1'] } }),
  };
  await monitorTick({ store, decisions: { heartbeat: async () => {}, saveDrift: async (id, r) => drifts.push(r), saveInvestigation: async () => ({ ok: true }) }, readLive, now: () => new Date('2026-12-19T00:00:00Z') });
  assert.deepEqual(asked, [2]);
  assert.equal(drifts[0].changed, false);
});

test('a seal retried after a failed write reuses its slot', async () => {
  const base = memoryKv();
  const k = amendmentDemo.versions[0].contract;
  let failOnce = true;
  const kv = { ...base, setIfAbsent: async (key, v) => { if (failOnce && key.startsWith('seal:')) { failOnce = false; throw new Error('storage down'); } return base.setIfAbsent(key, v); } };
  const s = createSealStore(kv);
  await assert.rejects(() => s.seal({ contractId: 'C1', versions: [{ contract: k }], by: 'a', nowIso: '2026-01-01T00:00:00Z' }));
  const r = await s.seal({ contractId: 'C1', versions: [{ contract: k }], by: 'a', nowIso: '2026-01-01T00:01:00Z' });
  assert.equal(r.ok, true);
  const used = [];
  for (let n = 1; n <= 10; n += 1) if (await base.get(`sealslot:C1:a:a:${n}`)) used.push(n);
  assert.deepEqual(used, [1], 'one promise, one slot');
});

// ---------- round 5 (v67) ----------
import { readFileSync } from 'node:fs';

test('every Jira issue request the app makes, as the user or as the app, asks for the resolution date', () => {
  const src = readFileSync(new URL('../forge-app/src/runtime.js', import.meta.url), 'utf8');
  const issueReads = src.match(/rest\/api\/3\/issue\/\$\{(key|k)\}\?fields=[^`]*/g) ?? [];
  const statusReads = issueReads.filter((r) => /status/.test(r));
  assert.ok(statusReads.length >= 2, 'both the user read and the monitor read are found');
  for (const r of statusReads) assert.match(r, /resolutiondate/, r);
});

test('paging tokens reveal no storage position and work only for the person they were given to', async () => {
  const subjects = Array.from({ length: 35 }, (_, i) => ({ id: `C${i}` }));
  const kv = memoryKv();
  const slow = async () => { await new Promise((r) => setTimeout(r, 3)); return { ok: true, receipts: [] }; };
  const h = createReceiptHandlers({ store: { listSubjects: async () => ({ ok: true, subjects }), history: slow }, canViewIssues: async () => ({ ok: true, allowed: true }), preview: async () => ({}), listBudgetMs: 20, kv });
  const a = await h.listSavedReceipts({}, { accountId: 'u1' });
  assert.match(a.next, /^[0-9a-f-]{36}$/);
  assert.equal(Object.values(a).some((v) => Number.isInteger(v)), false, 'no number in the reply');
  // Someone else presenting the token starts from the beginning: it does not carry them forward.
  let seen = 0;
  const counting = createReceiptHandlers({ store: { listSubjects: async () => ({ ok: true, subjects }), history: async (s) => { seen += 1; return { ok: true, receipts: [] }; } }, canViewIssues: async () => ({ ok: true, allowed: true }), preview: async () => ({}), kv });
  await counting.listSavedReceipts({ cursor: a.next }, { accountId: 'u2' });
  assert.equal(seen, 35, 'u2 was not moved forward by u1\'s token');
});

test('the hourly monitor reaches every receipt even when each run is cut short', async () => {
  const { monitorTick } = await import('../forge-app/src/monitor.js');
  const subjects = Array.from({ length: 23 }, (_, i) => ({ id: `C${String(i).padStart(2, '0')}` }));
  const visited = new Set();
  let hb = null;
  const store = { listSubjects: async () => ({ ok: true, subjects }), history: async ({ id }) => { visited.add(id); await new Promise((r) => setTimeout(r, 4)); return { ok: true, receipts: [] }; } };
  const decisions = { heartbeat: async (v) => { hb = v; }, getHeartbeat: async () => hb, saveDrift: async () => {}, saveInvestigation: async () => ({ ok: true }) };
  // Each run has time for only a few receipts, and every run happens in the same hour.
  for (let run = 0; run < 12; run += 1) await monitorTick({ store, decisions, now: () => new Date('2026-12-19T05:00:00Z'), budgetMs: 10, maxContracts: 50 });
  assert.equal(visited.size, 23, `missed: ${subjects.map((s) => s.id).filter((id) => !visited.has(id)).join(', ')}`);
});
