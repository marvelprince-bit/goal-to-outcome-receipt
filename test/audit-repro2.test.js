// Reproductions of audit points on v42. Each asserts the safe behaviour.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createReceiptStore } from '../forge-app/src/storage/receipt-store.js';
import { checkClaimAgainstStore } from '../forge-app/src/claim-check.js';
import { createHandlers } from '../forge-app/src/resolvers/handlers.js';
import { createReceiptHandlers } from '../forge-app/src/resolvers/receipt-handlers.js';
import { amendmentDemo } from '../demo/amendment-demo.js';
import { memoryKv } from './kv-fixture.js';
import { fakeJira, jiraIssue, respond } from './jira-fixtures.js';

const KEYS = ['GTOR-51', 'GTOR-52'];
const csv = ['date,value', ...amendmentDemo.rows.map((p) => `${p.date},${p.value}`)].join('\n');
const payload = (extra = '') => ({
  subject: { id: 'R-1', name: 'R' },
  versions: amendmentDemo.versions.map(({ approvedAt, contract }) => ({ approvedAt, contract })),
  contractDate: amendmentDemo.contractDate, keys: KEYS, csvText: csv + extra, asOf: amendmentDemo.asOf, dataRecordedAt: amendmentDemo.dataRecordedAt,
});
const base = createHandlers({ fetchIssueRaw: fakeJira(Object.fromEntries(KEYS.map((k) => [k, respond(200, jiraIssue(k, { created: '2026-01-10T09:00:00.000+0000' }))]))) });

describe('audit #2: an earlier receipt that fails its check must stop a claim being accepted', () => {
  it('tampering with version 1 makes a claim on version 2 unverified', async () => {
    const kv = memoryKv();
    const store = createReceiptStore(kv);
    const h = createReceiptHandlers({ preview: (p) => base.previewAmendedReceipt(p), store });
    assert.equal((await h.saveReceipt(payload())).ok, true);
    assert.equal((await h.saveReceipt(payload('\n2026-07-09,74'))).ok, true);
    const v1 = kv.data.get('receipt:contract:R-1:v1');
    v1.result = { ...(v1.result || {}), tampered: true };
    kv.data.set('receipt:contract:R-1:v1', v1);
    const r = await checkClaimAgainstStore({ store, contractId: 'R-1', claim: { text: 'achieved' } });
    const s = JSON.stringify(r);
    assert.ok(r.ok === false || !/"verified":true/.test(s), s.slice(0, 400));
    assert.notEqual(r.overall, 'supported', s.slice(0, 400));
  });
});

import { computeOutcome } from '../src/engine/index.js';
describe('audit #13: overflowing values do not produce a verdict', () => {
  it('a value near the float limit is refused', () => {
    const c = { subject: { id: 'X' }, metric: { name: 'm', unit: 'u', cadence: 'monthly', direction: 'increase' }, baseline: { start: '2026-01-01', end: '2026-03-31' }, observation: { start: '2026-04-01', end: '2026-06-30' }, target: { value: 100 }, minPoints: 3 };
    const rows = [['2026-01-01', 1], ['2026-02-01', 1], ['2026-03-01', 1], ['2026-04-01', 1.7e308], ['2026-05-01', 1.7e308], ['2026-06-01', 1.7e308]].map(([date, value]) => ({ date, value }));
    let out; try { out = computeOutcome({ contract: c, series: rows, asOf: '2026-07-10' }); } catch (e) { out = { threw: true }; }
    assert.ok(out.threw || out.status !== 'achieved', JSON.stringify(out).slice(0, 200));
  });
});

import { monitorTick } from '../forge-app/src/monitor.js';
describe('audit #17: the monitor reaches every contract over time', () => {
  it('with more contracts than the limit, different runs check different ones', async () => {
    const ids = Array.from({ length: 7 }, (_, i) => `C-${i}`);
    const seen = new Set();
    const store = {
      listSubjects: async () => ({ ok: true, subjects: ids.map((id) => ({ id })) }),
      history: async ({ id }) => { seen.add(id); return { ok: false }; },
    };
    let hb = null; // the real decision store keeps the heartbeat (and the monitor's cursor) between runs
    for (let h = 0; h < 7; h += 1) await monitorTick({ store, decisions: { heartbeat: async (v) => { hb = v; }, getHeartbeat: async () => hb, saveDrift: async () => {} }, maxContracts: 3, now: () => new Date(Date.UTC(2026, 11, 18, h)) });
    assert.equal(seen.size, 7);
  });
});

