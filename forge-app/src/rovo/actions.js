/**
 * Rovo agent actions. The agent never computes a verdict. Every verdict, headline and limitation it may repeat comes
 * from here, copied from a stored receipt that is re-verified on every read, or from a live Jira read.
 *
 * Inputs are extracted by the language model and may be wrong, so every input is validated and nothing here writes.
 * Jira reads run as the asking user (asUser), so the agent sees only issues that person may see.
 */

import { parseISODate } from '../../../src/engine/index.js';
import { checkClaimAgainstStore } from '../claim-check.js';
import { investigateAgainstStore } from '../investigation.js';
import { checkAccess } from '../resolvers/access.js';

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const fail = (code, message, extra = {}) => ({ ok: false, error: { code, message, ...extra } });

const VERDICT_LABEL = {
  completed: 'Completed', partial: 'Partly done', not_completed: 'Not completed', no_linked_work: 'No linked work',
  achieved: 'Achieved', not_achieved: 'Not achieved', insufficient_evidence: 'Insufficient evidence',
};
const labelOf = (v) => VERDICT_LABEL[v] ?? (v == null ? null : String(v));

const RULES = [
  'Report the delivery verdict and the outcome verdict separately, using the exact values given.',
  'Never say or imply that the linked work caused the outcome. Attribution was not assessed.',
  'If verification failed, say so first and do not rely on the receipt.',
  'If the promise drifted, give the result against both the original and the current promise.',
];

const pct = (r) => (typeof r === 'number' ? `${Math.round(r * 100)}%` : null);

function cleanId(v) {
  if (typeof v !== 'string') return null;
  const id = v.trim();
  return ID.test(id) ? id : null;
}

function summarizeAmendment(a) {
  return {
    fromVersion: a.from,
    toVersion: a.to,
    approvedAt: a.approvedAt,
    changes: (a.changes ?? []).map((c) => `${c.path}: ${c.from} to ${c.to}`),
    approvedAfterWindowOpened: a.afterWindowOpened,
    approvedAfterWindowClosed: a.afterWindowClosed,
    approvedAfterDataRecorded: a.afterDataRecorded,
  };
}

export function summarizeReceipt(r, integrity, proof, allVerified) {
  const c = r.commitments ?? null;
  const o = r.outcome ?? {};
  const d = r.delivery ?? {};
  return {
    contractId: r.subject?.id,
    contractName: r.subject?.name ?? null,
    version: r.version,
    savedAt: r.createdAt ?? null,
    headline: r.headline,
    verdict: { delivery: r.verdict?.delivery, outcome: r.verdict?.outcome },
    // The words to show people; the raw values above are for matching only.
    verdictLabel: { delivery: labelOf(r.verdict?.delivery), outcome: labelOf(r.verdict?.outcome) },
    verification: {
      receiptVerified: integrity?.ok === true,
      proofVerified: proof?.ok === true,
      everyVersionVerified: allVerified === true,
      problems: [...(integrity?.problems ?? []), ...(proof?.problems ?? [])],
      // Saved by an earlier version of the app: checked under the rules it was saved with, with these gaps noted.
      legacy: integrity?.legacy === true || proof?.legacy === true,
      notes: [...(integrity?.notes ?? []), ...(proof?.notes ?? [])],
    },
    delivery: {
      status: d.status,
      done: d.done,
      counted: d.total,
      excludedAsCancelled: d.excluded,
      addedAfterContract: d.addedAfterContract,
      overdueOpen: d.overdueOpen,
      completion: pct(d.completionRatio),
    },
    outcome: {
      status: o.status,
      direction: o.direction,
      target: o.target,
      baseline: o.baseline?.value ?? null,
      observedMean: o.observation?.mean ?? null,
      observationPoints: o.observation?.points ?? null,
      progressToTarget: pct(o.progress),
      preexistingTrendFlagged: o.preexistingTrend?.flagged ?? null,
      calculation: (o.steps ?? []).map((s) => `${s.label}: ${s.formula} = ${s.result}`),
    },
    promise: c
      ? {
          kind: c.kind,
          originalSetBeforeWindow: c.originalPrecommitted,
          originalVersion: c.originalVersion,
          currentVersion: c.currentVersion,
          drift: c.drift ?? null,
          amendments: (c.amendments ?? []).map(summarizeAmendment),
        }
      : null,
    limitations: r.limitations ?? [],
    proofDigest: proof?.digest ?? null,
    fingerprint: r.fingerprint,
  };
}

