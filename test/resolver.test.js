import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildReceiptCore,
  computeDelivery,
  computeOutcome,
  parseSeriesCsv,
} from '../src/engine/index.js';
import { readIssue } from '../forge-app/src/jira/client.js';
import { INTEGRATION_GATES, MAX_ISSUES, createHandlers } from '../forge-app/src/resolvers/handlers.js';
import { retention } from './fixtures.js';
import { fakeJira, jiraIssue, respond } from './jira-fixtures.js';

const ok = (key, opts) => respond(200, jiraIssue(key, opts));

describe('readIssue: HTTP and transport error states', () => {
  const run = (response) => readIssue(fakeJira({ 'PROJ-1': response }), 'proj-1');

  it('200 returns the normalized issue', async () => {
    const r = await run(ok('PROJ-1'));
    assert.equal(r.ok, true);
    assert.equal(r.display.key, 'PROJ-1');
  });

  it('401 with a scope message is MISSING_SCOPES', async () => {
    const r = await run(respond(401, { code: 401, message: 'Unauthorized; scope does not match' }));
    assert.equal(r.error.code, 'MISSING_SCOPES');
    assert.match(r.error.message, /forge install --upgrade/);
  });

  it('401 otherwise is NOT_AUTHENTICATED', async () => {
    assert.equal((await run(respond(401, { message: 'nope' }))).error.code, 'NOT_AUTHENTICATED');
  });

  it('403 is PERMISSION_DENIED', async () => {
    assert.equal((await run(respond(403, {}))).error.code, 'PERMISSION_DENIED');
  });

  it('404 is ISSUE_NOT_FOUND and says it may also be a visibility problem', async () => {
    const r = await run(respond(404, {}));
    assert.equal(r.error.code, 'ISSUE_NOT_FOUND');
    assert.match(r.error.message, /cannot see it/);
  });

  it('429, 5xx, thrown errors map to rate limit or unavailable', async () => {
    assert.equal((await run(respond(429, {}))).error.code, 'RATE_LIMITED');
    assert.equal((await run(respond(503, {}))).error.code, 'INTEGRATION_UNAVAILABLE');
    const thrown = await run(new Error('socket hang up'));
    assert.equal(thrown.error.code, 'INTEGRATION_UNAVAILABLE');
    assert.equal(thrown.error.detail, 'socket hang up');
  });

  it('unexpected statuses are reported, not swallowed', async () => {
    assert.equal((await run(respond(418, {}))).error.code, 'UNEXPECTED_STATUS');
    assert.equal((await readIssue(async () => ({}), 'PROJ-1')).error.code, 'UNEXPECTED_STATUS');
    assert.equal((await readIssue(async () => undefined, 'PROJ-1')).error.code, 'UNEXPECTED_STATUS');
  });

  it('a 200 with an empty or non-JSON body is INVALID_RESPONSE, never success', async () => {
    assert.equal((await run(respond(200, ''))).error.code, 'INVALID_RESPONSE');
    assert.equal((await run(respond(200, '<html>login</html>'))).error.code, 'INVALID_RESPONSE');
    assert.equal((await run(respond(200, {}))).error.code, 'INVALID_RESPONSE');
    assert.equal((await run(respond(200, []))).error.code, 'INVALID_RESPONSE');
  });

  it('carries the requested key on an unknown status category error', async () => {
    const r = await run(ok('PROJ-1', { category: 'undefined' }));
    assert.equal(r.error.code, 'UNKNOWN_STATUS_CATEGORY');
    assert.equal(r.error.key, 'PROJ-1');
  });

  it('flags a redirected key', async () => {
    const r = await readIssue(fakeJira({ 'OLD-1': ok('NEW-9') }), 'OLD-1');
    assert.equal(r.ok, true);
    assert.equal(r.warnings.at(-1).code, 'KEY_REDIRECTED');
  });

  it('an invalid key never reaches Jira', async () => {
    const jira = fakeJira({});
    const r = await readIssue(jira, 'not a key');
    assert.equal(r.error.code, 'INVALID_ISSUE_KEY');
    assert.equal(jira.calls.length, 0);
  });
});

describe('handlers: getIssue', () => {
  it('returns key, summary, issue type, status category and resolution', async () => {
    const h = createHandlers({ fetchIssueRaw: fakeJira({ 'PROJ-1': ok('PROJ-1', { summary: 'Cut cancellations', issueType: 'Epic', resolution: 'Done' }) }) });
    const r = await h.getIssue({ key: 'PROJ-1' });
    assert.equal(r.ok, true);
    assert.equal(r.issue.key, 'PROJ-1');
    assert.equal(r.issue.summary, 'Cut cancellations');
    assert.equal(r.issue.issueType, 'Epic');
    assert.equal(r.issue.statusCategory, 'done');
    assert.equal(r.issue.resolution, 'Done');
  });

  it('passes errors through unchanged', async () => {
    const h = createHandlers({ fetchIssueRaw: fakeJira({}) });
    assert.equal((await h.getIssue({ key: 'PROJ-404' })).error.code, 'ISSUE_NOT_FOUND');
    assert.equal((await h.getIssue()).error.code, 'INVALID_ISSUE_KEY');
  });
});

