/** Plain language titles and next steps for each error code the backend can return. */
export const ERROR_HELP = {
  MISSING_SCOPES: { title: 'The app is missing a Jira permission', next: 'Add the scope in manifest.yml, run forge deploy, then forge install --upgrade.' },
  PERMISSION_DENIED: { title: 'Permission denied', next: 'Ask a Jira admin for Browse permission on the issue\'s project.' },
  ISSUE_NOT_FOUND: { title: 'Issue not found', next: 'Check the key. Jira also answers this way when you cannot see the issue.' },
  NOT_AUTHENTICATED: { title: 'Session not accepted by Jira', next: 'Reload the page and sign in again.' },
  INTEGRATION_UNAVAILABLE: { title: 'Jira is unavailable', next: 'Try again later. Nothing was counted.' },
  RATE_LIMITED: { title: 'Jira is rate limiting the app', next: 'Wait a minute and try again.' },
  BACKEND_UNAVAILABLE: { title: 'App backend not reachable', next: 'This page only works after forge deploy, inside Jira.' },
  NO_ISSUES_PROVIDED: { title: 'No issues provided', next: 'An empty list is not treated as zero work. Add the linked issue keys.' },
  DELIVERY_EVIDENCE_INCOMPLETE: { title: 'Delivery could not be computed', next: 'Fix every issue listed below. No partial result is shown.' },
  UNKNOWN_STATUS_CATEGORY: { title: 'Unrecognised status category', next: 'Delivery cannot be judged from this issue.' },
  INVALID_RESPONSE: { title: 'Unreadable Jira response', next: 'Try again. If it persists, report it.' },
  INVALID_ISSUE_KEY: { title: 'Invalid issue key', next: 'Use the form ABC-123.' },
  CSV_INVALID: { title: 'The CSV has problems', next: 'Fix each line listed below. The header must be exactly date,value.' },
  CONTRACT_INVALID: { title: 'The outcome contract is not valid', next: 'Fix each item listed below.' },
  SUBJECT_MISSING: { title: 'Contract id and name needed', next: 'Fill both fields on the Outcome contract tab.' },
  INVALID_DATE: { title: 'A date is missing or invalid', next: 'Set the Contract date on the Outcome contract tab first. Dates use YYYY-MM-DD.' },
  STORAGE_UNAVAILABLE: { title: 'Receipt storage not available', next: 'Nothing was saved. If this is the first time, the storage permission may not be installed yet: run forge deploy, then forge install --upgrade.' },
  VERSION_CONFLICT: { title: 'Another save got there first', next: 'Nothing was overwritten. Reload and save again.' },
  STORAGE_CORRUPT: { title: 'Stored receipt failed its check', next: 'A stored version no longer matches its fingerprint or chain. Do not rely on it.' },
  SUBJECT_INVALID: { title: 'Contract id not allowed', next: 'Use letters, digits, dot, underscore or hyphen, up to 64 characters.' },
  NOT_FOUND: { title: 'Not found', next: 'Check the contract id and version number.' },
  NOT_PERMITTED: { title: 'Hidden by Jira permissions', next: 'You cannot see all of the Jira work linked to this contract, so its receipts are not shown. Ask someone with access.' },
  PERMISSION_CHECK_FAILED: { title: 'Permissions could not be checked', next: 'The receipt is not shown until your Jira permissions can be confirmed. Try again.' },
  TOO_MANY_ISSUES: { title: 'Too many issues', next: 'Reduce the list.' },
};

export const helpFor = (code) => ERROR_HELP[code] ?? { title: code ?? 'Error', next: '' };
