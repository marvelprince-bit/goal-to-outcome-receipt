import { CADENCES, daysBetween, expectedPoints, parseISODate, periodsCovered } from './dates.js';
import { ContractError } from './errors.js';

const EPS = 1e-9;
const DIRECTIONS = ['increase', 'decrease'];

export const OUTCOME_STATUS = Object.freeze({
  ACHIEVED: 'achieved',
  NOT_ACHIEVED: 'not_achieved',
  INSUFFICIENT: 'insufficient_evidence',
});

const fmt = (n) => String(Math.round(n * 1e6) / 1e6);
const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;

/**
 * Contract shape:
 * {
 *   direction: 'increase' | 'decrease',
 *   cadence: 'daily' | 'weekly' | 'monthly',
 *   baseline: { start, end, value? },     // value optional: if absent, the mean of the series in the window is used
 *   observation: { start, end },           // window in which the result is judged
 *   target: { value },
 *   minPoints?: number (default 3),
 *   maxMissingRatio?: number (default 0.25)
 * }
 * Returns a list of human readable problems (empty if valid).
 */
export function validateOutcomeContract(c) {
  const errors = [];
  if (!c || typeof c !== 'object') return ['The contract is missing.'];
  if (!DIRECTIONS.includes(c.direction)) errors.push('direction must be "increase" or "decrease".');
  if (!CADENCES.includes(c.cadence)) errors.push('cadence must be "daily", "weekly" or "monthly".');

  const bs = parseISODate(c.baseline?.start);
  const be = parseISODate(c.baseline?.end);
  const os = parseISODate(c.observation?.start);
  const oe = parseISODate(c.observation?.end);
  if (bs === null) errors.push('baseline.start must be a valid date (YYYY-MM-DD).');
  if (be === null) errors.push('baseline.end must be a valid date (YYYY-MM-DD).');
  if (os === null) errors.push('observation.start must be a valid date (YYYY-MM-DD).');
  if (oe === null) errors.push('observation.end must be a valid date (YYYY-MM-DD).');
  if (bs !== null && be !== null && bs > be) errors.push('baseline.start must not be after baseline.end.');
  if (os !== null && oe !== null && os > oe) errors.push('observation.start must not be after observation.end.');
  if (be !== null && os !== null && be >= os) errors.push('The observation window must start after the baseline window ends.');

  if (!Number.isFinite(c.target?.value)) errors.push('target.value must be a number.');
  const bv = c.baseline?.value;
  if (bv !== undefined && bv !== null && !Number.isFinite(bv)) errors.push('baseline.value must be a number when provided.');
  if (c.minPoints !== undefined && !(Number.isInteger(c.minPoints) && c.minPoints >= 1)) {
    errors.push('minPoints must be a whole number of at least 1.');
  }
  if (c.maxMissingRatio !== undefined && !(c.maxMissingRatio >= 0 && c.maxMissingRatio < 1)) {
    errors.push('maxMissingRatio must be at least 0 and below 1.');
  }
  return errors;
}

/** Ordinary least squares slope of value per day. Needs at least 2 points. */
function slopePerDay(points) {
  const x0 = points[0].t;
  const xs = points.map((p) => daysBetween(x0, p.t));
  const ys = points.map((p) => p.value);
  const mx = mean(xs);
  const my = mean(ys);
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) ** 2;
  }
  return den === 0 ? 0 : num / den;
}

/**
 * Judge whether the observed value met the target. Never claims the work caused the change.
 * @param {{contract: object, series: {date:string,value:number}[], asOf: string}} input
 * @throws {ContractError} when the contract is invalid or internally incoherent
 */
const cadenceUnit = (cadence, n) => ({ daily: 'day', weekly: 'week', monthly: 'month' })[cadence] + (n === 1 ? '' : 's');

