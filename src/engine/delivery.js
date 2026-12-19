import { createHash } from 'node:crypto';
import { parseISODate } from './dates.js';
import { ContractError } from './errors.js';

export const DELIVERY_STATUS = Object.freeze({
  COMPLETED: 'completed',
  PARTIAL: 'partial',
  NOT_COMPLETED: 'not_completed',
  NO_LINKED_WORK: 'no_linked_work',
});

const DEFAULT_EXCLUDED_RESOLUTIONS = ["Won't Do", 'Duplicate', 'Cannot Reproduce'];
const day = (s) => (typeof s === 'string' ? s.slice(0, 10) : null);

/**
 * Summarize how much of the linked work was delivered.
 * issues: [{ key, statusCategory: 'new'|'indeterminate'|'done', resolution?, createdAt?, dueDate? }]
 * Issues closed with an excluded resolution (for example "Won't Do") are left out of the count so
 * that cancelled work does not inflate or deflate delivery.
 */
/**
 * Calculation rules. A receipt records the rule it was made with in its proof, and always replays under that rule, so
 * a change to the calculation never alters a receipt that already exists. A change to what the engine outputs MUST get
 * a new rule; test/rule-fixtures.test.js holds a frozen proof for every rule and fails if any of them stops replaying.
 *   (none)   level 0  receipts made up to v60: Jira status when saved, every reading counted.
 *   as-of    level 1  v62 to v63: work and readings judged as of the assessment date; outcome notes.
 *            level 1.5 v64 recorded the same label with three more checks (baseline coverage limit, baseline.expected,
 *                     undated completion). Both are released calculations, so a proof labelled as-of replays under
 *                     either and the result says which one matched. No other label has more than one reading.
 *   as-of-2  level 2  v65: baseline coverage limit, undated completion disclosed, coverage by distinct period in the
 *                     limitations, and the date Jira was read recorded with the inputs.
 *   as-of-3  level 3  v66 to v68: undated completion counted only among counted issues (not excluded ones), and each
 *                     issue's resolution date included in the evidence fingerprint.
 *   as-of-4  level 4  v69 on: a done issue with no resolution date may carry a completion date taken from Jira's status
 *                     history (resolvedAtSource 'status-history'); the source is part of the evidence fingerprint and
 *                     the number of issues dated this way is recorded.
 */
export const RULES = Object.freeze({ 'as-of': 1, 'as-of-2': 2, 'as-of-3': 3, 'as-of-4': 4 });
export const CURRENT_RULE = 'as-of-4';
export const CURRENT_RULE_LEVEL = RULES[CURRENT_RULE];
/** Kept for callers of v62 to v64. */
export const DELIVERY_RULE_AS_OF = CURRENT_RULE;
/** Every calculation a recorded label has been released with, oldest first. */
export const RULE_READINGS = Object.freeze({ 'as-of': [1, 1.5], 'as-of-2': [2], 'as-of-3': [3], 'as-of-4': [4] });
// No label: up to v60 (level 0), and v61, which applied the level 1 calculation for a few minutes before labels existed.
export const readingsOf = (rule) => (rule === undefined || rule === null ? [0, 1] : RULE_READINGS[rule] ?? null);
/** The level of a recorded rule: 0 when none was recorded, null when the rule is unknown to this engine. */
export const ruleLevelOf = (rule) => (rule === undefined || rule === null ? 0 : Object.prototype.hasOwnProperty.call(RULES, rule) ? RULES[rule] : null);

