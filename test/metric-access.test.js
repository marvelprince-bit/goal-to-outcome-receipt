import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHandlers } from '../forge-app/src/resolvers/handlers.js';
import { createReceiptHandlers } from '../forge-app/src/resolvers/receipt-handlers.js';
import { createReceiptStore } from '../forge-app/src/storage/receipt-store.js';
import { createAgentActions } from '../forge-app/src/rovo/actions.js';
import { checkClaimAgainstStore } from '../forge-app/src/claim-check.js';
import { createMetricSourceCheck } from '../forge-app/src/metric-access.js';
import { memoryKv } from './kv-fixture.js';
import { fakeJira, jiraIssue, respond } from './jira-fixtures.js';

const clock = () => new Date('2026-12-18T12:00:00Z');
const dates = ['2026-10-05', '2026-10-06', '2026-10-12', '2026-10-13', '2026-10-19', '2026-10-20', '2026-10-26', '2026-11-02', '2026-11-09'];
const issuesOf = (n) => dates.slice(0, n).map((d, i) => ({ key: `P-${i + 1}`, fields: { created: `${d}T09:00:00.000+0000` } }));
const page = (n) => async () => respond(200, { issues: issuesOf(n), isLast: true });
const payload = {
  subject: { id: 'ACCESS-1', name: 'Access test' },
  versions: [{ approvedAt: '2026-10-01T12:00:00Z', contract: { direction: 'decrease', cadence: 'weekly', baseline: { start: '2026-10-05', end: '2026-10-25' }, observation: { start: '2026-10-26', end: '2026-11-15' }, target: { value: 1 } } }],
  contractDate: '2026-10-01', keys: ['PUB-1'], asOf: '2026-12-18',
  metricSource: { type: 'jira_count', jql: 'project = P', dateField: 'created', bucket: 'week', from: '2026-10-05', to: '2026-11-15' },
};
const allow = async () => ({ ok: true, allowed: true });
const withMetric = (fn, metricSources) => Object.assign(fn, { metricSources });

/** A reader whose Jira search returns `searchPage` and who can see the linked issue. */
function reader({ store, searchPage, canSeeLinked = true }) {
  const base = createHandlers({ fetchIssueRaw: fakeJira({ 'PUB-1': respond(200, jiraIssue('PUB-1')) }), searchPageRaw: searchPage, now: clock });
  const canViewIssues = withMetric(async () => ({ ok: true, allowed: canSeeLinked }), createMetricSourceCheck((p) => base.pullMetric(p)));
  const common = { preview: (p) => base.previewAmendedReceipt(p), store, now: clock };
  return {
    canViewIssues,
    handlers: createReceiptHandlers({ ...common, canViewIssues, findChildren: async () => [] }),
    agent: createAgentActions({ store, canViewIssues, getDeliveryEvidence: (p) => base.getDeliveryEvidence(p) }),
  };
}

async function saved() {
  const kv = memoryKv();
  const store = createReceiptStore(kv);
  const writer = reader({ store, searchPage: page(9) });
  const r = await writer.handlers.saveReceipt(payload);
  assert.equal(r.ok, true, JSON.stringify(r.error));
  return { kv, store, writer };
}