export function createAgentActions({ store, getDeliveryEvidence, canViewIssues, hypothesize = null, decisions = null, now = () => new Date(), maxListed = 25 }) {
  return {
    /** Lists contracts with saved receipts. */
    async listReceipts() {
      const r = await store.listSubjects({ type: 'contract' });
      if (!r.ok) return r;
      // Only contracts whose linked Jira work this user can see. Hidden ones are not counted or named.
      const visible = [];
      for (const s of r.subjects.slice(0, maxListed)) {
        if (typeof canViewIssues === 'function') {
          const h = await store.history({ type: 'contract', id: s.id });
          if (!h.ok || !(await checkAccess(canViewIssues, h.linked, h.sources)).ok) continue;
        }
        visible.push(s);
      }
      return {
        ok: true,
        count: visible.length,
        contracts: visible.map((s) => ({ contractId: s.id, latestVersion: s.latestVersion, lastSavedAt: s.updatedAt })),
        truncated: r.truncated || r.subjects.length > maxListed,
        note: visible.length === 0 ? 'There are no saved receipts that you can see. Receipts are saved from the Goal to Outcome Receipt app page.' : undefined,
      };
    },

    /** One saved receipt (latest unless a version is given), re-verified, with its full history status. */
    async getReceipt(payload = {}) {
      const id = cleanId(payload.contractId);
      if (!id) return fail('CONTRACT_ID_INVALID', 'Give a contract id: letters, digits, dot, underscore or hyphen, for example RET-1.');
      const h = await store.history({ type: 'contract', id });
      if (!h.ok) return h;
      if (h.receipts.length === 0) return fail('NOT_FOUND', `No receipt has been saved for contract ${id}.`);
      const gate = await checkAccess(canViewIssues, h.linked, h.sources);
      if (!gate.ok) return gate;
      const latest = h.receipts[h.receipts.length - 1].version;
      let version = latest;
      if (payload.version !== undefined && payload.version !== null && payload.version !== '') {
        version = Number(payload.version);
        if (!Number.isInteger(version) || version < 1 || version > latest) {
          return fail('NOT_FOUND', `Contract ${id} has versions 1 to ${latest}. Version ${payload.version} does not exist.`);
        }
      }
      const r = h.receipts.find((x) => x.version === version);
      if (!r) return fail('NOT_FOUND', `Version ${version} of ${id} is missing from storage.`);
      // Current human decisions on the newest recorded investigation of this version (read only). Omitted when none exists.
      let actionDecisions;
      if (decisions && typeof decisions.listInvestigations === 'function' && version === latest) {
        try {
          const list = await decisions.listInvestigations(id, 10);
          const rec = list.ok ? list.records.find((x) => x.version === latest) : null;
          if (rec) {
            const d = await decisions.decisionsFor(id, rec.digest);
            if (d?.ok) {
              const acts = rec.investigation?.actions ?? [];
              const count = (s) => acts.filter((a) => (d.actions[a.id]?.current?.status ?? 'pending') === s).length;
              actionDecisions = {
                investigationDigest: rec.digest,
                total: acts.length,
                pending: count('pending'),
                approved: count('approved'),
                rejected: count('rejected'),
                needsMore: count('needs_more'),
                tasks: acts.map((a) => d.actions[a.id]?.task?.issueKey).filter(Boolean),
              };
            }
          }
        } catch { /* decisions are extra context; the receipt is unaffected */ }
      }
      return {
        ok: true,
        rules: RULES,
        ...(actionDecisions ? { actionDecisions } : {}),
        latestVersion: latest,
        versions: h.receipts.map((x) => ({ version: x.version, outcome: x.verdict?.outcome, delivery: x.verdict?.delivery, savedAt: x.createdAt })),
        receipt: summarizeReceipt(
          r,
          h.integrity.find((x) => x.version === version),
          h.proofs.find((x) => x.version === version),
          h.allVerified && h.proofs.every((p) => p.ok),
        ),
      };
    },

    /** Live delivery status for Jira issues, read as the asking user. Never stored. */
    async checkDelivery(payload = {}) {
      const keys = String(payload.issueKeys ?? '')
        .split(/[\s,;]+/)
        .map((k) => k.trim().toUpperCase())
        .filter(Boolean);
      if (keys.length === 0) return fail('NO_ISSUES_PROVIDED', 'Give one or more Jira issue keys, for example GTOR-1, GTOR-2.');
      const today = now().toISOString().slice(0, 10);
      const contractDate = typeof payload.contractDate === 'string' && payload.contractDate.trim() ? payload.contractDate.trim() : null;
      if (contractDate !== null && parseISODate(contractDate) === null) {
        return fail('INVALID_DATE', `"${contractDate}" is not a date. Give the contract date as YYYY-MM-DD, or leave it out.`);
      }
      const r = await getDeliveryEvidence({ keys, contractDate: contractDate ?? today, asOf: today });
      if (!r.ok) return { ...r, rules: RULES };
      return {
        ok: true,
        rules: RULES,
        asOf: today,
        delivery: {
          status: r.delivery.status,
          done: r.delivery.done,
          counted: r.delivery.total,
          excludedAsCancelled: r.delivery.excluded,
          overdueOpen: r.delivery.overdueOpen,
          completion: pct(r.delivery.completionRatio),
          addedAfterContract: contractDate ? r.delivery.addedAfterContract : null,
        },
        issues: r.issues.map((i) => (i.ok ? { key: i.issue.key, summary: i.issue.summary, status: i.issue.statusName, statusCategory: i.issue.statusCategory } : { error: i.error })),
        note: contractDate ? undefined : 'No contract date was given, so work added after the promise was not assessed.',
        warnings: r.warnings,
        scope: 'This is delivery only. It says nothing about whether the outcome was achieved.',
      };
    },

    /**
     * Checks a success claim against one saved receipt. The language model only splits the sentence into four yes or no
     * inputs; every verdict is computed here from the re-verified receipt. Reads only, writes nothing, never judges cause.
     */
    /** Investigates a missed or weak outcome from one saved receipt. Reads only, proposes review actions, never a cause. */
    async investigateGap(payload = {}) {
      const r = await investigateAgainstStore({ store, canViewIssues, contractId: payload.contractId, hypothesize, withAi: true });
      if (!r.ok) return r;
      // The proposals are immutable and carry the status they were generated with. What people decided afterwards lives in
      // the decision ledger, so read it (read only, same contract and digest the caller was already allowed to see).
      let ledger = null;
      if (decisions && typeof decisions.decisionsFor === 'function') {
        try {
          const d = await decisions.decisionsFor(r.contractId, r.digest);
          if (d?.ok) ledger = d.actions ?? {};
        } catch { ledger = null; }
      }
      const withDecisions = (r.actions ?? []).map((a) => {
        if (!ledger) return a;
        const entry = ledger[a.id];
        const state = entry?.current?.status ?? 'pending';
        return { ...a, decision: { state, ...(entry?.task?.issueKey ? { taskKey: entry.task.issueKey } : {}) } };
      });
      return {
        ...r,
        actions: withDecisions,
        decisionState: ledger ? 'checked' : 'not_checked',
        proposalStatus: r.status,
        status: ledger
          ? 'Proposals as generated. Each action shows its current human decision; an action with no decision is pending approval. No target or historical receipt has been modified.'
          : 'Proposals only. Current human decisions were not checked, so any action may already have been approved or rejected. No target or historical receipt has been modified.',
        rules: [
          ...RULES,
          'Report the findings in three groups: verified facts, evidence gaps and cautions. Use the wording given.',
          ledger
            ? 'Each action is a proposal for human review. Report each action\'s decision.state (pending, approved, rejected or needs_more) and decision.taskKey when present. Call an action pending only when its decision.state is pending. Say that this read changed nothing.'
            : 'Every action is a proposal for human review. Current decisions were not checked, so do not say any action is pending; say these are proposals only and that decisions were not checked. Say that nothing was changed.',
          'Do not offer an explanation of your own for why the target was missed. If the user asks why, say the receipt cannot say, and offer the evidence gaps and actions instead.',
          'If ai.hypotheses is not empty, show each one under the heading Untested hypotheses, word for word, with its test and the evidence needed, and say they were written by an AI from the findings and are not findings. If ai.state is not generated or cached, say in one line that AI hypotheses are unavailable right now and carry on.',
        ],
      };
    },

    async checkClaim(payload = {}) {
      const r = await checkClaimAgainstStore({
        store,
        canViewIssues,
        contractId: payload.contractId,
        claim: {
          workCompleted: payload.workCompleted,
          outcomeImproved: payload.outcomeImproved,
          targetAchieved: payload.targetAchieved,
          causedByWork: payload.causedByWork,
          targetBasis: payload.targetBasis,
        },
      });
      if (!r.ok) return r;
      return {
        ...r,
        rules: [
          ...RULES,
          'Show each of the four claims with its verdict (verified, contradicted, unknown or not claimed) and its evidence, exactly as given.',
          'Never mark the causation claim as verified. It is always unknown.',
          'If an alternative statement is given, offer it as the version the evidence supports. Do not add reasons or causes to it.',
        ],
      };
    },
  };
}
