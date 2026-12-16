import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildReceiptCore, computeDelivery, computeOutcome, parseSeriesCsv } from '../src/engine/index.js';
import { createReceiptStore, validateSubject, verifyReceipt } from '../forge-app/src/storage/receipt-store.js';
import { createReceiptHandlers } from '../forge-app/src/resolvers/receipt-handlers.js';
import { createHandlers } from '../forge-app/src/resolvers/handlers.js';
import { retention } from './fixtures.js';
import { fakeJira, jiraIssue, respond } from './jira-fixtures.js';
import { memoryKv } from './kv-fixture.js';

const doneIssues = [{ key: 'PROJ-1', statusCategory: 'done', resolution: 'Done' }];

function makeCore({ hash = 'h1', id = 'RET-1', issues = doneIssues, asOf = retention.asOf } = {}) {
  const outcome = computeOutcome({ contract: retention.contract, series: retention.series, asOf });
  const delivery = computeDelivery({ issues, contractDate: '2026-01-01', asOf });
  return buildReceiptCore({
    subject: { type: 'contract', id, name: 'Improve retention' },
    contract: retention.contract,
    delivery,
    outcome,
    dataset: { hash, rowCount: retention.series.length },
  });
}

const T1 = '2026-10-15T12:00:00.000Z';
const T2 = '2026-10-20T12:00:00.000Z';

describe('validateSubject', () => {
  it('accepts normal subjects and rejects anything that could break key layout', () => {
    assert.equal(validateSubject({ type: 'contract', id: 'RET-1' }).ok, true);
    for (const bad of [
      { type: 'contract', id: 'a:b' },
      { type: 'contract', id: '' },
      { type: 'contract', id: 'has space' },
      { type: 'contract', id: 'x'.repeat(65) },
      { type: 'Contract', id: 'ok' },
      { type: 'contract' },
      null,
    ]) {
      assert.equal(validateSubject(bad).error.code, 'SUBJECT_INVALID', JSON.stringify(bad));
    }
  });
});

describe('verifyReceipt', () => {
  it('a stored and reloaded receipt still verifies (JSON round trip keeps the fingerprint)', async () => {
    const kv = memoryKv();
    const store = createReceiptStore(kv);
    const r = await store.append(makeCore(), T1);
    assert.equal(r.ok, true);
    assert.deepEqual(verifyReceipt(await kv.get('receipt:contract:RET-1:v1')), { ok: true, problems: [] });
  });

  it('detects edits to the verdict, the numbers and the headline', async () => {
    const kv = memoryKv();
    const store = createReceiptStore(kv);
    await store.append(makeCore(), T1);
    const stored = await kv.get('receipt:contract:RET-1:v1');

    const flipped = structuredClone(stored);
    flipped.outcome.status = 'achieved';
    flipped.verdict.outcome = 'achieved';
    assert.match(verifyReceipt(flipped).problems.join(' '), /FINGERPRINT_MISMATCH/);

    const numbers = structuredClone(stored);
    numbers.outcome.observation.mean = 80;
    assert.match(verifyReceipt(numbers).problems.join(' '), /FINGERPRINT_MISMATCH/);

    const headline = structuredClone(stored);
    headline.headline = 'Linked work is complete; the target outcome was observed.';
    assert.match(verifyReceipt(headline).problems.join(' '), /HEADLINE_MISMATCH/);

    const wrongId = structuredClone(stored);
    wrongId.receiptId = 'contract:RET-1:v9';
    assert.ok(verifyReceipt(wrongId).problems.some((p) => /Receipt id/.test(p)));
  });

  it('rejects empty and incomplete input without throwing', () => {
    assert.equal(verifyReceipt(undefined).ok, false);
    assert.equal(verifyReceipt({ schema: 'outcome-receipt/1', version: 1 }).ok, false);
  });
});

