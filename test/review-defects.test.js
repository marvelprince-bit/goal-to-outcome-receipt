// Regression tests for defects found in an independent review (2026-12-16). Each test failed before its fix.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeOutcome, OUTCOME_STATUS } from '../src/engine/index.js';
import { createHandlers } from '../forge-app/src/resolvers/handlers.js';
import { createReceiptHandlers } from '../forge-app/src/resolvers/receipt-handlers.js';
import { createReceiptStore, verifyReceipt } from '../forge-app/src/storage/receipt-store.js';
import { createAgentActions } from '../forge-app/src/rovo/actions.js';
import { amendmentDemo } from '../demo/amendment-demo.js';
import { memoryKv } from './kv-fixture.js';
import { fakeJira, jiraIssue, respond } from './jira-fixtures.js';

const KEYS = ['GTOR-51', 'GTOR-52'];
const csv = ['date,value', ...amendmentDemo.rows.map((p) => `${p.date},${p.value}`)].join('\n');
const payload = (id = 'R-1') => ({
  subject: { id, name: 'Review' },
  versions: amendmentDemo.versions.map(({ approvedAt, contract }) => ({ approvedAt, contract })),
  contractDate: amendmentDemo.contractDate,
  keys: KEYS,
  csvText: csv,
  asOf: amendmentDemo.asOf,
  dataRecordedAt: amendmentDemo.dataRecordedAt,
});
const jira = () => fakeJira(Object.fromEntries(KEYS.map((k) => [k, respond(200, jiraIssue(k, { created: '2026-01-10T09:00:00.000+0000' }))])));
function setup({ canViewIssues } = {}) {
  const kv = memoryKv();
  const store = createReceiptStore(kv);
  const base = createHandlers({ fetchIssueRaw: jira() });
  const h = createReceiptHandlers({ preview: (p) => base.previewAmendedReceipt(p), store, canViewIssues });
  const agent = createAgentActions({ store, canViewIssues, getDeliveryEvidence: (p) => base.getDeliveryEvidence(p) });
  return { kv, store, h, agent };
}
const subject = { type: 'contract', id: 'R-1' };

describe('review defect 1: limitations, attribution and timestamps are covered', () => {
  for (const [field, edit] of [
    ['limitations', (r) => { r.limitations = ['The work caused the improvement.']; }],
    ['attribution', (r) => { r.attribution = 'Attribution assessed and confirmed.'; }],
    ['createdAt', (r) => { r.createdAt = '2026-01-01T00:00:00.000Z'; }],
    ['supersedes', (r) => { r.supersedes = 'contract:R-1:v9'; }],
  ]) {
    it(`editing ${field} fails verification`, async () => {
      const { kv, h, store } = setup();
      await h.saveReceipt(payload());
      edit(kv.data.get('receipt:contract:R-1:v1'));
      const hist = await store.history(subject);
      assert.equal(hist.allVerified, false);
      assert.match(hist.integrity[0].problems.join(' '), /SEAL_MISMATCH/);
    });
  }

  it('removing the seal is not a way around it', async () => {
    const { kv, h } = setup();
    await h.saveReceipt(payload());
    const r = kv.data.get('receipt:contract:R-1:v1');
    delete r.seal;
    r.limitations = [];
    assert.match(verifyReceipt(r).problems.join(' '), /UNSEALED/);
  });

  it('the proof catches limitations edited together with a recomputed seal', async () => {
    const { kv, h, store } = setup();
    await h.saveReceipt(payload());
    const { sealReceipt } = await import('../forge-app/src/storage/receipt-store.js');
    const r = kv.data.get('receipt:contract:R-1:v1');
    const forged = sealReceipt({ ...r, limitations: ['Nothing to see here.'] });
    kv.data.set('receipt:contract:R-1:v1', { ...forged, proofPackage: r.proofPackage });
    const v = await store.getVersion(subject, 1);
    assert.equal(v.receiptCheck.ok, true, 'the forger recomputed the seal');
    assert.equal(v.proofCheck.ok, false);
    assert.match(v.proofCheck.problems.join(' '), /differs from what its proof recomputes: limitations/);
  });
});

describe('review defect 2: an interrupted save does not block later saves', () => {
  it('a crash during the version write leaves nothing behind, and the next save succeeds', async () => {
    const { kv, h, store } = setup();
    const orig = kv.setIfAbsent;
    kv.setIfAbsent = async (k, v) => {
      if (k === 'receipt:contract:R-1:v1') throw new Error('crash');
      return orig(k, v);
    };
    const failed = await h.saveReceipt(payload());
    assert.equal(failed.ok, false);
    assert.equal(failed.error.code, 'STORAGE_UNAVAILABLE');
    assert.deepEqual([...kv.data.keys()].filter((k) => k.startsWith('receipt:')), [], 'truly nothing was saved');
    kv.setIfAbsent = orig;
    const r = await h.saveReceipt(payload());
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.equal(r.receipt.version, 1);
    const v = await store.getVersion(subject, 1);
    assert.equal(v.proofCheck.ok, true, JSON.stringify(v.proofCheck));
  });

  it('a stray proof from the old layout is ignored once a version embeds its own', async () => {
    const { kv, h, store } = setup();
    kv.data.set('receipt:contract:R-1:v1:proof', { schema: 'junk' });
    assert.equal((await h.saveReceipt(payload())).ok, true);
    assert.equal((await store.getVersion(subject, 1)).proofCheck.ok, true);
  });

  it('a real competing save still loses at the version key', async () => {
    const { kv, h } = setup();
    await h.saveReceipt(payload());
    const v1 = kv.data.get('receipt:contract:R-1:v1');
    // Pretend another writer already holds v2 with its proof.
    kv.data.set('receipt:contract:R-1:v2:proof', { other: true });
    kv.data.set('receipt:contract:R-1:v2', { ...v1, version: 2 });
    const p = payload();
    p.versions[1].contract.target.value = 75;
    const r = await h.saveReceipt(p);
    assert.equal(r.ok, false);
  });
});

