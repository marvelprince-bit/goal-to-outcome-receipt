// Regression tests for the third independent review (2026-12-16). Each reproduces a reported defect in v21 and
// failed there before the fix.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHandlers } from '../forge-app/src/resolvers/handlers.js';
import { createReceiptHandlers } from '../forge-app/src/resolvers/receipt-handlers.js';
import { createReceiptStore } from '../forge-app/src/storage/receipt-store.js';
import { amendmentDemo } from '../demo/amendment-demo.js';
import { memoryKv } from './kv-fixture.js';
import { fakeJira, jiraIssue, respond } from './jira-fixtures.js';

const ALL = ['GTOR-51', 'GTOR-52', 'GTOR-53', 'GTOR-54'];
const csv = ['date,value', ...amendmentDemo.rows.map((p) => `${p.date},${p.value}`)].join('\n');
const payload = (id = 'R-1', keys = ['GTOR-51', 'GTOR-52'], target = null) => {
  const versions = amendmentDemo.versions.map(({ approvedAt, contract }) => ({ approvedAt, contract: JSON.parse(JSON.stringify(contract)) }));
  if (target !== null) versions[1].contract.target.value = target;
  return { subject: { id, name: id }, versions, contractDate: amendmentDemo.contractDate, keys, csvText: csv, asOf: amendmentDemo.asOf, dataRecordedAt: amendmentDemo.dataRecordedAt };
};
const jiraWith = (overrides = {}) =>
  createHandlers({
    fetchIssueRaw: fakeJira(
      Object.fromEntries(ALL.map((k) => [k, respond(200, jiraIssue(k, { created: '2026-01-10T09:00:00.000+0000', ...(overrides[k] ?? {}) }))])),
    ),
  });
const base = jiraWith();
const preview = (p) => base.previewAmendedReceipt(p);
const subject = { type: 'contract', id: 'R-1' };
const sees = (allowed) => async (keys) => ({ ok: true, allowed: keys.every((k) => allowed.includes(k)) });

/** A preview whose first call waits until released, to open a window between reading storage and writing it. */
function heldPreview(inner = preview) {
  let release;
  const held = new Promise((r) => { release = r; });
  let first = true;
  const fn = async (p) => {
    const r = await inner(p);
    if (first) { first = false; await held; }
    return r;
  };
  return { fn, release: () => release() };
}
const tick = () => new Promise((r) => setTimeout(r, 10));

describe('review 3, defect: a concurrent writer could skip the permission check', () => {
  it('a save that started before someone else created the contract is re-checked before it retries', async () => {
    const store = createReceiptStore(memoryKv());
    const owner = createReceiptHandlers({ preview, store, canViewIssues: sees(['GTOR-51', 'GTOR-52']) });
    const h = heldPreview();
    const outsider = createReceiptHandlers({ preview: h.fn, store, canViewIssues: sees(['GTOR-53']) });
    const pending = outsider.saveReceipt(payload('R-1', ['GTOR-53'])); // contract empty: passes the gate, then waits
    await tick();
    const o = await owner.saveReceipt(payload('R-1', ['GTOR-51', 'GTOR-52'])); // owner creates version 1
    assert.equal(o.ok, true);
    h.release();
    const r = await pending;
    assert.equal(r.ok, false, 'the outsider must not add a version');
    assert.equal(r.error.code, 'NOT_PERMITTED');
    assert.doesNotMatch(r.error.message, /GTOR-5[12]/);
    const hist = await store.history(subject);
    assert.equal(hist.receipts.length, 1);
    assert.equal((await owner.getReceiptHistory({ subjectId: 'R-1' })).ok, true, 'the owner keeps access');
  });
});

describe('review 3, defect: a duplicate save racing the first save reported no proof digest', () => {
  it('returns the digest of the proof actually stored', async () => {
    const store = createReceiptStore(memoryKv());
    const h = heldPreview();
    const a = createReceiptHandlers({ preview: h.fn, store });
    const b = createReceiptHandlers({ preview, store });
    const pending = a.saveReceipt(payload()); // reads "no predecessor", then waits
    await tick();
    const rb = await b.saveReceipt(payload()); // identical save lands first
    h.release();
    const ra = await pending;
    assert.equal(ra.ok, true);
    assert.equal(ra.created, false);
    const stored = (await store.history(subject)).proofs[0].digest;
    assert.match(stored, /^[0-9a-f]{64}$/);
    assert.equal(rb.proofDigest, stored);
    assert.equal(ra.proofDigest, stored, 'the duplicate save must report the stored proof digest, not null');
  });
});

