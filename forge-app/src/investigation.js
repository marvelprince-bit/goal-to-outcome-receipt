/**
 * Gap investigation for the app page and the Rovo agent. Reads one saved receipt, re-verified; writes nothing.
 */
import { investigateReceipt } from '../../src/engine/index.js';
import { loadLatestVerified } from './claim-check.js';

export async function investigateAgainstStore({ store, canViewIssues, contractId, hypothesize = null, withAi = false }) {
  const loaded = await loadLatestVerified({ store, canViewIssues, contractId });
  if (!loaded.ok) return loaded;
  const r = investigateReceipt({ receipt: loaded.receipt, receiptVerified: loaded.verified });
  if (!r.ok) return { ok: false, error: { code: r.code, message: r.message } };
  const { ok, ...rest } = r;
  // AI hypotheses sit beside the deterministic investigation, never inside it, so its digest does not depend on them.
  let ai;
  if (withAi && typeof hypothesize === 'function') {
    try {
      const h = await hypothesize(r);
      const { ok: _ok, ...hh } = h;
      ai = hh;
    } catch {
      ai = { state: 'unavailable', hypotheses: [], note: 'AI hypotheses could not be prepared right now. The investigation above is unaffected.' };
    }
  }
  return { ok: true, ...(ai ? { ai } : {}), contractId: loaded.id, version: loaded.latest, ...rest, scope: 'This reads one saved receipt. It changed nothing, proposes no cause, and every action is for human review.' };
}
