import { createHash } from 'node:crypto';
import { DELIVERY_STATUS } from './delivery.js';
import { OUTCOME_STATUS } from './outcome.js';

export const ATTRIBUTION_NOTE =
  'Attribution not assessed. This receipt reports what was observed. It does not show that the linked work caused any change.';

/** JSON with sorted keys so the same content always hashes the same. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const key of Object.keys(obj)) deepFreeze(obj[key]);
  }
  return obj;
}

const DELIVERY_CLAUSE = {
  [DELIVERY_STATUS.COMPLETED]: 'Linked work is complete',
  [DELIVERY_STATUS.PARTIAL]: 'Linked work is partly complete',
  [DELIVERY_STATUS.NOT_COMPLETED]: 'Linked work is not complete',
  [DELIVERY_STATUS.NO_LINKED_WORK]: 'No linked work was found',
};
const OUTCOME_CLAUSE = {
  [OUTCOME_STATUS.ACHIEVED]: 'the target outcome was observed',
  [OUTCOME_STATUS.NOT_ACHIEVED]: 'the target outcome was not observed',
  [OUTCOME_STATUS.INSUFFICIENT]: 'the evidence is not yet sufficient to judge the outcome',
};

export function buildHeadline(deliveryStatus, outcomeStatus) {
  return `${DELIVERY_CLAUSE[deliveryStatus]}; ${OUTCOME_CLAUSE[outcomeStatus]}.`;
}

function buildLimitations({ delivery, outcome, ruleLevel = 0 }) {
  const out = [ATTRIBUTION_NOTE];
  if (outcome.status === OUTCOME_STATUS.INSUFFICIENT) {
    for (const r of outcome.reasons) out.push(`Insufficient evidence: ${r}`);
  }
  if (ruleLevel >= 2) {
    // From rule 2, coverage is counted in distinct reporting periods: several readings in one period cannot fill another.
    const periods = outcome.observation.periodsCovered ?? 0;
    const missingPeriods = outcome.observation.expected - periods;
    if (outcome.status !== OUTCOME_STATUS.INSUFFICIENT && missingPeriods > 0) {
      out.push(`${missingPeriods} of ${outcome.observation.expected} expected observation periods have no data.`);
    }
    if (periods > 0 && periods < 6) {
      out.push(`Small sample: the verdict rests on ${periods} observation period${periods === 1 ? '' : 's'} (${outcome.observation.points} reading${outcome.observation.points === 1 ? '' : 's'}).`);
    }
    if (ruleLevel >= 4 && delivery.doneDatedFromStatusHistory > 0) {
      out.push(`${delivery.doneDatedFromStatusHistory} done linked work item${delivery.doneDatedFromStatusHistory === 1 ? ' has' : 's have'} no resolution date in Jira. ${delivery.doneDatedFromStatusHistory === 1 ? 'Its' : 'Their'} completion date is the day ${delivery.doneDatedFromStatusHistory === 1 ? 'it' : 'they'} last moved into the current status, from Jira's status history.`);
    }
    if (delivery.doneWithoutResolutionDate > 0) {
      out.push(`${delivery.doneWithoutResolutionDate} done linked work item${delivery.doneWithoutResolutionDate === 1 ? ' has' : 's have'} no resolution date in Jira, so completion by the assessment date cannot be established.`);
    }
  } else {
    const missing = outcome.observation.expected - outcome.observation.points;
    if (outcome.status !== OUTCOME_STATUS.INSUFFICIENT && missing > 0) {
      out.push(`${missing} of ${outcome.observation.expected} expected observation data points are missing.`);
    }
    if (outcome.observation.points > 0 && outcome.observation.points < 6) {
      out.push(`Small sample: the verdict rests on ${outcome.observation.points} observation data points.`);
    }
  }
  if (outcome.preexistingTrend?.flagged) {
    out.push(
      'The metric was already moving toward the target before the work. A large share of the observed change may be continuation of that trend.',
    );
  }
  if (delivery.status === DELIVERY_STATUS.PARTIAL) {
    out.push(`Only ${delivery.done} of ${delivery.total} linked work items are done.`);
  }
  if (delivery.addedAfterContract > 0) {
    out.push(`${delivery.addedAfterContract} linked work items were added after the outcome contract date.`);
  }
  if (delivery.overdueOpen > 0) {
    out.push(`${delivery.overdueOpen} open linked work items are past their due date.`);
  }
  return out;
}

/**
 * Assemble a receipt (without version or timestamp) from engine results.
 * The fingerprint covers everything that matters to the verdict, so identical inputs give an identical fingerprint.
 */
export function buildReceiptCore({ subject, contract, delivery, outcome, dataset, generatedBy = 'outcome-receipt-engine/0.1.0', ruleLevel = 0 }) {
  const verdict = { delivery: delivery.status, outcome: outcome.status };
  const core = {
    schema: 'outcome-receipt/1',
    subject,
    contract,
    delivery,
    outcome,
    dataset: { hash: dataset.hash, rowCount: dataset.rowCount },
    verdict,
    headline: buildHeadline(delivery.status, outcome.status),
    limitations: buildLimitations({ delivery, outcome, ruleLevel }),
    attribution: ATTRIBUTION_NOTE,
    generatedBy,
  };
  const { asOf: _ignoredAsOf, ...outcomeForFingerprint } = outcome;
  const fingerprint = sha256(
    canonicalJson({ subject, contract, delivery, outcome: outcomeForFingerprint, dataset: core.dataset, verdict }),
  );
  return { ...core, fingerprint };
}

/**
 * Append only versioning. If nothing that matters changed, the latest receipt is returned and no version is created.
 * Otherwise a new frozen receipt with the next version number is returned. Older receipts are never modified.
 * @returns {{receipt: object, created: boolean}}
 */
export function nextReceiptVersion(history, core, nowIso) {
  const last = history.length ? history[history.length - 1] : null;
  if (last && last.fingerprint === core.fingerprint) return { receipt: last, created: false };
  const version = (last?.version ?? 0) + 1;
  const receipt = deepFreeze({
    ...core,
    version,
    receiptId: `${core.subject.type}:${core.subject.id}:v${version}`,
    createdAt: nowIso,
    supersedes: last ? last.receiptId : null,
  });
  return { receipt, created: true };
}
