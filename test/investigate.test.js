import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { investigateReceipt, STATUS_LINE } from '../src/engine/index.js';

const rc = (over = {}) => ({
  fingerprint: 'f'.repeat(64),
  version: 1,
  delivery: { status: 'completed', done: 3, total: 3, open: 0, addedAfterContract: 0, overdueOpen: 0, excluded: 0 },
  outcome: { status: 'not_achieved', direction: 'increase', target: 75, baseline: { value: 70.5 }, observation: { mean: 73.33, points: 3, periodsCovered: 3, expected: 3 }, preexistingTrend: { flagged: false } },
  commitments: null,
  ...over,
});
const ids = (r) => r.findings.map((f) => f.id);

describe('gap investigation', () => {
  it('computes the retention gap from the receipt and proposes only review actions', () => {
    const r = investigateReceipt({ receipt: rc(), receiptVerified: true });
    assert.equal(r.ok, true);
    assert.equal(r.gap.shortfallAgainstOriginal, 1.67);
    assert.equal(r.gap.moved, 2.83);
    assert.equal(r.gap.shareOfRequiredMovement, 62.89);
    assert.equal(r.status, STATUS_LINE);
    assert.ok(r.actions.every((a) => a.status === 'pending_approval' && a.basedOn.length > 0));
    assert.deepEqual(r.hypotheses, []);
    assert.match(r.actions.find((a) => a.id === 'form-hypotheses').text, /No cause has been assumed/);
  });
  it('every action names findings that exist', () => {
    const r = investigateReceipt({ receipt: rc({ delivery: { status: 'partial', done: 1, total: 3, open: 2, addedAfterContract: 1, overdueOpen: 1, excluded: 0 } }), receiptVerified: true });
    for (const a of r.actions) for (const f of a.basedOn) assert.ok(ids(r).includes(f), `${a.id} -> ${f}`);
    assert.ok(ids(r).includes('scope') && ids(r).includes('overdue'));
  });
  it('flags missing periods and computes what the remaining periods must average', () => {
    const r = investigateReceipt({ receipt: rc({ outcome: { ...rc().outcome, observation: { mean: 73, points: 2, periodsCovered: 2, expected: 3 } } }), receiptVerified: true });
    assert.ok(ids(r).includes('coverage'));
    assert.equal(r.recovery.kind, 'remaining_periods');
    assert.equal(r.recovery.requiredAverageInRemainingPeriods, 79);
    assert.ok(r.actions.some((a) => a.id === 'collect-data'));
  });
  it('a finished window needs a new window to meet the target', () => {
    const r = investigateReceipt({ receipt: rc(), receiptVerified: true });
    assert.equal(r.recovery.kind, 'next_window');
    assert.equal(r.recovery.requiredAverage, 75);
  });
  it('reports a promise change and a late approval as facts and cautions', () => {
    const c = { kind: 'prospective_later_amended', amendments: [{ from: 1, to: 2, afterDataRecorded: true }], versions: [{ contract: { target: { value: 75 } } }, { contract: { target: { value: 72 } } }] };
    const r = investigateReceipt({ receipt: rc({ commitments: c, outcome: { ...rc().outcome, target: 72, status: 'achieved' } }), receiptVerified: true });
    assert.ok(ids(r).includes('amendment') && ids(r).includes('late-2'));
    assert.equal(r.gap.shortfallAgainstOriginal, 1.67);
    assert.equal(r.gap.shortfallAgainstCurrent, 0);
    assert.equal(r.recovery, null);
  });
  it('refuses an unverified receipt', () => {
    assert.equal(investigateReceipt({ receipt: rc(), receiptVerified: false }).ok, false);
  });
  it('is reproducible and the digest changes when the evidence changes', () => {
    const a = investigateReceipt({ receipt: rc(), receiptVerified: true });
    const b = investigateReceipt({ receipt: rc(), receiptVerified: true });
    assert.equal(a.digest, b.digest);
    const c = investigateReceipt({ receipt: rc({ outcome: { ...rc().outcome, observation: { mean: 74, points: 3, periodsCovered: 3, expected: 3 } } }), receiptVerified: true });
    assert.notEqual(a.digest, c.digest);
  });
  it('writes no cause language', () => {
    const r = investigateReceipt({ receipt: rc(), receiptVerified: true });
    assert.doesNotMatch(JSON.stringify(r), /because of|caused by|due to|thanks to/i);
  });
  it('handles missing data without inventing numbers', () => {
    const r = investigateReceipt({ receipt: rc({ outcome: { status: 'insufficient_evidence', direction: 'increase', target: 75, baseline: { value: null }, observation: { mean: null } } }), receiptVerified: true });
    assert.equal(r.gap, null);
    assert.equal(r.recovery, null);
    assert.ok(ids(r).includes('measure'));
  });
});
