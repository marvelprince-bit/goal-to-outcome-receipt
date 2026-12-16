import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DELIVERY_STATUS, computeDelivery } from '../src/engine/index.js';
import { normalizeJiraIssue, parseIssueKey, toDeliveryEvidence } from '../forge-app/src/jira/adapter.js';
import { jiraIssue } from './jira-fixtures.js';

describe('parseIssueKey', () => {
  it('accepts and upper-cases valid keys', () => {
    assert.deepEqual(parseIssueKey(' proj-12 '), { ok: true, key: 'PROJ-12' });
    assert.equal(parseIssueKey('A1_B-7').ok, true);
  });
  it('rejects malformed keys, zero numbers, paths and non-strings', () => {
    for (const bad of ['', 'PROJ', 'PROJ-0', '1PROJ-1', 'PROJ-1/../x', 'PROJ-1?x=y', null, undefined, 42]) {
      const r = parseIssueKey(bad);
      assert.equal(r.ok, false, `expected ${String(bad)} to be rejected`);
      assert.equal(r.error.code, 'INVALID_ISSUE_KEY');
    }
  });
});

describe('normalizeJiraIssue', () => {
  it('maps a done issue to the engine input shape', () => {
    const r = normalizeJiraIssue(jiraIssue('PROJ-1', { category: 'done', resolution: 'Done', duedate: '2026-06-01' }));
    assert.equal(r.ok, true);
    assert.deepEqual(r.evidence, {
      key: 'PROJ-1',
      statusCategory: 'done',
      resolution: 'Done',
      createdAt: '2026-03-01T09:00:00.000+0000',
      dueDate: '2026-06-01',
    });
    assert.deepEqual(r.warnings, []);
    assert.equal(r.display.summary, 'Summary of PROJ-1');
    assert.equal(r.display.issueType, 'Story');
    assert.equal(r.display.statusName, 'Done');
  });

  it('maps open categories and a null resolution without a resolution key or warning', () => {
    for (const category of ['new', 'indeterminate']) {
      const r = normalizeJiraIssue(jiraIssue('PROJ-2', { category }));
      assert.equal(r.ok, true);
      assert.equal(r.evidence.statusCategory, category);
      assert.equal('resolution' in r.evidence, false);
      assert.deepEqual(r.warnings, []);
      assert.equal(r.display.resolution, null);
    }
  });

  it('missing resolution on a Done issue is accepted with an explicit warning', () => {
    const r = normalizeJiraIssue(jiraIssue('PROJ-3', { category: 'done', resolution: null }));
    assert.equal(r.ok, true);
    assert.equal('resolution' in r.evidence, false);
    assert.equal(r.warnings.length, 1);
    assert.equal(r.warnings[0].code, 'DONE_WITHOUT_RESOLUTION');
  });

  it('a resolution field that is absent altogether is treated like null', () => {
    const r = normalizeJiraIssue(jiraIssue('PROJ-3', { category: 'done', omit: ['fields.resolution'] }));
    assert.equal(r.ok, true);
    assert.equal(r.warnings[0].code, 'DONE_WITHOUT_RESOLUTION');
  });

  it('warns when an open issue carries a resolution', () => {
    const r = normalizeJiraIssue(jiraIssue('PROJ-4', { category: 'indeterminate', resolution: 'Fixed' }));
    assert.equal(r.ok, true);
    assert.equal(r.warnings[0].code, 'RESOLUTION_ON_OPEN_ISSUE');
  });

  it('an unknown status category is an error, never guessed as open or done', () => {
    for (const category of ['undefined', 'blocked', '']) {
      const r = normalizeJiraIssue(jiraIssue('PROJ-5', { category, statusName: 'Weird' }));
      assert.equal(r.ok, false);
      assert.equal(r.error.code, 'UNKNOWN_STATUS_CATEGORY');
      assert.equal(r.error.key, 'PROJ-5');
      assert.match(r.error.message, /Weird/);
    }
  });

  it('structurally broken responses are INVALID_RESPONSE', () => {
    const cases = [
      null,
      [],
      'text',
      {},
      { key: 'PROJ-6' },
      { key: 'PROJ-6', fields: null },
      jiraIssue('PROJ-6', { omit: ['fields.status'] }),
      jiraIssue('PROJ-6', { omit: ['fields.status.statusCategory'] }),
      { key: 'PROJ-6', fields: { status: { statusCategory: { key: 5 } } } },
      jiraIssue('PROJ-6', { resolution: null, category: 'done' }) && { ...jiraIssue('PROJ-6'), fields: { ...jiraIssue('PROJ-6').fields, resolution: 'Done' } },
    ];
    for (const raw of cases) {
      const r = normalizeJiraIssue(raw);
      assert.equal(r.ok, false, JSON.stringify(raw));
      assert.equal(r.error.code, 'INVALID_RESPONSE');
    }
  });

  it('missing optional fields (summary, type, dates) do not fail the issue', () => {
    const r = normalizeJiraIssue(jiraIssue('PROJ-7', { category: 'new', omit: ['fields.summary', 'fields.issuetype', 'fields.created', 'fields.duedate'] }));
    assert.equal(r.ok, true);
    assert.deepEqual(r.evidence, { key: 'PROJ-7', statusCategory: 'new' });
    assert.equal(r.display.summary, null);
    assert.equal(r.display.issueType, null);
  });
});

