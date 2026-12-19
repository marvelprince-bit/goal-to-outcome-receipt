import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryKv } from './kv-fixture.js';
import { createSealStore } from '../forge-app/src/seals.js';
import { createReceiptStore } from '../forge-app/src/storage/receipt-store.js';
import { createHandlers } from '../forge-app/src/resolvers/handlers.js';
import { createReceiptHandlers } from '../forge-app/src/resolvers/receipt-handlers.js';
import { createMetricSourceCheck } from '../forge-app/src/metric-access.js';
import { computeDelivery } from '../src/engine/delivery.js';
import { amendmentDemo } from '../demo/amendment-demo.js';
import { fakeJira, jiraIssue, respond } from './jira-fixtures.js';

// ---------- 1. Source authorization by issue identity ----------

// A Jira search that returns given issues (id + created date) for any query.
const searchWith = (issues) => async () => ({ status: 200, text: async () => JSON.stringify({ issues: issues.map(([id, created]) => ({ id, fields: { created } })), isLast: true }) });
const SRC = { type: 'jira_count', jql: 'project = RET', dateField: 'created', bucket: 'day', from: '2026-03-01', to: '2026-03-03' };

test('the metric pull fingerprints which issues were counted, not only how many', async () => {
  const a = createHandlers({ searchPageRaw: searchWith([['10', '2026-03-01T09:00:00.000+0000'], ['11', '2026-03-02T09:00:00.000+0000']]) });
  const b = createHandlers({ searchPageRaw: searchWith([['20', '2026-03-01T09:00:00.000+0000'], ['21', '2026-03-02T09:00:00.000+0000']]) });
  const ra = await a.pullMetric({ metricSource: SRC, asOf: '2026-03-04' });
  const rb = await b.pullMetric({ metricSource: SRC, asOf: '2026-03-04' });
  assert.equal(ra.ok, true);
  assert.equal(ra.hash, rb.hash, 'identical counts give identical count hashes');
  assert.match(ra.issueSetHash, /^[0-9a-f]{64}$/);
  assert.notEqual(ra.issueSetHash, rb.issueSetHash, 'but different issues give different fingerprints');
  assert.ok(!JSON.stringify(ra.dataSource).includes('"10"'), 'the issue ids themselves are not kept');
});

test('a reader whose query matches different issues with identical counts is refused', async () => {
  const saver = createHandlers({ searchPageRaw: searchWith([['10', '2026-03-01T09:00:00.000+0000'], ['11', '2026-03-02T09:00:00.000+0000']]) });
  const saved = await saver.pullMetric({ metricSource: SRC, asOf: '2026-03-04' });
  const stored = { ...SRC, asOf: '2026-03-04', datasetHash: saved.hash, issueSetHash: saved.issueSetHash };
  const other = createHandlers({ searchPageRaw: searchWith([['20', '2026-03-01T09:00:00.000+0000'], ['21', '2026-03-02T09:00:00.000+0000']]) });
  const same = createHandlers({ searchPageRaw: searchWith([['11', '2026-03-02T09:00:00.000+0000'], ['10', '2026-03-01T09:00:00.000+0000']]) });
  assert.deepEqual(await createMetricSourceCheck((p) => other.pullMetric(p))([stored]), { ok: true, allowed: false });
  assert.deepEqual(await createMetricSourceCheck((p) => same.pullMetric(p))([stored]), { ok: true, allowed: true }, 'order does not matter');
  // A source saved before the fingerprint existed is still checked by its counts, so old receipts stay readable.
  const { issueSetHash: _x, ...legacy } = stored;
  assert.deepEqual(await createMetricSourceCheck((p) => other.pullMetric(p))([legacy]), { ok: true, allowed: true });
});

// ---------- 2. Seal ownership ----------

const KEYS = ['GTOR-51', 'GTOR-52', 'GTOR-53'];
const csv = ['date,value', ...amendmentDemo.rows.map((p) => `${p.date},${p.value}`)].join('\n');
const versionsOf = (d) => d.versions.map(({ approvedAt, contract }) => ({ approvedAt, contract }));
function build({ allowed = () => true, issues } = {}) {
  const kv = memoryKv();
  const store = createReceiptStore(kv);
  const seals = createSealStore(kv);
  const jira = fakeJira(issues ?? Object.fromEntries(KEYS.map((k) => [k, respond(200, jiraIssue(k, { created: '2026-01-10T09:00:00.000+0000' }))])));
  const base = createHandlers({ fetchIssueRaw: jira });
  const canViewIssues = async () => ({ ok: true, allowed: allowed() });
  const h = createReceiptHandlers({ preview: (p) => base.previewAmendedReceipt(p), store, seals, canViewIssues, now: () => new Date('2026-07-10T12:00:00Z') });
  return { h, store };
}
const input = () => ({ subject: { id: 'RET-1', name: 'x' }, versions: versionsOf(amendmentDemo), contractDate: amendmentDemo.contractDate, keys: KEYS, csvText: csv, asOf: amendmentDemo.asOf, dataRecordedAt: amendmentDemo.dataRecordedAt });
const sealOne = (h, who, i = 0) => h.sealPromise({ subject: { id: 'RET-1' }, versions: [{ contract: { ...amendmentDemo.versions[0].contract, target: { ...amendmentDemo.versions[0].contract.target, value: amendmentDemo.versions[0].contract.target.value + i } } }] }, who ? { accountId: who } : {});

test('sealing needs a signed-in person', async () => {
  const { h } = build();
  assert.equal((await sealOne(h, null)).error.code, 'NOT_PERMITTED');
});

