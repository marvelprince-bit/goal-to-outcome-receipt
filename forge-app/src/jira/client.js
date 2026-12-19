import { HISTORY_MAX_PAGES, HISTORY_PAGE, completionFromHistory, normalizeJiraIssue, parseIssueKey } from './adapter.js';

/**
 * Reads one Jira issue through an injected `fetchIssueRaw(key)` that returns a Response-like object
 * ({ status:number, text():Promise<string> }). In production that is api.asUser().requestJira(...),
 * in tests it is a fake. Every failure becomes a typed error. Nothing here ever returns "empty" as success.
 */
export async function readIssue(fetchIssueRaw, rawKey) {
  const parsed = parseIssueKey(rawKey);
  if (!parsed.ok) return parsed;
  const key = parsed.key;

  let response;
  try {
    response = await fetchIssueRaw(key);
  } catch (e) {
    return {
      ok: false,
      error: {
        code: 'INTEGRATION_UNAVAILABLE',
        key,
        message: 'The Jira request could not be sent. Jira may be unavailable on this site, or the app is not installed for Jira.',
        detail: e instanceof Error ? e.message : String(e),
      },
    };
  }

  const status = response?.status;
  let bodyText = '';
  try {
    bodyText = typeof response?.text === 'function' ? await response.text() : '';
  } catch {
    bodyText = '';
  }

  if (status === 200) {
    let json;
    try {
      json = JSON.parse(bodyText);
    } catch {
      return { ok: false, error: { code: 'INVALID_RESPONSE', key, message: `Jira returned 200 for ${key} but the body was not valid JSON.` } };
    }
    const normalized = normalizeJiraIssue(json);
    if (normalized.ok && normalized.evidence.key.toUpperCase() !== key) {
      // Jira follows renamed/moved keys. Accept it, but say so.
      normalized.warnings.push({
        code: 'KEY_REDIRECTED',
        key,
        message: `${key} resolved to ${normalized.evidence.key}.`,
      });
    }
    if (!normalized.ok && !normalized.error.key) normalized.error.key = key;
    return normalized;
  }

  return { ok: false, error: mapHttpError(status, bodyText, key) };
}

function mapHttpError(status, bodyText, key) {
  const lower = bodyText.toLowerCase();
  if (status === 401) {
    if (lower.includes('scope does not match')) {
      return {
        code: 'MISSING_SCOPES',
        key,
        message: 'The app lacks a required Jira scope (read:jira-work). Add it to the manifest, deploy, then run `forge install --upgrade`.',
      };
    }
    return { code: 'NOT_AUTHENTICATED', key, message: 'Jira did not accept the current user session. Reload the page and sign in again.' };
  }
  if (status === 403) {
    return { code: 'PERMISSION_DENIED', key, message: `You do not have permission to read ${key}.` };
  }
  if (status === 404) {
    return {
      code: 'ISSUE_NOT_FOUND',
      key,
      message: `${key} does not exist, or you cannot see it. Jira returns 404 for both cases.`,
    };
  }
  if (status === 429) {
    return { code: 'RATE_LIMITED', key, message: 'Jira is rate limiting this app. Try again shortly.' };
  }
  if (typeof status === 'number' && status >= 500) {
    return { code: 'INTEGRATION_UNAVAILABLE', key, message: `Jira returned a server error (${status}). Try again later.` };
  }
  return { code: 'UNEXPECTED_STATUS', key, message: `Jira returned an unexpected status (${String(status)}) for ${key}.` };
}

/**
 * Reads the status history of one done issue and returns the date it last moved into its current status.
 * { ok:true, date } when the history shows it, { ok:true, date:null } when it shows no such move, { ok:false } when the
 * history could not be read in full. The caller then leaves the issue undated and says so; nothing is guessed.
 */
export async function readCompletionDate(fetchChangelogRaw, key, statusId) {
  if (typeof fetchChangelogRaw !== 'function' || statusId === null || statusId === undefined) return { ok: false };
  const histories = [];
  try {
    let startAt = 0;
    for (let page = 0; page < HISTORY_MAX_PAGES; page += 1) {
      const response = await fetchChangelogRaw(key, startAt);
      if (response?.status !== 200) return { ok: false };
      const body = JSON.parse(await response.text());
      const values = Array.isArray(body?.values) ? body.values : null;
      if (values === null) return { ok: false };
      histories.push(...values);
      if (body.isLast === true || values.length === 0) return { ok: true, date: completionFromHistory(histories, statusId) };
      startAt += values.length;
      if (typeof body.total === 'number' && startAt >= body.total) return { ok: true, date: completionFromHistory(histories, statusId) };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

export { HISTORY_PAGE };
