/**
 * Server-witnessed promises.
 *
 * A promise can be sealed before any result exists. Sealing stores a fingerprint of the contract with the app's own
 * clock, create-only, so the first seal of a given contract can never be moved. Later, when a receipt is read, each
 * contract version in it is hashed and looked up here. If a seal exists the receipt can say "the app saw this exact
 * promise at that time", and whether that was before the observation window opened and before the first receipt was
 * stored. The contract itself is not stored here, only its fingerprint, so a seal reveals nothing about the promise.
 *
 * What this proves: this app held this fingerprint at that moment. It does not prove who approved the promise or when.
 * Approval times stay supplied inputs. A seal narrows the doubt: the promise cannot have been written after the time
 * the seal shows.
 *
 *   seal:<contract id>:<sha256 of the canonical contract>    { sealedAt, sealedBy }
 */
import { createHash } from 'node:crypto';
import { canonicalJson } from '../../src/engine/receipt.js';
import { validateOutcomeContract } from '../../src/engine/outcome.js';

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_SEALS_PER_CONTRACT = 40;
// One person cannot use up a contract id's seal budget: a squatter could otherwise block everyone else.
const MAX_SEALS_PER_AUTHOR = 10;
const fail = (code, message, extra = {}) => ({ ok: false, error: { code, message, ...extra } });

export const SEAL_SCHEMA = 'outcome-seal/1';
export const contractHash = (contract) => createHash('sha256').update(canonicalJson(contract)).digest('hex');
const sealKey = (c, h) => `seal:${c}:${h}`;

export function createSealStore(kv) {
  return {
    /** Seals every contract version given. Already-sealed contracts keep their first time. */
    async seal({ contractId, versions, by, nowIso }) {
      if (!ID.test(contractId ?? '')) return fail('SEAL_INVALID', 'Enter a contract id (letters, digits, dot, dash or underscore) before sealing.');
      if (!Array.isArray(versions) || versions.length === 0 || versions.length > 10) return fail('SEAL_INVALID', 'Give between 1 and 10 contract versions.');
      const out = [];
      const existingSeals = await listSeals(kv, contractId);
      let added = 0;
      for (let i = 0; i < versions.length; i += 1) {
        const contract = versions[i]?.contract;
        const problems = validateOutcomeContract(contract);
        if (problems.length) return fail('CONTRACT_INVALID', `Version ${i + 1} cannot be sealed: ${problems.join(' ')}`);
        const hash = contractHash(contract);
        const record = { schema: SEAL_SCHEMA, contractId, hash, sealedAt: nowIso, sealedBy: by ?? null, slotted: true };
        const already = await kv.get(sealKey(contractId, hash));
        if (already === undefined) {
          // One request per exact promise goes on to claim a slot. Identical requests at the same moment wait for its
          // seal instead of each spending a slot of their own.
          const pendingKey = await claimPending(kv, `sealpending:${contractId}:${hash}`, Date.parse(nowIso));
          if (!pendingKey) {
            const settled = await waitFor(() => kv.get(sealKey(contractId, hash)));
            if (settled) { out.push({ version: i + 1, hash, sealedAt: settled.sealedAt, alreadySealed: true }); continue; }
            return fail('SEAL_IN_PROGRESS', 'This exact promise is being sealed by another request. Try again in a moment.');
          }
          // The limits are enforced by claiming a numbered slot, create-only. Counting first and writing later let
          // simultaneous requests all pass the count; a slot can be claimed by only one of them. Seals stored before
          // slots existed are counted first, so an upgrade does not reset anyone's allowance.
          const legacyMine = by ? existingSeals.filter((r) => { const v = r?.value ?? r; return v?.sealedBy === by && v?.slotted !== true; }).length : 0;
          const legacyAll = existingSeals.filter((r) => (r?.value ?? r)?.slotted !== true).length;
          const release = async () => { try { await kv.delete(pendingKey); } catch { /* best effort */ } };
          if (by && !(await claimSlot(kv, `sealslot:${contractId}:a:${by}`, MAX_SEALS_PER_AUTHOR, hash, legacyMine))) {
            await release();
            return fail('SEAL_LIMIT', `You have already sealed ${MAX_SEALS_PER_AUTHOR} versions of this contract id. Use a different id.`);
          }
          if (!(await claimSlot(kv, `sealslot:${contractId}:t`, MAX_SEALS_PER_CONTRACT, hash, legacyAll))) {
            await release();
            return fail('SEAL_LIMIT', 'This contract id already has the maximum number of seals.');
          }
        }
        const created = await kv.setIfAbsent(sealKey(contractId, hash), record);
        if (created) added += 1;
        const stored = created ? record : await kv.get(sealKey(contractId, hash));
        out.push({ version: i + 1, hash, sealedAt: stored.sealedAt, alreadySealed: !created });
      }
      return { ok: true, seals: out };
    },

    /** The seal (if any) for each contract version of a receipt, with what it shows. */
    async witness({ receipt, firstSavedAt }) {
      const id = receipt?.subject?.id;
      if (!ID.test(id ?? '')) return { ok: true, versions: [], summary: null };
      const contracts = Array.isArray(receipt?.commitments?.versions) && receipt.commitments.versions.length > 0
        ? receipt.commitments.versions.map((v) => ({ version: v.version, contract: v.contract }))
        : [{ version: 1, contract: receipt.contract }];
      const versions = [];
      for (const { version, contract } of contracts) {
        if (!contract) { versions.push({ version, sealed: false }); continue; }
        const hash = contractHash(contract);
        const rec = await kv.get(sealKey(id, hash));
        if (!rec) { versions.push({ version, hash, sealed: false }); continue; }
        const windowStart = Date.parse(`${contract.observation?.start}T00:00:00Z`);
        const sealedMs = Date.parse(rec.sealedAt);
        const savedMs = firstSavedAt ? Date.parse(firstSavedAt) : NaN;
        versions.push({
          version,
          hash,
          sealed: true,
          sealedAt: rec.sealedAt,
          sealedBy: rec.sealedBy ?? null,
          beforeWindowOpened: Number.isFinite(windowStart) && Number.isFinite(sealedMs) ? sealedMs < windowStart : null,
          beforeFirstReceipt: Number.isFinite(savedMs) && Number.isFinite(sealedMs) ? sealedMs < savedMs : null,
        });
      }
      const first = versions[0];
      let summary;
      if (!first?.sealed) summary = 'The original promise was not sealed with this app before the receipt was saved, so its time is taken as given.';
      else if (first.beforeWindowOpened) summary = `This app sealed the original promise on ${first.sealedAt.slice(0, 10)}, before the observation window opened. That is a time the app witnessed, not one that was typed in.`;
      else if (first.beforeFirstReceipt) summary = `This app sealed the original promise on ${first.sealedAt.slice(0, 10)}, before any receipt was stored, but after the observation window had opened.`;
      else summary = `This app sealed the original promise on ${first.sealedAt.slice(0, 10)}, after the first receipt had been stored, so the seal does not show that it came first.`;
      return { ok: true, versions, summary, note: 'A seal proves this app held that exact promise at that time. It does not prove who approved it or when.' };
    },
  };
}

