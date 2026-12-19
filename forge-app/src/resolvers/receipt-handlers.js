import { MAX_SOURCES, sourceIdentity } from '../source-limit.js';
/**
 * Resolver handlers for saving and reading receipts.
 *
 * Security rule: the client never sends a receipt. It sends the same inputs as the preview, and the backend
 * recomputes the receipt from live Jira data before storing it, so a stored receipt cannot be forged from the browser.
 * Each saved version also keeps a proof package, chained to the previous version's proof digest.
 */
import { checkAccess } from './access.js';
import { issueCursor, readCursor } from '../list-cursor.js';
import { summarizeReceipt } from '../rovo/actions.js';
import { checkClaimAgainstStore } from '../claim-check.js';
import { investigateAgainstStore } from '../investigation.js';

const fail = (code, message, extra = {}) => ({ ok: false, error: { code, message, ...extra } });

const distinctSources = (extra, known = []) => {
  const seen = new Set((known ?? []).filter((s) => s && s.jql).map(sourceIdentity));
  const out = [];
  for (const s of extra.reverse()) {
    if (!s || typeof s !== 'object' || !s.jql) continue;
    const id = sourceIdentity(s);
    if (seen.has(id) || seen.size >= MAX_SOURCES) continue;
    seen.add(id);
    out.push(s);
  }
  return out;
};

