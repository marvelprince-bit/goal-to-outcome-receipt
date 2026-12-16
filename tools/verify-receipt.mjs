#!/usr/bin/env node
// Replay a proof package offline. No network, no Atlassian account. Usage:
//   node tools/verify-receipt.mjs proof.json [--expect-proof-digest HEX]
import { readFileSync } from 'node:fs';
import { verifyProofPackage } from '../src/engine/proof.js';
import { PRIOR_ENGINE_IDS } from '../src/engine/amendments.js';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
const flag = args.indexOf('--expect-proof-digest');
const expect = flag >= 0 ? args[flag + 1] : null;

if (!file || (flag >= 0 && !expect)) {
  console.error('Usage: node tools/verify-receipt.mjs proof.json [--expect-proof-digest HEX]');
  process.exit(2);
}

let pkg;
try {
  pkg = JSON.parse(readFileSync(file, 'utf8'));
} catch (e) {
  console.error(`Cannot read ${file}: ${e.message}`);
  process.exit(2);
}

const result = verifyProofPackage(pkg, { expectProofDigest: expect });
// A package made by an earlier engine that really existed cannot be replayed by this one. Its digests are still
// checked with its own engine, and the result says plainly that it was not recomputed.
const older = PRIOR_ENGINE_IDS.includes(pkg?.engine);
const replayIds = ['ENGINE_VERSION', 'REPLAY', 'RESULT_MATCHES_REPLAY'];
for (const c of result.checks) {
  const skipped = older && !c.ok && replayIds.includes(c.id);
  console.log(`${c.ok ? 'ok    ' : skipped ? 'skip  ' : 'FAILED'} ${c.id}: ${c.message}`);
}
const remaining = result.problems.filter((p) => !(older && replayIds.includes(p)));
if (older && remaining.length === 0) {
  console.log(`\nDIGESTS VERIFIED, NOT RECOMPUTED. Made by ${pkg.engine}; this version cannot replay it. Proof digest ${result.proofDigest}`);
  process.exit(0);
}
if (result.ok) {
  console.log(`\nVERIFIED. Proof digest ${result.proofDigest}`);
  if (!expect) console.log('Digests are checksums, not signatures. Keep the proof digest somewhere you trust and pass --expect-proof-digest to anchor it.');
  process.exit(0);
}
console.log(`\nREJECTED: ${remaining.join(', ')}`);
process.exit(1);
