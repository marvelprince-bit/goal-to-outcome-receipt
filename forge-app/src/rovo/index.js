import { base, canViewIssues, decisions, hypothesize, store } from '../runtime.js';
import { createAgentActions } from './actions.js';

const actions = createAgentActions({ store, canViewIssues, hypothesize, decisions, getDeliveryEvidence: (p) => base.getDeliveryEvidence(p) });

// Rovo calls each action function with (payload, context). Errors are returned, never thrown, so the agent can
// tell the user what went wrong instead of guessing.
const wrap = (fn) => async (payload) => {
  try {
    return await fn(payload ?? {});
  } catch (e) {
    return { ok: false, error: { code: 'ACTION_FAILED', message: 'The action failed. Nothing was changed.', detail: e instanceof Error ? e.message : String(e) } };
  }
};

export const listReceipts = wrap(() => actions.listReceipts());
export const getReceipt = wrap((p) => actions.getReceipt(p));
export const checkDelivery = wrap((p) => actions.checkDelivery(p));
export const checkClaim = wrap((p) => actions.checkClaim(p));
export const investigateGap = wrap((p) => actions.investigateGap(p));
