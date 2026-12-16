import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHandlers } from '../forge-app/src/resolvers/handlers.js';
import { createReceiptHandlers } from '../forge-app/src/resolvers/receipt-handlers.js';
import { createReceiptStore } from '../forge-app/src/storage/receipt-store.js';
import { createAgentActions } from '../forge-app/src/rovo/actions.js';
import { amendmentDemo } from '../demo/amendment-demo.js';
import { memoryKv } from './kv-fixture.js';
import { fakeJira, jiraIssue, respond } from './jira-fixtures.js';

const KEYS = ['GTOR-51', 'GTOR-52', 'GTOR-53'];
const csv = ['date,value', ...amendmentDemo.rows.map((p) => `${p.date},${p.value}`)].join('\n');
const payload = (id, versions = amendmentDemo.versions) => ({
  subject: { id, name: `Demo ${id}` },
  versions: versions.map(({ approvedAt, contract }) => ({ approvedAt, contract })),
  contractDate: amendmentDemo.contractDate,
  keys: KEYS,
  csvText: csv,
  asOf: amendmentDemo.asOf,
  dataRecordedAt: amendmentDemo.dataRecordedAt,
});

function setup({ jira, kvOpts } = {}) {
  const kv = memoryKv(kvOpts);
  const store = createReceiptStore(kv);
  const base = createHandlers({ fetchIssueRaw: jira ?? fakeJira(Object.fromEntries(KEYS.map((k) => [k, respond(200, jiraIssue(k, { created: '2026-01-10T09:00:00.000+0000' }))]))) });
  const save = createReceiptHandlers({ preview: (p) => base.previewAmendedReceipt(p), store });
  const actions = createAgentActions({ store, getDeliveryEvidence: (p) => base.getDeliveryEvidence(p), now: () => new Date('2026-07-10T12:00:00Z') });
  return { kv, store, save, actions };
}

