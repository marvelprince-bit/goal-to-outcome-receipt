/**
 * Outcome Claim Gate.
 *
 * A success claim ("we delivered, hit the target and it worked because of us") is split into four separate claims and
 * each one is judged against a verified receipt. Nothing here is a language model: the verdicts are plain comparisons
 * of what the receipt says, so the same claim and receipt always give the same answer.
 *
 * Causation is never verified. A receipt records what was delivered and what was observed, not why it was observed,
 * so a claim that the work caused the outcome is always "unknown".
 */

import { ContractError } from './errors.js';
import { promiseViews } from './versions.js';

export const CLAIM_VERDICT = Object.freeze({
  VERIFIED: 'verified',
  CONTRADICTED: 'contradicted',
  UNKNOWN: 'unknown',
  NOT_CLAIMED: 'not_claimed',
});

export const CLAIM_OVERALL = Object.freeze({
  SUPPORTED: 'supported_as_written',
  NOT_FULLY_SUPPORTED: 'not_fully_supported',
  REJECTED: 'rejected_as_written',
  NOTHING_CLAIMED: 'nothing_claimed',
  RECEIPT_NOT_VERIFIED: 'receipt_not_verified',
});

export const TARGET_BASIS = Object.freeze({ ORIGINAL: 'original', CURRENT: 'current', UNSPECIFIED: 'unspecified' });

export const CLAIM_KEYS = Object.freeze(['workCompleted', 'outcomeImproved', 'targetAchieved', 'causedByWork']);

export const CAUSATION_NOTE =
  'Whether the work caused the result was not assessed. A receipt records what was delivered and what was observed, so it cannot establish cause.';

const V = CLAIM_VERDICT;
const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const show = (x) => (x === null ? 'n/a' : String(Math.round(x * 100) / 100));
const targetValue = (t) => num(t) ?? num(t?.value);
const WORD = { achieved: 'achieved', not_achieved: 'not achieved', insufficient_evidence: 'not yet judgeable' };

/** Validates a claim. Anything not clearly true or false is rejected rather than guessed. */
export function normalizeClaim(input) {
  const errors = [];
  const src = input && typeof input === 'object' ? input : {};
  const claim = {};
  for (const k of CLAIM_KEYS) {
    const v = src[k];
    if (v === undefined || v === null || v === '') claim[k] = false;
    else if (v === true || v === 'true' || v === 'yes') claim[k] = true;
    else if (v === false || v === 'false' || v === 'no') claim[k] = false;
    else errors.push(`${k} must be true or false`);
  }
  const basis = src.targetBasis === undefined || src.targetBasis === null || src.targetBasis === '' ? TARGET_BASIS.UNSPECIFIED : src.targetBasis;
  if (!Object.values(TARGET_BASIS).includes(basis)) errors.push('targetBasis must be original, current or unspecified');
  claim.targetBasis = basis;
  if (errors.length) throw new ContractError(errors);
  return claim;
}

function judgeDelivery(receipt) {
  const d = receipt.delivery ?? {};
  // The same standard as the receipt: done items without a resolution date cannot be shown to have been done by the
  // assessment date, so completion is not verified while any remain.
  if (d.status === 'completed' && d.doneWithoutResolutionDate > 0) {
    return { verdict: V.UNKNOWN, evidence: `All ${d.total} counted issues are done now, but ${d.doneWithoutResolutionDate} ${d.doneWithoutResolutionDate === 1 ? 'has' : 'have'} no resolution date in Jira, so completion by the assessment date cannot be established.` };
  }
  if (d.status === 'completed') return { verdict: V.VERIFIED, evidence: `All ${d.total} counted issues are done (${d.done} of ${d.total}).` };
  if (d.status === 'partial' || d.status === 'not_completed') {
    return { verdict: V.CONTRADICTED, evidence: `Only ${d.done} of ${d.total} counted issues are done.` };
  }
  return { verdict: V.UNKNOWN, evidence: 'No Jira work is linked to this contract, so delivery cannot be judged.' };
}

function judgeImproved(receipt, basis = TARGET_BASIS.ORIGINAL) {
  // Movement is read from the same contract version the target is judged against, so its baseline and window match.
  const views = promiseViews(receipt);
  const o = (basis === TARGET_BASIS.CURRENT ? views.current : views.original).outcome ?? {};
  const scope = views.amended ? (basis === TARGET_BASIS.CURRENT ? ' (measured as the current promise defines it)' : ' (measured as the original promise defines it)') : '';
  const base = num(o.baseline?.value);
  const mean = num(o.observation?.mean);
  const dir = o.direction;
  if (base === null || mean === null || (dir !== 'increase' && dir !== 'decrease')) {
    return { verdict: V.UNKNOWN, evidence: 'There is not enough measurement data to say whether the measure moved.' };
  }
  // Movement of a sample is not a verified improvement while the outcome itself is judged insufficient (for example one of
  // three required periods has data). Say what was seen, and that it is not enough to verify.
  if (o.status === 'insufficient_evidence') {
    const why = Array.isArray(o.reasons) && o.reasons.length ? ` ${o.reasons[0]}` : '';
    return { verdict: V.UNKNOWN, evidence: `The sampled value is ${show(mean)} against a baseline of ${show(base)}, but the evidence is insufficient to establish the outcome.${why}`.trim() };
  }
  const moved = dir === 'increase' ? mean - base : base - mean;
  const trend = o.preexistingTrend?.flagged === true ? ' A trend that began before the work was flagged, so this movement may not be new.' : '';
  const move = `from ${show(base)} to ${show(mean)}`;
  if (moved > 0) return { verdict: V.VERIFIED, move, evidence: `The measure moved ${move}, in the intended direction${scope}.${trend}` };
  return { verdict: V.CONTRADICTED, move, evidence: `The measure went ${move}, which is not in the intended direction${scope}.` };
}

