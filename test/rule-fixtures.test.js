/**
 * Every calculation this app has ever released, frozen as a proof made by that release's own engine (taken from the
 * repository history, not imitated). If a change to the engine alters what any of them produces, this test fails.
 * A change to the calculation must get a new rule in src/engine/delivery.js, and a new fixture here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyProofPackage, RULES, CURRENT_RULE } from '../src/engine/index.js';

const FIXTURES = [
  ['legacy-v58-proof.json', 'no rule, as calculated up to v60'],
  ['v61-unlabelled-proof.json', 'no rule, as calculated by v61'],
  ['v63-as-of-proof.json', 'rule as-of, as calculated up to v63'],
  ['v64-as-of-proof.json', 'rule as-of, as calculated by v64'],
  ['v65-as-of-2-proof.json', 'rule as-of-2, as calculated by v65'],
  ['v66-as-of-3-proof.json', 'rule as-of-3, as calculated by v66 to v68'],
  ['v69-as-of-4-proof.json', 'rule as-of-4, the current rule'],
];

for (const [file, what] of FIXTURES) {
  test(`a real proof (${what}) still replays exactly`, () => {
    const pkg = JSON.parse(readFileSync(new URL(`./fixtures/${file}`, import.meta.url), 'utf8'));
    const r = verifyProofPackage(pkg);
    assert.equal(r.ok, true, `${file}: ${JSON.stringify(r.checks.filter((c) => !c.ok))}`);
    assert.equal(r.replayed, true);
  });
}

test('the current rule has a frozen fixture', () => {
  assert.equal(CURRENT_RULE, 'as-of-4', 'a new rule needs a new fixture added above');
  assert.deepEqual(Object.keys(RULES), ['as-of', 'as-of-2', 'as-of-3', 'as-of-4']);
});

test('a proof under a rule this engine does not know is never replayed under a guessed one', () => {
  const pkg = JSON.parse(readFileSync(new URL('./fixtures/v65-as-of-2-proof.json', import.meta.url), 'utf8'));
  pkg.inputs.deliveryRule = 'as-of-9';
  const r = verifyProofPackage(pkg);
  assert.equal(r.ok, false);
  assert.ok(r.checks.some((c) => c.id === 'REPLAY' && !c.ok && /does not know/.test(c.message)));
});

test('a receipt cannot borrow another rule: swapping the label breaks the input digest', () => {
  const pkg = JSON.parse(readFileSync(new URL('./fixtures/v64-as-of-proof.json', import.meta.url), 'utf8'));
  pkg.inputs.deliveryRule = 'as-of-2';
  assert.equal(verifyProofPackage(pkg).ok, false);
});