describe('metric source: readers must be able to reproduce the counts', () => {
  it('the author and anyone who sees the same issues can read the receipt on every path', async () => {
    const { store } = await saved();
    const r = reader({ store, searchPage: page(9) });
    assert.equal((await r.handlers.getSavedReceipt({ subjectId: 'ACCESS-1', version: 1 })).ok, true);
    assert.equal((await r.handlers.getReceiptHistory({ subjectId: 'ACCESS-1' })).ok, true);
    assert.equal((await r.handlers.listSavedReceipts()).receipts.length, 1);
    assert.equal((await r.handlers.checkClaim({ subjectId: 'ACCESS-1', claim: { workDelivered: true } })).ok, true);
    assert.equal((await r.agent.getReceipt({ contractId: 'ACCESS-1' })).ok, true);
    assert.equal((await r.agent.listReceipts()).count, 1);
  });

  it('a reader who sees fewer of the source issues is refused on every read path, and nothing about the metric leaks', async () => {
    const { store } = await saved();
    const r = reader({ store, searchPage: page(4) });
    const get = await r.handlers.getSavedReceipt({ subjectId: 'ACCESS-1', version: 1 });
    assert.equal(get.ok, false);
    assert.equal(get.error.code, 'NOT_PERMITTED');
    assert.ok(!JSON.stringify(get).includes('project = P'));
    assert.equal((await r.handlers.getReceiptHistory({ subjectId: 'ACCESS-1' })).ok, false);
    assert.equal((await r.handlers.listSavedReceipts()).receipts.length, 0);
    assert.equal((await r.handlers.checkClaim({ subjectId: 'ACCESS-1', claim: { workDelivered: true } })).ok, false);
    assert.equal((await r.handlers.investigateGap({ subjectId: 'ACCESS-1' })).ok, false);
    assert.equal((await r.agent.getReceipt({ contractId: 'ACCESS-1' })).ok, false);
    assert.equal((await r.agent.listReceipts()).count, 0);
    assert.equal((await r.agent.checkClaim({ contractId: 'ACCESS-1', claim: { workDelivered: true } })).ok, false);
    assert.equal((await r.agent.investigateGap({ contractId: 'ACCESS-1' })).ok, false);
    assert.equal((await checkClaimAgainstStore({ store, canViewIssues: r.canViewIssues, contractId: 'ACCESS-1', claim: { workDelivered: true } })).ok, false);
  });

  it('a reader who sees none of the source issues, or whose query errors as not visible, is refused', async () => {
    const { store } = await saved();
    const none = reader({ store, searchPage: async () => respond(200, { issues: [], isLast: true }) });
    assert.equal((await none.handlers.getSavedReceipt({ subjectId: 'ACCESS-1', version: 1 })).error.code, 'NOT_PERMITTED');
    const bad = reader({ store, searchPage: async () => respond(400, { errorMessages: ['The project does not exist.'] }) });
    assert.equal((await bad.handlers.getSavedReceipt({ subjectId: 'ACCESS-1', version: 1 })).error.code, 'NOT_PERMITTED');
  });

  it('a reader who sees more is refused too (over refusing is safe), without saying why in detail', async () => {
    const { store } = await saved();
    const r = reader({ store, searchPage: async () => respond(200, { issues: [...issuesOf(9), { key: 'P-10', fields: { created: '2026-10-07T09:00:00.000+0000' } }], isLast: true }) });
    const get = await r.handlers.getSavedReceipt({ subjectId: 'ACCESS-1', version: 1 });
    assert.equal(get.error.code, 'NOT_PERMITTED');
  });

  it('when Jira cannot be reached the check fails closed with a retry message, not as a refusal', async () => {
    const { store } = await saved();
    const r = reader({ store, searchPage: async () => { throw new Error('offline'); } });
    const get = await r.handlers.getSavedReceipt({ subjectId: 'ACCESS-1', version: 1 });
    assert.equal(get.ok, false);
    assert.equal(get.error.code, 'PERMISSION_CHECK_FAILED');
  });

  it('a caller that cannot check metric access never shows such a receipt', async () => {
    const { store } = await saved();
    const base = createHandlers({ fetchIssueRaw: fakeJira({ 'PUB-1': respond(200, jiraIssue('PUB-1')) }), searchPageRaw: page(9), now: clock });
    const h = createReceiptHandlers({ preview: (p) => base.previewAmendedReceipt(p), store, canViewIssues: allow, now: clock });
    assert.equal((await h.getSavedReceipt({ subjectId: 'ACCESS-1', version: 1 })).ok, false);
  });

  it('a reader who cannot see the linked work is still refused, whatever the metric check says', async () => {
    const { store } = await saved();
    const r = reader({ store, searchPage: page(9), canSeeLinked: false });
    assert.equal((await r.handlers.getSavedReceipt({ subjectId: 'ACCESS-1', version: 1 })).error.code, 'NOT_PERMITTED');
  });

  it('receipts with no pulled source are unaffected, and need no metric check', async () => {
    const kv = memoryKv();
    const store = createReceiptStore(kv);
    const base = createHandlers({ fetchIssueRaw: fakeJira({ 'PUB-1': respond(200, jiraIssue('PUB-1')) }), now: clock });
    const h = createReceiptHandlers({ preview: (p) => base.previewAmendedReceipt(p), store, canViewIssues: allow, now: clock });
    const { metricSource: _m, ...rest } = payload;
    const csvText = 'date,value\n2026-10-05,5\n2026-10-12,5\n2026-10-19,5\n2026-10-26,2\n2026-11-02,2\n2026-11-09,2\n';
    assert.equal((await h.saveReceipt({ ...rest, csvText })).ok, true);
    assert.equal((await h.getSavedReceipt({ subjectId: 'ACCESS-1', version: 1 })).ok, true);
  });
});

describe('createMetricSourceCheck', () => {
  const src = { type: 'jira_count', jql: 'project = P', dateField: 'created', bucket: 'week', from: '2026-10-05', to: '2026-11-15', asOf: '2026-12-18', datasetHash: 'a'.repeat(64) };
  it('allows an equal fingerprint, refuses a different one, and reuses one pull for identical sources', async () => {
    let calls = 0;
    const check = createMetricSourceCheck(async () => { calls += 1; return { ok: true, hash: 'a'.repeat(64) }; });
    assert.deepEqual(await check([src, { ...src, version: 2 }]), { ok: true, allowed: true });
    assert.equal(calls, 1);
    assert.equal((await createMetricSourceCheck(async () => ({ ok: true, hash: 'b'.repeat(64) }))([src])).allowed, false);
  });
  it('an older note without asOf uses the day it was recorded; one with no usable date or fingerprint is refused', async () => {
    let seen = null;
    const check = createMetricSourceCheck(async (p) => { seen = p; return { ok: true, hash: 'a'.repeat(64) }; });
    const { asOf: _a, ...old } = src;
    assert.equal((await check([{ ...old, recordedAt: '2026-12-18T09:00:00.000Z' }])).allowed, true);
    assert.equal(seen.asOf, '2026-12-18');
    assert.equal((await check([old])).allowed, false);
    assert.equal((await check([{ ...src, datasetHash: undefined }])).allowed, false);
  });
  it('refuses to check an unreasonable number of different sources', async () => {
    const check = createMetricSourceCheck(async () => ({ ok: true, hash: 'a'.repeat(64) }));
    const six = Array.from({ length: 6 }, (_, i) => ({ ...src, jql: `project = P${i}` }));
    assert.equal((await check(six)).allowed, true, 'six distinct sources are a normal history, not an error (audit 16)');
    const many = Array.from({ length: 21 }, (_, i) => ({ ...src, jql: `project = P${i}` }));
    assert.equal((await check(many)).ok, false);
  });
});
