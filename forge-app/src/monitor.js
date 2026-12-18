/**
 * Continuous monitor. Runs on a schedule, with no user. It reads saved receipts, re-verifies them, investigates the
 * ones with an unmet target or open evidence gaps, and stores the result for the decision center. It does not call Jira
 * or a model and changes no receipt. Access is enforced when records are read, not here.
 * Duplicate runs are harmless: a record is created once per investigation digest.
 */
import { investigateReceipt } from '../../src/engine/index.js';

export async function monitorTick({ store, decisions, now = () => new Date(), budgetMs = 40000, maxContracts = 50 }) {
  const started = Date.now();
  const nowIso = now().toISOString();
  const list = await store.listSubjects({ type: 'contract' });
  if (!list.ok) return { ok: false };
  let checked = 0;
  let recorded = 0;
  let skipped = 0;
  for (const s of list.subjects.slice(0, maxContracts)) {
    if (Date.now() - started > budgetMs) break;
    checked += 1;
    const h = await store.history({ type: 'contract', id: s.id });
    if (!h.ok || h.receipts.length === 0) { skipped += 1; continue; }
    const latest = h.receipts[h.receipts.length - 1];
    const integrity = h.integrity.find((x) => x.version === latest.version);
    const proof = h.proofs.find((x) => x.version === latest.version);
    if (integrity?.ok !== true || proof?.ok !== true) { skipped += 1; continue; }
    const inv = investigateReceipt({ receipt: latest, receiptVerified: true });
    if (!inv.ok || inv.actions.length === 0) continue;
    const r = await decisions.saveInvestigation({ contractId: s.id, investigation: inv, source: 'monitor', by: null, nowIso });
    if (r.ok && r.created) recorded += 1;
  }
  await decisions.heartbeat({ at: nowIso, checked, recorded, skipped });
  return { ok: true, checked, recorded, skipped };
}
