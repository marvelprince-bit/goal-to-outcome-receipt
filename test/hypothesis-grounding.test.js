import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { investigateReceipt } from '../src/engine/index.js';
import { validateHypotheses } from '../forge-app/src/hypotheses.js';

const receipt = {
  fingerprint: 'f'.repeat(64), version: 1,
  delivery: { status: 'completed', done: 3, total: 3, open: 0, addedAfterContract: 0, overdueOpen: 0, excluded: 0 },
  outcome: { status: 'not_achieved', direction: 'increase', target: 75, baseline: { value: 70.5 }, observation: { mean: 73.33, points: 3, periodsCovered: 3, expected: 3 }, preexistingTrend: { flagged: false } },
  commitments: null,
};
const inv = investigateReceipt({ receipt, receiptVerified: true });
const h = (statement, extra = {}) => ({ statement, testToRun: 'Compare the measure definition used in each period side by side.', evidenceNeeded: 'The written definition of the measure for each period.', basedOn: ['measure'], ...extra });
const reason = (x) => validateHypotheses({ hypotheses: [x] }, inv).rejected[0];
const passes = (x) => assert.equal(validateHypotheses({ hypotheses: [x] }, inv).accepted.length, 1, reason(x));

describe('grounding of AI hypotheses (audit 4 to 9)', () => {
  it('a sound hypothesis still passes', () => passes(h('The measure may have been counted differently between the baseline and the observation window, so it could be worth checking whether the definition changed.')));
  it('#6 a baseline value presented as the target is refused', () => assert.match(reason(h('The measure might have stalled below the target of 70.5, so it may be worth checking the definition.')), /wrong role/));
  it('#6 the right role is accepted', () => passes(h('The measure might have stalled below the target of 75, so it may be worth checking whether the definition changed.')));
  it('#7 a movement described in the wrong direction is refused', () => assert.match(reason(h('The measure may have dropped by 2.83 over the window, so it could be worth checking the definition.')), /wrong direction/));
  it('#5 an invented date is refused', () => assert.match(reason(h('The measure might have been affected in March 2026, so it could be worth checking whether the definition changed.')), /date|number that is not in the evidence/));
  it('#5 an invented named thing is refused', () => assert.match(reason(h('The measure might have changed after the Phoenix migration, so it could be worth checking whether the definition changed.')), /not in the evidence/));
  it('#8 an unrelated hypothesis is refused', () => assert.match(reason(h('Staffing levels may have varied across offices, so it could be worth checking whether holidays played a part.', { testToRun: 'Compare rosters across offices.', evidenceNeeded: 'Rosters from each office.' })), /not about the findings/));
  it('#9 near duplicates are refused', () => {
    const a = h('The measure may have been counted differently between the baseline and the observation window, so it could be worth checking whether the definition changed.');
    const b = h('The measure might have been counted differently between the baseline and the observation window, so it may be worth checking whether the definition changed.');
    const r = validateHypotheses({ hypotheses: [a, b] }, inv);
    assert.equal(r.accepted.length, 1);
    assert.match(r.rejected[0], /different words/);
  });
});
