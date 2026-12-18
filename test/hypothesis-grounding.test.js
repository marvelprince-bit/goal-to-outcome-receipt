// Structured grounding of AI hypotheses (audit points 4 to 9, and the second audit's "keywords rather than meaning").
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { investigateReceipt } from '../src/engine/index.js';
import { validateHypotheses, modelInput } from '../forge-app/src/hypotheses.js';
import { angleCatalog, figureTable } from '../forge-app/src/hypothesis-grounding.js';

const base = {
  fingerprint: 'f'.repeat(64), version: 1,
  delivery: { status: 'completed', done: 3, total: 3, open: 0, addedAfterContract: 0, overdueOpen: 0, excluded: 0 },
  outcome: { status: 'not_achieved', direction: 'increase', target: 75, baseline: { value: 70.5 }, observation: { mean: 73.33, points: 3, periodsCovered: 3, expected: 3 }, preexistingTrend: { flagged: false } },
  commitments: null,
};
const inv = investigateReceipt({ receipt: base, receiptVerified: true });
const rich = investigateReceipt({ receipt: { ...base, delivery: { ...base.delivery, addedAfterContract: 2 }, outcome: { ...base.outcome, preexistingTrend: { flagged: true } } }, receiptVerified: true });
const h = (statement, extra = {}) => ({
  statement,
  testToRun: 'Compare the written definition of the measure used in each window.',
  evidenceNeeded: 'The definition of the measure for the baseline and the observation windows.',
  basedOn: ['measure'], angle: 'measurement_change', figures: [], ...extra,
});
const reason = (x, i = inv) => validateHypotheses({ hypotheses: [x] }, i).rejected[0];
const passes = (x, i = inv) => assert.equal(validateHypotheses({ hypotheses: [x] }, i).accepted.length, 1, reason(x, i));

describe('the model is given structure to work from', () => {
  it('angles come from the findings present, and the figures table from the evidence', () => {
    assert.deepEqual(angleCatalog(inv).map((a) => a.angle), ['measurement_change', 'timing', 'other_factors']);
    assert.ok(angleCatalog(rich).some((a) => a.angle === 'earlier_trend' && a.finding === 'trend'));
    const t = figureTable(inv);
    assert.equal(t.baseline, 70.5); assert.equal(t.observed, 73.33); assert.equal(t.original_target, 75); assert.equal(t.change, 2.83);
    const shown = modelInput(inv);
    assert.ok(Array.isArray(shown.angles) && shown.figures.baseline === 70.5);
  });
});

describe('structured grounding', () => {
  it('a sound hypothesis with declared figures passes', () => passes(h('The measure might have been counted differently, which could matter for the remaining gap of 1.67.', { figures: [{ role: 'gap_to_original', value: 1.67 }] })));
  it('an angle the evidence does not offer is refused', () => assert.match(reason(h('The measure might continue an earlier trend.', { angle: 'earlier_trend' })), /angles the evidence offers/));
  it('an angle whose finding is not cited is refused', () => assert.match(reason(h('The movement may continue a trend that began earlier.', { angle: 'earlier_trend', basedOn: ['measure'] }), rich), /does not cite/));
  it('#8 a hypothesis not about its angle is refused', () => assert.match(reason(h('Staffing across offices might matter here, so rosters could be compared.', { testToRun: 'Compare rosters across offices.', evidenceNeeded: 'Rosters from each office.' })), /not about the angle|business event/));
  it('#9 two hypotheses on the same angle: the second is refused however it is worded', () => {
    const a = h('The measure may have been counted differently between the baseline and the observation window.');
    const b = h('Whether the metric was calculated the same way in both windows could be checked.');
    const r = validateHypotheses({ hypotheses: [a, b] }, inv);
    assert.equal(r.accepted.length, 1);
    assert.match(r.rejected[0], /repeats an angle/);
  });
  it('#6 a figure declared under the wrong role is refused', () => assert.match(reason(h('The measure might have been counted differently against a target of 70.5.', { figures: [{ role: 'original_target', value: 70.5 }] })), /wrong role/));
  it('#6 a number written next to the wrong role word is refused even when declared', () => assert.match(reason(h('The measure might have been counted differently against a target of 70.5.', { figures: [{ role: 'baseline', value: 70.5 }] })), /wrong role/));
  it('#6 the right role is accepted', () => passes(h('The measure might have been counted differently against the original target of 75.', { figures: [{ role: 'original_target', value: 75 }] })));
  it('#7 a figure with the wrong sign is refused', () => assert.match(reason(h('The measure might have been counted differently, given a change of -2.83.', { figures: [{ role: 'change', value: -2.83 }] })), /wrong sign/));
  it('#7 a negative number in the text that is positive in the evidence is refused', () => assert.match(reason(h('The measure might have been counted differently, given a change of -2.83.', { figures: [{ role: 'change', value: 2.83 }] })), /wrong sign/));
  it('#7 movement described in the wrong direction is refused', () => assert.match(reason(h('The measure might have dropped because it was counted differently.')), /cause|wrong direction/));
  it('#7 movement in the wrong direction without a number is refused', () => assert.match(reason(h('The measure may have declined in the window, if it was counted differently.')), /wrong direction/));
  it('a number written but not declared is refused', () => assert.match(reason(h('The measure might have been counted differently, which could matter for the gap of 1.67.')), /did not declare/));
  it('a number that is nowhere in the evidence is refused', () => assert.match(reason(h('The measure might have been counted differently for 14 periods.', { figures: [{ role: 'from_finding', value: 14 }] })), /not in the evidence|do not contain/));
  it('#5 an invented business event is refused', () => assert.match(reason(h('A pricing change in the window might have altered how the measure was counted.')), /business event/));
  it('#5 an invented date is refused', () => assert.match(reason(h('The measure might have been counted differently from March 2026.')), /date|not in the evidence/));
  it('#5 an invented named thing is refused', () => assert.match(reason(h('The measure might have been counted differently after the Phoenix rebuild.')), /not in the evidence/));
  it('#4 tentative causal wording is refused too', () => {
    for (const s of ['Counting differences may explain part of the gap.', 'Counting differences might account for the gap.', 'A change in counting may have driven the result.', 'Counting differences could have contributed to the gap.', 'Counting may have had an impact on the result.']) {
      assert.match(reason(h(s)), /cause/, s);
    }
  });
  it('angles grounded in cautions pass when the caution is cited', () => passes(h('The movement may continue a trend that began earlier, before the work.', { angle: 'earlier_trend', basedOn: ['trend'], testToRun: 'Plot the earlier periods and project them forward.', evidenceNeeded: 'Dated values from before the baseline window.' }), rich));
});
