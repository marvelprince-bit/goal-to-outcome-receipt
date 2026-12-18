import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { verifyProofPackage } from '../src/engine/index.js';
import { createHandlers } from '../forge-app/src/resolvers/handlers.js';
import { createReceiptHandlers } from '../forge-app/src/resolvers/receipt-handlers.js';
import { createReceiptStore, verifyReceipt } from '../forge-app/src/storage/receipt-store.js';
import { createForgeKv } from '../forge-app/src/storage/forge-kv.js';
import { amendmentDemo } from '../demo/amendment-demo.js';
import { memoryKv } from './kv-fixture.js';
import { fakeJira, jiraIssue, respond } from './jira-fixtures.js';

const csv = ['date,value', ...amendmentDemo.rows.map((p) => `${p.date},${p.value}`)].join('\n');
const jira = () =>
  fakeJira(Object.fromEntries(['GTOR-51', 'GTOR-52', 'GTOR-53'].map((k) => [k, respond(200, jiraIssue(k, { created: '2026-01-10T09:00:00.000+0000' }))])));
const payload = (over = {}) => ({
  subject: { id: 'DEMO-AMEND', name: 'Demo amended' },
  versions: amendmentDemo.versions.map(({ approvedAt, contract }) => ({ approvedAt, contract })),
  contractDate: amendmentDemo.contractDate,
  keys: ['GTOR-51', 'GTOR-52', 'GTOR-53'],
  csvText: csv,
  asOf: amendmentDemo.asOf,
  dataRecordedAt: amendmentDemo.dataRecordedAt,
  ...over,
});
const setup = (kvOpts) => {
  const kv = memoryKv(kvOpts);
  const store = createReceiptStore(kv);
  const base = createHandlers({ fetchIssueRaw: jira() });
  let t = 0;
  const h = createReceiptHandlers({ preview: (p) => base.previewAmendedReceipt(p), store, now: () => new Date(Date.UTC(2026, 6, 10, 12, t++)) });
  return { kv, store, h };
};
// A new target is a later amendment (version 3), never an edit of a version the saved receipt already records.
const withTarget = (n) => payload({ versions: [...payload().versions, { approvedAt: '2026-07-20T10:00:00Z', contract: { ...payload().versions[1].contract, target: { value: n } } }] });
const subject = { type: 'contract', id: 'DEMO-AMEND' };

