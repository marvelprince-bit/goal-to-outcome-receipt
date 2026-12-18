/**
 * Per-version views of a receipt.
 *
 * A receipt judged against an amended promise stores the outcome calculated for EVERY contract version, each with
 * its own baseline, observation window, mean and verdict. Anything that talks about the original promise must read
 * the original version's own numbers, never pair the original target with the current version's measurement.
 */
const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
export const targetOf = (t) => num(t) ?? num(t?.value);

/** { original, current, amended }, each { outcome, target, version }. Unamended receipts return the same view twice. */
export function promiseViews(receipt) {
  const o = receipt?.outcome ?? {};
  const c = receipt?.commitments ?? null;
  const current = { version: c?.currentVersion ?? 1, outcome: o, target: targetOf(o.target) };
  const first = Array.isArray(c?.versions) ? c.versions[0] : null;
  const amended = Boolean(c && Array.isArray(c.amendments) && c.amendments.length > 0);
  if (!first || !amended) return { original: current, current, amended: false };
  const original = {
    version: first.version ?? 1,
    outcome: first.outcome ?? { ...o, status: c.drift?.originalStatus ?? o.status },
    target: targetOf(first.contract?.target) ?? targetOf(first.outcome?.target) ?? current.target,
  };
  return { original, current, amended: true };
}
