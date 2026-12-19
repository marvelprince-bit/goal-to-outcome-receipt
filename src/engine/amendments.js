import { createHash } from 'node:crypto';
import { DAY_MS, parseISODate } from './dates.js';
import { ContractError } from './errors.js';
import { computeOutcome } from './outcome.js';
import { buildHeadline, buildReceiptCore, canonicalJson } from './receipt.js';

export const ENGINE_ID = 'outcome-receipt-engine/0.5.0';
/**
 * Engines that really produced receipts before this one. A proof made by one of them is checked against its own
 * digests and reported as not replayable here; any other engine name is rejected. 0.4.0 changed only wording.
 */
export const PRIOR_ENGINE_IDS = Object.freeze(['outcome-receipt-engine/0.2.0', 'outcome-receipt-engine/0.3.0', 'outcome-receipt-engine/0.4.0']);

const FIELD_WORD = {
  'target.value': 'target',
  direction: 'direction',
  cadence: 'reporting cadence',
  'baseline.start': 'baseline start',
  'baseline.end': 'baseline end',
  'baseline.value': 'baseline value',
  'observation.start': 'observation start',
  'observation.end': 'observation end',
  minPoints: 'minimum data points',
  maxMissingRatio: 'maximum missing ratio',
};

export const PROMISE_KIND = Object.freeze({
  PROSPECTIVE_UNAMENDED: 'prospective_unamended',
  PROSPECTIVE_LATER_AMENDED: 'prospective_later_amended',
  RETROSPECTIVE: 'retrospective',
});

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

function parseTimestamp(s) {
  if (typeof s !== 'string' || !TIMESTAMP.test(s)) return null;
  // The calendar day and the clock must really exist: Date.parse alone rolls 2026-02-31 over to March.
  if (parseISODate(s.slice(0, 10)) === null) return null;
  const hh = Number(s.slice(11, 13));
  const mm = Number(s.slice(14, 16));
  const ss = Number(s.slice(17, 19));
  if (hh > 23 || mm > 59 || ss > 59) return null;
  const ms = Date.parse(s);
  return Number.isNaN(ms) ? null : ms;
}

function flatten(obj, prefix = '', out = {}) {
  for (const key of Object.keys(obj).sort()) {
    const value = obj[key];
    const path = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) flatten(value, path, out);
    else out[path] = value;
  }
  return out;
}

/** Field by field differences between two contracts, e.g. [{ path: 'target.value', from: 80, to: 70 }]. */
export function diffContracts(a, b) {
  const fa = flatten(a);
  const fb = flatten(b);
  const paths = [...new Set([...Object.keys(fa), ...Object.keys(fb)])].sort();
  const changes = [];
  for (const path of paths) {
    const from = fa[path] ?? null;
    const to = fb[path] ?? null;
    if (JSON.stringify(from) !== JSON.stringify(to)) changes.push({ path, from, to });
  }
  return changes;
}

const stripAsOf = ({ asOf: _asOf, ...rest }) => rest;
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * Judge the SAME evidence against every version of a commitment.
 * versions: [{ version: 1, approvedAt: ISO timestamp, contract }, { version: 2, ... }] in order.
 * dataRecordedAt: ISO timestamp of when this system first recorded the measurement data, or null if unknown.
 * Nothing here decides whether an amendment was legitimate. It only reports what changed, when, and whether the verdict depends on it.
 * @throws {ContractError}
 */
