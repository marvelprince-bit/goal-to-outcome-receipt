export async function invoke(name, payload) {
  const r = await fetch('/invoke', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, payload }) });
  return r.json();
}

// ?panel=KEY renders the issue panel, as Jira would for that issue.
export const view = {
  async getContext() {
    const key = new URLSearchParams(location.search).get('panel');
    return key ? { extension: { type: 'jira:issuePanel', issue: { key } } } : { extension: { type: 'jira:globalPage' } };
  },
};

export const router = { open(url) { window.__opened = url; } };
