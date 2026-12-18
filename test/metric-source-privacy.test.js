// Regression tests for two findings from an independent review (2026-12-18), reproduced and kept as tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHandlers } from '../forge-app/src/resolvers/handlers.js';
import { createReceiptHandlers } from '../forge-app/src/resolvers/receipt-handlers.js';
import { createReceiptStore } from '../forge-app/src/storage/receipt-store.js';
import { memoryKv } from './kv-fixture.js';
import { fakeJira, jiraIssue, respond } from './jira-fixtures.js';

const clock = () => new Date('2026-12-18T12:00:00Z');
const deliveryKey = 'PUBLIC-1';
const sourceDates = ['2026-10-05','2026-10-06','2026-10-12','2026-10-13','2026-10-19','2026-10-20','2026-10-26','2026-11-02','2026-11-09'];
const sourceKeys = sourceDates.map((_,i)=>'PRIVATE-'+(i+1));
const payload = {
  subject: { id: 'INDEPENDENT-TEST', name: 'Synthetic metric contract' },
  versions: [{ approvedAt: '2026-10-01T12:00:00Z', contract: {
    direction: 'decrease', cadence: 'weekly',
    baseline: {start: '2026-10-05', end: '2026-10-25'},
    observation: {start: '2026-10-26', end: '2026-11-15'},
    target: { value: 1 }
  }}],
  contractDate: '2026-10-01', keys: [deliveryKey], asOf: '2026-12-18',
  metricSource: {type: 'jira_count', jql: 'project = PRIVATE', dateField: 'created', bucket: 'week', from: '2026-10-05', to: '2026-11-15'}
};

async function setup() {
  const kv = memoryKv();
  const store = createReceiptStore(kv);
  const base = createHandlers({
    fetchIssueRaw: fakeJira({[deliveryKey]: respond(200, jiraIssue(deliveryKey))}),
    searchPageRaw: async () => respond(200, {
      issues: sourceKeys.map((key,i) => ({key, fields: {created: sourceDates[i]+'T09:00:00.000+0000'}})),
      isLast: true
    }),
    now: clock
  });
  const common = {preview: (p) => base.previewAmendedReceipt(p), store, now: clock};
  const writer = createReceiptHandlers({...common, canViewIssues: Object.assign(async () => ({ok:true,allowed:true}), {metricSources: async () => ({ok:true,allowed:true})})});
  const saved = await writer.saveReceipt(payload);
  assert.equal(saved.ok,true,'fixture must save successfully: '+JSON.stringify(saved.error));
  assert.equal(saved.created,true);
  return {kv,store,common,writer};
}

test('I-01: a reader without access to metric-source Jira issues must not receive the protected metric', async (t) => {
  const {common} = await setup();
  const checks = [];
  const reader = createReceiptHandlers({
    ...common, canViewIssues: async (keys) => {
      checks.push([...keys]);
      return {ok:true,allowed:keys.every((key) => key === deliveryKey)};
    }
  });
  const result = await reader.getSavedReceipt({subjectId:payload.subject.id,version:1});
  const list = await reader.listSavedReceipts();
  t.diagnostic(JSON.stringify({
    checkedKeys: checks, restrictedMetricSourceKeys: sourceKeys,
    getSavedReceiptOk: result.ok,
    returnedSourceJql: result.dataSource?.jql ?? null,
    returnedObservationMean: result.receipt?.outcome?.observation?.mean ?? null,
    listedContract: list.receipts?.some((r) => r.contractId === payload.subject.id) ?? false
  }));
  assert.ok(!result.ok || (!result.dataSource && !result.receipt?.outcome),
    'Expected denial/redaction of restricted metric; reader received the saved receipt and metric data.');
});

test('I-02: modified source JQL cannot still be marked as matching the verified receipt', async (t) => {
  const {kv,writer,store} = await setup();
  const before = await writer.getSavedReceipt({subjectId:payload.subject.id,version:1});
  assert.equal(before.dataSource?.matchesReceipt,true);
  assert.equal(before.dataSource?.sealed,true);
  const key = [...kv.data.keys()].find(k=>k.endsWith(':v1'));
  assert.ok(key,'version record must exist');
  // Simulate corruption/tampering of storage, not an ordinary browser edit. Since v40 the source is inside the sealed record.
  const rec = kv.data.get(key);
  kv.data.set(key,{...rec,dataSource:{...rec.dataSource,jql:'project = DIFFERENT'}});
  const after = await writer.getSavedReceipt({subjectId:payload.subject.id,version:1});
  const history = await store.history({type:'contract',id:payload.subject.id});
  t.diagnostic(JSON.stringify({matchesReceipt:after.dataSource?.matchesReceipt, storedReceiptStillVerified:history.allVerified}));
  assert.ok(!after.ok || !after.dataSource || after.dataSource.matchesReceipt !== true,
    'Expected changed provenance to be rejected or not verified; matchesReceipt remained true.');
  assert.equal(history.allVerified,false,'the tampered version must fail verification');
});
