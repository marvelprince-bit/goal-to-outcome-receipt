import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { investigateReceipt } from '../src/engine/index.js';
import { validateHypotheses } from '../forge-app/src/hypotheses.js';

const receipt = {
  fingerprint: 'f'.repeat(64), version: 1,
  delivery: { status: 'completed', done: 3, total: 3, open: 0, addedAfterContract: 0, overdueOpen: 0, excluded: 0 },
  outcome: { status: 'not_achieved', direction: 'increase', target: 75, baseline: { value: 70.5 }, observation: { mean: 73.33, points: 3, periodsCovered: 3, expected: 3 }, preexistingTrend: { flagged: false } },
  commitments: null,
};
const inv = investigateReceipt({ receipt, receiptVerified: true });
const mk = (statement) => ({ statement, testToRun: 'Plot the periods after the window and compare them with the observed value.', evidenceNeeded: 'Dated measure values from after the observation window.', basedOn: ['measure'], angle: 'timing', figures: [] });

// Tentative-sounding statements that bring in facts or verdicts the receipt does not contain. Found by probing the checks.
const UNSUPPORTED = [
  'Staff turnover in the support team may have delayed the effect, so a timing check could show whether later periods differ.',
  'A price increase might have delayed the effect, so a timing test could show whether later periods move further.',
  'The work was probably fine and the target might have been unrealistic, so a timing check could show whether it was too high.',
  'The team might have under-delivered on quality, so a later-periods check could show whether timing matters.',
  'The delivery of three issues may be too small to move retention, so later periods could show whether timing matters.',
  'Executives might have changed priorities mid-quarter, so later periods could show whether timing matters.',
  'Customer satisfaction might have fallen, so later periods may show whether timing matters.',
  'A competitor launch could have reduced retention during the window, so checking market data may show whether timing matters.',
  'The delivered work may not affect retention at all, so later periods could show whether timing matters.',
];

describe('statements that invent facts or verdicts are refused', () => {
  for (const s of UNSUPPORTED) {
    it(s.slice(0, 70), () => {
      const r = validateHypotheses({ hypotheses: [mk(s)] }, inv);
      assert.equal(r.accepted.length, 0, `accepted: ${s}`);
      assert.ok(r.details[0].length > 10, 'a reason with detail is kept so the model can be told');
    });
  }
  it('a plain, grounded statement still passes', () => {
    const r = validateHypotheses({ hypotheses: [mk('Any change from the work might need longer than the observation window to show, so a test could show whether later periods move further.')] }, inv);
    assert.equal(r.accepted.length, 1, JSON.stringify(r.details));
  });
});

describe('closed vocabulary: invented actors and events cannot get in', () => {
  const A = { statement: 'The redesign definitely produced the improvement, which might be measurable.', angle: 'measurement_change' };
  const B = { statement: 'The sales director fired the support team, which might have changed retention.', angle: 'measurement_change' };
  const mk2 = (x) => ({ ...mk(x.statement), angle: x.angle, testToRun: 'List the definition used in each period and compare them side by side.', evidenceNeeded: 'The written definition of the measure for each period.' });
  it('Case A (certainty about a cause) is refused', () => assert.equal(validateHypotheses({ hypotheses: [mk2(A)] }, inv).accepted.length, 0));
  it('Case B (an invented event with invented people) is refused and the invented words are named', () => {
    const r = validateHypotheses({ hypotheses: [mk2(B)] }, inv);
    assert.equal(r.accepted.length, 0);
    assert.match(r.details[0], /"director"|"sales"|"fired"|"support"/);
  });
  it('the model is shown the vocabulary and told the rule', async () => {
    const { modelInput, SYSTEM_PROMPT } = await import('../forge-app/src/hypotheses.js');
    assert.ok(modelInput(inv).vocabulary.length > 300);
    assert.match(SYSTEM_PROMPT, /Closed vocabulary/);
  });
});

describe('time budget', () => {
  it('stops repairing when the next round would not fit in the platform limit', async () => {
    const { generateHypotheses } = await import('../forge-app/src/hypotheses.js');
    const real = Date.now; let now = 1000; Date.now = () => now;
    let calls = 0;
    const bad = { choices: [{ message: { tool_calls: [{ function: { name: 'submit_hypotheses', arguments: JSON.stringify({ hypotheses: [{ statement: 'The sales director fired the support team.', angle: 'measurement_change', basedOn: ['measure'], testToRun: 'x', evidenceNeeded: 'y' }] }) } }] } }] };
    const store = new Map();
    const kv = { get: async (k) => store.get(k), set: async (k, v) => { store.set(k, v); }, delete: async (k) => { store.delete(k); }, setIfAbsent: async (k, v) => { if (store.has(k)) return false; store.set(k, v); return true; } };
    let r;
    try {
      r = await generateHypotheses({ inv, llm: async () => { calls += 1; now += 6000; return bad; }, kv });
    } finally { Date.now = real; }
    assert.equal(calls, 2, `calls ${calls}`);
    assert.equal(r.stoppedForTime, true);
    assert.match(r.note, /time limit/);
  });
});

describe('reply formats', () => {
  const good = { hypotheses: [{ statement: 'Retention might simply take longer than three months to respond.', angle: 'measurement_change', basedOn: ['measure'], testToRun: 'Compare the measure in later periods with the baseline.', evidenceNeeded: 'Later readings of the measure.' }] };
  const store = () => { const m = new Map(); return { get: async (k) => m.get(k), set: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); }, setIfAbsent: async (k, v) => { if (m.has(k)) return false; m.set(k, v); return true; } }; };
  it('JSON in plain text, or in a fenced block, is read; an empty reply reports its shape', async () => {
    const { generateHypotheses } = await import('../forge-app/src/hypotheses.js');
    for (const content of [JSON.stringify(good), '```json\n' + JSON.stringify(good) + '\n```', 'Here you go: ' + JSON.stringify(good)]) {
      const r = await generateHypotheses({ inv, llm: async () => ({ choices: [{ finish_reason: 'stop', message: { content } }] }), kv: store() });
      assert.ok(r.hypotheses.length + r.rejected >= 1, `content not read: ${content.slice(0, 30)}`);
    }
    const r = await generateHypotheses({ inv, llm: async () => ({ choices: [{ finish_reason: 'length', message: { content: '' } }] }), kv: store() });
    assert.equal(r.hypotheses.length, 0);
    assert.equal(r.diagnostic.replies[0].finish, 'length');
  });
});
