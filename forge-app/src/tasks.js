/**
 * Creates one Jira task from one approved action. Runs as the person who clicks, so Jira's own permissions apply.
 * Never runs from the monitor or the agent. Creation is idempotent: a create-only marker is written before the
 * request, so a double click or a retry cannot make a second task.
 */
import { createHash } from 'node:crypto';
import { DECISION_STATUS, keys } from './decisions.js';

const fail = (code, message, extra = {}) => ({ ok: false, error: { code, message, ...extra } });
const PROJECT_KEY = /^[A-Z][A-Z0-9_]*$/;
const STALE_MS = 2 * 60 * 1000;
const SETTLE_MS = 60 * 1000; // Jira's search index can lag a just-created issue; do not conclude 'not created' before this.

/** A durable, unique identifier for one approved action. It is written into the task so an uncertain request can be reconciled. */
export const actionLabel = (contractId, digest, actionId) => `gtor-${createHash('sha256').update(`${contractId}:${digest}:${actionId}`).digest('hex').slice(0, 16)}`;

const CRITERIA = {
  'collect-data': ['The missing measurement periods are recorded.', 'A new receipt version is saved from the complete data.'],
  'check-trend': ['Earlier periods are reviewed.', 'Whether the measure was already improving is documented.'],
  'review-scope': ['The work added after the promise is reviewed.', 'The team records whether the promise should be re-approved as an amendment.'],
  'close-overdue': ['Each overdue issue has an owner and a new date, or is closed.'],
  'review-promise-history': ['The dates the promise was approved and changed are confirmed.', 'The time the measurement data was first stored is recorded.'],
  'form-hypotheses': ['At least one hypothesis is chosen and a test is defined.', 'The evidence the test needs is identified.'],
  'decide-next-step': ['The team decides whether to continue, adjust or stop.', 'Any change to the target is recorded as an amendment, not made silently.'],
};
const GENERIC = ['The proposed action is reviewed and completed or closed with a reason.'];

const text = (t) => ({ type: 'text', text: t });
const para = (t) => ({ type: 'paragraph', content: [text(t)] });
const bullets = (items) => ({ type: 'bulletList', content: items.map((i) => ({ type: 'listItem', content: [para(i)] })) });

export function buildTaskBody({ record, action, decision, projectKey, issueType }) {
  const basis = action.basedOn.map((id) => record.investigation.findings.find((f) => f.id === id)).filter(Boolean);
  const summary = `Review: ${action.text}`.replace(/\s+/g, ' ').slice(0, 250);
  const description = {
    type: 'doc',
    version: 1,
    content: [
      para(action.text),
      { type: 'heading', attrs: { level: 3 }, content: [text('What it rests on')] },
      bullets(basis.length ? basis.map((f) => `${f.title}. ${f.detail}`) : ['See the investigation.']),
      { type: 'heading', attrs: { level: 3 }, content: [text('Acceptance criteria')] },
      bullets(CRITERIA[action.id] ?? GENERIC),
      { type: 'heading', attrs: { level: 3 }, content: [text('Where this came from')] },
      para(
        `Proposed by a Goal to Outcome Receipt investigation of contract ${record.contractId}, version ${record.version}, and approved by a person${decision.note ? ` (note: ${decision.note})` : ''}. ` +
          `Investigation digest ${record.digest}. This task does not assert why the outcome was missed. No cause has been established.`,
      ),
    ],
  };
  return { fields: { project: { key: projectKey }, issuetype: { name: issueType }, summary, description, labels: ['outcome-receipt', actionLabel(record.contractId, record.digest, action.id)] } };
}

export function projectKeyOf(issueKeys) {
  const k = (issueKeys ?? []).find((x) => typeof x === 'string' && x.includes('-'));
  const p = k ? k.slice(0, k.lastIndexOf('-')) : null;
  return p && PROJECT_KEY.test(p) ? p : null;
}

/** Claims the recovery lock for one stale attempt: the lowest free generation, taking over only from a stale holder. */
async function claimRecovery(kv, prefix, value, nowMs) {
  for (let g = 0; g < 20; g += 1) {
    if (await kv.setIfAbsent(`${prefix}:${g}`, value)) return true;
    const holder = await kv.get(`${prefix}:${g}`);
    if (holder && nowMs - (holder.atMs ?? 0) < STALE_MS) return false;
  }
  return false;
}

