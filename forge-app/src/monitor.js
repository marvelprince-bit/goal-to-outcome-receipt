/**
 * Continuous monitor. Runs on a schedule, with no user. It reads saved receipts, re-verifies them, investigates the
 * ones with an unmet target or open evidence gaps, and stores the result for the decision center.
 *
 * If a live reader is given, it also re-reads the Jira work each receipt links to (read only, as the app) and records
 * whether that work has changed since the receipt was saved. It never changes a receipt or a Jira issue and calls no
 * model. A change is only reported: a person decides whether to save a new version. Access is enforced when records are
 * read, not here. Duplicate runs are harmless: an investigation is created once per digest; a drift reading is replaced.
 */
import { investigateReceipt } from '../../src/engine/index.js';

export async function monitorTick({ store, decisions, readLive = null, now = () => new Date(), budgetMs = 40000, maxContracts = 50, maxLive = 20 }) {
  const started = Date.now();
  const nowIso = now().toISOString();
  const list = await store.listSubjects({ type: 'contract' });
  if (!list.ok) return { ok: false };
  let checked = 0;
  let recorded = 0;
  let skipped = 0;
  let liveChecked = 0;
  let liveChanged = 0;
  let liveUnreadable = 0;
  let liveSkipped = 0;
  let liveTooLarge = 0;
  // The starting point moves every run, by as many contracts as one run can fully handle, so every contract is reached
  // over time, both for the checks and for the live Jira reading (which has its own, smaller limit). The offset comes
  // from the clock, so it needs no stored state. Each run covers a contiguous block of `step` contracts from its
  // offset, and the offsets step through every multiple of gcd(step, n), so the blocks cover the whole list.
  const all = list.subjects;
  const runIndex = Math.floor(now().getTime() / 3600000);
  const step = Math.max(1, Math.min(maxContracts, readLive ? maxLive : maxContracts, all.length));
  const offset = all.length > 0 ? (runIndex * step) % all.length : 0;
  const rotated = [...all.slice(offset), ...all.slice(0, offset)];
  const window = rotated.slice(0, maxContracts);
  for (const s of window) {
    if (Date.now() - started > budgetMs) break;
    checked += 1;
    const h = await store.history({ type: 'contract', id: s.id });
    if (!h.ok || h.receipts.length === 0) { skipped += 1; continue; }
    const latest = h.receipts[h.receipts.length - 1];
    const integrity = h.integrity.find((x) => x.version === latest.version);
    const proof = h.proofs.find((x) => x.version === latest.version);
    // The whole history must check out, not only the newest version: a broken earlier version means the chain the newest
    // one follows cannot be trusted, so it is not investigated (second audit).
    if (integrity?.ok !== true || proof?.ok !== true || h.chainVerified !== true) { skipped += 1; continue; }
    // Only the latest receipt's own issues are compared with it. Earlier versions' issues stay in history.linked for
    // access control and audit; they are not part of the latest receipt's evidence.
    const latestKeys = h.latestLinked?.complete === true ? h.latestLinked.keys : null;
    if (readLive && Array.isArray(latestKeys) && latestKeys.length > 25) {
      // Never silent: a receipt with more linked issues than one live reading can cover is counted and reported.
      liveTooLarge += 1;
    } else if (readLive && !Array.isArray(latestKeys)) {
      liveSkipped += 1;
    }
    if (readLive && liveChecked + liveUnreadable < maxLive && Array.isArray(latestKeys) && latestKeys.length > 0 && latestKeys.length <= 25) {
      try {
        const live = await readLive(latestKeys);
        const stored = latest.delivery ?? {};
        if (live?.ok === true && live.delivery) {
          liveChecked += 1;
          // Receipts saved before the evidence digest existed have nothing to compare with. That is "cannot tell", never
          // "changed": a missing stored digest must not be read as a difference.
          const comparable = typeof stored.evidence?.digest === 'string' && typeof live.delivery.evidence?.digest === 'string';
          const changed = comparable && live.delivery.evidence.digest !== stored.evidence.digest;
          if (changed) liveChanged += 1;
          await decisions.saveDrift(s.id, {
            version: latest.version,
            checkedAt: nowIso,
            comparable,
            changed,
            stored: { status: stored.status ?? null, done: stored.done ?? null, total: stored.total ?? null },
            live: { status: live.delivery.status, done: live.delivery.done, total: live.delivery.total },
          });
        } else {
          liveUnreadable += 1;
        }
      } catch {
        liveUnreadable += 1;
      }
    }
    const inv = investigateReceipt({ receipt: latest, receiptVerified: true });
    if (!inv.ok || inv.actions.length === 0) continue;
    const r = await decisions.saveInvestigation({ contractId: s.id, investigation: inv, source: 'monitor', by: null, nowIso });
    if (r.ok && r.created) recorded += 1;
  }
  const total = all.length;
  const notReached = Math.max(0, total - checked);
  const out = { checked, recorded, skipped, liveChecked, liveChanged, liveUnreadable, liveSkipped, liveTooLarge, total, notReached };
  await decisions.heartbeat({ at: nowIso, ...out });
  return { ok: true, ...out };
}
