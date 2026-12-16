import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHandlers, MAX_ISSUES } from '../forge-app/src/resolvers/handlers.js';
import { createReceiptHandlers } from '../forge-app/src/resolvers/receipt-handlers.js';
import { createReceiptStore } from '../forge-app/src/storage/receipt-store.js';
import { amendmentDemo } from '../demo/amendment-demo.js';
import { memoryKv } from './kv-fixture.js';
import { fakeJira, jiraIssue, respond } from './jira-fixtures.js';

const searchResult = (keys, extra = {}) => ({ issues: keys.map((k) => jiraIssue(k)), isLast: true, ...extra });
const searcher = (reply) => {
  const calls = [];
  const fn = async (jql, max) => {
    calls.push({ jql, max });
    return typeof reply === 'function' ? reply(jql, max) : reply;
  };
  fn.calls = calls;
  return fn;
};

describe('find linked work by epic or JQL', () => {
  it('loads the children of an epic as the user, in key order', async () => {
    const s = searcher(respond(200, searchResult(['RET-11', 'RET-12'])));
    const h = createHandlers({ fetchIssueRaw: fakeJira({}), searchIssuesRaw: s });
    const r = await h.findIssues({ epicKey: ' ret-10 ' });
    assert.equal(r.ok, true);
    assert.equal(s.calls[0].jql, 'parent = RET-10 ORDER BY key ASC');
    assert.equal(s.calls[0].max, MAX_ISSUES + 1);
    assert.deepEqual(r.keys, ['RET-11', 'RET-12']);
    assert.equal(r.issues[0].statusCategory, 'done');
    assert.equal(r.truncated, false);
    assert.deepEqual(r.warnings, []);
  });

  it('passes JQL through and reports Jira\'s own error for bad JQL', async () => {
    const s = searcher(respond(400, { errorMessages: ["Field 'foo' does not exist or you do not have permission to view it."] }));
    const h = createHandlers({ fetchIssueRaw: fakeJira({}), searchIssuesRaw: s });
    const r = await h.findIssues({ jql: 'foo = bar' });
    assert.equal(r.error.code, 'JQL_INVALID');
    assert.match(r.error.message, /Field 'foo' does not exist/);
  });

  it('says so when more issues match than a receipt can hold, instead of silently cutting', async () => {
    const many = Array.from({ length: MAX_ISSUES + 1 }, (_, i) => `RET-${i + 1}`);
    const h = createHandlers({ fetchIssueRaw: fakeJira({}), searchIssuesRaw: searcher(respond(200, searchResult(many, { isLast: false }))) });
    const r = await h.findIssues({ jql: 'project = RET' });
    assert.equal(r.keys.length, MAX_ISSUES);
    assert.equal(r.truncated, true);
    assert.match(r.warnings[0], /More than 50 issues match/);
  });

  it('an empty result is reported, not treated as zero work', async () => {
    const h = createHandlers({ fetchIssueRaw: fakeJira({}), searchIssuesRaw: searcher(respond(200, searchResult([]))) });
    const r = await h.findIssues({ epicKey: 'RET-10' });
    assert.equal(r.ok, true);
    assert.deepEqual(r.keys, []);
    assert.match(r.warnings[0], /No issues match/);
  });

  it('rejects bad input and maps Jira failures', async () => {
    const h = (reply) => createHandlers({ fetchIssueRaw: fakeJira({}), searchIssuesRaw: searcher(reply) });
    assert.equal((await h(respond(200, searchResult([]))).findIssues({})).error.code, 'NO_QUERY');
    assert.equal((await h(respond(200, searchResult([]))).findIssues({ epicKey: 'not a key' })).error.code, 'INVALID_ISSUE_KEY');
    assert.equal((await h(respond(200, searchResult([]))).findIssues({ jql: 'x'.repeat(2001) })).error.code, 'JQL_INVALID');
    assert.equal((await h(respond(403, {})).findIssues({ jql: 'project = RET' })).error.code, 'JIRA_FORBIDDEN');
    assert.equal((await h(respond(500, {})).findIssues({ jql: 'project = RET' })).error.code, 'JIRA_ERROR');
    assert.equal((await h(() => { throw new Error('net'); }).findIssues({ jql: 'project = RET' })).error.code, 'JIRA_UNREACHABLE');
    assert.equal((await createHandlers({ fetchIssueRaw: fakeJira({}) }).findIssues({ jql: 'a' })).error.code, 'BACKEND_UNAVAILABLE');
  });
});

