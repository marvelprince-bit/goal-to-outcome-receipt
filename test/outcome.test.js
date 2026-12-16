import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ContractError, OUTCOME_STATUS, computeOutcome, validateOutcomeContract } from '../src/engine/index.js';
import { cancellations, monthly, retention } from './fixtures.js';

const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `expected ${a} to be within ${tol} of ${b}`);

describe('computeOutcome: core verdicts', () => {
  it('falling metric that reaches its target is achieved (cancellations 20 to 12, target 12)', () => {
    const r = computeOutcome(cancellations);
    assert.equal(r.status, OUTCOME_STATUS.ACHIEVED);
    assert.equal(r.baseline.value, 20);
    assert.equal(r.baseline.source, 'series');
    assert.equal(r.observation.mean, 12);
    // progress = (12 - 20) / (12 - 20) = 1
    near(r.progress, 1);
  });

  it('rising metric that misses its target is not achieved (retention 70 to 71, target 80)', () => {
    const r = computeOutcome(retention);
    assert.equal(r.status, OUTCOME_STATUS.NOT_ACHIEVED);
    // progress = (71 - 70) / (80 - 70) = 0.1
    near(r.progress, 0.1);
  });

  it('meeting the target exactly counts as achieved, in both directions', () => {
    const up = computeOutcome({
      ...retention,
      series: [...monthly(2026, 1, [70, 70, 70]), ...monthly(2026, 7, [80, 80, 80])],
    });
    assert.equal(up.status, OUTCOME_STATUS.ACHIEVED);
    near(up.progress, 1);
    const down = computeOutcome({
      ...cancellations,
      series: [...monthly(2026, 1, [20, 20, 20]), ...monthly(2026, 7, [12, 12, 12])],
    });
    assert.equal(down.status, OUTCOME_STATUS.ACHIEVED);
  });

  it('just short of the target is not achieved', () => {
    // observed mean = (79.9 + 80 + 80) / 3 = 79.96667 which is below 80
    const r = computeOutcome({
      ...retention,
      series: [...monthly(2026, 1, [70, 70, 70]), ...monthly(2026, 7, [79.9, 80, 80])],
    });
    assert.equal(r.status, OUTCOME_STATUS.NOT_ACHIEVED);
  });

  it('overshooting the target gives progress above 1', () => {
    const r = computeOutcome({
      ...retention,
      series: [...monthly(2026, 1, [70, 70, 70]), ...monthly(2026, 7, [85, 85, 85])],
    });
    assert.equal(r.status, OUTCOME_STATUS.ACHIEVED);
    // (85 - 70) / (80 - 70) = 1.5
    near(r.progress, 1.5);
  });

  it('a metric that moved the wrong way is not achieved and has negative progress', () => {
    const r = computeOutcome({
      ...retention,
      series: [...monthly(2026, 1, [70, 70, 70]), ...monthly(2026, 7, [65, 65, 65])],
    });
    assert.equal(r.status, OUTCOME_STATUS.NOT_ACHIEVED);
    // (65 - 70) / (80 - 70) = -0.5
    near(r.progress, -0.5);
  });

  it('tolerates floating point error at the boundary', () => {
    // mean(0.1, 0.2, 0.3) is 0.20000000000000004 in floating point; target 0.2 for a falling metric must still pass
    const r = computeOutcome({
      contract: {
        direction: 'decrease',
        cadence: 'monthly',
        baseline: { start: '2026-01-01', end: '2026-03-31', value: 0.5 },
        observation: { start: '2026-07-01', end: '2026-09-30' },
        target: { value: 0.2 },
      },
      series: monthly(2026, 7, [0.1, 0.2, 0.3]),
      asOf: '2026-10-15',
    });
    assert.equal(r.status, OUTCOME_STATUS.ACHIEVED);
  });

  it('uses a baseline stated in the contract instead of the series', () => {
    const r = computeOutcome({
      contract: { ...retention.contract, baseline: { ...retention.contract.baseline, value: 60 } },
      series: [...monthly(2026, 1, [70, 70, 70]), ...monthly(2026, 7, [75, 75, 75])],
      asOf: '2026-10-15',
    });
    assert.equal(r.baseline.value, 60);
    assert.equal(r.baseline.source, 'contract');
    // (75 - 60) / (80 - 60) = 0.75
    near(r.progress, 0.75);
  });

  it('records every calculation step so the verdict can be audited', () => {
    const r = computeOutcome(retention);
    const labels = r.steps.map((s) => s.label);
    assert.deepEqual(labels, ['Baseline', 'Observed', 'Target', 'Progress to target']);
    assert.match(r.steps[3].formula, /\(71 - 70\) \/ \(80 - 70\)/);
  });
});

