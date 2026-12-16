import { invoke, router, view } from '@forge/bridge';

/**
 * Calls a backend resolver. Transport failures (bridge unavailable, function crashed) are turned into the same
 * { ok:false, error } shape the resolvers use, so the UI has one error path.
 */
export async function call(name, payload) {
  try {
    const result = await invoke(name, payload);
    if (result && typeof result === 'object' && 'ok' in result) return result;
    return { ok: false, error: { code: 'INVALID_RESPONSE', message: 'The backend returned an unexpected response.' } };
  } catch (e) {
    return {
      ok: false,
      error: {
        code: 'BACKEND_UNAVAILABLE',
        message: 'The app backend could not be reached. Deploy the app and open it from inside Jira.',
        detail: e instanceof Error ? e.message : String(e),
      },
    };
  }
}

/** Where the UI is rendered: 'issuePanel' with the issue key, or 'page'. Falls back to 'page' outside Jira. */
export async function where() {
  try {
    const ctx = await view.getContext();
    const type = ctx?.extension?.type;
    if (type === 'jira:issuePanel') return { kind: 'issuePanel', issueKey: ctx.extension.issue?.key ?? ctx.extension.issueKey ?? null };
    // Jira's Apps page already shows the app title above the app.
    return { kind: 'page', hostShowsTitle: type === 'jira:globalPage' };
  } catch {
    return { kind: 'page' };
  }
}

/** Opens a link from inside Jira's sandboxed iframe, where a plain link cannot navigate. */
export function openUrl(url) {
  try {
    router.open(url);
  } catch {
    window.open(url, '_blank', 'noopener');
  }
}