describe('receipt store: appending', () => {
  it('first save is v1, repeated identical save creates nothing', async () => {
    const kv = memoryKv();
    const store = createReceiptStore(kv);
    const a = await store.append(makeCore(), T1);
    assert.equal(a.created, true);
    assert.equal(a.receipt.version, 1);
    const writesAfterFirst = kv.writes.length;
    const b = await store.append(makeCore({ asOf: '2026-10-25' }), T2);
    assert.equal(b.created, false);
    assert.equal(b.receipt.version, 1);
    assert.equal(kv.writes.length, writesAfterFirst, 'no writes for an unchanged receipt');
  });

  it('a change creates v2, links to v1 and never rewrites v1', async () => {
    const kv = memoryKv();
    const store = createReceiptStore(kv);
    await store.append(makeCore({ hash: 'h1' }), T1);
    const v1Before = JSON.stringify(await kv.get('receipt:contract:RET-1:v1'));
    const r = await store.append(makeCore({ hash: 'h2' }), T2);
    assert.equal(r.created, true);
    assert.equal(r.receipt.version, 2);
    assert.equal(r.receipt.supersedes, 'contract:RET-1:v1');
    assert.equal(JSON.stringify(await kv.get('receipt:contract:RET-1:v1')), v1Before);
    const setIfAbsentKeys = kv.writes.filter((w) => w[0] === 'setIfAbsent').map((w) => w[1]);
    assert.deepEqual(setIfAbsentKeys, ['receipt:contract:RET-1:v1', 'receipt:contract:RET-1:v2']);
  });

  it('subjects do not collide', async () => {
    const store = createReceiptStore(memoryKv());
    await store.append(makeCore({ id: 'A' }), T1);
    await store.append(makeCore({ id: 'B' }), T1);
    assert.equal((await store.history({ type: 'contract', id: 'A' })).receipts.length, 1);
    assert.equal((await store.history({ type: 'contract', id: 'B' })).receipts.length, 1);
  });

  it('refuses an invalid subject before touching storage', async () => {
    const kv = memoryKv();
    const core = makeCore();
    core.subject = { type: 'contract', id: 'bad:id', name: 'x' };
    const r = await createReceiptStore(kv).append(core, T1);
    assert.equal(r.error.code, 'SUBJECT_INVALID');
    assert.equal(kv.writes.length, 0);
  });
});

describe('receipt store: failure modes', () => {
  it('storage down is STORAGE_UNAVAILABLE and nothing is claimed saved', async () => {
    const r1 = await createReceiptStore(memoryKv({ failGet: true })).append(makeCore(), T1);
    assert.equal(r1.error.code, 'STORAGE_UNAVAILABLE');
    const r2 = await createReceiptStore(memoryKv({ failSet: true })).append(makeCore(), T1);
    assert.equal(r2.error.code, 'STORAGE_UNAVAILABLE');
    assert.equal((await createReceiptStore(memoryKv({ failGet: true })).history({ type: 'contract', id: 'RET-1' })).error.code, 'STORAGE_UNAVAILABLE');
  });

  it('losing a write race is VERSION_CONFLICT, not a silent overwrite', async () => {
    const kv = memoryKv({ loseRace: true });
    const r = await createReceiptStore(kv).append(makeCore(), T1);
    assert.equal(r.error.code, 'VERSION_CONFLICT');
    assert.equal(kv.data.size, 0);
  });

  it('a tampered latest version blocks further appends', async () => {
    const kv = memoryKv();
    const store = createReceiptStore(kv);
    await store.append(makeCore(), T1);
    const stored = await kv.get('receipt:contract:RET-1:v1');
    stored.verdict.outcome = 'achieved';
    kv.data.set('receipt:contract:RET-1:v1', stored);
    const r = await store.append(makeCore({ hash: 'h2' }), T2);
    assert.equal(r.error.code, 'STORAGE_CORRUPT');
    assert.ok(r.error.problems.some((p) => /FINGERPRINT_MISMATCH/.test(p)));
  });

  it('an index pointing at a missing version is STORAGE_CORRUPT', async () => {
    const kv = memoryKv();
    kv.data.set('receipt:contract:RET-1:index', { latestVersion: 3, latestFingerprint: 'x', updatedAt: T1 });
    assert.equal((await createReceiptStore(kv).append(makeCore(), T1)).error.code, 'STORAGE_CORRUPT');
  });

  it('adopts a verified orphan version left by an interrupted write, then continues', async () => {
    const kv = memoryKv();
    const store = createReceiptStore(kv);
    await store.append(makeCore({ hash: 'h1' }), T1);
    // Simulate a crash after v2 was written but before the index was updated.
    kv.opts.failSet = false;
    const original = kv.set;
    kv.set = async (key, value) => {
      if (key.endsWith(':index')) throw new Error('crash before index update');
      return original(key, value);
    };
    const crashed = await store.append(makeCore({ hash: 'h2' }), T2);
    // v2 was written, so the save must not claim that nothing was saved.
    assert.equal(crashed.ok, true);
    assert.equal(crashed.created, true);
    assert.match(crashed.warnings[0], /index update failed/);
    assert.equal((await store.history({ type: 'contract', id: 'RET-1' })).receipts.length, 2, 'history finds v2 past the stale index');
    assert.ok(kv.data.has('receipt:contract:RET-1:v2'), 'orphan v2 exists');
    kv.set = original;
    // The retry with identical inputs adopts v2 instead of conflicting, and creates nothing new.
    const retry = await store.append(makeCore({ hash: 'h2' }), '2026-10-21T12:00:00.000Z');
    assert.equal(retry.ok, true);
    assert.equal(retry.created, false);
    assert.equal(retry.receipt.version, 2);
    assert.equal((await kv.get('receipt:contract:RET-1:index')).latestVersion, 2);
  });
});