export function evaluateCommitments({ versions, series, asOf, dataRecordedAt = null, ruleLevel = 0 }) {
  const errors = [];
  if (!Array.isArray(versions) || versions.length === 0) throw new ContractError(['At least one contract version is required.']);
  let previousMs = -Infinity;
  const parsed = versions.map((v, i) => {
    const approvedMs = parseTimestamp(v?.approvedAt);
    if (v?.version !== i + 1) errors.push(`Contract versions must be numbered 1, 2, 3 in order; position ${i + 1} has version ${v?.version}.`);
    if (approvedMs === null) errors.push(`Version ${i + 1}: approvedAt must be an ISO timestamp such as 2026-03-31T10:00:00Z.`);
    else if (approvedMs < previousMs) errors.push(`Version ${i + 1} was approved before the previous version.`);
    if (approvedMs !== null) previousMs = approvedMs;
    return { version: i + 1, approvedAt: v?.approvedAt, approvedMs, contract: v?.contract };
  });
  let recordedMs = null;
  if (dataRecordedAt !== null && dataRecordedAt !== undefined) {
    recordedMs = parseTimestamp(dataRecordedAt);
    if (recordedMs === null) errors.push('dataRecordedAt must be an ISO timestamp or null.');
  }
  if (errors.length) throw new ContractError(errors);

  const evaluated = parsed.map((v) => {
    try {
      return { ...v, outcome: computeOutcome({ contract: v.contract, series, asOf, ruleLevel }) };
    } catch (e) {
      if (e instanceof ContractError) throw new ContractError(e.errors.map((m) => `Version ${v.version}: ${m}`));
      throw e;
    }
  });

  const original = evaluated[0];
  const current = evaluated[evaluated.length - 1];

  const originalWindowOpensMs = parseISODate(original.contract.observation.start);
  const originalWindowClosesMs = parseISODate(original.contract.observation.end) + DAY_MS;
  const originalPrecommitted = original.approvedMs < originalWindowOpensMs;

  const amendments = [];
  for (let i = 1; i < evaluated.length; i++) {
    const to = evaluated[i];
    amendments.push({
      from: evaluated[i - 1].version,
      to: to.version,
      approvedAt: to.approvedAt,
      changes: diffContracts(evaluated[i - 1].contract, to.contract),
      afterWindowOpened: to.approvedMs >= originalWindowOpensMs,
      afterWindowClosed: to.approvedMs >= originalWindowClosesMs,
      afterDataRecorded: recordedMs === null ? null : to.approvedMs > recordedMs,
    });
  }

  const drift = {
    differs: original.outcome.status !== current.outcome.status,
    originalStatus: original.outcome.status,
    currentStatus: current.outcome.status,
  };

  let kind = PROMISE_KIND.PROSPECTIVE_UNAMENDED;
  if (!originalPrecommitted) kind = PROMISE_KIND.RETROSPECTIVE;
  else if (amendments.length > 0) kind = PROMISE_KIND.PROSPECTIVE_LATER_AMENDED;

  const limitations = [];
  if (kind === PROMISE_KIND.RETROSPECTIVE) {
    limitations.push(
      `The original promise was approved on ${day(original.approvedMs)}, on or after the observation window opened (${original.contract.observation.start}). This is a retrospective assessment, not a genuine precommitment.`,
    );
  }
  for (const a of amendments) {
    const what = a.changes.map((c) => `the ${FIELD_WORD[c.path] ?? c.path} from ${c.from} to ${c.to}`).join('; ') || 'no field values';
    limitations.push(`Version ${a.to} was approved on ${day(Date.parse(a.approvedAt))} and changed ${what}.`);
    if (a.afterDataRecorded === true) limitations.push(`Version ${a.to} was approved after this system had recorded the measurement data.`);
    if (a.afterDataRecorded === null) {
      limitations.push(`The time the measurement data was first recorded is unknown, so this receipt cannot say whether version ${a.to} was approved before or after the results existed.`);
    }
    if (a.afterWindowClosed) limitations.push(`Version ${a.to} was approved after the original observation window closed.`);
  }
  if (drift.differs) {
    limitations.push(
      `On the same evidence the outcome is ${OUTCOME_WORD[drift.originalStatus] ?? drift.originalStatus} against the original promise (version 1) and ${OUTCOME_WORD[drift.currentStatus] ?? drift.currentStatus} against the current promise (version ${current.version}). The amendment changed the verdict.`,
    );
  }
  if (amendments.length > 0) limitations.push('This receipt does not establish why the promise was amended. Amendments can be legitimate.');
  limitations.push(
    'Approval times and the time the data was recorded are supplied as inputs. The digests show they were not changed afterwards. They do not prove the times are true.',
  );

  return { versions: evaluated, original, current, kind, originalPrecommitted, amendments, drift, limitations };
}

