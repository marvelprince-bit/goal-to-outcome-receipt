/**
 * Who may read a saved receipt: only someone who can see every Jira issue linked to it, now. A receipt summarises that
 * work, so it must not outlive the reader's Jira permissions. The check runs as the reader (asUser) on every read.
 * Which issues were denied is never revealed.
 */
const fail = (code, message) => ({ ok: false, error: { code, message } });

export async function checkAccess(canViewIssues, linked) {
  if (typeof canViewIssues !== 'function') return { ok: true };
  if (!linked?.complete) {
    return fail('PERMISSION_CHECK_FAILED', 'This receipt cannot be shown because its linked Jira work cannot be determined (a proof package is missing).');
  }
  if (linked.keys.length === 0) return { ok: true };
  let r;
  try {
    r = await canViewIssues(linked.keys);
  } catch {
    r = { ok: false };
  }
  if (!r?.ok) return fail('PERMISSION_CHECK_FAILED', 'Your Jira permissions could not be checked, so the receipt is not shown. Try again.');
  if (!r.allowed) return fail('NOT_PERMITTED', 'This receipt is hidden because you cannot see all of the Jira work linked to it.');
  return { ok: true };
}
