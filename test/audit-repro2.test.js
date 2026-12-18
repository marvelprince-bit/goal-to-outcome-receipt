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
    for (let h = 0; h < 7; h += 1) await monitorTick({ store, decisions: { heartbeat: async () => {}, saveDrift: async () => {} }, maxContracts: 3, now: () => new Date(Date.UTC(2026, 11, 18, h)) });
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
    assert.match(JSON.stringify(b), /data source differs/);
  });
});