function judgeTarget(receipt, basis) {
  const views = promiseViews(receipt);
  const amended = views.amended;
  const currentStatus = views.current.outcome.status;
  const originalStatus = views.original.outcome.status;
  const originalTarget = views.original.target;
  const currentTarget = views.current.target;
  // Each promise is shown with the measurement that was calculated for that same promise.
  const against = (status, t, outcome) => `${WORD[status] ?? status}${t === null ? '' : ` (target ${show(t)}, observed ${show(num(outcome?.observation?.mean))})`}`;

  // An unstated basis is judged against the original promise: it is the stricter reading and the one a reader assumes.
  const useCurrent = basis === TARGET_BASIS.CURRENT;
  const status = useCurrent ? currentStatus : originalStatus;
  let evidence = useCurrent
    ? `Against the current promise the target was ${against(currentStatus, currentTarget, views.current.outcome)}.`
    : `Against the original promise the target was ${against(originalStatus, originalTarget, views.original.outcome)}.`;
  if (amended) {
    evidence += useCurrent
      ? ` The promise was amended; against the original it was ${against(originalStatus, originalTarget, views.original.outcome)}.`
      : ` The promise was later amended; against the current promise it is ${against(currentStatus, currentTarget, views.current.outcome)}.`;
  }
  if (status === 'achieved') return { verdict: V.VERIFIED, evidence, amended };
  if (status === 'not_achieved') return { verdict: V.CONTRADICTED, evidence, amended };
  return { verdict: V.UNKNOWN, evidence, amended };
}

/** The most that the evidence supports, written from verified facts only. */
function supportedStatement(receipt, rows) {
  const parts = [];
  const by = Object.fromEntries(rows.map((r) => [r.claim, r]));
  const d = receipt.delivery ?? {};
  // Judged afresh, not taken from the rows: a claim the person did not make shows as "not claimed" there, which says
  // nothing about the work itself.
  const del = judgeDelivery(receipt);
  if (del.verdict === V.VERIFIED) parts.push(`The linked work was completed (${d.done} of ${d.total} issues done).`);
  else if (del.verdict === V.CONTRADICTED) parts.push(`The linked work was not fully completed (${d.done} of ${d.total} issues done).`);
  const imp = judgeImproved(receipt, TARGET_BASIS.ORIGINAL);
  if (imp.verdict !== V.UNKNOWN) parts.push(imp.verdict === V.VERIFIED ? `The measure moved ${imp.move}, in the intended direction.` : `The measure went ${imp.move}, not in the intended direction.`);
  const tgt = judgeTarget(receipt, TARGET_BASIS.ORIGINAL);
  if (tgt.verdict !== V.UNKNOWN) parts.push(tgt.verdict === V.VERIFIED ? 'The original target was achieved.' : 'The original target was not achieved.');
  parts.push('Whether the work caused the result is not established by this evidence.');
  return parts.join(' ');
}

/**
 * Judge a claim against a receipt. `receiptVerified` must be true: a receipt that failed verification supports nothing.
 * @param {object} receipt a stored receipt core (schema 1 or 2)
 * @param {object} claimInput { workCompleted, outcomeImproved, targetAchieved, causedByWork, targetBasis }
 */
export function evaluateClaim({ receipt, claim: claimInput, receiptVerified }) {
  const claim = normalizeClaim(claimInput);
  if (receiptVerified !== true) {
    return {
      overall: CLAIM_OVERALL.RECEIPT_NOT_VERIFIED,
      claims: [],
      supportedStatement: null,
      note: 'The receipt did not pass verification, so no claim can be checked against it.',
    };
  }
  if (!CLAIM_KEYS.some((k) => claim[k])) {
    return { overall: CLAIM_OVERALL.NOTHING_CLAIMED, claims: [], supportedStatement: null, note: 'No claim was given to check.' };
  }
  const judged = {
    workCompleted: judgeDelivery(receipt),
    outcomeImproved: judgeImproved(receipt, claim.targetBasis),
    targetAchieved: judgeTarget(receipt, claim.targetBasis),
    causedByWork: { verdict: V.UNKNOWN, evidence: CAUSATION_NOTE },
  };
  const LABEL = {
    workCompleted: 'Work completed',
    outcomeImproved: 'Outcome improved',
    targetAchieved: 'Target achieved',
    causedByWork: 'Work caused the outcome',
  };
  const rows = CLAIM_KEYS.map((k) => ({
    claim: k,
    label: LABEL[k],
    claimed: claim[k],
    verdict: claim[k] ? judged[k].verdict : V.NOT_CLAIMED,
    evidence: claim[k] ? judged[k].evidence : null,
    ...(k === 'targetAchieved' && claim[k] ? { basis: claim.targetBasis, promiseWasAmended: judged[k].amended } : {}),
  }));
  const claimed = rows.filter((r) => r.claimed);
  let overall = CLAIM_OVERALL.SUPPORTED;
  if (claimed.some((r) => r.verdict === V.CONTRADICTED)) overall = CLAIM_OVERALL.REJECTED;
  else if (claimed.some((r) => r.verdict === V.UNKNOWN)) overall = CLAIM_OVERALL.NOT_FULLY_SUPPORTED;
  return { overall, claims: rows, supportedStatement: supportedStatement(receipt, rows), note: undefined };
}
