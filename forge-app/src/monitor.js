/**
 * Continuous monitor. Runs on a schedule, with no user. It reads saved receipts, re-verifies them, investigates the
 * ones with an unmet target or open evidence gaps, and stores the result for the decision center.
 *
 * If a live reader is given, it also re-reads the Jira work each receipt links to (read only, as the app) and records
 * whether that work has changed since the receipt was saved. It never changes a receipt or a Jira issue and calls no
 * model. A change is only reported: a person decides whether to save a new version. Access is enforced when records are
 * read, not here. Duplicate runs are harmless: an investigation is created once per digest; a drift reading is replaced.
 */
import { investigateReceipt, readingsOf } from '../../src/engine/index.js';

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
  // Each run starts just after the last contract the previous run actually finished, wherever that run stopped, so a
  // run cut short by its time budget is continued, not skipped over. The cursor is a contract id, so contracts added
  // or removed between runs do not shift it. Each run takes at most as many as it can fully handle, live reading
  // included.
  const all = [...list.subjects].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const step = Math.max(1, Math.min(maxContracts, readLive ? maxLive : maxContracts, all.length));
  const prev = typeof decisions.getHeartbeat === 'function' ? await decisions.getHeartbeat() : null;
  const after = typeof prev?.cursor === 'string' ? prev.cursor : null;
  let offset = after === null ? 0 : all.findIndex((s) => s.id > after);
  if (offset < 0) offset = 0;
  const rotated = [...all.slice(offset), ...all.slice(0, offset)];
  const window = rotated.slice(0, step);
  let cursor = after;
  for (const s of window) {
    if (Date.now() - started > budgetMs) break;
    checked += 1;
    cursor = s.id;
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
      // Never silent: a receipt with more linked issues than one live reading can cover is recorded against that
      // receipt, so only people who may see the receipt are told.
      liveTooLarge += 1;
      await decisions.saveDrift(s.id, { version: latest.version, checkedAt: nowIso, unchecked: 'too_many_issues' });
    } else if (readLive && !Array.isArray(latestKeys)) {
      liveSkipped += 1;
    }
    if (readLive && liveChecked + liveUnreadable < maxLive && Array.isArray(latestKeys) && latestKeys.length > 0 && latestKeys.length <= 25) {
      try {
        // The fingerprint's recipe depends on the rule the receipt was made under; read live under the same one. Under a
        // label released with two readings the fingerprint is the same for both, so the first is used.
        const readings = readingsOf(h.latestRule) ?? [0];
        const live = await readLive(latestKeys, readings[readings.length - 1] >= 3 ? readings[readings.length - 1] : readings[0]);
        const stored = latest.delivery ?? {};
        // A status history that could not be read makes the live fingerprint incomplete: that is "cannot tell", never "changed".
        const historyMissing = Array.isArray(live?.warnings) && live.warnings.some((w) => w?.code === 'HISTORY_UNAVAILABLE');
        if (live?.ok === true && live.delivery && !historyMissing) {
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
          await decisions.saveDrift(s.id, { version: latest.version, checkedAt: nowIso, unchecked: 'unreadable' });
        }
      } catch {
        liveUnreadable += 1;
        try { await decisions.saveDrift(s.id, { version: latest.version, checkedAt: nowIso, unchecked: 'unreadable' }); } catch { /* a note only */ }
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
  await decisions.heartbeat({ at: nowIso, ...out, cursor });
  return { ok: true, ...out };
}
