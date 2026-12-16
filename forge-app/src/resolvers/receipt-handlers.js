/**
 * Resolver handlers for saving and reading receipts.
 *
 * Security rule: the client never sends a receipt. It sends the same inputs as the preview, and the backend
 * recomputes the receipt from live Jira data before storing it, so a stored receipt cannot be forged from the browser.
 * Each saved version also keeps a proof package, chained to the previous version's proof digest.
 */
import { checkAccess } from './access.js';
import { summarizeReceipt } from '../rovo/actions.js';

const fail = (code, message, extra = {}) => ({ ok: false, error: { code, message, ...extra } });

export function createReceiptHandlers({ preview, store, canViewIssues, findChildren, now = () => new Date() }) {
  const subjectOf = (id) => ({ type: 'contract', id: typeof id === 'string' ? id.trim() : id });

  return {
    async saveReceipt(payload = {}) {
      const subject = subjectOf(payload?.subject?.id);
      // Adding a version to an existing contract needs the same right as reading it: seeing every Jira issue its
      // saved versions link to. Otherwise someone could rewrite a receipt they are not allowed to see.
      if (subject?.id) {
        const existing = await store.history(subject);
        if (!existing.ok && existing.error?.code !== 'SUBJECT_INVALID') return existing;
        if (existing.ok && existing.receipts.length > 0) {
          const gate = await checkAccess(canViewIssues, existing.linked);
          if (!gate.ok) {
            return gate.error.code === 'NOT_PERMITTED'
              ? fail('NOT_PERMITTED', 'You cannot add a version to this receipt because you cannot see all of the Jira work it already links to.')
              : gate;
          }
        }
      }
      // Another save can land between reading the previous proof and writing; the store then refuses (the chain
      // would break) and this recomputes against the new latest version. Bounded, so it never spins.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const prev = await store.latestProofDigest(subject);
        if (!prev.ok) return prev;
        const r = await preview({ ...payload, previousProofDigest: prev.digest });
        if (!r.ok) return r;
        const saved = await store.append(r.receipt, now().toISOString(), r.proof ?? null);
        if (!saved.ok && saved.error?.retryable && attempt < 2) continue;
        if (!saved.ok) return saved;
        // When nothing new was stored, report the stored version's proof, not the one just computed and discarded.
        const proofDigest = saved.created ? r.proof?.digests?.proof ?? null : prev.digest;
        return { ok: true, created: saved.created, receipt: saved.receipt, proofDigest, warnings: [...(r.warnings ?? []), ...(saved.warnings ?? [])] };
      }
      return fail('VERSION_CONFLICT', 'Other saves kept landing first. Try again.');
    },

    async getReceiptHistory({ subjectId } = {}) {
      if (typeof subjectId !== 'string' || subjectId.trim() === '') return fail('SUBJECT_MISSING', 'Enter the contract id to look up.');
      const h = await store.history(subjectOf(subjectId));
      if (!h.ok || h.receipts.length === 0) return h;
      const gate = await checkAccess(canViewIssues, h.linked);
      return gate.ok ? h : gate;
    },

    /**
     * The receipts that include one Jira issue, for the issue panel: the latest version of each linked contract,
     * re-verified, and only those whose linked work the reader can see. Hidden contracts are not counted or named.
     */
    async getIssueReceipts({ issueKey } = {}) {
      const key = typeof issueKey === 'string' ? issueKey.trim().toUpperCase() : '';
      const found = await store.contractsForIssue(key);
      if (!found.ok) return found;
      // An epic is where people look, but receipts usually link its child work. Include receipts for the children,
      // and record which ones came through a child so the panel can say so.
      const viaChild = new Map();
      let children = [];
      if (typeof findChildren === 'function') {
        try {
          children = (await findChildren(key)) ?? [];
        } catch {
          children = [];
        }
        for (const child of children.slice(0, 50)) {
          const c = await store.contractsForIssue(child);
          if (!c.ok) continue;
          for (const id of c.contractIds) if (!found.contractIds.includes(id) && !viaChild.has(id)) viaChild.set(id, child);
        }
      }
      const ids = [...found.contractIds, ...viaChild.keys()];
      const receipts = [];
      for (const id of ids.slice(0, 20)) {
        const h = await store.history({ type: 'contract', id });
        if (!h.ok || h.receipts.length === 0) continue;
        if (!(await checkAccess(canViewIssues, h.linked)).ok) continue;
        const latest = h.receipts[h.receipts.length - 1];
        receipts.push({
          versions: h.receipts.length,
          throughChildren: viaChild.has(id),
          ...summarizeReceipt(
            latest,
            h.integrity.find((x) => x.version === latest.version),
            h.proofs.find((x) => x.version === latest.version),
            h.allVerified && h.proofs.every((p) => p.ok),
          ),
        });
      }
      return { ok: true, issueKey: key, receipts, childCount: children.length, method: found.method, partial: found.partial === true };
    },

    async getSavedReceipt({ subjectId, version } = {}) {
      if (typeof subjectId !== 'string' || subjectId.trim() === '') return fail('SUBJECT_MISSING', 'Enter the contract id to look up.');
      if (!Number.isInteger(version) || version < 1) return fail('NOT_FOUND', 'Choose a version number of 1 or more.');
      const h = await store.history(subjectOf(subjectId));
      if (!h.ok) return h;
      if (h.receipts.length === 0) return fail('NOT_FOUND', `Version ${version} does not exist.`);
      const gate = await checkAccess(canViewIssues, h.linked);
      if (!gate.ok) return gate;
      return store.getVersion(subjectOf(subjectId), version);
    },
  };
}
