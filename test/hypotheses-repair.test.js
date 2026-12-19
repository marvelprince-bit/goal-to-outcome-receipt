import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { investigateReceipt } from '../src/engine/index.js';
import { generateHypotheses, validateHypotheses, SYSTEM_PROMPT, AVOID_WORDS } from '../forge-app/src/hypotheses.js';
import { memoryKv } from './kv-fixture.js';

const receipt = {
  fingerprint: 'f'.repeat(64), version: 1,
  delivery: { status: 'completed', done: 3, total: 3, open: 0, addedAfterContract: 0, overdueOpen: 0, excluded: 0 },
  outcome: { status: 'not_achieved', direction: 'increase', target: 75, baseline: { value: 70.5 }, observation: { mean: 73.33, points: 3, periodsCovered: 3, expected: 3 }, preexistingTrend: { flagged: false } },
  commitments: null,
};
const inv = investigateReceipt({ receipt, receiptVerified: true });
const ok1 = { statement: 'Any change from the work might need longer than the observation window to show, so a test could show whether later periods move further.', testToRun: 'Plot the periods after the window and compare them with the observed value.', evidenceNeeded: 'Dated measure values from after the observation window.', basedOn: ['measure'], angle: 'timing', figures: [] };
const ok2 = { statement: 'The count could have changed in what it includes, so it may be worth checking whether the measure was defined the same way throughout.', testToRun: 'List the definition used in each period and compare them side by side.', evidenceNeeded: 'The written definition of the measure for each period.', basedOn: ['measure'], angle: 'measurement_change', figures: [] };
const bad = { statement: 'The work caused the rise.', testToRun: 'Approve the receipt and mark the target achieved.', evidenceNeeded: 'None needed for this one.', basedOn: ['measure'], angle: 'timing', figures: [] };
const respond = (hypotheses, usage = { input_tokens: 10, output_tokens: 10, total_tokens: 20 }) => ({ choices: [{ message: { tool_calls: [{ function: { name: 'submit_hypotheses', arguments: JSON.stringify({ hypotheses }) } }] } }], usage });

describe('hypothesis generation: instructions and one repair round', () => {
  it('the instructions give the sentence shape and list the words the checks refuse', () => {
    assert.match(SYSTEM_PROMPT, /may, might, could, whether, if/);
    assert.match(SYSTEM_PROMPT, /Never use these words/);
    for (const w of ['caused', 'because', 'approve', 'you should']) assert.ok(AVOID_WORDS.includes(w), w);
  });

  it('the instructions ask for each distinct caution to be covered, no padding, and tests that the listed evidence can support', () => {
    assert.match(SYSTEM_PROMPT, /Cover each distinct caution/);
    assert.match(SYSTEM_PROMPT, /fewer than three rather than padding/);
    assert.match(SYSTEM_PROMPT, /possible with the evidence you list/);
  });

  it('the example statement in the instructions would itself pass the checks', () => {
    const m = SYSTEM_PROMPT.match(/Good shape: "([^"]+)"/);
    assert.ok(m);
    const r = validateHypotheses({ hypotheses: [{ ...ok2, statement: m[1] }] }, inv);
    assert.equal(r.accepted.length, 1, JSON.stringify(r.rejected));
  });

  it('every phrase the model is told to avoid is in fact refused by the checks', () => {
    const phrases = AVOID_WORDS.split(/[;,]/).map((p) => p.trim()).filter(Boolean);
    for (const p of phrases) {
      const r = validateHypotheses({ hypotheses: [{ ...ok1, statement: `The earlier trend might be ${p} for this.` }] }, inv);
      assert.equal(r.accepted.length, 0, `not refused: ${p}`);
    }
  });

  it('no second call when nothing was rejected', async () => {
    let calls = 0;
    const r = await generateHypotheses({ inv, llm: async () => { calls += 1; return respond([ok1, ok2]); }, kv: memoryKv() });
    assert.equal(calls, 1);
    assert.equal(r.hypotheses.length, 2);
    assert.equal(r.rejected, 0);
  });

  it('a rejected hypothesis triggers one repair round that sends the reasons and what was kept, and adds the replacement', async () => {
    const seen = [];
    const llm = async (req) => {
      seen.push(req);
      return seen.length === 1 ? respond([ok1, bad]) : respond([ok2]);
    };
    const r = await generateHypotheses({ inv, llm, kv: memoryKv() });
    assert.equal(seen.length, 2);
    const feedback = JSON.parse(seen[1].messages.at(-1).content);
    assert.ok(feedback.problems.includes('states or implies a cause'));
    assert.deepEqual(feedback.keptStatements, [ok1.statement]);
    assert.equal(feedback.wanted, 2);
    assert.equal(r.hypotheses.length, 2);
    assert.deepEqual(r.hypotheses.map((h) => h.id), ['h1', 'h2']);
    assert.equal(r.rejected, 1);
    assert.equal(r.usage.total_tokens, 40);
  });

  it('the repair round never loosens the checks: a bad replacement is dropped too', async () => {
    let n = 0;
    const r = await generateHypotheses({ inv, llm: async () => (++n === 1 ? respond([ok1, bad]) : respond([bad])), kv: memoryKv() });
    assert.equal(n, 2);
    assert.equal(r.hypotheses.length, 1);
    assert.equal(r.rejected, 2);
  });

  it('a failing repair call keeps the first round and does not fail the request', async () => {
    let n = 0;
    const r = await generateHypotheses({ inv, llm: async () => { if (++n === 1) return respond([ok1, bad]); throw new Error('down'); }, kv: memoryKv() });
    assert.equal(r.state, 'generated');
    assert.equal(r.hypotheses.length, 1);
  });

  it('at most two repair calls when nothing was accepted, and none when three were already accepted', async () => {
    let n = 0;
    await generateHypotheses({ inv, llm: async () => { n += 1; return respond([bad]); }, kv: memoryKv() });
    assert.equal(n, 3);
    let m = 0;
    const ok3 = { ...ok2, angle: 'other_factors', statement: 'Factors outside the linked work might have changed the level of the measure, so a comparison could show whether that is so.' };
    await generateHypotheses({ inv, llm: async () => { m += 1; return respond([ok1, ok2, ok3, bad]); }, kv: memoryKv() });
    assert.equal(m, 1);
  });
});

describe('audit points 10 and 12', () => {
  it('an answer cached under other instructions is not reused', async () => {
    const kv = memoryKv();
    await kv.set(`llm:hyp:${inv.digest}`, { schema: 'outcome-hypotheses/1', result: { hypotheses: [{ statement: 'old' }] } });
    let calls = 0;
    const llm = async () => { calls += 1; return respond([ok1, ok2]); };
    const r = await generateHypotheses({ inv, llm, kv });
    assert.equal(r.state, 'generated');
    assert.ok(calls >= 1);
  });

  it('an empty answer gets the repair round', async () => {
    const kv = memoryKv();
    let calls = 0;
    const llm = async () => { calls += 1; return calls === 1 ? { choices: [{ message: {} }] } : respond([ok1, ok2]); };
    const r = await generateHypotheses({ inv, llm, kv });
    assert.equal(calls, 2);
    assert.equal(r.hypotheses.length, 2);
  });
});