describe('rovo agent actions', () => {
  it('lists saved contracts, and says so when there are none', async () => {
    const { save, actions } = setup();
    const empty = await actions.listReceipts();
    assert.equal(empty.ok, true);
    assert.equal(empty.count, 0);
    assert.match(empty.note, /no saved receipts/);
    await save.saveReceipt(payload('RET-1'));
    await save.saveReceipt(payload('RET-2', amendmentDemo.versions.slice(0, 1)));
    const r = await actions.listReceipts();
    assert.equal(r.count, 2);
    assert.deepEqual(r.contracts.map((c) => c.contractId).sort(), ['RET-1', 'RET-2']);
    assert.equal(r.contracts[0].latestVersion, 1);
  });

  it('listing pages through storage and ignores version and proof keys', async () => {
    const { kv, save, actions } = setup();
    kv.opts.pageSize = 2;
    for (const id of ['A-1', 'B-1', 'C-1']) await save.saveReceipt(payload(id));
    const r = await actions.listReceipts();
    assert.deepEqual(r.contracts.map((c) => c.contractId).sort(), ['A-1', 'B-1', 'C-1']);
  });

  it('returns the stored verdicts verbatim with drift, amendments and attribution first', async () => {
    const { save, actions } = setup();
    const saved = await save.saveReceipt(payload('RET-1'));
    const r = await actions.getReceipt({ contractId: 'RET-1' });
    assert.equal(r.ok, true);
    const x = r.receipt;
    assert.equal(x.headline, saved.receipt.headline);
    assert.deepEqual(x.verdict, saved.receipt.verdict);
    assert.equal(x.verdict.outcome, 'achieved');
    assert.equal(x.promise.drift.differs, true);
    assert.equal(x.promise.drift.originalStatus, 'not_achieved');
    assert.deepEqual(x.promise.amendments[0].changes, ['target.value: 80 to 70']);
    assert.equal(x.promise.amendments[0].approvedAfterDataRecorded, true);
    assert.match(x.limitations[0], /^Attribution not assessed/);
    assert.equal(x.verification.receiptVerified, true);
    assert.equal(x.verification.proofVerified, true);
    assert.equal(x.proofDigest, saved.proofDigest);
    assert.ok(r.rules.some((t) => /caused/.test(t)));
  });

  it('flags a tampered receipt instead of repeating its verdict as trustworthy', async () => {
    const { kv, save, actions } = setup();
    await save.saveReceipt(payload('RET-1'));
    kv.data.get('receipt:contract:RET-1:v1').verdict.outcome = 'not_achieved';
    const r = await actions.getReceipt({ contractId: 'RET-1' });
    assert.equal(r.receipt.verification.receiptVerified, false);
    assert.equal(r.receipt.verification.everyVersionVerified, false);
    assert.ok(r.receipt.verification.problems.length > 0);
  });

  it('selects a version, and rejects versions and ids the model made up', async () => {
    const { save, actions } = setup();
    await save.saveReceipt(payload('RET-1', amendmentDemo.versions.slice(0, 1)));
    await save.saveReceipt(payload('RET-1'));
    assert.equal((await actions.getReceipt({ contractId: 'RET-1' })).receipt.version, 2);
    assert.equal((await actions.getReceipt({ contractId: 'RET-1', version: 1 })).receipt.version, 1);
    assert.equal((await actions.getReceipt({ contractId: 'RET-1', version: 7 })).error.code, 'NOT_FOUND');
    assert.equal((await actions.getReceipt({ contractId: 'RET-1', version: 1.5 })).error.code, 'NOT_FOUND');
    assert.equal((await actions.getReceipt({ contractId: 'NOPE-1' })).error.code, 'NOT_FOUND');
    assert.equal((await actions.getReceipt({ contractId: 'a b; drop' })).error.code, 'CONTRACT_ID_INVALID');
    assert.equal((await actions.getReceipt({})).error.code, 'CONTRACT_ID_INVALID');
    assert.equal((await actions.getReceipt({ contractId: '  RET-1  ' })).receipt.contractId, 'RET-1');
  });

  it('checks live delivery, lists each issue, and says outcome is out of scope', async () => {
    const { actions } = setup();
    const r = await actions.checkDelivery({ issueKeys: 'gtor-51, GTOR-52;GTOR-53' });
    assert.equal(r.ok, true);
    assert.equal(r.delivery.counted, 3);
    assert.equal(r.issues.length, 3);
    assert.equal(r.issues[0].key, 'GTOR-51');
    assert.equal(r.delivery.addedAfterContract, null);
    assert.match(r.note, /not assessed/);
    assert.match(r.scope, /delivery only/i);
    const withDate = await actions.checkDelivery({ issueKeys: 'GTOR-51', contractDate: '2026-03-31' });
    assert.equal(withDate.delivery.addedAfterContract, 0);
    assert.equal(withDate.note, undefined);
  });

  it('never reports delivery when a Jira read failed', async () => {
    const jira = fakeJira({ 'GTOR-51': respond(200, jiraIssue('GTOR-51')), 'GTOR-52': respond(404, {}) });
    const { actions } = setup({ jira });
    const r = await actions.checkDelivery({ issueKeys: 'GTOR-51, GTOR-52' });
    assert.equal(r.ok, false);
    assert.equal(r.delivery, undefined);
    assert.equal((await actions.checkDelivery({ issueKeys: '' })).error.code, 'NO_ISSUES_PROVIDED');
    assert.equal((await actions.checkDelivery({ issueKeys: 'GTOR-1', contractDate: 'yesterday' })).error.code, 'INVALID_DATE');
  });

  it('reports storage failures instead of an empty answer', async () => {
    const { actions } = setup({ kvOpts: { failGet: true } });
    assert.equal((await actions.listReceipts()).error.code, 'STORAGE_UNAVAILABLE');
    assert.equal((await actions.getReceipt({ contractId: 'RET-1' })).error.code, 'STORAGE_UNAVAILABLE');
  });
});

describe('agent manifest and prompt', () => {
  it('declares only GET actions wired to exported functions, and the prompt carries the non-negotiable rules', async () => {
    const fs = await import('node:fs');
    const m = fs.readFileSync(new URL('../forge-app/manifest.yml', import.meta.url), 'utf8');
    const verbs = [...m.matchAll(/actionVerb: (\w+)/g)].map((x) => x[1]);
    assert.deepEqual(verbs, ['GET', 'GET', 'GET']);
    const exported = Object.keys(await import('../forge-app/src/rovo/index.js'));
    for (const fn of ['listReceipts', 'getReceipt', 'checkDelivery']) {
      assert.ok(exported.includes(fn));
      assert.match(m, new RegExp(`handler: index\\.${fn}`));
    }
    const p = fs.readFileSync(new URL('../forge-app/prompts/outcome-agent.md', import.meta.url), 'utf8');
    assert.match(p, /Never decide/);
    assert.match(p, /Never say or imply that the linked work caused/);
    assert.match(p, /integrity check/);
    assert.doesNotMatch(p, /[–—]/);
    assert.ok(/name: Outcome Receipt Agent/.test(m) && 'Outcome Receipt Agent'.length <= 30);
  });
});

describe('verdict labels for people', () => {
  it('summaries carry plain words for each verdict, so the agent never shows raw values', async () => {
    const { summarizeReceipt } = await import('../forge-app/src/rovo/actions.js');
    const s = summarizeReceipt({ subject: { id: 'X' }, version: 1, verdict: { delivery: 'not_completed', outcome: 'insufficient_evidence' }, delivery: {}, outcome: {} }, { ok: true, problems: [] }, { ok: true, problems: [] }, true);
    assert.deepEqual(s.verdictLabel, { delivery: 'Not completed', outcome: 'Insufficient evidence' });
  });
});
