import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { verifyProofPackage } from '../src/engine/index.js';
import { createHandlers } from '../forge-app/src/resolvers/handlers.js';
import { amendmentDemo } from '../demo/amendment-demo.js';
import { fakeJira, jiraIssue, respond } from './jira-fixtures.js';

const csv = ['date,value', ...amendmentDemo.rows.map((p) => `${p.date},${p.value}`)].join('\n');
const jiraDone = () =>
  fakeJira(Object.fromEntries(['GTOR-51', 'GTOR-52', 'GTOR-53'].map((k) => [k, respond(200, jiraIssue(k, { created: '2026-01-10T09:00:00.000+0000' }))])));
const base = {
  subject: { id: 'DEMO-AMEND', name: 'Demo amended' },
  versions: amendmentDemo.versions.map(({ approvedAt, contract }) => ({ approvedAt, contract })),
  contractDate: amendmentDemo.contractDate,
  keys: ['GTOR-51', 'GTOR-52', 'GTOR-53'],
  csvText: csv,
  asOf: amendmentDemo.asOf,
  dataRecordedAt: amendmentDemo.dataRecordedAt,
};

describe('handlers: previewAmendedReceipt', () => {
  it('builds an amended receipt and a proof package that verifies offline', async () => {
    const h = createHandlers({ fetchIssueRaw: jiraDone() });
    const r = await h.previewAmendedReceipt(base);
    assert.equal(r.ok, true);
    assert.equal(r.persisted, false);
    assert.equal(r.receipt.schema, 'outcome-receipt/2');
    assert.equal(r.receipt.commitments.drift.differs, true);
    assert.equal(r.receipt.commitments.drift.originalStatus, 'not_achieved');
    assert.equal(r.receipt.commitments.drift.currentStatus, 'achieved');
    assert.equal(r.receipt.commitments.kind, 'prospective_later_amended');
    assert.equal(r.receipt.limitations[0].startsWith('Attribution not assessed'), true);
    const v = verifyProofPackage(JSON.parse(JSON.stringify(r.proof)));
    assert.equal(v.ok, true, JSON.stringify(v.problems));
  });

  it('reaches the same verdicts as the committed demo when given the demo inputs', async () => {
    const h = createHandlers({ fetchIssueRaw: jiraDone() });
    const r = await h.previewAmendedReceipt(base);
    const c = r.receipt.commitments;
    assert.equal(c.drift.originalStatus, amendmentDemo.expected.originalStatus);
    assert.equal(c.drift.currentStatus, amendmentDemo.expected.currentStatus);
    assert.equal(c.kind, amendmentDemo.expected.kind);
    assert.equal(r.receipt.verdict.delivery, 'completed');
  });

  it('a single version with no amendment is a normal receipt without drift', async () => {
    const h = createHandlers({ fetchIssueRaw: jiraDone() });
    const r = await h.previewAmendedReceipt({ ...base, versions: [base.versions[0]], dataRecordedAt: null });
    assert.equal(r.ok, true);
    assert.equal(r.receipt.commitments.drift.differs, false);
    assert.equal(r.receipt.commitments.kind, 'prospective_unamended');
  });

  it('refuses when Jira evidence is incomplete and returns no receipt or proof', async () => {
    const jira = fakeJira({ 'GTOR-51': respond(200, jiraIssue('GTOR-51')), 'GTOR-52': respond(500, {}), 'GTOR-53': respond(200, jiraIssue('GTOR-53')) });
    const r = await createHandlers({ fetchIssueRaw: jira }).previewAmendedReceipt(base);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'DELIVERY_EVIDENCE_INCOMPLETE');
    assert.equal('receipt' in r, false);
    assert.equal('proof' in r, false);
  });

  it('reports invalid versions as CONTRACT_INVALID with the problems', async () => {
    const h = createHandlers({ fetchIssueRaw: jiraDone() });
    const bad = await h.previewAmendedReceipt({ ...base, versions: [{ approvedAt: 'yesterday', contract: base.versions[0].contract }] });
    assert.equal(bad.ok, false);
    assert.equal(bad.error.code, 'CONTRACT_INVALID');
    assert.ok(bad.error.problems.length > 0);
    const none = await h.previewAmendedReceipt({ ...base, versions: [] });
    assert.equal(none.error.code, 'CONTRACT_INVALID');
  });

  it('requires a subject, issue keys and valid CSV', async () => {
    const h = createHandlers({ fetchIssueRaw: jiraDone() });
    assert.equal((await h.previewAmendedReceipt({ ...base, subject: { id: '', name: 'x' } })).error.code, 'SUBJECT_MISSING');
    assert.equal((await h.previewAmendedReceipt({ ...base, keys: [] })).error.code, 'NO_ISSUES_PROVIDED');
    assert.equal((await h.previewAmendedReceipt({ ...base, csvText: 'a,b\n1,2' })).error.code, 'CSV_INVALID');
  });

  it('is deterministic and does not mutate its input', async () => {
    const h = createHandlers({ fetchIssueRaw: jiraDone() });
    const input = JSON.parse(JSON.stringify(base));
    const a = await h.previewAmendedReceipt(input);
    const b = await h.previewAmendedReceipt(input);
    assert.deepEqual(input, JSON.parse(JSON.stringify(base)));
    assert.equal(a.proof.digests.proof, b.proof.digests.proof);
  });
});