describe('toDeliveryEvidence', () => {
  it('an empty list is NOT zero work', () => {
    for (const empty of [[], undefined, null]) {
      const r = toDeliveryEvidence(empty);
      assert.equal(r.ok, false);
      assert.equal(r.error.code, 'NO_ISSUES_PROVIDED');
    }
  });

  it('a single failed issue blocks the whole set and lists every problem', () => {
    const good = normalizeJiraIssue(jiraIssue('PROJ-1'));
    const unknown = normalizeJiraIssue(jiraIssue('PROJ-2', { category: 'undefined' }));
    const broken = normalizeJiraIssue({});
    const r = toDeliveryEvidence([good, unknown, broken]);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'DELIVERY_EVIDENCE_INCOMPLETE');
    assert.equal(r.error.problems.length, 2);
    assert.match(r.error.message, /2 of 3/);
  });

  it('collects warnings across issues', () => {
    const r = toDeliveryEvidence([
      normalizeJiraIssue(jiraIssue('PROJ-1', { resolution: null })),
      normalizeJiraIssue(jiraIssue('PROJ-2')),
    ]);
    assert.equal(r.ok, true);
    assert.equal(r.warnings.length, 1);
  });

  it('normalized output reaches the unchanged engine and gives the engine result', () => {
    const results = [
      normalizeJiraIssue(jiraIssue('PROJ-1', { category: 'done', resolution: 'Done', created: '2025-12-01T10:00:00.000+0000' })),
      normalizeJiraIssue(jiraIssue('PROJ-2', { category: 'done', resolution: "Won't Do" })),
      normalizeJiraIssue(jiraIssue('PROJ-3', { category: 'indeterminate', created: '2026-03-01T09:00:00.000+0000', duedate: '2026-06-01' })),
      normalizeJiraIssue(jiraIssue('PROJ-4', { category: 'done', resolution: null })),
    ];
    const ev = toDeliveryEvidence(results);
    assert.equal(ev.ok, true);
    const d = computeDelivery({ issues: ev.issues, contractDate: '2026-01-01', asOf: '2026-10-15' });
    // PROJ-2 is excluded (Won't Do). Counted: PROJ-1 done, PROJ-3 open, PROJ-4 done = 2 of 3.
    assert.equal(d.total, 3);
    assert.equal(d.done, 2);
    assert.equal(d.excluded, 1);
    assert.equal(d.status, DELIVERY_STATUS.PARTIAL);
    assert.equal(d.addedAfterContract, 2); // PROJ-3 and PROJ-4 were created 2026-03-01
    assert.equal(d.overdueOpen, 1); // PROJ-3 due 2026-06-01, still open
  });
});
