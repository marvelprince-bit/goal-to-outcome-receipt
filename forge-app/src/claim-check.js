/**
 * Checks a success claim against the latest saved receipt of one contract. Shared by the Rovo action and the app page
 * so both give the same answer. Reads only. The receipt is re-verified by the store on every read.
 */
import { evaluateClaim, ContractError } from '../../src/engine/index.js';
import { checkAccess } from './resolvers/access.js';

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const fail = (code, message, extra = {}) => ({ ok: false, error: { code, message, ...extra } });

/** The latest saved receipt of a contract, re-verified, if the reader may see all of its linked work. */
export async function loadLatestVerified({ store, canViewIssues, contractId }) {
  const id = typeof contractId === 'string' && ID.test(contractId.trim()) ? contractId.trim() : null;
  if (!id) return fail('CONTRACT_ID_INVALID', 'Give a contract id: letters, digits, dot, underscore or hyphen, for example RET-1.');
  const h = await store.history({ type: 'contract', id });
  if (!h.ok) return h;
  if (h.receipts.length === 0) return fail('NOT_FOUND', `No receipt has been saved for contract ${id}.`);
  const gate = await checkAccess(canViewIssues, h.linked, h.sources);
  if (!gate.ok) return gate;
  const latest = h.receipts[h.receipts.length - 1].version;
  const receipt = h.receipts.find((x) => x.version === latest);
  const integrity = h.integrity.find((x) => x.version === latest);
  const proof = h.proofs.find((x) => x.version === latest);
  // A claim rests on the whole history, not only on the newest version: if any earlier version fails its own check, the
  // chain the newest one follows is not trustworthy either.
  return { ok: true, id, latest, receipt, verified: integrity?.ok === true && proof?.ok === true && h.chainVerified === true };
}

export async function checkClaimAgainstStore({ store, canViewIssues, contractId, claim }) {
  const loaded = await loadLatestVerified({ store, canViewIssues, contractId });
  if (!loaded.ok) return loaded;
  const { id, latest, receipt: r } = loaded;
  let result;
  try {
    result = evaluateClaim({ receipt: r, claim, receiptVerified: loaded.verified });
  } catch (e) {
    if (e instanceof ContractError) return fail('CLAIM_INVALID', `The claim could not be read: ${e.errors.join('; ')}.`);
    throw e;
  }
  return {
    ok: true,
    contractId: id,
    version: latest,
    overall: result.overall,
    claims: result.claims,
    supportedStatement: result.supportedStatement,
    note: result.note,
    scope: 'This checks a claim against one saved receipt. It changed nothing and it does not assess cause.',
  };
}
