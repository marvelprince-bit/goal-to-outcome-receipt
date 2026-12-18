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
  // Past the per-run limit the window moves each run, so every contract is reached over time instead of the first ones
  // being checked forever. The offset comes from the clock, so it needs no stored state.
  const all = list.subjects;
  const runIndex = Math.floor(now().getTime() / 3600000);
  const offset = all.length > maxContracts ? (runIndex * maxContracts) % all.length : 0;
  const window = all.length > maxContracts ? [...all.slice(offset), ...all.slice(0, offset)].slice(0, maxContracts) : all;
  for (const s of window) {
    if (Date.now() - started > budgetMs) break;
    checked += 1;
    const h = await store.history({ type: 'contract', id: s.id });
    if (!h.ok || h.receipts.length === 0) { skipped += 1; continue; }
    const latest = h.receipts[h.receipts.length - 1];
    const integrity = h.integrity.find((x) => x.version === latest.version);
    const proof = h.proofs.find((x) => x.version === latest.version);
    if (integrity?.ok !== true || proof?.ok !== true) { skipped += 1; continue; }
    // Only the latest receipt's own issues are compared with it. Earlier versions' issues stay in history.linked for
    // access control and audit; they are not part of the latest receipt's evidence.
    const latestKeys = h.latestLinked?.complete === true ? h.latestLinked.keys : null;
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
  await decisions.heartbeat({ at: nowIso, checked, recorded, skipped, liveChecked, liveChanged, liveUnreadable });
  return { ok: true, checked, recorded, skipped, liveChecked, liveChanged, liveUnreadable };
}
