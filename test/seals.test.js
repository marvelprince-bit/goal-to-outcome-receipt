import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryKv } from './kv-fixture.js';
import { createSealStore, contractHash } from '../forge-app/src/seals.js';
import { createReceiptStore } from '../forge-app/src/storage/receipt-store.js';
import { createHandlers } from '../forge-app/src/resolvers/handlers.js';
import { createReceiptHandlers } from '../forge-app/src/resolvers/receipt-handlers.js';
import { amendmentDemo } from '../demo/amendment-demo.js';
import { fakeJira, jiraIssue, respond } from './jira-fixtures.js';

const KEYS = ['GTOR-51', 'GTOR-52', 'GTOR-53'];
const csv = ['date,value', ...amendmentDemo.rows.map((p) => `${p.date},${p.value}`)].join('\n');
const versionsOf = (d) => d.versions.map(({ approvedAt, contract }) => ({ approvedAt, contract }));

const build = (clock) => {
  const kv = memoryKv();
  const store = createReceiptStore(kv);
  const seals = createSealStore(kv);
  const jira = fakeJira(Object.fromEntries(KEYS.map((k) => [k, respond(200, jiraIssue(k, { created: '2026-01-10T09:00:00.000+0000' }))])));
  const base = createHandlers({ fetchIssueRaw: jira });
  const h = createReceiptHandlers({
    preview: (p) => base.previewAmendedReceipt(p), store, seals,
    canViewIssues: async () => ({ ok: true, allowed: true }), now: () => new Date(clock.t),
  });
  return { kv, store, seals, h };
};
const input = () => ({
  subject: { id: 'RET-1', name: 'x' }, versions: versionsOf(amendmentDemo), contractDate: amendmentDemo.contractDate,
  keys: KEYS, csvText: csv, asOf: amendmentDemo.asOf, dataRecordedAt: amendmentDemo.dataRecordedAt,
});

test('a seal keeps its first time and stores a fingerprint, not the contract', async () => {
  const clock = { t: '2026-03-30T09:00:00Z' };
  const { kv, h } = build(clock);
  const a = await h.sealPromise({ subject: { id: 'RET-1' }, versions: versionsOf(amendmentDemo).slice(0, 1) }, { accountId: 'u1' });
  assert.equal(a.ok, true);
  clock.t = '2026-09-01T09:00:00Z';
  const b = await h.sealPromise({ subject: { id: 'RET-1' }, versions: versionsOf(amendmentDemo).slice(0, 1) }, { accountId: 'u2' });
  assert.equal(b.seals[0].alreadySealed, true);
  assert.equal(b.seals[0].sealedAt, '2026-03-30T09:00:00.000Z');
  const rec = await kv.get(`seal:RET-1:${contractHash(amendmentDemo.versions[0].contract)}`);
  assert.deepEqual(Object.keys(rec).sort(), ['contractId', 'hash', 'schema', 'sealedAt', 'sealedBy', 'slotted']);
});

test('a promise sealed before the window opened is shown as witnessed; the receipt itself is unchanged', async () => {
  const clock = { t: '2026-03-30T09:00:00Z' };
  const { h } = build(clock);
  assert.equal((await h.sealPromise({ subject: { id: 'RET-1' }, versions: versionsOf(amendmentDemo).slice(0, 1) }, { accountId: 'u1' })).ok, true);
  clock.t = '2026-07-10T12:00:00Z';
  assert.equal((await h.saveReceipt(input())).ok, true);
  const hist = await h.getReceiptHistory({ subjectId: 'RET-1' });
  assert.equal(hist.ok, true);
  const [v1, v2] = hist.witness.versions;
  assert.equal(v1.sealed, true);
  assert.equal(v1.beforeWindowOpened, true);
  assert.equal(v1.beforeFirstReceipt, true);
  assert.equal(v2.sealed, false, 'the amendment was never sealed, so it is not claimed');
  assert.match(hist.witness.summary, /before the observation window opened/);
  assert.match(hist.witness.note, /does not prove who approved/);
});

test('sealing after the window opened or after the first receipt does not claim to be earlier', async () => {
  const clock = { t: '2026-07-10T12:00:00Z' };
  const { h } = build(clock);
  assert.equal((await h.saveReceipt(input())).ok, true);
  clock.t = '2026-08-01T00:00:00Z';
  await h.sealPromise({ subject: { id: 'RET-1' }, versions: versionsOf(amendmentDemo).slice(0, 1) }, { accountId: 'u1' });
  const w = (await h.getReceiptHistory({ subjectId: 'RET-1' })).witness;
  assert.equal(w.versions[0].beforeWindowOpened, false);
  assert.equal(w.versions[0].beforeFirstReceipt, false);
  assert.match(w.summary, /does not show that it came first/);
});

test('an unsealed promise is reported as taken as given, never as witnessed', async () => {
  const clock = { t: '2026-07-10T12:00:00Z' };
  const { h } = build(clock);
  await h.saveReceipt(input());
  const w = (await h.getReceiptHistory({ subjectId: 'RET-1' })).witness;
  assert.equal(w.versions.every((v) => v.sealed === false), true);
  assert.match(w.summary, /taken as given/);
});

test('a seal of a different contract does not witness this one, and bad input is refused', async () => {
  const clock = { t: '2026-03-30T09:00:00Z' };
  const { h } = build(clock);
  const other = structuredClone(versionsOf(amendmentDemo).slice(0, 1));
  other[0].contract.target = { value: 99 };
  await h.sealPromise({ subject: { id: 'RET-1' }, versions: other }, { accountId: 'u1' });
  clock.t = '2026-07-10T12:00:00Z';
  await h.saveReceipt(input());
  assert.equal((await h.getReceiptHistory({ subjectId: 'RET-1' })).witness.versions[0].sealed, false);
  assert.equal((await h.sealPromise({ subject: { id: '../x' }, versions: other }, { accountId: 'u1' })).error.code, 'SEAL_INVALID');
  assert.equal((await h.sealPromise({ subject: { id: 'RET-1' }, versions: [{ contract: { direction: 'up' } }] }, { accountId: 'u1' })).error.code, 'CONTRACT_INVALID');
});