describe('audit #18: a different data source with identical numbers is not silently ignored', () => {
  it('the second save says the source was not recorded', async () => {
    const kv = memoryKv();
    const store = createReceiptStore(kv);
    const src = (jql) => ({ type: 'jira_count', jql, dateField: 'created', bucket: 'week', from: '2026-01-01', to: '2026-06-30', asOf: '2026-07-10', datasetHash: 'a'.repeat(64) });
    const preview = async (p) => base.previewAmendedReceipt(p);
    const mk = (jql) => createReceiptHandlers({ preview: async (p) => { const r = await preview(p); return r.ok ? { ...r, dataSource: src(jql) } : r; }, store });
    const a = await mk('project = A').saveReceipt(payload());
    assert.equal(a.ok, true, JSON.stringify(a.error));
    const b = await mk('project = B').saveReceipt(payload());
    assert.equal(b.ok, true);
    assert.equal(b.created, false);
    assert.match(JSON.stringify(b), /data now comes from a Jira query \(project = B\)/);
  });
});

describe('second audit, critical: a history whose promise was replaced before the guard existed', () => {
  it('stays readable but is never verified, and no claim is accepted on it', async () => {
    const kv = memoryKv();
    const old = createReceiptStore(kv, { legacyNoPromiseCheck: true });
    const h = createReceiptHandlers({ preview: (p) => base.previewAmendedReceipt(p), store: old });
    const single = (target, extra = '') => ({ ...payload(extra), versions: [{ approvedAt: '2026-03-31T10:00:00Z', contract: { ...amendmentDemo.versions[0].contract, target: { value: target } } }] });
    assert.equal((await h.saveReceipt(single(80))).ok, true);
    assert.equal((await h.saveReceipt(single(70, '\n2026-07-09,74'))).ok, true);
    const store = createReceiptStore(kv);
    const hist = await store.history({ type: 'contract', id: 'R-1' });
    assert.equal(hist.integrity[1].ok, false);
    assert.match(hist.integrity[1].problems.join(' '), /PROMISE_REWRITTEN/);
    assert.equal(hist.chainVerified, false);
    const r = await checkClaimAgainstStore({ store, contractId: 'R-1', claim: { targetAchieved: true } });
    assert.equal(r.overall, 'receipt_not_verified');
  });
});

describe('second audit: live Jira readings reach every contract', () => {
  it('25 contracts, 20 live readings per run: every contract is read live within a few runs', async () => {
    const ids = Array.from({ length: 25 }, (_, i) => `C-${i}`);
    const live = new Set();
    const receipt = { version: 1, delivery: { status: 'completed', done: 1, total: 1, evidence: { digest: 'd' } }, outcome: { status: 'achieved' } };
    const store = {
      listSubjects: async () => ({ ok: true, subjects: ids.map((id) => ({ id })) }),
      history: async ({ id }) => ({ ok: true, receipts: [{ ...receipt, id }], integrity: [{ version: 1, ok: true }], proofs: [{ version: 1, ok: true }], chainVerified: true, latestLinked: { complete: true, keys: [`K-${id}`] } }),
    };
    let hb = null;
    const decisions = { heartbeat: async (v) => { hb = v; }, getHeartbeat: async () => hb, saveDrift: async () => {}, recordInvestigation: async () => ({}), saveInvestigation: async () => ({}) };
    const readLive = async (keys) => { live.add(keys[0]); return { ok: true, delivery: { status: 'completed', done: 1, total: 1, evidence: { digest: 'd' } } }; };
    for (let hr = 0; hr < 5; hr += 1) await monitorTick({ store, decisions, readLive, maxLive: 20, now: () => new Date(Date.UTC(2026, 11, 18, hr)) });
    assert.equal(live.size, 25);
  });

  it('a contract whose earlier version fails its check is not investigated', async () => {
    let looked = 0;
    const store = {
      listSubjects: async () => ({ ok: true, subjects: [{ id: 'C-1' }] }),
      history: async () => ({ ok: true, receipts: [{ version: 2, outcome: { status: 'not_achieved' }, delivery: {} }], integrity: [{ version: 1, ok: false }, { version: 2, ok: true }], proofs: [{ version: 1, ok: true }, { version: 2, ok: true }], chainVerified: false }),
    };
    const decisions = { heartbeat: async () => {}, saveDrift: async () => {}, recordInvestigation: async () => { looked += 1; return {}; }, saveInvestigation: async () => { looked += 1; return {}; } };
    const r = await monitorTick({ store, decisions });
    assert.equal(looked, 0);
    assert.equal(r.skipped ?? 1, 1);
  });
});