/**
 * Claims the first free numbered slot under prefix (1..max), create-only. A slot already holding this exact promise is
 * reused, so a retry after a failed write spends nothing more. False when every slot is taken by other promises.
 */
async function claimSlot(kv, prefix, max, hash, alreadyUsed = 0) {
  for (let n = alreadyUsed + 1; n <= max; n += 1) {
    if (await kv.setIfAbsent(`${prefix}:${n}`, { hash })) return true;
    if ((await kv.get(`${prefix}:${n}`))?.hash === hash) return true;
  }
  return false;
}

/** Claims the right to seal one exact promise: the lowest free generation, taking over only from a stale claim. */
async function claimPending(kv, prefix, nowMs) {
  const at = Number.isFinite(nowMs) ? nowMs : Date.now();
  for (let g = 0; g < 20; g += 1) {
    const key = `${prefix}:${g}`;
    if (await kv.setIfAbsent(key, { atMs: at })) return key;
    const holder = await kv.get(key);
    if (holder && at - (holder.atMs ?? 0) < 30000) return null;
  }
  return null;
}

/** Polls briefly for a value another request is about to write. */
async function waitFor(read, tries = 10, ms = 100) {
  for (let i = 0; i < tries; i += 1) {
    const v = await read();
    if (v !== undefined && v !== null) return v;
    await new Promise((r) => setTimeout(r, ms));
  }
  return null;
}

async function listSeals(kv, contractId) {
  const out = [];
  let cursor;
  do {
    const page = await kv.listByPrefix(`seal:${contractId}:`, cursor);
    out.push(...(page.results ?? []));
    cursor = page.nextCursor;
  } while (cursor && out.length < 100);
  return out;
}
