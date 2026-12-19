/**
 * Decision center resolvers: investigation records, human decisions, approved task creation, the attention list.
 * Every read and write re-checks that the person can see all Jira work the contract links to.
 */
import { issueCursor, readCursor } from '../list-cursor.js';
import { checkAccess } from './access.js';
import { loadLatestVerified } from '../claim-check.js';
import { DECISION_STATUS } from '../decisions.js';
import { createApprovedTask } from '../tasks.js';
import { investigateReceipt } from '../../../src/engine/index.js';

const fail = (code, message, extra = {}) => ({ ok: false, error: { code, message, ...extra } });

export function createDecisionHandlers({ store, decisions, kv, canViewIssues, jira, now = () => new Date(), listBudgetMs = 15000 }) {
  const gated = async (contractId) => {
    const loaded = await loadLatestVerified({ store, canViewIssues, contractId });
    if (!loaded.ok) return loaded;
    // Nothing is decided, created or shown as pending on a history that does not check out as a whole.
    if (loaded.verified !== true) return fail('RECEIPT_NOT_VERIFIED', 'This receipt history did not pass its check, so its investigations and actions are not available. Open its history on the Saved receipts tab to see why.');
    const h = await store.history({ type: 'contract', id: loaded.id });
    return { ...loaded, linked: h.linked?.keys ?? [] };
  };

  // An approval or a task must attach to an investigation of the receipt as it stands now. If a newer version or
  // different evidence exists, the digest no longer matches and nothing can be decided or created from the old one.
  const currentOnly = (g, digest) => {
    const fresh = investigateReceipt({ receipt: g.receipt, receiptVerified: g.verified });
    if (!fresh.ok || fresh.digest !== digest) return fail('STALE', 'The evidence changed since this investigation. Investigate again before deciding.');
    return null;
  };

  return {
    /** Past investigations of one contract with their decisions, newest first. */
    async listInvestigations({ subjectId } = {}) {
      const g = await gated(subjectId);
      if (!g.ok) return g;
      const list = await decisions.listInvestigations(g.id, 10);
      if (!list.ok) return list;
      const records = [];
      for (const r of list.records) {
        const d = await decisions.decisionsFor(g.id, r.digest);
        records.push({ ...r, current: r.version === g.latest, decisions: d.actions });
      }
      return { ok: true, contractId: g.id, latestVersion: g.latest, records };
    },

    /** Records the investigation (if new) so decisions can attach to it, and returns its decisions. */
    async openInvestigation({ subjectId, digest } = {}, ctx = {}) {
      const g = await gated(subjectId);
      if (!g.ok) return g;
      // The client never supplies the content: it is recomputed from the verified receipt.
      const fresh = investigateReceipt({ receipt: g.receipt, receiptVerified: g.verified });
      if (!fresh.ok || fresh.digest !== digest) return fail('STALE', 'The evidence changed since this investigation. Investigate again.');
      const saved = await decisions.saveInvestigation({ contractId: g.id, investigation: fresh, source: 'user', by: ctx.accountId ?? null, nowIso: now().toISOString() });
      if (!saved.ok) return saved;
      const d = await decisions.decisionsFor(g.id, digest);
      return { ok: true, created: saved.created, digest, decisions: d.actions };
    },

    async decideAction({ subjectId, digest, actionId, status, note } = {}, ctx = {}) {
      const g = await gated(subjectId);
      if (!g.ok) return g;
      const stale = currentOnly(g, digest);
      if (stale) return stale;
      const r = await decisions.decide({ contractId: g.id, digest, actionId, status, by: ctx.accountId ?? null, note, nowIso: now().toISOString() });
      if (!r.ok) return r;
      const d = await decisions.decisionsFor(g.id, digest);
      return { ok: true, decision: r.decision, decisions: d.actions };
    },

    async createTask({ subjectId, digest, actionId } = {}, ctx = {}) {
      const g = await gated(subjectId);
      if (!g.ok) return g;
      const stale = currentOnly(g, digest);
      if (stale) return stale;
      const r = await createApprovedTask({ decisions, kv, jira, contractId: g.id, digest, actionId, linkedKeys: g.linked, by: ctx.accountId ?? null, nowIso: now().toISOString(), nowMs: now().getTime() });
      if (!r.ok) return r;
      const d = await decisions.decisionsFor(g.id, digest);
      return { ok: true, alreadyCreated: r.alreadyCreated, task: r.task, decisions: d.actions };
    },

    /** Contracts this person can see whose newest recorded investigation still has actions nobody has decided on. */
    async listNeedsAttention({ cursor = null } = {}, ctx = {}) {
      const list = await store.listSubjects({ type: 'contract' });
      if (!list.ok) return list;
      const items = [];
      // As many receipts as fit in one request's time, so on most sites the whole list is checked at once. The reply
      // never says how many receipts exist; a count would reveal receipts this reader is not allowed to see.
      const from = await readCursor(kv, cursor, { kind: 'attention', by: ctx.accountId });
      const started = Date.now();
      let reached = from;
      for (const s of list.subjects.slice(from)) {
        if (reached > from && Date.now() - started > listBudgetMs) break;
        reached += 1;
        const h = await store.history({ type: 'contract', id: s.id });
        if (!h.ok || h.receipts.length === 0) continue;
        // A history that does not check out is not a to-do list; it shows as failed on the Saved receipts list instead.
        if (h.chainVerified !== true) continue;
        if (!(await checkAccess(canViewIssues, h.linked, h.sources)).ok) continue;
        const latest = h.receipts[h.receipts.length - 1].version;
        const inv = await decisions.listInvestigations(s.id, 5);
        const rec = inv.ok ? inv.records.find((r) => r.version === latest) : null;
        let undecided = [];
        if (rec) {
          const d = await decisions.decisionsFor(s.id, rec.digest);
          undecided = rec.investigation.actions.filter((a) => {
            const cur = d.actions[a.id]?.current?.status;
            return !cur || cur === DECISION_STATUS.NEEDS_MORE;
          });
        }
        // The monitor's live reading of the linked work: has delivery changed since this receipt was saved?
        const drift = await decisions.getDrift(s.id);
        const deliveryChanged = drift?.changed === true && drift.version === latest;
        // What the monitor could not check, for this receipt only.
        const unchecked = drift?.unchecked && drift.version === latest ? drift.unchecked : null;
        if (undecided.length === 0 && !deliveryChanged && !unchecked) continue;
        items.push({
          contractId: s.id,
          version: latest,
          digest: rec?.digest ?? null,
          source: rec?.source ?? 'monitor',
          recordedAt: rec?.createdAt ?? drift?.checkedAt ?? null,
          undecided: undecided.length,
          shortfall: rec?.investigation.gap?.shortfall ?? null,
          deliveryChanged,
          drift: deliveryChanged ? { checkedAt: drift.checkedAt, stored: drift.stored, live: drift.live } : null,
          unchecked,
        });
      }
      // Only when the monitor last ran. Its run statistics cover every receipt on the site, so they are not returned.
      const hb = await decisions.getHeartbeat();
      const next = reached < list.subjects.length ? await issueCursor(kv, { kind: 'attention', by: ctx.accountId, offset: reached }) : null;
      return { ok: true, items, monitor: hb ? { at: hb.at } : null, next, more: reached < list.subjects.length || list.truncated === true };
    },
  };
}