const OUTCOME_WORD = { achieved: 'achieved', not_achieved: 'not achieved', insufficient_evidence: 'not yet judgeable' };

/** When the verdict depends on an amendment the headline must say so, because a headline is what gets read. */
function headlineFor(deliveryStatus, currentOutcomeStatus, drift) {
  if (!drift.differs) return buildHeadline(deliveryStatus, currentOutcomeStatus);
  const delivery = buildHeadline(deliveryStatus, currentOutcomeStatus).split(';')[0];
  return `${delivery}; the outcome is ${OUTCOME_WORD[drift.currentStatus]} against the current promise but ${OUTCOME_WORD[drift.originalStatus]} against the original.`;
}

const amendedHeadline = (deliveryStatus, c) => headlineFor(deliveryStatus, c.current.outcome.status, c.drift);

/**
 * Re-checks a stored amended (schema 2) receipt: the fingerprint over its parts and commitments, the headline, and
 * that the top level outcome verdict is the current version's. Limitations text and timestamps are not covered.
 * @returns {string[]} problems, empty when everything that can be recomputed matches
 */
export function verifyAmendedReceipt(r) {
  const problems = [];
  try {
    const { asOf: _asOf, ...outcomeFp } = r.outcome;
    const baseFingerprint = sha256(
      canonicalJson({ subject: r.subject, contract: r.contract, delivery: r.delivery, outcome: outcomeFp, dataset: r.dataset, verdict: r.verdict }),
    );
    if (sha256(canonicalJson({ base: baseFingerprint, commitments: r.commitments })) !== r.fingerprint) {
      problems.push('FINGERPRINT_MISMATCH: stored content no longer matches its fingerprint.');
    }
    const c = r.commitments;
    if (r.headline !== headlineFor(r.verdict.delivery, r.verdict.outcome, c.drift)) problems.push('HEADLINE_MISMATCH: headline does not match the verdict.');
    const current = c.versions.find((v) => v.version === c.currentVersion);
    if (!current || current.outcome.status !== r.verdict.outcome) problems.push('VERDICT_MISMATCH: the outcome verdict is not the current version\'s.');
  } catch {
    problems.push('Receipt content is incomplete and cannot be verified.');
  }
  return problems;
}

/** The JSON safe, asOf free summary that goes into a receipt and its fingerprint. */
export function summarizeCommitments(c) {
  return {
    kind: c.kind,
    originalPrecommitted: c.originalPrecommitted,
    originalVersion: c.original.version,
    currentVersion: c.current.version,
    versions: c.versions.map((v) => ({ version: v.version, approvedAt: v.approvedAt, contract: v.contract, outcome: stripAsOf(v.outcome) })),
    amendments: c.amendments,
    drift: c.drift,
  };
}

/**
 * A receipt judged against the current promise, with the original promise replayed beside it.
 * Everything the base receipt guarantees still holds, and the attribution note stays the first limitation.
 */
export function buildAmendedReceiptCore({ subject, versions, series, asOf, delivery, dataset, dataRecordedAt = null, generatedBy = ENGINE_ID, ruleLevel = 0 }) {
  const c = evaluateCommitments({ versions, series, asOf, dataRecordedAt, ruleLevel });
  const base = buildReceiptCore({ subject, contract: c.current.contract, delivery, outcome: c.current.outcome, dataset, generatedBy, ruleLevel });
  const commitments = summarizeCommitments(c);
  const { fingerprint: baseFingerprint, ...rest } = base;
  return {
    ...rest,
    schema: 'outcome-receipt/2',
    headline: amendedHeadline(delivery.status, c),
    commitments,
    limitations: [...base.limitations, ...c.limitations],
    fingerprint: sha256(canonicalJson({ base: baseFingerprint, commitments })),
  };
}