export async function createApprovedTask({ decisions, kv, jira, contractId, digest, actionId, linkedKeys, by, nowIso, nowMs = Date.now() }) {
  const rec = await decisions.getInvestigation(contractId, digest);
  if (!rec.ok) return rec;
  const action = rec.record.investigation.actions.find((a) => a.id === actionId);
  if (!action) return fail('ACTION_NOT_FOUND', 'That action is not part of this investigation.');
  const d = (await decisions.decisionsFor(contractId, digest)).actions[actionId];
  if (d?.current?.status !== DECISION_STATUS.APPROVED) return fail('NOT_APPROVED', 'A Jira task can be created only after the action has been approved.');
  const projectKey = projectKeyOf(linkedKeys);
  if (!projectKey) return fail('NO_PROJECT', 'The Jira project for this task could not be worked out from the linked work.');

  const key = keys.task(contractId, digest, actionId);
  const marker = { state: 'creating', by: by ?? null, at: nowIso, atMs: nowMs };
  if (!(await kv.setIfAbsent(key, marker))) {
    const existing = await kv.get(key);
    if (existing?.state === 'created') return { ok: true, alreadyCreated: true, task: existing };
    if (existing?.state === 'creating' && nowMs - (existing.atMs ?? 0) < STALE_MS) return fail('IN_PROGRESS', 'This task is already being created.');
    // Reconcile before any retry: the task carries a label unique to this action, so Jira can say whether it exists.
    const label = actionLabel(contractId, digest, actionId);
    // Only one person may recover a given stale attempt. Recoverers compete for numbered locks, create-only, keyed on the
    // stale attempt's own start time: everyone tries the same lowest free number, so at most one wins, however close in
    // time they arrive. A lock is taken over (by claiming the next number) only once it is itself stale, so a recovery
    // that crashed while holding its lock does not block the task forever, and two takeovers still cannot both win.
    if (!(await claimRecovery(kv, `${key}:recover:${existing?.atMs ?? 0}`, { by: by ?? null, at: nowIso, atMs: nowMs }, nowMs))) {
      return fail('IN_PROGRESS', 'Someone else is already checking whether this task was created. Try again in a minute.');
    }
    if (typeof jira.findByLabel === 'function' && nowMs - (existing?.atMs ?? 0) >= SETTLE_MS) {
      let found;
      try { found = await jira.findByLabel(projectKey, label); } catch { found = undefined; }
      if (Array.isArray(found) && found.length > 0) {
        const task = { state: 'created', issueKey: found[0].key, issueId: found[0].id, by: existing?.by ?? by ?? null, at: existing?.at ?? nowIso, projectKey, reconciled: true };
        await kv.set(key, task);
        return { ok: true, alreadyCreated: true, task };
      }
      if (Array.isArray(found)) {
        // Jira answered and has no task with this label: the earlier request did not land. Take the marker over and create.
        await kv.set(key, marker);
        return createWithMarker();
      }
    }
    return fail('UNCERTAIN', 'An earlier attempt may or may not have created this task, and Jira could not be searched to find out. Search the project for the label ' + label + ' before trying again, so the work is not duplicated.');
  }
  return createWithMarker();

  async function createWithMarker() {

  const release = async () => { try { await kv.delete(key); } catch { /* best effort */ } };
  // The marker now locks the decision. Read it once more: a rejection that landed between the first read and the marker wins.
  const again = (await decisions.decisionsFor(contractId, digest)).actions[actionId];
  if (again?.current?.status !== DECISION_STATUS.APPROVED) {
    await release();
    return fail('NOT_APPROVED', 'The decision changed while the task was being prepared, so no task was created.');
  }
  let issueType = 'Task';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let res;
    try {
      res = await jira.createIssue(buildTaskBody({ record: rec.record, action, decision: d.current, projectKey, issueType }));
    } catch {
      // The request may have reached Jira. Do not release: a retry could duplicate the task.
      return fail('UNCERTAIN', 'Jira did not answer. The task may or may not have been created. Search the project for the label outcome-receipt before trying again.');
    }
    if (res.status === 201) {
      const body = await res.json();
      const task = { state: 'created', issueKey: body.key, issueId: body.id, by: by ?? null, at: nowIso, projectKey };
      await kv.set(key, task);
      return { ok: true, alreadyCreated: false, task };
    }
    const text = await res.text().catch(() => '');
    if (res.status === 400 && /issuetype|issue type/i.test(text) && attempt === 0 && typeof jira.getIssueTypes === 'function') {
      const types = await jira.getIssueTypes(projectKey).catch(() => []);
      const pick = types.find((t) => !t.subtask && t.name === 'Task') ?? types.find((t) => !t.subtask);
      if (pick && pick.name !== issueType) { issueType = pick.name; continue; }
    }
    // Only an answer that says "not processed" frees the marker. A server error or timeout may have committed the task, so the
    // marker stays and the next attempt first searches Jira for this action's unique label.
    if (![400, 401, 403, 404, 409, 422, 429].includes(res.status)) {
      return fail('UNCERTAIN', `Jira answered ${res.status}, which does not say whether the task was created. Do not retry blindly: the next attempt first searches Jira for this action's label, so nothing is duplicated.`);
    }
    await release();
    if (res.status === 401 || res.status === 403) return fail('NOT_PERMITTED', 'You do not have permission to create issues in that project, or the app has not been granted the permission yet.');
    if (res.status === 400) return fail('JIRA_REJECTED', 'Jira rejected the task. The project may require fields this app cannot fill.', { detail: text.slice(0, 300) });
    return fail('JIRA_ERROR', `Jira answered ${res.status}. Nothing was created.`);
  }
  await release();
  return fail('JIRA_REJECTED', 'Jira rejected the task.');
  }
}