export function computeOutcome({ contract, series, asOf, ruleLevel = 0 }) {
  const asOfRule = ruleLevel >= 1;
  const errors = validateOutcomeContract(contract);
  const asOfMs = parseISODate(asOf);
  if (asOfMs === null) errors.push('asOf must be a valid date (YYYY-MM-DD).');
  if (!Array.isArray(series)) errors.push('series must be an array of {date, value}.');
  if (errors.length) throw new ContractError(errors);

  const { direction, cadence } = contract;
  const minPoints = contract.minPoints ?? 3;
  const maxMissing = contract.maxMissingRatio ?? 0.25;
  const target = contract.target.value;

  const bs = parseISODate(contract.baseline.start);
  const be = parseISODate(contract.baseline.end);
  const os = parseISODate(contract.observation.start);
  const oe = parseISODate(contract.observation.end);

  const pts = series
    .map((r) => ({ date: r.date, t: parseISODate(r.date), value: r.value }))
    .filter((p) => p.t !== null && Number.isFinite(p.value))
    .sort((a, b) => a.t - b.t);

  // Nothing measured after the as-of date can be known at the as-of date, so it is not counted. Receipts made before
  // this rule keep the rule they were made with, so their proofs still replay exactly.
  const known = (p) => !asOfRule || p.t <= asOfMs;
  const basePts = pts.filter((p) => p.t >= bs && p.t <= be && known(p));
  const obsPts = pts.filter((p) => p.t >= os && p.t <= oe && known(p));

  const steps = [];
  const reasons = [];
  // Coverage counts distinct reporting periods, not rows, so repeated readings in one period cannot fill a gap.
  const basePeriods = periodsCovered(cadence, bs, basePts.map((p) => p.t));
  const obsPeriods = periodsCovered(cadence, os, obsPts.map((p) => p.t));

  // Baseline
  const providedBaseline = contract.baseline.value;
  const hasProvided = providedBaseline !== undefined && providedBaseline !== null;
  let baselineValue = null;
  let baselineSource = null;
  if (hasProvided) {
    baselineValue = providedBaseline;
    baselineSource = 'contract';
    steps.push({ label: 'Baseline', formula: 'stated in the contract', result: fmt(baselineValue) });
  } else if (basePts.length > 0) {
    baselineValue = mean(basePts.map((p) => p.value));
    baselineSource = 'series';
    steps.push({
      label: 'Baseline',
      formula: `mean of ${basePts.length} points from ${contract.baseline.start} to ${contract.baseline.end}`,
      result: fmt(baselineValue),
    });
    if (basePeriods < minPoints) {
      reasons.push(`The baseline has data in ${basePeriods} ${cadenceUnit(cadence, basePeriods)}; at least ${minPoints} are required.`);
    }
  } else {
    reasons.push('There is no baseline value and no data inside the baseline window.');
  }
  // The missing-data limit applies to the baseline too: a baseline with half its periods empty is not a trustworthy
  // starting point. Applies to receipts made under the as-of rule; earlier receipts keep the rule they were made with.
  const baseExpected = expectedPoints(cadence, bs, be);
  if (ruleLevel >= 1.5 && baselineSource === 'series' && baseExpected > 0) {
    const baseMissing = Math.max(0, 1 - basePeriods / baseExpected);
    if (baseMissing > maxMissing + EPS) {
      reasons.push(`${baseExpected - basePeriods} of ${baseExpected} expected baseline ${cadenceUnit(cadence, baseExpected)} have no data (${fmt(baseMissing * 100)}%); the limit is ${fmt(maxMissing * 100)}%.`);
    }
  }

  // Values so large that a sum overflows would give an infinite mean and a false verdict. Refuse them instead.
  if ((baselineValue !== null && !Number.isFinite(baselineValue)) || pts.some((p) => Math.abs(p.value) > 1e15)) {
    throw new ContractError(['A measure value is too large to calculate with. Check the units of the data.']);
  }

  // Coherence between target and a trustworthy baseline
  const baselineTrusted = baselineValue !== null && (hasProvided || basePeriods >= minPoints);
  if (baselineTrusted) {
    if (target === baselineValue) {
      throw new ContractError(['The target equals the baseline, so there is no change to measure.']);
    }
    if (direction === 'increase' && target < baselineValue) {
      throw new ContractError([`The target (${fmt(target)}) is below the baseline (${fmt(baselineValue)}) for a metric that should increase.`]);
    }
    if (direction === 'decrease' && target > baselineValue) {
      throw new ContractError([`The target (${fmt(target)}) is above the baseline (${fmt(baselineValue)}) for a metric that should decrease.`]);
    }
  }

  // Observation
  const expected = expectedPoints(cadence, os, oe);
  const present = obsPeriods;
  const missingRatio = expected > 0 ? Math.max(0, 1 - present / expected) : 1;
  let observedMean = null;
  let lastObserved = null;
  if (present > 0) {
    observedMean = mean(obsPts.map((p) => p.value));
    lastObserved = obsPts[obsPts.length - 1].value;
    steps.push({
      label: 'Observed',
      formula: `mean of ${obsPts.length} points from ${contract.observation.start} to ${contract.observation.end}`,
      result: fmt(observedMean),
    });
  }
  if (present < minPoints) {
    reasons.push(`The observation window has data in ${present} ${cadenceUnit(cadence, present)}; at least ${minPoints} are required.`);
  }
  if (asOfMs < oe) {
    reasons.push(`The observation window ends on ${contract.observation.end}, after the as-of date ${asOf}.`);
  }
  if (missingRatio > maxMissing + EPS) {
    reasons.push(
      `${expected - present} of ${expected} expected ${cadenceUnit(cadence, expected)} have no data (${fmt(missingRatio * 100)}%); the limit is ${fmt(maxMissing * 100)}%.`,
    );
  }

  // Pre-existing trend: was the metric already moving toward the target before the work?
  let preexistingTrend = null;
  if (basePts.length >= 3 && observedMean !== null && baselineValue !== null) {
    const slope = slopePerDay(basePts);
    const baseMeanT = mean(basePts.map((p) => p.t));
    const obsMeanT = mean(obsPts.map((p) => p.t));
    const gapDays = daysBetween(baseMeanT, obsMeanT);
    const projectedChange = slope * gapDays;
    const observedChange = observedMean - baselineValue;
    const aligned = projectedChange !== 0 && observedChange !== 0 && Math.sign(projectedChange) === Math.sign(observedChange);
    const share = observedChange !== 0 ? projectedChange / observedChange : null;
    preexistingTrend = {
      slopePerDay: slope,
      gapDays,
      projectedChange,
      observedChange,
      shareOfObservedChange: share,
      flagged: aligned && share !== null && share >= 0.5,
    };
  }

  const insufficient = reasons.length > 0 || observedMean === null || baselineValue === null;
  if (insufficient && reasons.length === 0) reasons.push('Not enough data to compare against the baseline.');

  let status;
  let progress = null;
  let achieved = null;
  if (insufficient) {
    status = OUTCOME_STATUS.INSUFFICIENT;
  } else {
    achieved = direction === 'increase' ? observedMean >= target - EPS : observedMean <= target + EPS;
    progress = (observedMean - baselineValue) / (target - baselineValue);
    steps.push({
      label: 'Target',
      formula: `${direction === 'increase' ? 'observed must be at least' : 'observed must be at most'} ${fmt(target)}`,
      result: achieved ? 'met' : 'not met',
    });
    steps.push({
      label: 'Progress to target',
      formula: `(observed - baseline) / (target - baseline) = (${fmt(observedMean)} - ${fmt(baselineValue)}) / (${fmt(target)} - ${fmt(baselineValue)})`,
      result: fmt(progress),
    });
    status = achieved ? OUTCOME_STATUS.ACHIEVED : OUTCOME_STATUS.NOT_ACHIEVED;
  }

  // Notes are cautions about how far the number can be trusted. They never change the verdict or the reasons.
  const notes = [];
  const aggregation = 'Each figure is the equal-weighted mean of every reading inside its window.';
  if (obsPts.length > obsPeriods && obsPeriods > 0) {
    notes.push(`The observation window has ${obsPts.length} readings in ${obsPeriods} ${cadenceUnit(cadence, obsPeriods)}. Every reading counts equally, so a period with more readings weighs more.`);
  }
  if (baselineSource === 'series' && basePts.length > basePeriods && basePeriods > 0) {
    notes.push(`The baseline has ${basePts.length} readings in ${basePeriods} ${cadenceUnit(cadence, basePeriods)}. Every reading counts equally.`);
  }
  if (baselineSource === 'series' && basePeriods >= minPoints && basePeriods < 2 * minPoints) {
    notes.push(`The baseline covers only ${basePeriods} ${cadenceUnit(cadence, basePeriods)}. Ordinary variation in a baseline this short can be as large as the movement being claimed.`);
  }
  if (baselineSource === 'contract') {
    notes.push('The baseline value was stated in the contract, not computed from the series, so it cannot be checked against the data here.');
  }

  return {
    status,
    reasons,
    // Added with the as-of rule; receipts made before it have neither field.
    ...(asOfRule ? { notes, aggregation } : {}),
    direction,
    cadence,
    asOf,
    target,
    baseline: { value: baselineValue, source: baselineSource, points: basePts.length, periodsCovered: basePeriods, ...(ruleLevel >= 1.5 ? { expected: baseExpected } : {}) },
    observation: {
      mean: observedMean,
      last: lastObserved,
      points: obsPts.length,
      periodsCovered: present,
      expected,
      missingRatio,
    },
    progress,
    preexistingTrend,
    steps,
  };
}
