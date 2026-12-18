import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHandlers } from '../forge-app/src/resolvers/handlers.js';
import { createReceiptHandlers } from '../forge-app/src/resolvers/receipt-handlers.js';
import { createReceiptStore } from '../forge-app/src/storage/receipt-store.js';
import { memoryKv } from './kv-fixture.js';
import { fakeJira, jiraIssue, respond } from './jira-fixtures.js';

const jira = () => fakeJira({ 'GTOR-51': respond(200, jiraIssue('GTOR-51', { created: '2026-01-10T09:00:00.000+0000' })) });
const rows = ['date,value', '2026-10-01,70', '2026-11-01,71', '2026-12-01,72', '2027-01-01,73'].join('\n');
const contract = (target) => ({ direction: 'increase', cadence: 'monthly', baseline: { start: '2026-10-01', end: '2026-10-31' }, observation: { start: '2026-11-01', end: '2027-01-31' }, target: { value: target } });
const pay = (versions, over = {}) => ({ subject: { id: 'AUD-1', name: 'audit' }, versions, contractDate: '2026-10-01', keys: ['GTOR-51'], csvText: rows, asOf: '2027-02-05', dataRecordedAt: '2027-02-01T00:00:00Z', ...over });
function setup() {
  const kv = memoryKv(); const store = createReceiptStore(kv);
  const base = createHandlers({ fetchIssueRaw: jira(), now: () => new Date('2027-02-05T12:00:00Z') });
  let t = 0;
  const h = createReceiptHandlers({ preview: (p) => base.previewAmendedReceipt(p), store, canViewIssues: async () => ({ ok: true, allowed: true }), now: () => new Date(Date.UTC(2027, 1, 5, 12, t++)) });
  return { h, store };
}

describe('audit repro', () => {
  it('#1 a later save cannot replace the original promise without an amendment', async () => {
    const { h, store } = setup();
    const a = await h.saveReceipt(pay([{ approvedAt: '2026-10-01T10:00:00Z', contract: contract(80) }]));
    console.log('save1', a.ok, a.error?.code);
    const b = await h.saveReceipt(pay([{ approvedAt: '2026-10-01T10:00:00Z', contract: contract(70) }]));
    console.log('save2', b.ok, b.error?.code, b.created, b.receipt?.contract?.target ?? b.receipt?.outcome?.target);
    assert.equal(b.ok, false);
  });
  it('#3 a future as-of / approval date is refused', async () => {
    const { h } = setup();
    const r = await h.saveReceipt(pay([{ approvedAt: '2030-10-01T10:00:00Z', contract: contract(80) }], { asOf: '2030-12-01' }));
    console.log('future', r.ok, r.error?.code);
    assert.equal(r.ok, false);
  });
  it('#15 impossible calendar approval date refused', async () => {
    const { h } = setup();
    const r = await h.saveReceipt(pay([{ approvedAt: '2026-02-31T10:00:00Z', contract: contract(80) }]));
    console.log('badcal', r.ok, r.error?.code);
    assert.equal(r.ok, false);
  });
});

import { promiseBreak } from '../forge-app/src/storage/receipt-store.js';
describe('promise continuity details', () => {
  const rec = (versions) => ({ commitments: { versions } });
  const c = (extra = {}) => ({ direction: 'increase', cadence: 'monthly', baseline: { start: '2026-01-01', end: '2026-03-31' }, observation: { start: '2026-04-01', end: '2026-06-30' }, target: { value: 75 }, ...extra });
  it('a change of the allowed share of missing data is a change of promise', () => {
    assert.match(promiseBreak(rec([{ approvedAt: 'a', contract: c() }]), rec([{ approvedAt: 'a', contract: c({ maxMissingRatio: 0.5 }) }])) ?? '', /maxMissingRatio/);
  });
  it('the refusal names what changed', () => {
    assert.match(promiseBreak(rec([{ approvedAt: 'a', contract: c() }]), rec([{ approvedAt: 'a', contract: c({ target: { value: 80 } }) }])), /target 75 to 80/);
  });
  it('labels, empty fields and the same values written differently are not a change', () => {
    assert.equal(promiseBreak(rec([{ approvedAt: 'a', contract: c({ baseline: { start: '2026-01-01', end: '2026-03-31', value: null } }) }]), rec([{ approvedAt: 'a', contract: c({ name: 'x' }) }])), null);
  });
});