describe('receipt store: history', () => {
  it('an empty history is a normal result', async () => {
    const r = await createReceiptStore(memoryKv()).history({ type: 'contract', id: 'NEW-1' });
    assert.deepEqual({ ok: r.ok, n: r.receipts.length, all: r.allVerified }, { ok: true, n: 0, all: true });
  });

  it('lists versions in order, all verified', async () => {
    const store = createReceiptStore(memoryKv());
    await store.append(makeCore({ hash: 'h1' }), T1);
    await store.append(makeCore({ hash: 'h2' }), T2);
    const h = await store.history({ type: 'contract', id: 'RET-1' });
    assert.deepEqual(h.receipts.map((r) => r.version), [1, 2]);
    assert.equal(h.allVerified, true);
  });

  it('reports a tampered or missing version instead of hiding it', async () => {
    const kv = memoryKv();
    const store = createReceiptStore(kv);
    await store.append(makeCore({ hash: 'h1' }), T1);
    await store.append(makeCore({ hash: 'h2' }), T2);
    const v1 = await kv.get('receipt:contract:RET-1:v1');
    v1.dataset.hash = 'forged';
    kv.data.set('receipt:contract:RET-1:v1', v1);
    kv.data.delete('receipt:contract:RET-1:v2');
    const h = await store.history({ type: 'contract', id: 'RET-1' });
    assert.equal(h.allVerified, false);
    assert.equal(h.integrity[0].ok, false);
    assert.deepEqual(h.integrity[1], { version: 2, ok: false, problems: ['Version is missing.'] });
  });
});

describe('receipt handlers: the backend recomputes, the client cannot forge', () => {
  const csv = ['date,value', ...retention.series.map((p) => `${p.date},${p.value}`)].join('\n');
  const base = { contract: retention.contract, contractDate: '2026-01-01', subject: { id: 'RET-1', name: 'Improve retention' }, csvText: csv, asOf: retention.asOf };
  const jira = () => fakeJira({ 'PROJ-1': respond(200, jiraIssue('PROJ-1')) });
  const build = (kv = memoryKv(), fetchIssueRaw = jira()) => {
    const handlers = createHandlers({ fetchIssueRaw });
    const store = createReceiptStore(kv);
    return { kv, ...createReceiptHandlers({ preview: handlers.previewReceipt, store, now: () => new Date(T1) }) };
  };

  it('saves exactly what the engine computes from live inputs and ignores any receipt the client supplies', async () => {
    const { saveReceipt, kv } = build();
    const forged = { ...base, keys: ['PROJ-1'], receipt: { verdict: { delivery: 'completed', outcome: 'achieved' }, headline: 'forged' } };
    const r = await saveReceipt(forged);
    assert.equal(r.ok, true);
    assert.deepEqual(r.receipt.verdict, { delivery: 'completed', outcome: 'not_achieved' });
    assert.notEqual(r.receipt.headline, 'forged');
    const parsed = parseSeriesCsv(csv);
    assert.equal(r.receipt.dataset.hash, parsed.hash);
    assert.equal(verifyReceipt(await kv.get('receipt:contract:RET-1:v1')).ok, true);
  });

  it('saving twice with no change keeps one version', async () => {
    const { saveReceipt } = build();
    await saveReceipt({ ...base, keys: ['PROJ-1'] });
    const again = await saveReceipt({ ...base, keys: ['PROJ-1'] });
    assert.equal(again.created, false);
  });

  it('nothing is stored when Jira evidence is incomplete or empty', async () => {
    const kv = memoryKv();
    const down = build(kv, fakeJira({ 'PROJ-1': respond(503, {}) }));
    assert.equal((await down.saveReceipt({ ...base, keys: ['PROJ-1'] })).error.code, 'DELIVERY_EVIDENCE_INCOMPLETE');
    assert.equal((await down.saveReceipt({ ...base, keys: [] })).error.code, 'NO_ISSUES_PROVIDED');
    assert.equal(kv.data.size, 0);
  });

  it('getReceiptHistory reads back what was saved', async () => {
    const { saveReceipt, getReceiptHistory } = build();
    assert.equal((await getReceiptHistory({ subjectId: 'RET-1' })).receipts.length, 0);
    await saveReceipt({ ...base, keys: ['PROJ-1'] });
    const h = await getReceiptHistory({ subjectId: 'RET-1' });
    assert.equal(h.receipts.length, 1);
    assert.equal(h.allVerified, true);
    assert.equal((await getReceiptHistory({ subjectId: 'bad:id' })).error.code, 'SUBJECT_INVALID');
  });
});