export function computeDelivery({ issues, contractDate, asOf, ruleLevel = 0, readOn = null, excludedResolutions = DEFAULT_EXCLUDED_RESOLUTIONS }) {
  const asOfRule = ruleLevel >= 1;
  const errors = [];
  if (!Array.isArray(issues)) errors.push('issues must be an array.');
  const contractMs = parseISODate(contractDate);
  const asOfMs = parseISODate(asOf);
  if (contractMs === null) errors.push('contractDate must be a valid date (YYYY-MM-DD).');
  if (asOfMs === null) errors.push('asOf must be a valid date (YYYY-MM-DD).');
  if (errors.length) throw new ContractError(errors);

  // Jira is read when the receipt is made, which can be after the assessment date. An issue resolved after that date
  // was still open on it, and an issue created after it did not exist yet. Both are judged as of the assessment date,
  // using Jira's own resolution and creation dates. An issue without a resolution date keeps its current status.
  const createdAfterAsOf = [];
  const asOfIssues = [];
  let doneAfterAsOf = 0;
  let doneUndated = 0;
  for (const issue of issues) {
    // Receipts made before this rule existed counted Jira's status at the time of saving. They keep that rule.
    if (!asOfRule) { asOfIssues.push(issue); continue; }
    const created = parseISODate(day(issue.createdAt));
    if (created !== null && created > asOfMs) { createdAfterAsOf.push(issue); continue; }
    const resolved = parseISODate(day(issue.resolvedAt));
    if (issue.statusCategory === 'done' && resolved !== null && resolved > asOfMs) {
      doneAfterAsOf += 1;
      const { resolution: _r, ...rest } = issue;
      asOfIssues.push({ ...rest, statusCategory: 'indeterminate' });
      continue;
    }
    // Done, but Jira gives no resolution date: when it was finished cannot be checked, so it is counted as done and said so.
    // Only from rule 2, and only when Jira was read after the assessment date: read on the day itself, status is current.
    const readMs = parseISODate(readOn);
    // From rule 3 only counted issues: one excluded as cancelled or duplicate does not make delivered work uncertain.
    const excludedHere = issue.statusCategory === 'done' && issue.resolution && excludedResolutions.includes(issue.resolution);
    if (ruleLevel >= 1.5 && issue.statusCategory === 'done' && resolved === null && (readMs === null || readMs > asOfMs) && !(ruleLevel >= 3 && excludedHere)) doneUndated += 1;
    asOfIssues.push(issue);
  }

  const counted = [];
  const excluded = [];
  for (const issue of asOfIssues) {
    if (issue.statusCategory === 'done' && issue.resolution && excludedResolutions.includes(issue.resolution)) {
      excluded.push(issue);
    } else {
      counted.push(issue);
    }
  }

  const total = counted.length;
  const done = counted.filter((i) => i.statusCategory === 'done').length;
  const addedAfterContract = counted.filter((i) => {
    const created = parseISODate(day(i.createdAt));
    return created !== null && created > contractMs;
  }).length;
  const overdueOpen = counted.filter((i) => {
    if (i.statusCategory === 'done') return false;
    const due = parseISODate(day(i.dueDate));
    return due !== null && due < asOfMs;
  }).length;

  let status;
  if (total === 0) status = DELIVERY_STATUS.NO_LINKED_WORK;
  else if (done === total) status = DELIVERY_STATUS.COMPLETED;
  else if (done === 0) status = DELIVERY_STATUS.NOT_COMPLETED;
  else status = DELIVERY_STATUS.PARTIAL;

  const completionRatio = total === 0 ? null : done / total;
  // The evidence itself, not only the counts: which issues, in which state. Swapping one done issue for another, or
  // swapping which issue is done, leaves every count the same but is different evidence, so it must change the receipt.
  const evidenceRows = (Array.isArray(issues) ? issues : [])
    // From rule 3 the resolution date is part of the evidence, so moving it is a change the fingerprint and monitor see.
    .map((i) => (ruleLevel >= 4
      ? [String(i.key ?? ''), i.statusCategory ?? null, i.resolution ?? null, day(i.createdAt), day(i.dueDate), day(i.resolvedAt), i.resolvedAtSource ?? null]
      : ruleLevel >= 3
      ? [String(i.key ?? ''), i.statusCategory ?? null, i.resolution ?? null, day(i.createdAt), day(i.dueDate), day(i.resolvedAt)]
      : [String(i.key ?? ''), i.statusCategory ?? null, i.resolution ?? null, day(i.createdAt), day(i.dueDate)]))
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const doneDatedFromHistory = ruleLevel >= 4 ? counted.filter((i) => i.statusCategory === 'done' && i.resolvedAtSource === 'status-history').length : 0;
  const evidence = {
    issueKeys: evidenceRows.map((r) => r[0]),
    digest: createHash('sha256').update(JSON.stringify(evidenceRows)).digest('hex'),
  };
  return {
    status,
    total,
    done,
    open: total - done,
    excluded: excluded.length,
    addedAfterContract,
    overdueOpen,
    completionRatio,
    evidence,
    // Present only when it applies, so receipts where nothing changed keep exactly the fields they always had.
    ...(doneAfterAsOf > 0 ? { doneAfterAsOf } : {}),
    ...(createdAfterAsOf.length > 0 ? { createdAfterAsOf: createdAfterAsOf.length } : {}),
    ...(doneUndated > 0 ? { doneWithoutResolutionDate: doneUndated } : {}),
    ...(doneDatedFromHistory > 0 ? { doneDatedFromStatusHistory: doneDatedFromHistory } : {}),
    steps: [
      {
        label: 'Delivery',
        formula: `${done} done of ${total} counted work items (${excluded.length} excluded as cancelled or duplicate${doneAfterAsOf ? `; ${doneAfterAsOf} finished after ${asOf}, counted as open` : ''}${createdAfterAsOf.length ? `; ${createdAfterAsOf.length} created after ${asOf}, left out` : ''})`,
        result: completionRatio === null ? 'no linked work' : `${Math.round(completionRatio * 1000) / 10}%`,
      },
    ],
  };
}