test('once receipts exist, only someone who can see their linked work may seal for that contract', async () => {
  let canSee = true;
  const { h } = build({ allowed: () => canSee });
  assert.equal((await h.saveReceipt(input())).ok, true);
  canSee = false;
  const r = await sealOne(h, 'outsider', 3);
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'NOT_PERMITTED');
  canSee = true;
  assert.equal((await sealOne(h, 'insider', 3)).ok, true);
});

// ---------- 3. Delivery judged as of the assessment date ----------

test('work finished after the assessment date counts as open on that date', () => {
  const issues = [
    { key: 'A-1', statusCategory: 'done', resolution: 'Done', createdAt: '2026-01-05', resolvedAt: '2026-02-01' },
    { key: 'A-2', statusCategory: 'done', resolution: 'Done', createdAt: '2026-01-05', resolvedAt: '2026-04-20' },
    { key: 'A-3', statusCategory: 'new', createdAt: '2026-05-01' },
  ];
  const d = computeDelivery({ issues, contractDate: '2026-01-01', asOf: '2026-03-31', asOfRule: true });
  assert.equal(d.total, 2, 'an issue created after the assessment date is left out');
  assert.equal(d.done, 1);
  assert.equal(d.doneAfterAsOf, 1);
  assert.equal(d.createdAfterAsOf, 1);
  assert.equal(d.status, 'partial');
  assert.match(d.steps[0].formula, /finished after 2026-03-31, counted as open/);
});

test('receipts with no late work keep exactly the fields they always had', () => {
  const issues = [{ key: 'A-1', statusCategory: 'done', resolution: 'Done', createdAt: '2026-01-05', resolvedAt: '2026-02-01' }];
  const d = computeDelivery({ issues, contractDate: '2026-01-01', asOf: '2026-03-31', asOfRule: true });
  assert.equal('doneAfterAsOf' in d, false);
  assert.equal('createdAfterAsOf' in d, false);
  const noDate = computeDelivery({ issues: [{ key: 'A-1', statusCategory: 'done', resolution: 'Done' }], contractDate: '2026-01-01', asOf: '2026-03-31', asOfRule: true });
  assert.equal(noDate.done, 1, 'an issue with no resolution date keeps its current status');
});

test('the live save reads resolution dates from Jira and applies them', async () => {
  const late = { ...jiraIssue('GTOR-51', { created: '2026-01-10T09:00:00.000+0000' }) };
  late.fields.resolutiondate = '2026-12-01T09:00:00.000+0000';
  const issues = { 'GTOR-51': respond(200, late), ...Object.fromEntries(KEYS.slice(1).map((k) => [k, respond(200, jiraIssue(k, { created: '2026-01-10T09:00:00.000+0000' }))])) };
  const { h } = build({ issues });
  const r = await h.saveReceipt(input());
  assert.equal(r.ok, true);
  assert.equal(r.receipt.delivery.doneAfterAsOf, 1);
  assert.equal(r.receipt.delivery.done, 2);
});

// ---------- 4. Linkage date witnessed by the app ----------

test('history records when each issue was first linked, separate from its Jira creation date', async () => {
  const { h } = build();
  assert.equal((await h.saveReceipt(input())).ok, true);
  const hist = await h.getReceiptHistory({ subjectId: 'RET-1' });
  assert.equal(hist.firstLinked['GTOR-51'].version, 1);
  assert.equal(hist.firstLinked['GTOR-51'].at.slice(0, 10), '2026-07-10');
});

// ---------- 5. A receipt always replays under the counting rule it was made with ----------
import { buildProofPackage, verifyProofPackage } from '../src/engine/index.js';

test('a proof made before the as-of rule still verifies, even when it has work created after its assessment date', () => {
  const d = amendmentDemo;
  const late = [...d.issues, { key: 'GTOR-99', statusCategory: 'new', createdAt: '2026-12-31T09:00:00.000+0000' }];
  const base = { subject: d.subject, versions: d.versions, rows: d.rows, issues: late, contractDate: d.contractDate, asOf: d.asOf, dataRecordedAt: d.dataRecordedAt };
  const legacy = buildProofPackage(base);
  assert.equal('deliveryRule' in legacy.inputs, false, 'no rule recorded');
  assert.equal(verifyProofPackage(legacy).ok, true, 'replays under the old rule');
  assert.equal(legacy.receipt.delivery.total, late.length, 'the old rule counted the late issue');
  const current = buildProofPackage({ ...base, deliveryRule: 'as-of' });
  assert.equal(current.inputs.deliveryRule, 'as-of');
  assert.equal(verifyProofPackage(current).ok, true);
  assert.equal(current.receipt.delivery.createdAfterAsOf, 1, 'the new rule leaves it out');
  // Changing the rule in a package is caught: it is part of the input digest.
  const forged = JSON.parse(JSON.stringify(current));
  delete forged.inputs.deliveryRule;
  assert.equal(verifyProofPackage(forged).ok, false);
});

// ---------- 6. A proof made by the real v58 engine (taken from the repository history) still verifies ----------
import { readFileSync } from 'node:fs';
test('a proof generated by the v58 engine, with late work and a late reading, verifies under the current verifier', () => {
  const pkg = JSON.parse(readFileSync(new URL('./fixtures/legacy-v58-proof.json', import.meta.url), 'utf8'));
  const r = verifyProofPackage(pkg);
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  assert.equal(r.replayed, true);
  assert.equal('notes' in pkg.receipt.outcome, false);
});