describe('handlers: getDeliveryEvidence', () => {
  const args = { contractDate: '2026-01-01', asOf: '2026-10-15' };

  it('no keys is an error and never calls Jira', async () => {
    const jira = fakeJira({});
    const h = createHandlers({ fetchIssueRaw: jira });
    for (const keys of [[], undefined, null, 'PROJ-1']) {
      const r = await h.getDeliveryEvidence({ keys, ...args });
      assert.equal(r.ok, false);
      assert.equal(r.error.code, 'NO_ISSUES_PROVIDED');
    }
    assert.equal(jira.calls.length, 0);
  });

  it('a 403 on one issue stops delivery from being computed and still shows the readable ones', async () => {
    const h = createHandlers({
      fetchIssueRaw: fakeJira({ 'PROJ-1': ok('PROJ-1'), 'PROJ-2': respond(403, {}) }),
    });
    const r = await h.getDeliveryEvidence({ keys: ['PROJ-1', 'PROJ-2'], ...args });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'DELIVERY_EVIDENCE_INCOMPLETE');
    assert.equal(r.error.problems[0].code, 'PERMISSION_DENIED');
    assert.equal('delivery' in r, false);
    assert.equal(r.issues.length, 2);
    assert.equal(r.issues[0].ok, true);
  });

  it('all readable: computes delivery with the engine, de-duplicating keys', async () => {
    const jira = fakeJira({
      'PROJ-1': ok('PROJ-1'),
      'PROJ-2': ok('PROJ-2', { category: 'new' }),
    });
    const h = createHandlers({ fetchIssueRaw: jira });
    const r = await h.getDeliveryEvidence({ keys: ['proj-1', 'PROJ-1', 'PROJ-2'], ...args });
    assert.equal(r.ok, true);
    assert.equal(jira.calls.length, 2);
    assert.equal(r.delivery.status, 'partial');
    assert.equal(r.delivery.done, 1);
    assert.equal(r.delivery.total, 2);
  });

  it('rejects an invalid key and too many issues', async () => {
    const h = createHandlers({ fetchIssueRaw: fakeJira({}) });
    assert.equal((await h.getDeliveryEvidence({ keys: ['PROJ-1', 'bad'], ...args })).error.code, 'INVALID_ISSUE_KEY');
    const many = Array.from({ length: MAX_ISSUES + 1 }, (_, i) => `PROJ-${i + 1}`);
    assert.equal((await h.getDeliveryEvidence({ keys: many, ...args })).error.code, 'TOO_MANY_ISSUES');
  });

  it('bad dates are an error, not a crash', async () => {
    const h = createHandlers({ fetchIssueRaw: fakeJira({ 'PROJ-1': ok('PROJ-1') }) });
    const r = await h.getDeliveryEvidence({ keys: ['PROJ-1'], contractDate: 'soon', asOf: '2026-10-15' });
    assert.equal(r.error.code, 'INVALID_DATE');
  });
});

