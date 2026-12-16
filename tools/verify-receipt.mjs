#!/usr/bin/env node
// Replay a proof package offline. No network, no Atlassian account. Usage:
//   node tools/verify-receipt.mjs proof.json [--expect-proof-digest HEX]
import { readFileSync } from 'node:fs';
import { verifyProofPackage } from '../src/engine/proof.js';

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
for (const c of result.checks) console.log(`${c.ok ? 'ok    ' : 'FAILED'} ${c.id}: ${c.message}`);
if (result.ok) {
  console.log(`\nVERIFIED. Proof digest ${result.proofDigest}`);
  if (!expect) console.log('Digests are checksums, not signatures. Keep the proof digest somewhere you trust and pass --expect-proof-digest to anchor it.');
  process.exit(0);
}
console.log(`\nREJECTED: ${result.problems.join(', ')}`);
process.exit(1);
