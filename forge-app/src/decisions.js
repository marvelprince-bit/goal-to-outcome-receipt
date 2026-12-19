/**
 * Investigation records and human decisions, in the app's own storage. Nothing here touches Jira or a receipt.
 *
 *   inv:<contract>:<digest>                         one record per distinct investigation (create-only, so repeats are harmless)
 *   dec:<contract>:<digest>:<action>:<seq>          one record per decision, never edited; the latest seq is the current one
 *   task:<contract>:<digest>:<action>               the Jira task created from an approved action (see tasks.js)
 *   monitor:heartbeat                               when the scheduled monitor last ran
 *   drift:<contract>                                the monitor's latest live check of the linked work against the latest receipt
 *
 * A decision belongs to an investigation by its digest. If the evidence changes, the digest changes, and earlier
 * decisions do not silently carry over to the new proposals.
 */

export const RECORD_SCHEMA = 'outcome-investigation-record/1';
export const DECISION_STATUS = Object.freeze({ APPROVED: 'approved', REJECTED: 'rejected', NEEDS_MORE: 'needs_more' });
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const fail = (code, message, extra = {}) => ({ ok: false, error: { code, message, ...extra } });
const seqKey = (n) => String(n).padStart(4, '0');

export const keys = {
  inv: (c, d) => `inv:${c}:${d}`,
  invPrefix: (c) => `inv:${c}:`,
  dec: (c, d, a, n) => `dec:${c}:${d}:${a}:${seqKey(n)}`,
  decPrefix: (c, d) => `dec:${c}:${d}:`,
  task: (c, d, a) => `task:${c}:${d}:${a}`,
  taskPrefix: (c, d) => `task:${c}:${d}:`,
  heartbeat: 'monitor:heartbeat',
  drift: (c) => `drift:${c}`,
};

async function listAll(kv, prefix, max = 500) {
  const out = [];
  let cursor;
  do {
    const page = await kv.listByPrefix(prefix, cursor);
    out.push(...(page.results ?? []));
    cursor = page.nextCursor;
  } while (cursor && out.length < max);
  return out;
}

export function createDecisionStore(kv) {
  return {
    /** Stores an investigation once. Same digest again is a no-op that returns the existing record. */
    async saveInvestigation({ contractId, investigation, source, by, nowIso }) {
      if (!ID.test(contractId ?? '') || !DIGEST.test(investigation?.digest ?? '')) return fail('RECORD_INVALID', 'The investigation could not be stored.');
      const { ok: _ok, ...body } = investigation;
      const record = {
        schema: RECORD_SCHEMA,
        contractId,
        version: investigation.receipt?.version ?? null,
        digest: investigation.digest,
        source: source === 'monitor' ? 'monitor' : 'user',
        createdAt: nowIso,
        createdBy: source === 'monitor' ? null : by ?? null,
        investigation: { gap: body.gap, findings: body.findings, recovery: body.recovery, actions: body.actions, status: body.status },
      };
      const key = keys.inv(contractId, investigation.digest);
      const created = await kv.setIfAbsent(key, record);
      if (created) return { ok: true, created: true, record };
      const existing = await kv.get(key);
      return { ok: true, created: false, record: existing ?? record };
    },

    async getInvestigation(contractId, digest) {
      if (!ID.test(contractId ?? '') || !DIGEST.test(digest ?? '')) return fail('RECORD_INVALID', 'That investigation id is not valid.');
      const r = await kv.get(keys.inv(contractId, digest));
      return r ? { ok: true, record: r } : fail('NOT_FOUND', 'That investigation was not found.');
    },

    async listInvestigations(contractId, max = 30) {
      if (!ID.test(contractId ?? '')) return fail('RECORD_INVALID', 'That contract id is not valid.');
      const rows = (await listAll(kv, keys.invPrefix(contractId), 200)).map((x) => x.value).filter((v) => v && v.schema === RECORD_SCHEMA);
      rows.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
      return { ok: true, records: rows.slice(0, max) };
    },

    /** For one investigation: each action's decision history (oldest first), its current decision, and any task. */
    async decisionsFor(contractId, digest) {
      const decs = await listAll(kv, keys.decPrefix(contractId, digest), 500);
      const tasks = await listAll(kv, keys.taskPrefix(contractId, digest), 100);
      const byAction = {};
      for (const { key, value } of decs) {
        const parts = key.split(':');
        const action = parts[parts.length - 2];
        (byAction[action] ??= []).push(value);
      }
      const taskByAction = {};
      for (const { key, value } of tasks) taskByAction[key.split(':').pop()] = value;
      const out = {};
      for (const [action, list] of Object.entries(byAction)) {
        list.sort((a, b) => a.seq - b.seq);
        out[action] = { current: list[list.length - 1], history: list };
      }
      for (const action of Object.keys(taskByAction)) out[action] = { ...(out[action] ?? { history: [] }), task: taskByAction[action] };
      return { ok: true, actions: out };
    },

    /** Appends a decision. A task already created from an approval locks that action's decision. */
    async decide({ contractId, digest, actionId, status, by, note, nowIso }) {
      if (!Object.values(DECISION_STATUS).includes(status)) return fail('DECISION_INVALID', 'A decision must be approved, rejected or needs more investigation.');
      const rec = await this.getInvestigation(contractId, digest);
      if (!rec.ok) return rec;
      if (!rec.record.investigation.actions.some((a) => a.id === actionId)) return fail('ACTION_NOT_FOUND', 'That action is not part of this investigation.');
      const cleanNote = typeof note === 'string' ? note.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
      if (await kv.get(keys.task(contractId, digest, actionId))) {
        return fail('DECISION_LOCKED', 'A Jira task was already created from this action, so its decision can no longer be changed.');
      }
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const existing = await listAll(kv, `dec:${contractId}:${digest}:${actionId}:`, 500);
        const seq = existing.length + 1;
        const entry = { schema: 'outcome-decision/1', contractId, digest, actionId, seq, status, by: by ?? null, at: nowIso, note: cleanNote };
        if (await kv.setIfAbsent(keys.dec(contractId, digest, actionId, seq), entry)) {
          // A task may have been reserved between the check above and this write. Then this decision came too late: take it back.
          if (await kv.get(keys.task(contractId, digest, actionId))) {
            try { await kv.delete(keys.dec(contractId, digest, actionId, seq)); } catch { /* best effort */ }
            return fail('DECISION_LOCKED', 'A Jira task was already being created from this action, so its decision can no longer be changed.');
          }
          return { ok: true, decision: entry };
        }
      }
      return fail('VERSION_CONFLICT', 'Other decisions kept landing first. Try again.');
    },

    /** The monitor's latest live delivery check for a contract. Overwritten each run: it is a reading, not a decision. */
    async saveDrift(contractId, record) {
      if (!ID.test(contractId ?? '')) return fail('RECORD_INVALID', 'The check could not be stored.');
      await kv.set(keys.drift(contractId), record);
      return { ok: true };
    },
    async getDrift(contractId) {
      return (await kv.get(keys.drift(contractId))) ?? null;
    },
    async heartbeat(value) {
      await kv.set(keys.heartbeat, value);
    },
    async getHeartbeat() {
      return (await kv.get(keys.heartbeat)) ?? null;
    },
  };
}
