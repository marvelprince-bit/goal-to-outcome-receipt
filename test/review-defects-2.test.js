// Regression tests for the second independent review (2026-12-16). Each reproduces a reported defect in v16 and
// failed there; the legacy-receipt defect is covered in legacy-receipts.test.js.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHandlers } from '../forge-app/src/resolvers/handlers.js';
import { createReceiptHandlers } from '../forge-app/src/resolvers/receipt-handlers.js';
import { createReceiptStore } from '../forge-app/src/storage/receipt-store.js';
import { amendmentDemo } from '../demo/amendment-demo.js';
import { memoryKv } from './kv-fixture.js';
import { fakeJira, jiraIssue, respond } from './jira-fixtures.js';

const ALL = ['GTOR-51', 'GTOR-52', 'GTOR-53'];
const csv = ['date,value', ...amendmentDemo.rows.map((p) => `${p.date},${p.value}`)].join('\n');
const payload = (id = 'R-1', keys = ['GTOR-51', 'GTOR-52'], target = null) => {
  const versions = amendmentDemo.versions.map(({ approvedAt, contract }) => ({ approvedAt, contract: JSON.parse(JSON.stringify(contract)) }));
  // `target` only makes the saved data differ (a different extra row), so the two saves have different fingerprints.
  // It never edits a contract version the saved receipt already records: that is refused as a changed promise.
  const csvText = target === null ? csv : `${csv}\n2026-05-${String(target % 28 + 1).padStart(2, '0')},${target}`;
  return { subject: { id, name: id }, versions, contractDate: amendmentDemo.contractDate, keys, csvText, asOf: amendmentDemo.asOf, dataRecordedAt: amendmentDemo.dataRecordedAt };
};
const base = createHandlers({ fetchIssueRaw: fakeJira(Object.fromEntries(ALL.map((k) => [k, respond(200, jiraIssue(k, { created: '2026-01-10T09:00:00.000+0000' }))]))) });
const preview = (p) => base.previewAmendedReceipt(p);
const subject = { type: 'contract', id: 'R-1' };

describe('review 2, defect: two saves at once break the proof chain', () => {
  it('the later save is recomputed against the version that landed first, and the chain stays intact', async () => {
    const kv = memoryKv();
    const store = createReceiptStore(kv);
    let release;
    const held = new Promise((r) => { release = r; });
    let first = true;
    const slow = async (p) => {
      const r = await preview(p);
      if (first) { first = false; await held; }
      return r;
    };
    const a = createReceiptHandlers({ preview: slow, store });
    const b = createReceiptHandlers({ preview, store });
    await b.saveReceipt(payload());
    const pending = a.saveReceipt(payload('R-1', undefined, 75)); // reads v1 as predecessor, then waits
    await new Promise((r) => setTimeout(r, 10));
    await b.saveReceipt(payload('R-1', undefined, 74)); // lands v2 meanwhile
    release();
    const ra = await pending;
    assert.equal(ra.ok, true, JSON.stringify(ra.error));
    assert.equal(ra.receipt.version, 3);
    const hist = await store.history(subject);
    assert.deepEqual(hist.proofs.map((p) => p.ok), [true, true, true], JSON.stringify(hist.proofs.map((p) => p.problems)));
  });
});

describe('review 2, defect: anyone could add versions to a restricted contract', () => {
  it('someone who cannot see the contract\'s linked work cannot append to it', async () => {
    const store = createReceiptStore(memoryKv());
    const owner = createReceiptHandlers({ preview, store, canViewIssues: async () => ({ ok: true, allowed: true }) });
    await owner.saveReceipt(payload());
    const outsider = createReceiptHandlers({ preview, store, canViewIssues: async (keys) => ({ ok: true, allowed: keys.every((k) => k === 'GTOR-53') }) });
    const r = await outsider.saveReceipt(payload('R-1', ['GTOR-53']));
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'NOT_PERMITTED');
    assert.doesNotMatch(r.error.message, /GTOR-5[12]/, 'the hidden issues are not named');
    assert.equal((await store.history(subject)).receipts.length, 1);
  });

  it('a failed permission check also blocks the append', async () => {
    const store = createReceiptStore(memoryKv());
    await createReceiptHandlers({ preview, store }).saveReceipt(payload());
    const h = createReceiptHandlers({ preview, store, canViewIssues: async () => { throw new Error('jira down'); } });
    assert.equal((await h.saveReceipt(payload('R-1', undefined, 75))).error.code, 'PERMISSION_CHECK_FAILED');
  });

  it('a brand new contract can still be saved by anyone allowed to run the app', async () => {
    const h = createReceiptHandlers({ preview, store: createReceiptStore(memoryKv()), canViewIssues: async () => ({ ok: true, allowed: false }) });
    assert.equal((await h.saveReceipt(payload('NEW-1'))).ok, true);
  });
});