export function createReceiptHandlers({ preview, store, canViewIssues, findChildren, hypothesize = null, seals = null, now = () => new Date(), listBudgetMs = 15000, kv = null }) {
  const subjectOf = (id) => ({ type: 'contract', id: typeof id === 'string' ? id.trim() : id });

  return {
    /**
     * Seals the promise before any result exists: the app stores a fingerprint of each contract version with its own
     * clock. Needs no Jira work, and stores no contract content. See seals.js for what a seal does and does not show.
     */
    async sealPromise(payload = {}, ctx = {}) {
      if (!seals) return fail('SEALS_UNAVAILABLE', 'Sealing is not available.');
      if (!ctx.accountId) return fail('NOT_PERMITTED', 'Sealing needs a signed-in person, so the seal can say who made it.');
      // Once receipts exist for this contract id, only someone who may add a version to them may seal new promises for
      // it: the same rule as saving. Before any receipt exists the id is unclaimed and anyone may seal it.
      const sid = typeof payload?.subject?.id === 'string' ? payload.subject.id.trim() : '';
      if (sid) {
        const h = await store.history(subjectOf(sid));
        if (h.ok && h.receipts.length > 0) {
          const gate = await checkAccess(canViewIssues, h.linked, h.sources);
          if (!gate.ok) {
            return gate.error.code === 'NOT_PERMITTED'
              ? fail('NOT_PERMITTED', 'You cannot seal a promise for this contract because you cannot see all of the Jira work its receipts link to.')
              : gate;
          }
        }
      }
      return seals.seal({ contractId: payload?.subject?.id, versions: payload?.versions, by: ctx.accountId ?? null, nowIso: now().toISOString() });
    },

    async saveReceipt(payload = {}) {
      const subject = subjectOf(payload?.subject?.id);
      // Each attempt reads the contract's versions, checks the saver may see all the Jira work they link to, and then
      // writes chained to exactly the version it checked. If any save lands in between, the store refuses (the chain
      // would break) and the next attempt checks access again against the new versions. A writer who started before
      // someone else created the contract therefore cannot slip a version in after it.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const existing = await store.history(subject);
        if (!existing.ok && existing.error?.code !== 'SUBJECT_INVALID') return existing;
        if (existing.ok && existing.receipts.length > 0) {
          const gate = await checkAccess(canViewIssues, existing.linked, existing.sources);
          if (!gate.ok) {
            return gate.error.code === 'NOT_PERMITTED'
              ? fail('NOT_PERMITTED', 'You cannot add a version to this receipt because you cannot see all of the Jira work it already links to.')
              : gate;
          }
        }
        const prev = await store.latestProofDigest(subject);
        if (!prev.ok) return prev;
        // A save landed between the two reads: what was checked is not what the chain would follow. Check again.
        const checkedVersion = existing.ok ? existing.receipts.length : 0;
        if (prev.version !== checkedVersion) continue;
        const r = await preview({ ...payload, previousProofDigest: prev.digest });
        if (!r.ok) return r;
        const source = r.dataSource ? { ...r.dataSource, datasetHash: r.receipt?.dataset?.hash ?? null } : null;
        const saved = await store.append(r.receipt, now().toISOString(), r.proof ?? null, source);
        if (!saved.ok && saved.error?.retryable && attempt < 2) continue;
        if (!saved.ok) return saved;
        // The digest of the proof actually stored. When nothing new was stored, that is the existing version's proof,
        // which may come from a save that landed after this one started.
        const proofDigest = saved.proofDigest ?? (saved.created ? r.proof?.digests?.proof ?? null : null);
        return { ok: true, created: saved.created, receipt: saved.receipt, proofDigest, warnings: [...(r.warnings ?? []), ...(saved.warnings ?? [])] };
      }
      return fail('VERSION_CONFLICT', 'Other saves kept landing first. Try again.');
    },

    /**
     * Every saved receipt this person may see, newest first, as one summary each (latest version, re-verified).
     * Contracts whose linked Jira work the reader cannot see are left out entirely: not counted, not named.
     */
    async listSavedReceipts({ cursor = null } = {}, ctx = {}) {
      const list = await store.listSubjects({ type: 'contract' });
      if (!list.ok) return list;
      const receipts = [];
      const from = await readCursor(kv, cursor, { kind: 'saved', by: ctx.accountId });
      const started = Date.now();
      let reached = from;
      for (const s of list.subjects.slice(from)) {
        if (reached > from && Date.now() - started > listBudgetMs) break;
        reached += 1;
        const h = await store.history({ type: 'contract', id: s.id });
        if (!h.ok || h.receipts.length === 0) continue;
        if (!(await checkAccess(canViewIssues, h.linked, h.sources)).ok) continue;
        const latest = h.receipts[h.receipts.length - 1];
        receipts.push({
          versions: h.receipts.length,
          ...summarizeReceipt(
            latest,
            h.integrity.find((x) => x.version === latest.version),
            h.proofs.find((x) => x.version === latest.version),
            h.allVerified && h.proofs.every((p) => p.ok),
          ),
        });
      }
      const more = reached < list.subjects.length;
      // No count and no storage position is returned: either would say something about receipts this reader cannot see.
      const next = more ? await issueCursor(kv, { kind: 'saved', by: ctx.accountId, offset: reached }) : null;
      return { ok: true, receipts, next, truncated: list.truncated || more };
    },

    async getReceiptHistory({ subjectId } = {}) {
      if (typeof subjectId !== 'string' || subjectId.trim() === '') return fail('SUBJECT_MISSING', 'Enter the contract id to look up.');
      const h = await store.history(subjectOf(subjectId));
      if (!h.ok || h.receipts.length === 0) return h;
      // The acquisition log names other origins of the same numbers. The reader must be able to see those too.
      const extra = distinctSources([...(h.acquisitions ?? [])].map((x) => x.source), h.sources);
      const gate = await checkAccess(canViewIssues, h.linked, [...(h.sources ?? []), ...extra]);
      if (!gate.ok) return gate;
      // Only log entries whose origin was just checked against this reader are returned. The check covers at most
      // MAX_SOURCES distinct origins; an entry beyond that is withheld, never shown unchecked. Only the count is said.
      const checked = new Set([...(h.sources ?? []), ...extra].filter((s) => s && s.jql).map(sourceIdentity));
      const visible = (h.acquisitions ?? []).filter((a) => !a.source?.jql || checked.has(sourceIdentity(a.source)));
      const out = { ...h, acquisitions: visible, acquisitionsWithheld: (h.acquisitions ?? []).length - visible.length };
      if (!seals) return out;
      const witness = await seals.witness({ receipt: h.receipts[h.receipts.length - 1], firstSavedAt: h.receipts[0]?.createdAt });
      return { ...out, witness: witness.ok ? witness : null };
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
        if (!(await checkAccess(canViewIssues, h.linked, h.sources)).ok) continue;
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

    /** Claim Gate for the app page: the same check the agent runs, on the latest saved version. */
    async checkClaim({ subjectId, claim } = {}) {
      return checkClaimAgainstStore({ store, canViewIssues, contractId: subjectId, claim });
    },

    /** Gap investigation for the app page: the same one the agent runs. */
    async investigateGap({ subjectId, withAi } = {}) {
      return investigateAgainstStore({ store, canViewIssues, contractId: subjectId, hypothesize, withAi: withAi === true });
    },

    async getSavedReceipt({ subjectId, version } = {}) {
      if (typeof subjectId !== 'string' || subjectId.trim() === '') return fail('SUBJECT_MISSING', 'Enter the contract id to look up.');
      if (!Number.isInteger(version) || version < 1) return fail('NOT_FOUND', 'Choose a version number of 1 or more.');
      const h = await store.history(subjectOf(subjectId));
      if (!h.ok) return h;
      if (h.receipts.length === 0) return fail('NOT_FOUND', `Version ${version} does not exist.`);
      const gate = await checkAccess(canViewIssues, h.linked, h.sources);
      if (!gate.ok) return gate;
      const v = await store.getVersion(subjectOf(subjectId), version);
      if (!v.ok || typeof store.getDataSource !== 'function') return v;
      const ds = await store.getDataSource(subjectOf(subjectId), version);
      return { ...v, dataSource: ds.ok ? ds.dataSource : null };
    },
  };
}