describe('computeOutcome: insufficient evidence', () => {
  it('too few observation points', () => {
    const r = computeOutcome({
      ...retention,
      series: [...monthly(2026, 1, [70, 70, 70]), ...monthly(2026, 7, [71, 71])],
    });
    assert.equal(r.status, OUTCOME_STATUS.INSUFFICIENT);
    assert.equal(r.progress, null);
    assert.ok(r.reasons.some((x) => /observation window has data in 2 months/.test(x)));
  });

  it('too much missing data even when the minimum point count is met', () => {
    const r = computeOutcome({
      contract: { ...retention.contract, observation: { start: '2026-07-01', end: '2026-12-31' } },
      series: [...monthly(2026, 1, [70, 70, 70]), ...monthly(2026, 7, [71, 71, 71])],
      asOf: '2027-01-15',
    });
    // 6 months expected, 3 present, 50% missing, limit 25%
    assert.equal(r.observation.expected, 6);
    near(r.observation.missingRatio, 0.5);
    assert.equal(r.status, OUTCOME_STATUS.INSUFFICIENT);
    assert.ok(r.reasons.some((x) => /3 of 6 expected months have no data/.test(x)));
  });

  it('observation window that has not ended yet', () => {
    const r = computeOutcome({ ...retention, asOf: '2026-09-10' });
    assert.equal(r.status, OUTCOME_STATUS.INSUFFICIENT);
    assert.ok(r.reasons.some((x) => /after the as-of date/.test(x)));
  });

  it('too few baseline points when the baseline comes from the series', () => {
    const r = computeOutcome({
      ...retention,
      series: [...monthly(2026, 1, [70, 70]), ...monthly(2026, 7, [71, 71, 71])],
    });
    assert.equal(r.status, OUTCOME_STATUS.INSUFFICIENT);
    assert.ok(r.reasons.some((x) => /baseline has data in 2 months/.test(x)));
  });

  it('no data at all', () => {
    const r = computeOutcome({ ...retention, series: [] });
    assert.equal(r.status, OUTCOME_STATUS.INSUFFICIENT);
    assert.equal(r.observation.mean, null);
  });

  it('respects a custom minimum point count and missing ratio', () => {
    const r = computeOutcome({
      contract: { ...retention.contract, minPoints: 4 },
      series: retention.series,
      asOf: retention.asOf,
    });
    assert.equal(r.status, OUTCOME_STATUS.INSUFFICIENT);
  });
});

describe('computeOutcome: pre-existing trend', () => {
  const trendContract = {
    direction: 'increase',
    cadence: 'monthly',
    baseline: { start: '2026-01-01', end: '2026-04-30' },
    observation: { start: '2026-06-01', end: '2026-08-31' },
    target: { value: 20 },
  };

  it('flags a metric that was already climbing before the work', () => {
    const r = computeOutcome({
      contract: trendContract,
      series: [...monthly(2026, 1, [10, 12, 14, 16]), ...monthly(2026, 6, [18, 20, 22])],
      asOf: '2026-09-15',
    });
    // baseline mean = 13, observed mean = 20, observed change = 7
    near(r.baseline.value, 13);
    near(r.observation.mean, 20);
    assert.equal(r.status, OUTCOME_STATUS.ACHIEVED);
    // slope = 298 / 4442 per day, projected change over 136 days is about 9.1, which exceeds the observed change of 7
    near(r.preexistingTrend.slopePerDay, 298 / 4442, 1e-9);
    assert.equal(r.preexistingTrend.gapDays, 136);
    assert.equal(r.preexistingTrend.flagged, true);
    assert.ok(r.preexistingTrend.shareOfObservedChange > 1);
  });

  it('does not flag a flat baseline', () => {
    const r = computeOutcome({
      contract: trendContract,
      series: [...monthly(2026, 1, [13, 13, 13, 13]), ...monthly(2026, 6, [18, 20, 22])],
      asOf: '2026-09-15',
    });
    assert.equal(r.preexistingTrend.flagged, false);
  });

  it('does not flag a baseline trending away from the target', () => {
    const r = computeOutcome({
      contract: trendContract,
      series: [...monthly(2026, 1, [16, 14, 12, 10]), ...monthly(2026, 6, [18, 20, 22])],
      asOf: '2026-09-15',
    });
    assert.equal(r.preexistingTrend.flagged, false);
  });
});

describe('computeOutcome: invalid contracts', () => {
  it('target below baseline for a metric that should increase', () => {
    assert.throws(
      () => computeOutcome({ ...retention, contract: { ...retention.contract, target: { value: 60 } } }),
      (e) => e instanceof ContractError && /below the baseline/.test(e.message),
    );
  });

  it('target above baseline for a metric that should decrease', () => {
    assert.throws(
      () => computeOutcome({ ...cancellations, contract: { ...cancellations.contract, target: { value: 25 } } }),
      (e) => e instanceof ContractError && /above the baseline/.test(e.message),
    );
  });

  it('target equal to baseline', () => {
    assert.throws(
      () => computeOutcome({ ...retention, contract: { ...retention.contract, target: { value: 70 } } }),
      (e) => e instanceof ContractError && /equals the baseline/.test(e.message),
    );
  });

  it('collects every validation error at once', () => {
    const errors = validateOutcomeContract({
      direction: 'sideways',
      cadence: 'yearly',
      baseline: { start: '2026-02-30', end: 'nope' },
      observation: { start: '2026-07-01', end: '2026-06-01' },
      target: { value: 'ten' },
      minPoints: 0,
      maxMissingRatio: 1,
    });
    assert.ok(errors.length >= 8, `expected many errors, got ${errors.length}: ${errors.join(' | ')}`);
  });

  it('observation must start after the baseline ends', () => {
    const errors = validateOutcomeContract({
      ...retention.contract,
      observation: { start: '2026-03-15', end: '2026-09-30' },
    });
    assert.ok(errors.some((e) => /start after the baseline window ends/.test(e)));
  });

  it('rejects a missing as-of date', () => {
    assert.throws(() => computeOutcome({ ...retention, asOf: undefined }), ContractError);
  });
});