describe('review 3, defect: a failed link write hid a saved receipt from the issue panel for good', () => {
  it('the panel recovers the receipt once storage works again', async () => {
    const kv = memoryKv();
    const store = createReceiptStore(kv);
    const rh = createReceiptHandlers({ preview, store, canViewIssues: async () => ({ ok: true, allowed: true }) });
    await rh.saveReceipt(payload('OTHER', ['GTOR-54']));
    assert.equal((await rh.getIssueReceipts({ issueKey: 'GTOR-54' })).receipts.length, 1); // the one-time backfill has now run
    // Link writes fail for this one save only (a temporary storage failure).
    const realSet = kv.set;
    kv.set = async (key, value) => {
      if (key.startsWith('link:issue:')) throw new Error('temporary failure');
      return realSet(key, value);
    };
    const saved = await rh.saveReceipt(payload('R-1', ['GTOR-51', 'GTOR-52']));
    kv.set = realSet;
    assert.equal(saved.ok, true);
    assert.ok(saved.warnings?.length > 0, 'the failure is reported as a warning');
    const panel = await rh.getIssueReceipts({ issueKey: 'GTOR-51' });
    assert.equal(panel.ok, true);
    assert.deepEqual(panel.receipts.map((x) => x.contractId), ['R-1']);
  });

  it('does not report recovery as done while storage is still failing', async () => {
    const kv = memoryKv();
    const store = createReceiptStore(kv);
    const rh = createReceiptHandlers({ preview, store, canViewIssues: async () => ({ ok: true, allowed: true }) });
    await rh.saveReceipt(payload('OTHER', ['GTOR-54']));
    await rh.getIssueReceipts({ issueKey: 'GTOR-54' });
    const realSet = kv.set;
    kv.set = async (key, value) => {
      if (key.startsWith('link:issue:')) throw new Error('still failing');
      return realSet(key, value);
    };
    await rh.saveReceipt(payload('R-1', ['GTOR-51']));
    await rh.getIssueReceipts({ issueKey: 'GTOR-51' }); // repair attempt fails, marker must stay
    kv.set = realSet;
    const panel = await rh.getIssueReceipts({ issueKey: 'GTOR-51' });
    assert.deepEqual(panel.receipts.map((x) => x.contractId), ['R-1']);
  });
});

describe('review 3, defect: changing the linked Jira work without changing the counts kept the old evidence', () => {
  it('swapping one done issue for another done issue creates a new version linked to the new work', async () => {
    const store = createReceiptStore(memoryKv());
    const rh = createReceiptHandlers({ preview, store });
    const v1 = await rh.saveReceipt(payload('R-1', ['GTOR-51', 'GTOR-52']));
    const v2 = await rh.saveReceipt(payload('R-1', ['GTOR-51', 'GTOR-53']));
    assert.equal(v1.receipt.version, 1);
    assert.equal(v2.created, true, 'different evidence must give a new version');
    assert.equal(v2.receipt.version, 2);
    const hist = await store.history(subject);
    assert.ok(hist.linked.keys.includes('GTOR-53'));
    assert.deepEqual(hist.proofs.map((p) => p.ok), [true, true]);
  });

  it('the same issues with their done and open states swapped also count as new evidence', async () => {
    const store = createReceiptStore(memoryKv());
    const first = jiraWith({ 'GTOR-52': { category: 'indeterminate' } });
    const second = jiraWith({ 'GTOR-51': { category: 'indeterminate' } });
    const a = createReceiptHandlers({ preview: (p) => first.previewAmendedReceipt(p), store });
    const b = createReceiptHandlers({ preview: (p) => second.previewAmendedReceipt(p), store });
    await a.saveReceipt(payload('R-1', ['GTOR-51', 'GTOR-52']));
    const r = await b.saveReceipt(payload('R-1', ['GTOR-51', 'GTOR-52']));
    assert.equal(r.created, true);
  });

  it('identical evidence still does not create a new version', async () => {
    const store = createReceiptStore(memoryKv());
    const rh = createReceiptHandlers({ preview, store });
    await rh.saveReceipt(payload('R-1', ['GTOR-51', 'GTOR-52']));
    const again = await rh.saveReceipt(payload('R-1', ['GTOR-52', 'GTOR-51'])); // same work, different order
    assert.equal(again.created, false);
  });
});

describe('review 4, defect: "save again" did not restore links when the repair marker also failed', () => {
  it('saving the same receipt again writes the missing links', async () => {
    const kv = memoryKv();
    const store = createReceiptStore(kv);
    const rh = createReceiptHandlers({ preview, store, canViewIssues: async () => ({ ok: true, allowed: true }) });
    await rh.saveReceipt(payload('OTHER', ['GTOR-54']));
    await rh.getIssueReceipts({ issueKey: 'GTOR-54' }); // the one-time backfill has run
    const realSet = kv.set;
    kv.set = async (key, value) => {
      if (key.startsWith('link:')) throw new Error('links and marker both fail');
      return realSet(key, value);
    };
    const first = await rh.saveReceipt(payload('R-1', ['GTOR-51']));
    kv.set = realSet;
    assert.equal(first.ok, true);
    assert.match(first.warnings.join(' '), /save it again/);
    assert.deepEqual((await rh.getIssueReceipts({ issueKey: 'GTOR-51' })).receipts, [], 'missing before the second save');
    const again = await rh.saveReceipt(payload('R-1', ['GTOR-51']));
    assert.equal(again.ok, true);
    assert.equal(again.created, false, 'no new version');
    const panel = await rh.getIssueReceipts({ issueKey: 'GTOR-51' });
    assert.deepEqual(panel.receipts.map((x) => x.contractId), ['R-1']);
  });
});
