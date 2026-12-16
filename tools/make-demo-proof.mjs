// Regenerates demo/proofs/amended-demo-proof.json from demo/amendment-demo.js. Run: node tools/make-demo-proof.mjs
import { writeFileSync, mkdirSync } from 'node:fs';
import { amendmentDemo as d } from '../demo/amendment-demo.js';
import { buildProofPackage } from '../src/engine/proof.js';

const pkg = buildProofPackage({
  subject: d.subject,
  versions: d.versions,
  rows: d.rows,
  issues: d.issues,
  contractDate: d.contractDate,
  asOf: d.asOf,
  dataRecordedAt: d.dataRecordedAt,
});
mkdirSync(new URL('../demo/proofs/', import.meta.url), { recursive: true });
writeFileSync(new URL('../demo/proofs/amended-demo-proof.json', import.meta.url), JSON.stringify(pkg, null, 2) + '\n');
console.log(`Wrote demo/proofs/amended-demo-proof.json. Proof digest ${pkg.digests.proof}`);
