import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ContractError,
  ENGINE_ID,
  PROMISE_KIND,
  buildAmendedReceiptCore,
  computeDelivery,
  diffContracts,
  evaluateCommitments,
} from '../src/engine/index.js';
import { amendmentDemo as d } from '../demo/amendment-demo.js';

const ok = [{ key: 'A-1', statusCategory: 'done', resolution: 'Done' }];
const delivery = computeDelivery({ issues: ok, contractDate: d.contractDate, asOf: d.asOf });
const dataset = { hash: 'h', rowCount: 6 };
const base = { versions: d.versions, series: d.rows, asOf: d.asOf, dataRecordedAt: d.dataRecordedAt };
const only = (i) => [d.versions[i]].map((v) => ({ ...v, version: 1 }));

describe('diffContracts', () => {
  it('reports changed, added and removed fields by path', () => {
    const a = { direction: 'increase', target: { value: 80 }, baseline: { start: '2026-01-01', end: '2026-03-31' } };
    const b = { direction: 'increase', target: { value: 70 }, baseline: { start: '2026-01-01', end: '2026-03-31', value: 65 } };
    assert.deepEqual(diffContracts(a, b), [
      { path: 'baseline.value', from: null, to: 65 },
      { path: 'target.value', from: 80, to: 70 },
    ]);
    assert.deepEqual(diffContracts(a, a), []);
  });
});

describe('evaluateCommitments', () => {
  it('judges the same evidence against both promises and reports the drift', () => {
    const c = evaluateCommitments(base);
    assert.equal(c.original.outcome.status, 'not_achieved');
    assert.equal(c.current.outcome.status, 'achieved');
    assert.ok(Math.abs(c.original.outcome.progress - 7 / 15) < 1e-9);
    assert.ok(Math.abs(c.current.outcome.progress - 7 / 5) < 1e-9);
    assert.deepEqual(c.drift, { differs: true, originalStatus: 'not_achieved', currentStatus: 'achieved' });
    assert.equal(c.kind, PROMISE_KIND.PROSPECTIVE_LATER_AMENDED);
    assert.deepEqual(c.amendments[0].changes, [{ path: 'target.value', from: 80, to: 70 }]);
    assert.equal(c.amendments[0].afterDataRecorded, true);
    assert.equal(c.amendments[0].afterWindowClosed, true);
  });

  it('a single version that was approved before the window is a clean prospective promise', () => {
    const c = evaluateCommitments({ ...base, versions: only(0) });
    assert.equal(c.kind, PROMISE_KIND.PROSPECTIVE_UNAMENDED);
    assert.equal(c.originalPrecommitted, true);
    assert.deepEqual(c.amendments, []);
    assert.equal(c.drift.differs, false);
  });

  it('a promise approved on or after the window opened is retrospective', () => {
    const late = [{ ...d.versions[0], approvedAt: '2026-04-01T00:00:00Z' }];
    assert.equal(evaluateCommitments({ ...base, versions: late }).kind, PROMISE_KIND.RETROSPECTIVE);
    const justBefore = [{ ...d.versions[0], approvedAt: '2026-03-31T23:59:59Z' }];
    assert.equal(evaluateCommitments({ ...base, versions: justBefore }).kind, PROMISE_KIND.PROSPECTIVE_UNAMENDED);
    const r = evaluateCommitments({ ...base, versions: late });
    assert.ok(r.limitations.some((l) => /retrospective assessment, not a genuine precommitment/.test(l)));
  });

  it('an amendment made before the data existed is not flagged as after the results', () => {
    const versions = [d.versions[0], { ...d.versions[1], approvedAt: '2026-06-15T10:00:00Z' }];
    const c = evaluateCommitments({ ...base, versions });
    assert.equal(c.amendments[0].afterDataRecorded, false);
    assert.equal(c.amendments[0].afterWindowClosed, false);
    assert.ok(!c.limitations.some((l) => /after this system had recorded/.test(l)));
  });

  it('when the recording time is unknown it says so instead of guessing', () => {
    const c = evaluateCommitments({ ...base, dataRecordedAt: null });
    assert.equal(c.amendments[0].afterDataRecorded, null);
    assert.ok(c.limitations.some((l) => /is unknown, so this receipt cannot say/.test(l)));
  });

  it('no drift when the amendment does not change the verdict', () => {
    const versions = [d.versions[0], { ...d.versions[1], contract: { ...d.versions[1].contract, target: { value: 75 } } }];
    const c = evaluateCommitments({ ...base, versions });
    assert.equal(c.drift.differs, false);
    assert.equal(c.amendments.length, 1);
    assert.ok(!c.limitations.some((l) => /changed the verdict/.test(l)));
  });

  it('rejects malformed version lists with every problem named', () => {
    const bad = (versions, re) => assert.throws(() => evaluateCommitments({ ...base, versions }), (e) => e instanceof ContractError && re.test(e.message));
    bad([], /At least one contract version/);
    bad([{ ...d.versions[0], version: 2 }], /numbered 1, 2, 3 in order/);
    bad([{ ...d.versions[0], approvedAt: '2026-03-31' }], /approvedAt must be an ISO timestamp/);
    bad([d.versions[0], { ...d.versions[1], approvedAt: '2026-03-01T00:00:00Z' }], /approved before the previous version/);
    bad([d.versions[0], { ...d.versions[1], contract: { ...d.versions[1].contract, target: { value: 60 } } }], /^Invalid outcome contract: Version 2: The target/);
    assert.throws(() => evaluateCommitments({ ...base, dataRecordedAt: 'yesterday' }), /dataRecordedAt must be an ISO timestamp/);
  });

  it('does not modify its inputs', () => {
    const before = JSON.stringify({ v: d.versions, r: d.rows });
    evaluateCommitments(base);
    assert.equal(JSON.stringify({ v: d.versions, r: d.rows }), before);
  });
});

describe('buildAmendedReceiptCore', () => {
  const build = (extra = {}) => buildAmendedReceiptCore({ subject: d.subject, ...base, delivery, dataset, ...extra });

  it('keeps the attribution note first and states the dependence in the headline', () => {
    const r = build();
    assert.equal(r.schema, 'outcome-receipt/2');
    assert.equal(r.limitations[0], r.attribution);
    assert.equal(r.generatedBy, ENGINE_ID);
    assert.equal(r.headline, 'Linked work is complete; the outcome is achieved against the current promise but not achieved against the original.');
    assert.deepEqual(r.verdict, { delivery: 'completed', outcome: 'achieved' });
  });

  it('without drift the headline is the ordinary one', () => {
    const r = build({ versions: only(0) });
    assert.equal(r.headline, 'Linked work is complete; the target outcome was not observed.');
  });

  it('the fingerprint changes if the original promise or an approval time changes, and ignores asOf', () => {
    const f = build().fingerprint;
    const rewritten = d.versions.map((v, i) => (i === 0 ? { ...v, contract: { ...v.contract, target: { value: 70 } } } : v));
    assert.notEqual(build({ versions: rewritten }).fingerprint, f);
    const moved = d.versions.map((v, i) => (i === 1 ? { ...v, approvedAt: '2026-06-20T10:00:00Z' } : v));
    assert.notEqual(build({ versions: moved }).fingerprint, f);
    assert.equal(build({ asOf: '2026-07-20' }).fingerprint, f);
  });

  it('survives a JSON round trip unchanged', () => {
    const r = build();
    assert.deepEqual(JSON.parse(JSON.stringify(r)), r);
  });
});