describe('review defect 3: coverage counts periods, not rows', () => {
  const contract = amendmentDemo.versions[0].contract;
  it('three readings in one month do not stand in for three months', () => {
    const series = [
      { date: '2026-01-05', value: 64 }, { date: '2026-02-05', value: 65 }, { date: '2026-03-05', value: 66 },
      { date: '2026-04-02', value: 90 }, { date: '2026-04-10', value: 91 }, { date: '2026-04-20', value: 92 },
    ];
    const o = computeOutcome({ contract, series, asOf: '2026-07-10' });
    assert.equal(o.status, OUTCOME_STATUS.INSUFFICIENT);
    assert.equal(o.observation.points, 3);
    assert.equal(o.observation.periodsCovered, 1);
    assert.ok(o.reasons.some((x) => /data in 1 month;/.test(x)));
  });
  it('a baseline crowded into one month is not trusted either', () => {
    const series = [
      { date: '2026-01-02', value: 64 }, { date: '2026-01-03', value: 65 }, { date: '2026-01-04', value: 66 },
      { date: '2026-04-01', value: 71 }, { date: '2026-05-01', value: 72 }, { date: '2026-06-01', value: 90 },
    ];
    const o = computeOutcome({ contract, series, asOf: '2026-07-10' });
    assert.equal(o.status, OUTCOME_STATUS.INSUFFICIENT);
    assert.ok(o.reasons.some((x) => /baseline has data in 1 month/.test(x)));
  });
  it('one reading per month still counts fully', () => {
    const o = computeOutcome({ contract, series: amendmentDemo.rows, asOf: '2026-07-10' });
    assert.equal(o.observation.periodsCovered, 3);
    assert.equal(o.observation.missingRatio, 0);
  });
});

describe('review defect 5: a failed index update does not hide a saved receipt', () => {
  it('reports the save honestly, and history and listing still find it', async () => {
    const { kv, h, store, agent } = setup();
    const orig = kv.set;
    kv.set = async (k, v) => {
      if (k.endsWith(':index')) throw new Error('index down');
      return orig(k, v);
    };
    const r = await h.saveReceipt(payload());
    kv.set = orig;
    assert.equal(r.ok, true);
    assert.equal(r.created, true);
    assert.match(r.warnings.join(' '), /index update failed/);
    assert.equal((await store.history(subject)).receipts.length, 1);
    assert.deepEqual((await agent.listReceipts()).contracts.map((c) => c.contractId), ['R-1']);
  });
});

describe('review: reads follow the reader\'s Jira permissions', () => {
  const only = (allowed) => async (keys) => ({ ok: true, allowed: keys.every((k) => allowed.includes(k)) });

  it('a reader who can see all linked work gets the receipt', async () => {
    const { h, agent } = setup({ canViewIssues: only(KEYS) });
    await h.saveReceipt(payload());
    assert.equal((await h.getReceiptHistory({ subjectId: 'R-1' })).ok, true);
    assert.equal((await h.getSavedReceipt({ subjectId: 'R-1', version: 1 })).ok, true);
    assert.equal((await agent.getReceipt({ contractId: 'R-1' })).ok, true);
  });

  it('a reader missing one linked issue is refused everywhere, without naming it', async () => {
    const { h, agent } = setup({ canViewIssues: only(['GTOR-51']) });
    await h.saveReceipt(payload());
    for (const r of [await h.getReceiptHistory({ subjectId: 'R-1' }), await h.getSavedReceipt({ subjectId: 'R-1', version: 1 }), await agent.getReceipt({ contractId: 'R-1' })]) {
      assert.equal(r.error.code, 'NOT_PERMITTED');
      assert.doesNotMatch(r.error.message, /GTOR/);
    }
    const list = await agent.listReceipts();
    assert.equal(list.count, 0);
  });

  it('a failed permission check hides the receipt instead of showing it', async () => {
    const { h } = setup({ canViewIssues: async () => ({ ok: false }) });
    await h.saveReceipt(payload());
    assert.equal((await h.getReceiptHistory({ subjectId: 'R-1' })).error.code, 'PERMISSION_CHECK_FAILED');
    const throws = setup({ canViewIssues: async () => { throw new Error('jira down'); } });
    await throws.h.saveReceipt(payload());
    assert.equal((await throws.h.getReceiptHistory({ subjectId: 'R-1' })).error.code, 'PERMISSION_CHECK_FAILED');
  });

  it('a version with no proof cannot be shown, because its linked work is unknown', async () => {
    const { kv, h } = setup({ canViewIssues: only(KEYS) });
    await h.saveReceipt(payload());
    delete kv.data.get('receipt:contract:R-1:v1').proofPackage;
    assert.equal((await h.getReceiptHistory({ subjectId: 'R-1' })).error.code, 'PERMISSION_CHECK_FAILED');
  });
});