const KEYS = ['GTOR-51', 'GTOR-52'];
const csv = ['date,value', ...amendmentDemo.rows.map((p) => `${p.date},${p.value}`)].join('\n');
const payload = (id, keys = KEYS) => ({
  subject: { id, name: `Contract ${id}` },
  versions: amendmentDemo.versions.map(({ approvedAt, contract }) => ({ approvedAt, contract })),
  contractDate: amendmentDemo.contractDate,
  keys,
  csvText: csv,
  asOf: amendmentDemo.asOf,
  dataRecordedAt: amendmentDemo.dataRecordedAt,
});
function setup({ canViewIssues } = {}) {
  const kv = memoryKv();
  const store = createReceiptStore(kv);
  const all = ['GTOR-51', 'GTOR-52', 'GTOR-53'];
  const base = createHandlers({ fetchIssueRaw: fakeJira(Object.fromEntries(all.map((k) => [k, respond(200, jiraIssue(k, { created: '2026-01-10T09:00:00.000+0000' }))]))) });
  const h = createReceiptHandlers({ preview: (p) => base.previewAmendedReceipt(p), store, canViewIssues });
  return { kv, store, h };
}

describe('receipts on a Jira issue', () => {
  it('saving writes a link from each linked issue to the contract', async () => {
    const { kv, h } = setup();
    await h.saveReceipt(payload('RET-1'));
    assert.deepEqual(kv.data.get('link:issue:GTOR-51:contract:RET-1'), { contractId: 'RET-1', version: 1, updatedAt: kv.data.get('link:issue:GTOR-51:contract:RET-1').updatedAt });
    assert.ok(kv.data.has('link:issue:GTOR-52:contract:RET-1'));
  });

  it('shows every contract that includes the issue, with verdicts, drift and attribution', async () => {
    const { h } = setup();
    await h.saveReceipt(payload('RET-1'));
    await h.saveReceipt(payload('RET-2', ['GTOR-51', 'GTOR-53']));
    await h.saveReceipt(payload('OTHER-1', ['GTOR-53']));
    const r = await h.getIssueReceipts({ issueKey: 'gtor-51' });
    assert.equal(r.ok, true);
    assert.equal(r.method, 'index');
    assert.deepEqual(r.receipts.map((x) => x.contractId), ['RET-1', 'RET-2']);
    const x = r.receipts[0];
    assert.equal(x.verdict.outcome, 'achieved');
    assert.equal(x.promise.drift.differs, true);
    assert.match(x.limitations[0], /^Attribution not assessed/);
    assert.equal(x.verification.receiptVerified, true);
    assert.equal(x.versions, 1);
  });

  it('an issue in no receipt gets an empty list, not an error', async () => {
    const { h } = setup();
    await h.saveReceipt(payload('RET-1'));
    const r = await h.getIssueReceipts({ issueKey: 'GTOR-99' });
    assert.equal(r.ok, true);
    assert.deepEqual(r.receipts, []);
  });

  it('finds receipts saved before links existed, through a one-time backfill', async () => {
    const { kv, h } = setup();
    await h.saveReceipt(payload('RET-1'));
    for (const k of [...kv.data.keys()]) if (k.startsWith('link:')) kv.data.delete(k);
    const r = await h.getIssueReceipts({ issueKey: 'GTOR-52' });
    assert.equal(r.method, 'index');
    assert.deepEqual(r.receipts.map((x) => x.contractId), ['RET-1']);
    assert.ok(kv.data.has('link:backfill:v1'), 'backfill recorded, so it runs once');
  });

  it('hides contracts whose linked work the reader cannot fully see', async () => {
    const canViewIssues = async (keys) => ({ ok: true, allowed: keys.every((k) => k !== 'GTOR-53') });
    const { h } = setup({ canViewIssues });
    await h.saveReceipt(payload('RET-1'));
    await h.saveReceipt(payload('RET-2', ['GTOR-51', 'GTOR-53']));
    const r = await h.getIssueReceipts({ issueKey: 'GTOR-51' });
    assert.deepEqual(r.receipts.map((x) => x.contractId), ['RET-1']);
  });

  it('shows a tampered receipt as failing, never as trusted', async () => {
    const { kv, h } = setup();
    await h.saveReceipt(payload('RET-1'));
    kv.data.get('receipt:contract:RET-1:v1').limitations = [];
    const r = await h.getIssueReceipts({ issueKey: 'GTOR-51' });
    assert.equal(r.receipts[0].verification.receiptVerified, false);
  });

  it('a failed link write does not fail the save', async () => {
    const { kv, h } = setup();
    const orig = kv.set;
    kv.set = async (k, v) => {
      if (k.startsWith('link:')) throw new Error('down');
      return orig(k, v);
    };
    const r = await h.saveReceipt(payload('RET-1'));
    kv.set = orig;
    assert.equal(r.ok, true);
    assert.equal(r.created, true);
    assert.match(r.warnings.join(' '), /link from GTOR-51/);
  });

  it('an epic shows receipts for its child work, and says which came through children', async () => {
    const kv = memoryKv();
    const store = createReceiptStore(kv);
    const all = ['GTOR-50', 'GTOR-51', 'GTOR-52', 'GTOR-53'];
    const base = createHandlers({ fetchIssueRaw: fakeJira(Object.fromEntries(all.map((k) => [k, respond(200, jiraIssue(k, { created: '2026-01-10T09:00:00.000+0000' }))]))) });
    const h = createReceiptHandlers({ preview: (p) => base.previewAmendedReceipt(p), store, findChildren: async (k) => (k === 'GTOR-50' ? ['GTOR-51', 'GTOR-52'] : []) });
    await h.saveReceipt(payload('RET-1'));
    await h.saveReceipt(payload('EPIC-1', ['GTOR-50']));
    const r = await h.getIssueReceipts({ issueKey: 'GTOR-50' });
    assert.deepEqual(r.receipts.map((x) => [x.contractId, x.throughChildren]), [['EPIC-1', false], ['RET-1', true]]);
    assert.equal(r.childCount, 2);
    const plain = await h.getIssueReceipts({ issueKey: 'GTOR-53' });
    assert.deepEqual(plain.receipts, []);
  });

  it('a failing child lookup leaves the epic panel working', async () => {
    const { h } = setup();
    await h.saveReceipt(payload('RET-1'));
    const kv2 = memoryKv();
    const store2 = createReceiptStore(kv2);
    const base = createHandlers({ fetchIssueRaw: fakeJira(Object.fromEntries(KEYS.map((k) => [k, respond(200, jiraIssue(k, { created: '2026-01-10T09:00:00.000+0000' }))]))) });
    const h2 = createReceiptHandlers({ preview: (p) => base.previewAmendedReceipt(p), store: store2, findChildren: async () => { throw new Error('jira down'); } });
    await h2.saveReceipt(payload('RET-1'));
    const r = await h2.getIssueReceipts({ issueKey: 'GTOR-51' });
    assert.equal(r.ok, true);
    assert.deepEqual(r.receipts.map((x) => x.contractId), ['RET-1']);
  });

  it('rejects something that is not an issue key', async () => {
    const { h } = setup();
    assert.equal((await h.getIssueReceipts({ issueKey: 'x; drop' })).error.code, 'INVALID_ISSUE_KEY');
    assert.equal((await h.getIssueReceipts({})).error.code, 'INVALID_ISSUE_KEY');
  });
});
