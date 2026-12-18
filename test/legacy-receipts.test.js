// Receipts saved by earlier versions of the app (before sealing and embedded proofs) must still be readable, must be
// reported as legacy rather than as tampered, and must accept new versions. The fixtures were written by the real v5
// and v8 code (tools/make-legacy-fixture.mjs), not hand-made. Each test here failed before the fix (2026-12-16).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHandlers } from '../forge-app/src/resolvers/handlers.js';
import { createReceiptHandlers } from '../forge-app/src/resolvers/receipt-handlers.js';
import { createReceiptStore } from '../forge-app/src/storage/receipt-store.js';
import { createAgentActions } from '../forge-app/src/rovo/actions.js';
import { amendmentDemo } from '../demo/amendment-demo.js';
import { memoryKv } from './kv-fixture.js';
import { fakeJira, jiraIssue, respond } from './jira-fixtures.js';

const KEYS = ['GTOR-51', 'GTOR-52'];
const csv = ['date,value', ...amendmentDemo.rows.map((p) => `${p.date},${p.value}`)].join('\n');
const payload = (target = null) => {
  const versions = amendmentDemo.versions.map(({ approvedAt, contract }) => ({ approvedAt, contract: JSON.parse(JSON.stringify(contract)) }));
  // The stored legacy history already records 75 as version 2. A new target is a later amendment (version 3), never an edit.
  if (target !== null) versions[1].contract.target.value = 75;
  if (target !== null) versions.push({ approvedAt: '2026-07-20T10:00:00Z', contract: { ...JSON.parse(JSON.stringify(versions[1].contract)), target: { value: target } } });
  return { subject: { id: 'LEGACY-1', name: 'Legacy' }, versions, contractDate: amendmentDemo.contractDate, keys: KEYS, csvText: csv, asOf: amendmentDemo.asOf, dataRecordedAt: amendmentDemo.dataRecordedAt };
};
const subject = { type: 'contract', id: 'LEGACY-1' };

function load(file, { canViewIssues } = {}) {
  const kv = memoryKv();
  for (const [k, v] of Object.entries(JSON.parse(readFileSync(new URL(`./fixtures/${file}`, import.meta.url), 'utf8')))) kv.data.set(k, v);
  const store = createReceiptStore(kv);
  const base = createHandlers({ fetchIssueRaw: fakeJira(Object.fromEntries(KEYS.map((k) => [k, respond(200, jiraIssue(k, { created: '2026-01-10T09:00:00.000+0000' }))]))) });
  const h = createReceiptHandlers({ preview: (p) => base.previewAmendedReceipt(p), store, canViewIssues });
  const agent = createAgentActions({ store, canViewIssues, getDeliveryEvidence: (p) => base.getDeliveryEvidence(p) });
  return { kv, store, h, agent };
}

for (const file of ['legacy-v5-storage.json', 'legacy-v8-storage.json']) {
  describe(`legacy receipts (${file})`, () => {
    it('are reported as legacy with readable notes; the old in-place edit of version 2 is flagged, not hidden', async () => {
      const { store } = load(file);
      const hist = await store.history(subject);
      assert.equal(hist.ok, true);
      // These fixtures were made by the old workflow, which re-saved contract version 2 with a different target (70, then
      // 75). That rewrite of an already recorded promise is exactly what is now refused, so it is reported (audit 2).
      assert.deepEqual(hist.integrity.map((i) => [i.ok, i.legacy]), [[true, true], [false, true]], JSON.stringify(hist.integrity));
      assert.match(hist.integrity[1].problems.join(' '), /PROMISE_REWRITTEN/);
      assert.equal(hist.chainVerified, false);
      assert.deepEqual(hist.proofs.map((p) => [p.ok, p.legacy]), [[true, true], [true, true]], JSON.stringify(hist.proofs));
      assert.match(hist.proofs[0].notes.join(' '), /0\.2\.0.*digests were checked/);
      assert.match(hist.integrity[0].notes.join(' '), /before sealing/);
    });

    it('still catch tampering: digests are checked with the engine that made them', async () => {
      const { kv, store } = load(file);
      const r = kv.data.get('receipt:contract:LEGACY-1:v1');
      r.limitations = ['The work caused the improvement.'];
      const v = await store.getVersion(subject, 1);
      assert.equal(v.proofCheck.ok, false, 'content no longer matches its legacy proof');
      kv.data.get('receipt:contract:LEGACY-1:v2:proof').receipt.attribution = 'Confirmed.';
      const v2 = await store.getVersion(subject, 2);
      assert.equal(v2.proofCheck.ok, false, 'an edited legacy proof fails its own digests');
    });

    it('accept a new version, chained to the legacy proof', async () => {
      const { h, store } = load(file);
      const r = await h.saveReceipt(payload(72));
      assert.equal(r.ok, true, JSON.stringify(r.error));
      assert.equal(r.receipt.version, 3);
      const hist = await store.history(subject);
      assert.deepEqual(hist.proofs.map((p) => p.ok), [true, true, true], JSON.stringify(hist.proofs));
      assert.equal(hist.integrity[2].legacy, false, 'the new version is sealed');
    });

    it('appear in the issue panel after the one-time link backfill', async () => {
      const { h } = load(file);
      const r = await h.getIssueReceipts({ issueKey: 'GTOR-51' });
      assert.equal(r.ok, true, JSON.stringify(r.error));
      assert.deepEqual(r.receipts.map((x) => x.contractId), ['LEGACY-1']);
    });

    it('stay behind the permission check', async () => {
      const { h } = load(file, { canViewIssues: async (keys) => ({ ok: true, allowed: !keys.includes('GTOR-52') }) });
      assert.equal((await h.getReceiptHistory({ subjectId: 'LEGACY-1' })).error.code, 'NOT_PERMITTED');
      assert.equal((await h.saveReceipt(payload(72))).error.code, 'NOT_PERMITTED');
    });
  });
}