describe('second audit: provenance and the source limit', () => {
  const src = (jql, i = 0) => ({ type: 'jira_count', jql, dateField: 'created', bucket: 'week', from: '2026-01-01', to: '2026-06-30', asOf: '2026-07-10', datasetHash: String(i).padStart(64, '0') });
  const withSource = (store, mk) => createReceiptHandlers({ preview: async (p) => { const r = await base.previewAmendedReceipt(p); return r.ok ? { ...r, dataSource: mk() } : r; }, store });
  it('switching from a Jira query to CSV is reported on the new version', async () => {
    const store = createReceiptStore(memoryKv());
    assert.equal((await withSource(store, () => src('project = A')).saveReceipt(payload())).ok, true);
    const csvOnly = createReceiptHandlers({ preview: (p) => base.previewAmendedReceipt(p), store });
    const r = await csvOnly.saveReceipt(payload('\n2026-07-09,74'));
    assert.equal(r.ok, true);
    assert.equal(r.created, true);
    assert.match(r.warnings.join(' '), /data entered as CSV; version 1 used a Jira query/);
  });
  it('a save that would pass the source limit is refused, so the history stays readable', async () => {
    const store = createReceiptStore(memoryKv());
    let last;
    for (let i = 0; i < 21; i += 1) {
      const day = String(1 + i).padStart(2, '0');
      last = await withSource(store, () => src('project = A', i)).saveReceipt(payload(`\n2026-07-${day},7${i % 10}.${i}`));
      if (i < 20) assert.equal(last.ok, true, `save ${i}: ${JSON.stringify(last.error)}`);
    }
    assert.equal(last.ok, false);
    assert.equal(last.error.code, 'TOO_MANY_SOURCES');
  });
});

import { investigateReceipt } from '../src/engine/index.js';
describe('audit #14: a stated baseline the data does not confirm is flagged', () => {
  it('the investigation carries a caution, and the angle is offered to the AI', () => {
    const receipt = { fingerprint: 'f'.repeat(64), version: 1, contract: { minPoints: 3 },
      delivery: { status: 'completed', done: 3, total: 3, open: 0, addedAfterContract: 0, overdueOpen: 0, excluded: 0 },
      outcome: { status: 'achieved', direction: 'increase', target: 72, baseline: { value: 70.5, source: 'contract', points: 1, periodsCovered: 1 }, observation: { mean: 73.33, points: 3, periodsCovered: 3, expected: 3 }, preexistingTrend: null },
      commitments: null };
    const inv = investigateReceipt({ receipt, receiptVerified: true });
    const f = inv.findings.find((x) => x.id === 'baseline');
    assert.ok(f);
    assert.match(f.detail, /not confirmed by the data/);
  });
  it('the preview warns before saving', async () => {
    const p = payload();
    p.versions = p.versions.map((v) => ({ ...v, contract: { ...v.contract, baseline: { start: '2025-12-01', end: '2025-12-31', value: 60 } } }));
    const r = await base.previewAmendedReceipt(p);
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.match(r.warnings.join(' '), /does not confirm that starting level/);
  });
});

import { createDecisionHandlers } from '../forge-app/src/resolvers/decision-handlers.js';
import { createDecisionStore } from '../forge-app/src/decisions.js';
describe('a rewritten history is not a to-do list', () => {
  it('needs-attention skips it and decisions on it are refused', async () => {
    const kv = memoryKv();
    const old = createReceiptStore(kv, { legacyNoPromiseCheck: true });
    const h = createReceiptHandlers({ preview: (p) => base.previewAmendedReceipt(p), store: old });
    const single = (target, extra = '') => ({ ...payload(extra), versions: [{ approvedAt: '2026-03-31T10:00:00Z', contract: { ...amendmentDemo.versions[0].contract, target: { value: target } } }] });
    await h.saveReceipt(single(80));
    await h.saveReceipt(single(78, '\n2026-07-09,74'));
    const store = createReceiptStore(kv);
    const d = createDecisionHandlers({ store, decisions: createDecisionStore(kv), kv, jira: {} });
    const att = await d.listNeedsAttention();
    assert.equal(att.ok, true);
    assert.equal(att.items.length, 0);
    const r = await d.listInvestigations({ subjectId: 'R-1' });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'RECEIPT_NOT_VERIFIED');
  });
});
