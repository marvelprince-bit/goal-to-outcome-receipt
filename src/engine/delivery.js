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
/** The counting rule a receipt was made with. Recorded in each proof, so a receipt always replays under its own rule. */
export const DELIVERY_RULE_AS_OF = 'as-of';

export function computeDelivery({ issues, contractDate, asOf, asOfRule = false, excludedResolutions = DEFAULT_EXCLUDED_RESOLUTIONS }) {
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
    if (issue.statusCategory === 'done' && resolved === null) doneUndated += 1;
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
    .map((i) => [String(i.key ?? ''), i.statusCategory ?? null, i.resolution ?? null, day(i.createdAt), day(i.dueDate)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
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
    steps: [
      {
        label: 'Delivery',
        formula: `${done} done of ${total} counted work items (${excluded.length} excluded as cancelled or duplicate${doneAfterAsOf ? `; ${doneAfterAsOf} finished after ${asOf}, counted as open` : ''}${createdAfterAsOf.length ? `; ${createdAfterAsOf.length} created after ${asOf}, left out` : ''})`,
        result: completionRatio === null ? 'no linked work' : `${Math.round(completionRatio * 1000) / 10}%`,
      },
    ],
  };
}
