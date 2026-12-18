import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateClaim, CLAIM_OVERALL as O, CLAIM_VERDICT as V, ContractError } from '../src/engine/index.js';

const receipt = ({ delivery = { status: 'completed', done: 3, total: 3 }, outcome = {}, commitments = null } = {}) => ({
  delivery,
  outcome: { status: 'not_achieved', direction: 'increase', target: 75, baseline: { value: 70.5 }, observation: { mean: 73.33 }, ...outcome },
  commitments,
});
const all = { workCompleted: true, outcomeImproved: true, targetAchieved: true, causedByWork: true };
const row = (r, k) => r.claims.find((c) => c.claim === k);

describe('claim gate', () => {
  it('rejects the executive claim as written and offers a supported statement', () => {
    const r = evaluateClaim({ receipt: receipt(), claim: all, receiptVerified: true });
    assert.equal(r.overall, O.REJECTED);
    assert.equal(row(r, 'workCompleted').verdict, V.VERIFIED);
    assert.equal(row(r, 'outcomeImproved').verdict, V.VERIFIED);
    assert.equal(row(r, 'targetAchieved').verdict, V.CONTRADICTED);
    assert.equal(row(r, 'causedByWork').verdict, V.UNKNOWN);
    assert.match(r.supportedStatement, /original target was not achieved/);
    assert.match(r.supportedStatement, /not established/);
    assert.doesNotMatch(r.supportedStatement, /because|due to|thanks to/);
  });
  it('causation is never verified, even when everything else is', () => {
    const r = evaluateClaim({ receipt: receipt({ outcome: { status: 'achieved', observation: { mean: 76 } } }), claim: all, receiptVerified: true });
    assert.equal(row(r, 'causedByWork').verdict, V.UNKNOWN);
    assert.equal(r.overall, O.NOT_FULLY_SUPPORTED);
  });
  it('is fully supported only when no causation is claimed and the rest holds', () => {
    const r = evaluateClaim({ receipt: receipt({ outcome: { status: 'achieved', observation: { mean: 76 } } }), claim: { ...all, causedByWork: false }, receiptVerified: true });
    assert.equal(r.overall, O.SUPPORTED);
  });
  it('judges an unstated target basis against the original promise, and says an amendment changed it', () => {
    const c = {
      amendments: [{ from: 1, to: 2 }],
      drift: { originalStatus: 'not_achieved', currentStatus: 'achieved', differs: true },
      versions: [{ contract: { target: { value: 75 } } }, { contract: { target: { value: 72 } } }],
    };
    const rc = receipt({ outcome: { status: 'achieved', target: 72 }, commitments: c });
    const strict = evaluateClaim({ receipt: rc, claim: { targetAchieved: true }, receiptVerified: true });
    assert.equal(row(strict, 'targetAchieved').verdict, V.CONTRADICTED);
    assert.equal(row(strict, 'targetAchieved').promiseWasAmended, true);
    assert.match(row(strict, 'targetAchieved').evidence, /later amended/);
    const cur = evaluateClaim({ receipt: rc, claim: { targetAchieved: true, targetBasis: 'current' }, receiptVerified: true });
    assert.equal(row(cur, 'targetAchieved').verdict, V.VERIFIED);
    assert.match(row(cur, 'targetAchieved').evidence, /against the original/);
  });
  it('contradicts partial delivery and wrong-direction movement', () => {
    const r = evaluateClaim({
      receipt: receipt({ delivery: { status: 'partial', done: 1, total: 3 }, outcome: { observation: { mean: 69 } } }),
      claim: { workCompleted: true, outcomeImproved: true },
      receiptVerified: true,
    });
    assert.equal(row(r, 'workCompleted').verdict, V.CONTRADICTED);
    assert.equal(row(r, 'outcomeImproved').verdict, V.CONTRADICTED);
  });
  it('works for a decrease measure', () => {
    const r = evaluateClaim({ receipt: receipt({ outcome: { direction: 'decrease', baseline: { value: 10 }, observation: { mean: 8 }, target: 9, status: 'achieved' } }), claim: { outcomeImproved: true, targetAchieved: true }, receiptVerified: true });
    assert.equal(row(r, 'outcomeImproved').verdict, V.VERIFIED);
    assert.equal(row(r, 'targetAchieved').verdict, V.VERIFIED);
  });
  it('unknown, not contradicted, when evidence is missing', () => {
    const r = evaluateClaim({ receipt: receipt({ delivery: { status: 'no_linked_work', done: 0, total: 0 }, outcome: { status: 'insufficient_evidence', observation: { mean: null } } }), claim: all, receiptVerified: true });
    assert.equal(row(r, 'workCompleted').verdict, V.UNKNOWN);
    assert.equal(row(r, 'outcomeImproved').verdict, V.UNKNOWN);
    assert.equal(row(r, 'targetAchieved').verdict, V.UNKNOWN);
    assert.equal(r.overall, O.NOT_FULLY_SUPPORTED);
  });
  it('a receipt that failed verification supports nothing', () => {
    const r = evaluateClaim({ receipt: receipt(), claim: all, receiptVerified: false });
    assert.equal(r.overall, O.RECEIPT_NOT_VERIFIED);
    assert.equal(r.claims.length, 0);
    assert.equal(r.supportedStatement, null);
  });
  it('an empty claim is reported, and malformed input is rejected', () => {
    assert.equal(evaluateClaim({ receipt: receipt(), claim: {}, receiptVerified: true }).overall, O.NOTHING_CLAIMED);
    assert.throws(() => evaluateClaim({ receipt: receipt(), claim: { workCompleted: 'maybe' }, receiptVerified: true }), ContractError);
    assert.throws(() => evaluateClaim({ receipt: receipt(), claim: { targetBasis: 'whenever' }, receiptVerified: true }), ContractError);
  });
  it('is deterministic', () => {
    const a = evaluateClaim({ receipt: receipt(), claim: all, receiptVerified: true });
    const b = evaluateClaim({ receipt: receipt(), claim: all, receiptVerified: true });
    assert.deepEqual(a, b);
  });
});

describe('claim gate with a changed observation window', () => {
  const v = (target, mean, status, start) => ({ contract: { target: { value: target }, observation: { start } }, outcome: { status, direction: 'increase', target, baseline: { value: 70 }, observation: { mean } } });
  it('shows each promise with the measurement calculated for that same promise', () => {
    // original: target 75 over the first window (mean 73); amendment: target 72 over a later window (mean 76)
    const rc = receipt({
      outcome: { status: 'achieved', target: 72, baseline: { value: 70 }, observation: { mean: 76 } },
      commitments: {
        currentVersion: 2,
        amendments: [{ from: 1, to: 2 }],
        drift: { originalStatus: 'not_achieved', currentStatus: 'achieved', differs: true },
        versions: [{ version: 1, ...v(75, 73, 'not_achieved', '2026-09-01') }, { version: 2, ...v(72, 76, 'achieved', '2026-10-01') }],
      },
    });
    const r = evaluateClaim({ receipt: rc, claim: { targetAchieved: true, outcomeImproved: true }, receiptVerified: true });
    const ev = row(r, 'targetAchieved').evidence;
    assert.match(ev, /original promise the target was not achieved \(target 75, observed 73\)/);
    assert.match(ev, /current promise it is achieved \(target 72, observed 76\)/);
    assert.doesNotMatch(ev, /target 75, observed 76/);
    assert.match(row(r, 'outcomeImproved').evidence, /from 70 to 73/);
  });
});