describe('saved receipts: amended receipts and proof packages', () => {
  it('saves an amended receipt with a proof package that verifies', async () => {
    const { h, store } = setup();
    const r = await h.saveReceipt(payload());
    assert.equal(r.ok, true);
    assert.equal(r.created, true);
    assert.equal(r.receipt.schema, 'outcome-receipt/2');
    assert.equal(r.receipt.version, 1);
    const v = await store.getVersion(subject, 1);
    assert.equal(v.receiptCheck.ok, true, JSON.stringify(v.receiptCheck));
    assert.equal(v.proofCheck.ok, true, JSON.stringify(v.proofCheck));
    assert.equal(verifyProofPackage(v.proof).ok, true);
    assert.equal(v.proof.digests.proof, r.proofDigest);
  });

  it('saving the same inputs again creates no new version', async () => {
    const { h } = setup();
    const first = await h.saveReceipt(payload());
    const again = await h.saveReceipt(payload());
    assert.equal(again.ok, true);
    assert.equal(again.created, false);
    assert.equal(again.proofDigest, first.proofDigest, 'no-change save must report the stored proof digest');
    assert.equal(again.receipt.version, 1);
  });

  it('a changed promise becomes version 2 and its proof names version 1 proof as predecessor', async () => {
    const { h, store } = setup();
    const a = await h.saveReceipt(payload());
    const b = await h.saveReceipt(withTarget(75));
    assert.equal(b.created, true);
    assert.equal(b.receipt.version, 2);
    assert.equal(b.receipt.supersedes, a.receipt.receiptId);
    const v2 = await store.getVersion(subject, 2);
    assert.equal(v2.proof.inputs.previousProofDigest, a.proofDigest);
    assert.equal(v2.proofCheck.ok, true, JSON.stringify(v2.proofCheck));
    const hist = await store.history(subject);
    assert.equal(hist.allVerified, true);
    assert.deepEqual(hist.proofs.map((p) => p.ok), [true, true]);
  });

  it('detects an edited stored receipt', async () => {
    const { h, store, kv } = setup();
    await h.saveReceipt(payload());
    const key = 'receipt:contract:DEMO-AMEND:v1';
    const r = kv.data.get(key);
    r.verdict.outcome = 'not_achieved';
    const hist = await store.history(subject);
    assert.equal(hist.allVerified, false);
    assert.match(hist.integrity[0].problems.join(' '), /FINGERPRINT_MISMATCH|VERDICT_MISMATCH|HEADLINE_MISMATCH/);
    assert.equal(verifyReceipt(r).ok, false);
  });

  it('detects an edited headline and an edited promise history', async () => {
    const { h, kv } = setup();
    await h.saveReceipt(payload());
    const r = kv.data.get('receipt:contract:DEMO-AMEND:v1');
    const headlineEdit = { ...r, headline: 'Linked work is complete; the target outcome was observed.' };
    assert.match(verifyReceipt(headlineEdit).problems.join(' '), /HEADLINE_MISMATCH/);
    const hidden = JSON.parse(JSON.stringify(r));
    hidden.commitments.amendments = [];
    assert.match(verifyReceipt(hidden).problems.join(' '), /FINGERPRINT_MISMATCH/);
  });

  it('detects a tampered or missing proof, and a broken chain', async () => {
    const { h, store, kv } = setup();
    await h.saveReceipt(payload());
    await h.saveReceipt(withTarget(75));
    const p2 = kv.data.get('receipt:contract:DEMO-AMEND:v2').proofPackage;
    p2.inputs.previousProofDigest = 'f'.repeat(64);
    const bad = await store.getVersion(subject, 2);
    assert.equal(bad.proofCheck.ok, false);
    delete kv.data.get('receipt:contract:DEMO-AMEND:v1').proofPackage;
    const hist = await store.history(subject);
    assert.equal(hist.proofs[0].present, false);
    assert.equal(hist.proofs[0].ok, false);
  });

  it('refuses to save a version whose proof does not follow the previous one', async () => {
    const kv = memoryKv();
    const store = createReceiptStore(kv);
    const base = createHandlers({ fetchIssueRaw: jira() });
    // A writer that ignores the predecessor digest: each proof verifies on its own, but would not link the chain.
    const h = createReceiptHandlers({ preview: (p) => base.previewAmendedReceipt({ ...p, previousProofDigest: null }), store });
    assert.equal((await h.saveReceipt(payload())).ok, true);
    const r = await h.saveReceipt(withTarget(75));
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'VERSION_CONFLICT');
    assert.equal(kv.data.has('receipt:contract:DEMO-AMEND:v2'), false);
  });

  it('detects on read a chain that skips a version even when every proof is internally valid', async () => {
    const { h, store, kv } = setup();
    const base = createHandlers({ fetchIssueRaw: jira() });
    await h.saveReceipt(payload());
    await h.saveReceipt(withTarget(75));
    // Swap in a proof of the same receipt that names no predecessor, written behind the store's back.
    const unlinked = await base.previewAmendedReceipt({ ...withTarget(75), previousProofDigest: null });
    kv.data.get('receipt:contract:DEMO-AMEND:v2').proofPackage = unlinked.proof;
    const v2 = await store.getVersion(subject, 2);
    assert.equal(verifyProofPackage(v2.proof).ok, true);
    assert.equal(v2.proofCheck.ok, false);
    assert.match(v2.proofCheck.problems.join(' '), /chain is broken/);
    const hist = await store.history(subject);
    assert.deepEqual(hist.proofs.map((p) => p.ok), [true, false]);
  });

  it('detects a proof that belongs to a different receipt', async () => {
    const { h, store, kv } = setup();
    await h.saveReceipt(payload());
    await h.saveReceipt(withTarget(75));
    kv.data.get('receipt:contract:DEMO-AMEND:v2').proofPackage = JSON.parse(JSON.stringify(kv.data.get('receipt:contract:DEMO-AMEND:v1').proofPackage));
    const v2 = await store.getVersion(subject, 2);
    assert.equal(v2.proofCheck.ok, false);
    assert.match(v2.proofCheck.problems.join(' '), /different receipt/);
  });

  it('writes the version and its proof in one write, so neither can exist without the other', async () => {
    const { h, kv } = setup();
    await h.saveReceipt(payload());
    const order = kv.writes.map((w) => w[1]);
    assert.ok(!order.some((k) => k.endsWith(':proof')), 'no separate proof key');
    assert.ok(kv.data.get('receipt:contract:DEMO-AMEND:v1').proofPackage, 'proof embedded');
    const r = (await h.getReceiptHistory({ subjectId: 'DEMO-AMEND' })).receipts[0];
    assert.equal(r.proofPackage, undefined, 'the embedded proof is not returned as part of the receipt');
    assert.ok(order.indexOf('receipt:contract:DEMO-AMEND:v1') < order.indexOf('receipt:contract:DEMO-AMEND:index'));
  });

  it('storage failures save nothing and say so', async () => {
    const down = setup({ failGet: true });
    const r1 = await down.h.saveReceipt(payload());
    assert.equal(r1.ok, false);
    assert.equal(r1.error.code, 'STORAGE_UNAVAILABLE');
    const failing = setup({ failSet: true });
    const r2 = await failing.h.saveReceipt(payload());
    assert.equal(r2.error.code, 'STORAGE_UNAVAILABLE');
    assert.equal(failing.kv.data.size, 0);
  });

  it('losing a write race is a conflict, not a silent overwrite', async () => {
    const { h, kv } = setup({ loseRace: true });
    const r = await h.saveReceipt(payload());
    assert.equal(r.error.code, 'VERSION_CONFLICT');
    assert.equal(kv.data.size, 0);
  });

  it('refuses to save when Jira evidence is incomplete, and stores nothing', async () => {
    const kv = memoryKv();
    const bad = fakeJira({ 'GTOR-51': respond(200, jiraIssue('GTOR-51')), 'GTOR-52': respond(500, {}), 'GTOR-53': respond(200, jiraIssue('GTOR-53')) });
    const base = createHandlers({ fetchIssueRaw: bad });
    const h = createReceiptHandlers({ preview: (p) => base.previewAmendedReceipt(p), store: createReceiptStore(kv) });
    const r = await h.saveReceipt(payload());
    assert.equal(r.error.code, 'DELIVERY_EVIDENCE_INCOMPLETE');
    assert.equal(kv.data.size, 0);
  });

  it('validates the contract id and version number on reads', async () => {
    const { h } = setup();
    assert.equal((await h.getReceiptHistory({ subjectId: '' })).error.code, 'SUBJECT_MISSING');
    assert.equal((await h.getReceiptHistory({ subjectId: 'bad id!' })).error.code, 'SUBJECT_INVALID');
    assert.equal((await h.getSavedReceipt({ subjectId: 'X-1', version: 0 })).error.code, 'NOT_FOUND');
    assert.equal((await h.getSavedReceipt({ subjectId: 'X-1', version: 3 })).error.code, 'NOT_FOUND');
    const empty = await h.getReceiptHistory({ subjectId: 'NEVER-SAVED' });
    assert.equal(empty.ok, true);
    assert.deepEqual(empty.receipts, []);
  });

  it('save recomputes from inputs: a client-supplied receipt is ignored', async () => {
    const { h } = setup();
    const r = await h.saveReceipt({ ...payload(), receipt: { verdict: { outcome: 'achieved' }, fingerprint: 'forged' } });
    assert.notEqual(r.receipt.fingerprint, 'forged');
  });
});

