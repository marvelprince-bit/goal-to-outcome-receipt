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
export function computeDelivery({ issues, contractDate, asOf, excludedResolutions = DEFAULT_EXCLUDED_RESOLUTIONS }) {
  const errors = [];
  if (!Array.isArray(issues)) errors.push('issues must be an array.');
  const contractMs = parseISODate(contractDate);
  const asOfMs = parseISODate(asOf);
  if (contractMs === null) errors.push('contractDate must be a valid date (YYYY-MM-DD).');
  if (asOfMs === null) errors.push('asOf must be a valid date (YYYY-MM-DD).');
  if (errors.length) throw new ContractError(errors);

  const counted = [];
  const excluded = [];
  for (const issue of issues) {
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
    steps: [
      {
        label: 'Delivery',
        formula: `${done} done of ${total} counted work items (${excluded.length} excluded as cancelled or duplicate)`,
        result: completionRatio === null ? 'no linked work' : `${Math.round(completionRatio * 1000) / 10}%`,
      },
    ],
  };
}
