/**
 * Who may read a saved receipt: only someone who can see every Jira issue linked to it, now. A receipt summarises that
 * work, so it must not outlive the reader's Jira permissions. The check runs as the reader (asUser) on every read.
 * Which issues were denied is never revealed.
 */
const fail = (code, message) => ({ ok: false, error: { code, message } });

export async function checkAccess(canViewIssues, linked, sources = []) {
  if (typeof canViewIssues !== 'function') return { ok: true };
  if (!linked?.complete) {
    return fail('PERMISSION_CHECK_FAILED', 'This receipt cannot be shown because its linked Jira work cannot be determined (a proof package is missing).');
  }
  const hasSources = Array.isArray(sources) && sources.length > 0;
  // A receipt whose outcome data the app counted from a Jira query shows numbers derived from issues other than the
  // linked work. The reader must be able to reproduce those counts with their own permissions. A caller that cannot
  // check this fails closed: it never shows such a receipt.
  if (hasSources && typeof canViewIssues.metricSources !== 'function') {
    return fail('PERMISSION_CHECK_FAILED', 'This receipt is not shown because its outcome data was counted from a Jira query and your access to it cannot be checked here.');
  }
  if (linked.keys.length === 0 && !hasSources) return { ok: true };
  let r;
  try {
    r = linked.keys.length === 0 ? { ok: true, allowed: true } : await canViewIssues(linked.keys);
  } catch {
    r = { ok: false };
  }
  if (!r?.ok) return fail('PERMISSION_CHECK_FAILED', 'Your Jira permissions could not be checked, so the receipt is not shown. Try again.');
  if (!r.allowed) return fail('NOT_PERMITTED', 'This receipt is hidden because you cannot see all of the Jira work linked to it.');
  if (hasSources) {
    let m;
    try {
      m = await canViewIssues.metricSources(sources);
    } catch {
      m = { ok: false };
    }
    if (!m?.ok) return fail('PERMISSION_CHECK_FAILED', 'Your Jira permissions could not be checked, so the receipt is not shown. Try again.');
    if (!m.allowed) return fail('NOT_PERMITTED', 'This receipt is hidden because its outcome data was counted from Jira issues that you cannot all see.');
  }
  return { ok: true };
}