describe('handlers: previewReceipt reaches the unchanged engine', () => {
  const csv = ['date,value', ...retention.series.map((p) => `${p.date},${p.value}`)].join('\n');
  const subject = { id: 'RET-1', name: 'Improve retention' };
  const base = { contract: retention.contract, contractDate: '2026-01-01', subject, csvText: csv, asOf: retention.asOf };
  const twoDone = () => fakeJira({ 'PROJ-1': ok('PROJ-1'), 'PROJ-2': ok('PROJ-2', { resolution: 'Done' }) });

  it('produces exactly the receipt the engine produces from the same inputs', async () => {
    const h = createHandlers({ fetchIssueRaw: twoDone() });
    const r = await h.previewReceipt({ ...base, keys: ['PROJ-1', 'PROJ-2'] });
    assert.equal(r.ok, true);
    assert.equal(r.preview, true);
    assert.equal(r.persisted, false);

    // Recompute directly with the engine, bypassing Jira and the adapter.
    const parsed = parseSeriesCsv(csv);
    const delivery = computeDelivery({
      issues: [
        { key: 'PROJ-1', statusCategory: 'done', resolution: 'Done', createdAt: '2026-03-01T09:00:00.000+0000' },
        { key: 'PROJ-2', statusCategory: 'done', resolution: 'Done', createdAt: '2026-03-01T09:00:00.000+0000' },
      ],
      contractDate: '2026-01-01',
      asOf: retention.asOf,
      ruleLevel: 3,
    });
    const outcome = computeOutcome({ contract: retention.contract, series: parsed.rows, asOf: retention.asOf, ruleLevel: 3 });
    const expected = buildReceiptCore({
      subject: { type: 'contract', id: 'RET-1', name: 'Improve retention' },
      contract: retention.contract,
      delivery,
      outcome,
      dataset: { hash: parsed.hash, rowCount: parsed.rowCount },
      ruleLevel: 3,
    });
    assert.equal(r.receipt.fingerprint, expected.fingerprint);
    assert.deepEqual(r.receipt.verdict, { delivery: 'completed', outcome: 'not_achieved' });
    assert.equal(r.receipt.headline, 'Linked work is complete; the target outcome was not observed.');
  });

  it('is deterministic across calls', async () => {
    const h = createHandlers({ fetchIssueRaw: twoDone() });
    const a = await h.previewReceipt({ ...base, keys: ['PROJ-1', 'PROJ-2'] });
    const b = await h.previewReceipt({ ...base, keys: ['PROJ-2', 'PROJ-1'] });
    assert.equal(a.receipt.fingerprint, b.receipt.fingerprint);
  });

  it('refuses to build a receipt when Jira evidence is incomplete', async () => {
    const h = createHandlers({ fetchIssueRaw: fakeJira({ 'PROJ-1': ok('PROJ-1'), 'PROJ-2': respond(500, {}) }) });
    const r = await h.previewReceipt({ ...base, keys: ['PROJ-1', 'PROJ-2'] });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'DELIVERY_EVIDENCE_INCOMPLETE');
    assert.equal(r.error.problems[0].code, 'INTEGRATION_UNAVAILABLE');
    assert.equal('receipt' in r, false);
  });

  it('refuses an empty issue list instead of reporting zero work', async () => {
    const h = createHandlers({ fetchIssueRaw: fakeJira({}) });
    assert.equal((await h.previewReceipt({ ...base, keys: [] })).error.code, 'NO_ISSUES_PROVIDED');
  });

  it('reports bad CSV before touching Jira', async () => {
    const jira = twoDone();
    const h = createHandlers({ fetchIssueRaw: jira });
    const r = await h.previewReceipt({ ...base, keys: ['PROJ-1'], csvText: 'date,value\nnope,1' });
    assert.equal(r.error.code, 'CSV_INVALID');
    assert.equal(jira.calls.length, 0);
  });

  it('reports an incoherent contract as CONTRACT_INVALID', async () => {
    const h = createHandlers({ fetchIssueRaw: twoDone() });
    const r = await h.previewReceipt({ ...base, keys: ['PROJ-1'], contract: { ...retention.contract, target: { value: 60 } } });
    assert.equal(r.error.code, 'CONTRACT_INVALID');
    assert.match(r.error.problems[0], /below the baseline/);
  });

  it('requires a subject id and name', async () => {
    const h = createHandlers({ fetchIssueRaw: twoDone() });
    assert.equal((await h.previewReceipt({ ...base, subject: { id: '', name: 'x' }, keys: ['PROJ-1'] })).error.code, 'SUBJECT_MISSING');
  });

  it('insufficient evidence still yields a receipt that says so', async () => {
    const short = ['date,value', ...retention.series.slice(0, 4).map((p) => `${p.date},${p.value}`)].join('\n');
    const h = createHandlers({ fetchIssueRaw: twoDone() });
    const r = await h.previewReceipt({ ...base, keys: ['PROJ-1'], csvText: short });
    assert.equal(r.ok, true);
    assert.equal(r.receipt.verdict.outcome, 'insufficient_evidence');
  });
});

describe('integration gates are never mocked as working', () => {
  it('Rovo and Teamwork Graph are implemented with honest notes; Confluence publishing is not implemented', async () => {
    const h = createHandlers({ fetchIssueRaw: fakeJira({}) });
    const { gates } = await h.getIntegrationGates();
    assert.equal(gates, INTEGRATION_GATES);
    // The Rovo agent shipped and was tested live on 2026-12-16. Confluence publishing is still not built.
    assert.equal(gates.find((g) => g.id === 'rovo').status, 'implemented');
    assert.equal(gates.find((g) => g.id === 'teamwork-graph').status, 'implemented');
    // A real goal was returned on the live site on 2026-12-16; the Preview service was intermittent. The note must say both.
    assert.match(gates.find((g) => g.id === 'teamwork-graph').note, /intermittent/);
    assert.match(gates.find((g) => g.id === 'teamwork-graph').note, /labelled with when it was confirmed/);
    for (const id of ['confluence-publish']) {
      assert.equal(gates.find((g) => g.id === id).status, 'not_implemented');
    }
    assert.ok(gates.every((g) => g.status !== 'verified'));
  });
});