describe('legacy rules cannot be used to slip past checks on current receipts', () => {
  it('a current receipt with its seal removed is still unsealed, not legacy', async () => {
    const { h, store, kv } = load('legacy-v5-storage.json');
    await h.saveReceipt(payload(72));
    delete kv.data.get('receipt:contract:LEGACY-1:v3').seal;
    const v = await store.getVersion(subject, 3);
    assert.equal(v.receiptCheck.legacy, false);
    assert.equal(v.receiptCheck.ok, false);
  });

  it('a current receipt with seal and embedded proof stripped is caught by the engine of its stray proof', async () => {
    const { h, store, kv } = load('legacy-v5-storage.json');
    await h.saveReceipt(payload(72));
    const rec = kv.data.get('receipt:contract:LEGACY-1:v3');
    // Strip both and move the proof beside it, so it looks like the old layout.
    kv.data.set('receipt:contract:LEGACY-1:v3:proof', rec.proofPackage);
    delete rec.proofPackage;
    delete rec.seal;
    const v = await store.getVersion(subject, 3);
    assert.equal(v.receiptCheck.legacy, false, 'a proof made by the current engine means the record is not legacy');
    assert.equal(v.receiptCheck.ok, false);
  });
});

describe('receipts saved by v9 to v16 (sealed, proof stored beside the version)', () => {
  it('verify fully, are not marked legacy, accept a new version and show in the panel', async () => {
    const { h, store } = load('sealed-v16-storage.json');
    const before = await store.history(subject);
    // Version 2 of this fixture rewrote the recorded version 2 target in place (old workflow): flagged, never verified.
    assert.deepEqual(before.integrity.map((i) => [i.ok, i.legacy]), [[true, false], [false, false]]);
    assert.match(before.integrity[1].problems.join(' '), /PROMISE_REWRITTEN/);
    assert.deepEqual(before.proofs.map((p) => [p.ok, p.legacy]), [[true, false], [true, false]]);
    const r = await h.saveReceipt(payload(72));
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.equal(r.receipt.version, 3);
    assert.deepEqual((await store.history(subject)).proofs.map((p) => p.ok), [true, true, true]);
    assert.deepEqual((await h.getIssueReceipts({ issueKey: 'GTOR-52' })).receipts.map((x) => x.contractId), ['LEGACY-1']);
  });

  it('still catch an edited proof stored beside the version', async () => {
    const { kv, store } = load('sealed-v16-storage.json');
    kv.data.get('receipt:contract:LEGACY-1:v1:proof').receipt.limitations = ['None.'];
    assert.equal((await store.getVersion(subject, 1)).proofCheck.ok, false);
  });
});

describe('engine upgrades never turn honest receipts red', () => {
  it('a sealed receipt made by engine 0.3.0 checks out under the current engine, noted as not replayed', async () => {
    const { store } = load('sealed-v16-storage.json');
    const v = await store.getVersion(subject, 1);
    assert.equal(v.proofCheck.ok, true, JSON.stringify(v.proofCheck));
    assert.equal(v.proofCheck.olderEngine, true);
    assert.equal(v.proofCheck.legacy, false, 'sealed records are not called legacy');
    assert.match(v.proofCheck.notes.join(' '), /0\.3\.0.*cannot replay/);
  });

  it('a proof claiming an engine that never existed gets no allowance', async () => {
    const { kv, store } = load('sealed-v16-storage.json');
    kv.data.get('receipt:contract:LEGACY-1:v1:proof').engine = 'outcome-receipt-engine/9.9.9';
    assert.equal((await store.getVersion(subject, 1)).proofCheck.ok, false);
  });

  it('the command-line verifier agrees with the app', async () => {
    const { execFileSync } = await import('node:child_process');
    const { writeFileSync, mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'gtor-'));
    const proof = JSON.parse(readFileSync(new URL('./fixtures/sealed-v16-storage.json', import.meta.url), 'utf8'))['receipt:contract:LEGACY-1:v1:proof'];
    const run = (obj) => {
      const f = join(dir, `p${Math.random()}.json`);
      writeFileSync(f, JSON.stringify(obj));
      try {
        return { code: 0, out: execFileSync('node', [new URL('../tools/verify-receipt.mjs', import.meta.url).pathname, f], { encoding: 'utf8' }) };
      } catch (e) {
        return { code: e.status, out: e.stdout };
      }
    };
    const good = run(proof);
    assert.equal(good.code, 0);
    assert.match(good.out, /DIGESTS VERIFIED, NOT RECOMPUTED/);
    assert.equal(run({ ...proof, receipt: { ...proof.receipt, limitations: ['x'] } }).code, 1);
    assert.equal(run({ ...proof, engine: 'outcome-receipt-engine/9.9.9' }).code, 1);
  });
});