describe('review 2, defect: an interrupted save could report "nothing saved" and leave a broken version', () => {
  it('when a stray proof exists and the write around it crashes, the outcome is honest and later saves work', async () => {
    const kv = memoryKv();
    const store = createReceiptStore(kv);
    const h = createReceiptHandlers({ preview, store });
    kv.data.set('receipt:contract:R-1:v1:proof', { orphan: true, inputs: {}, digests: { proof: 'x' } });
    const set = kv.set;
    kv.set = async (k, v) => { if (k.endsWith(':v1:proof')) throw new Error('crash'); return set(k, v); };
    const r1 = await h.saveReceipt(payload());
    kv.set = set;
    if (!r1.ok) assert.equal(kv.data.has('receipt:contract:R-1:v1'), false, 'a save reported as failed must not exist');
    const r2 = await h.saveReceipt(payload('R-1', undefined, 75));
    assert.equal(r2.ok, true, JSON.stringify(r2.error));
    const hist = await store.history(subject);
    assert.ok(hist.proofs.every((p) => p.ok), JSON.stringify(hist.proofs.map((p) => p.problems)));
  });

  it('when the index write fails after the version is saved, the save is reported as saved', async () => {
    const kv = memoryKv();
    const h = createReceiptHandlers({ preview, store: createReceiptStore(kv) });
    const set = kv.set;
    kv.set = async (k, v) => { if (k.endsWith(':index')) throw new Error('crash'); return set(k, v); };
    const r = await h.saveReceipt(payload());
    assert.equal(r.ok, true);
    assert.match(r.warnings.join(' '), /index update failed/);
  });
});

describe('review 2, defect: older receipts vanished from the issue panel once a newer one was indexed', () => {
  it('a receipt saved before links existed stays visible after a newer receipt is linked', async () => {
    const kv = memoryKv();
    const h = createReceiptHandlers({ preview, store: createReceiptStore(kv) });
    await h.saveReceipt(payload('OLD-1', ['GTOR-51']));
    for (const k of [...kv.data.keys()]) if (k.startsWith('link:')) kv.data.delete(k); // as saved by an older version
    await h.saveReceipt(payload('NEW-1', ['GTOR-51']));
    const r = await h.getIssueReceipts({ issueKey: 'GTOR-51' });
    assert.deepEqual(r.receipts.map((x) => x.contractId).sort(), ['NEW-1', 'OLD-1']);
  });
});

describe('review 2: a record too large for Forge storage is refused before writing', () => {
  it('reports RECEIPT_TOO_LARGE and saves nothing', async () => {
    const kv = memoryKv();
    const store = createReceiptStore(kv);
    const r = await preview(payload());
    r.proof.inputs.padding = 'x'.repeat(240 * 1024);
    const saved = await store.append(r.receipt, '2026-12-16T00:00:00.000Z', r.proof);
    assert.equal(saved.error.code, 'RECEIPT_TOO_LARGE');
    assert.equal([...kv.data.keys()].some((k) => k.startsWith('receipt:')), false);
  });
});

describe('saved receipts list', () => {
  it('lists only receipts whose linked work the reader can see, newest first, with plain summaries', async () => {
    const store = createReceiptStore(memoryKv());
    let t = Date.UTC(2026, 11, 16, 9);
    const writer = createReceiptHandlers({ preview, store, now: () => new Date((t += 60000)) });
    await writer.saveReceipt(payload('OPEN-1', ['GTOR-51']));
    await writer.saveReceipt(payload('SECRET-1', ['GTOR-52']));
    await writer.saveReceipt(payload('OPEN-2', ['GTOR-53']));
    const reader = createReceiptHandlers({ preview, store, canViewIssues: async (keys) => ({ ok: true, allowed: !keys.includes('GTOR-52') }) });
    const r = await reader.listSavedReceipts();
    assert.equal(r.ok, true);
    assert.deepEqual(r.receipts.map((x) => x.contractId), ['OPEN-2', 'OPEN-1']);
    assert.doesNotMatch(JSON.stringify(r), /SECRET/);
    assert.equal(r.receipts[0].verification.receiptVerified, true);
    assert.equal(typeof r.receipts[0].verdictLabel.outcome, 'string');
  });

  it('a failed permission check hides everything rather than showing it', async () => {
    const store = createReceiptStore(memoryKv());
    await createReceiptHandlers({ preview, store }).saveReceipt(payload('OPEN-1', ['GTOR-51']));
    const reader = createReceiptHandlers({ preview, store, canViewIssues: async () => { throw new Error('jira down'); } });
    assert.deepEqual((await reader.listSavedReceipts()).receipts, []);
  });
});
