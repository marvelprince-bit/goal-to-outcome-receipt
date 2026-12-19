/**
 * Adapter: raw Jira REST v3 issue JSON -> the engine's delivery input shape
 *   { key, statusCategory: 'new' | 'indeterminate' | 'done', resolution?, createdAt?, dueDate? }
 *
 * Rules:
 *  - Nothing is guessed. A response that cannot be classified is returned as an error, never as "open" or "done".
 *  - A missing resolution on a Done issue is allowed (Jira lets that happen) but produces a warning.
 *  - An empty list of issues is never turned into delivery evidence (see toDeliveryEvidence).
 */

export const JIRA_ISSUE_FIELDS = 'summary,status,issuetype,resolution,resolutiondate,created,duedate';
export const HISTORY_PAGE = 100;
export const HISTORY_MAX_PAGES = 5;
export const KNOWN_STATUS_CATEGORIES = Object.freeze(['new', 'indeterminate', 'done']);

const KEY_PATTERN = /^[A-Z][A-Z0-9_]+-[1-9][0-9]*$/;

/** Upper-cases and validates a Jira issue key. Returns { ok, key } or { ok:false, error }. */
export function parseIssueKey(input) {
  const key = typeof input === 'string' ? input.trim().toUpperCase() : '';
  if (!KEY_PATTERN.test(key)) {
    return {
      ok: false,
      error: { code: 'INVALID_ISSUE_KEY', message: `"${String(input ?? '')}" is not a valid Jira issue key (example: ABC-123).` },
    };
  }
  return { ok: true, key };
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const invalid = (key, message) => ({ ok: false, error: { code: 'INVALID_RESPONSE', key, message } });

/**
 * @param {unknown} raw parsed JSON body of GET /rest/api/3/issue/{key}
 * @returns {{ok:true, evidence:object, display:object, warnings:object[]} | {ok:false, error:object}}
 */
export function normalizeJiraIssue(raw) {
  if (!isObject(raw) || typeof raw.key !== 'string' || raw.key === '') {
    return invalid(undefined, 'Jira returned a response without an issue key.');
  }
  const key = raw.key;
  const f = raw.fields;
  if (!isObject(f)) return invalid(key, `Jira returned ${key} without a fields object.`);

  const status = f.status;
  if (!isObject(status) || !isObject(status.statusCategory) || typeof status.statusCategory.key !== 'string') {
    return invalid(key, `${key} has no status category in the response.`);
  }
  const categoryKey = status.statusCategory.key;
  if (!KNOWN_STATUS_CATEGORIES.includes(categoryKey)) {
    return {
      ok: false,
      error: {
        code: 'UNKNOWN_STATUS_CATEGORY',
        key,
        message: `${key} is in status "${status.name ?? 'unknown'}" whose category "${categoryKey}" is not new, indeterminate or done. Delivery cannot be judged from it.`,
      },
    };
  }

  const warnings = [];
  let resolution;
  if (f.resolution === null || f.resolution === undefined) {
    if (categoryKey === 'done') {
      warnings.push({
        code: 'DONE_WITHOUT_RESOLUTION',
        key,
        message: `${key} is Done but has no resolution, so it cannot be recognised as cancelled or duplicate work and is counted as delivered.`,
      });
    }
  } else if (isObject(f.resolution) && typeof f.resolution.name === 'string' && f.resolution.name !== '') {
    resolution = f.resolution.name;
    if (categoryKey !== 'done') {
      warnings.push({
        code: 'RESOLUTION_ON_OPEN_ISSUE',
        key,
        message: `${key} has resolution "${resolution}" but is not in a Done status category.`,
      });
    }
  } else {
    return invalid(key, `${key} has a resolution in an unrecognised shape.`);
  }

  const evidence = { key, statusCategory: categoryKey };
  if (resolution !== undefined) evidence.resolution = resolution;
  if (typeof f.created === 'string' && f.created !== '') evidence.createdAt = f.created;
  if (typeof f.duedate === 'string' && f.duedate !== '') evidence.dueDate = f.duedate;
  if (typeof f.resolutiondate === 'string' && f.resolutiondate !== '') evidence.resolvedAt = f.resolutiondate;

  const display = {
    key,
    summary: typeof f.summary === 'string' ? f.summary : null,
    issueType: isObject(f.issuetype) && typeof f.issuetype.name === 'string' ? f.issuetype.name : null,
    statusName: typeof status.name === 'string' ? status.name : null,
    statusCategory: categoryKey,
    resolution: resolution ?? null,
    created: evidence.createdAt ?? null,
    dueDate: evidence.dueDate ?? null,
  };

  const statusId = typeof status.id === 'string' || typeof status.id === 'number' ? String(status.id) : null;
  return { ok: true, evidence, display, warnings, statusId };
}

/**
 * The date a done issue last moved into the status it is in now, from Jira's status history (changelog pages).
 * Returns the ISO timestamp, or null when the history does not show it (no transition into that status, which includes
 * an issue created in that status). It is a date Jira recorded, not a guess; a null is never turned into a date.
 */
export function completionFromHistory(histories, statusId) {
  if (!Array.isArray(histories) || statusId === null || statusId === undefined) return null;
  let latest = null;
  for (const h of histories) {
    if (!isObject(h) || typeof h.created !== 'string' || Number.isNaN(Date.parse(h.created)) || !Array.isArray(h.items)) continue;
    for (const item of h.items) {
      if (isObject(item) && item.field === 'status' && String(item.to) === String(statusId)) {
        if (latest === null || Date.parse(h.created) > Date.parse(latest)) latest = h.created;
      }
    }
  }
  return latest;
}

/**
 * Turns per-issue normalization results into engine input, or refuses.
 * - Zero results is NOT evidence of zero work: it returns NO_ISSUES_PROVIDED.
 * - If any issue failed, nothing is returned for the engine: DELIVERY_EVIDENCE_INCOMPLETE lists every problem.
 * @param {Array<{ok:boolean, evidence?:object, warnings?:object[], error?:object}>} results
 */
export function toDeliveryEvidence(results) {
  if (!Array.isArray(results) || results.length === 0) {
    return {
      ok: false,
      error: {
        code: 'NO_ISSUES_PROVIDED',
        message: 'No Jira issues were provided. An empty list is not treated as zero work; add the linked issue keys.',
      },
    };
  }
  const problems = results.filter((r) => !r.ok).map((r) => r.error);
  if (problems.length > 0) {
    return {
      ok: false,
      error: {
        code: 'DELIVERY_EVIDENCE_INCOMPLETE',
        message: `${problems.length} of ${results.length} issues could not be read, so delivery was not computed.`,
        problems,
      },
    };
  }
  return {
    ok: true,
    issues: results.map((r) => r.evidence),
    warnings: results.flatMap((r) => r.warnings ?? []),
  };
}