describe('forge kv adapter', () => {
  const fakeKvs = (over = {}) => {
    const data = new Map();
    const calls = [];
    return {
      data,
      calls,
      async get(k) { calls.push(['get', k]); return data.get(k); },
      async set(k, v, o) {
        calls.push(['set', k, o]);
        if (over.throwOnSet) throw over.throwOnSet;
        if (o?.keyPolicy === 'FAIL_IF_EXISTS' && data.has(k)) throw new Error('KEY_ALREADY_EXISTS');
        data.set(k, v);
      },
    };
  };

  it('setIfAbsent writes once with FAIL_IF_EXISTS and reports false when the key exists', async () => {
    const store = fakeKvs();
    const kv = createForgeKv(store);
    assert.equal(await kv.setIfAbsent('a', { n: 1 }), true);
    assert.equal(await kv.setIfAbsent('a', { n: 2 }), false);
    assert.deepEqual(store.data.get('a'), { n: 1 });
    assert.equal(store.calls.find((c) => c[0] === 'set')[2].keyPolicy, 'FAIL_IF_EXISTS');
  });

  it('a real failure is raised again, not reported as a lost race', async () => {
    const kv = createForgeKv(fakeKvs({ throwOnSet: new Error('RATE_LIMIT_EXCEEDED') }));
    await assert.rejects(() => kv.setIfAbsent('a', 1), /RATE_LIMIT_EXCEEDED/);
  });

  it('get and set pass straight through', async () => {
    const store = fakeKvs();
    const kv = createForgeKv(store);
    await kv.set('k', { v: 1 });
    assert.deepEqual(await kv.get('k'), { v: 1 });
    assert.equal(await kv.get('missing'), undefined);
  });
});
