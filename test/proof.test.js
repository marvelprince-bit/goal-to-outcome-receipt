import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENGINE_ID, PROOF_SCHEMA, buildProofPackage, verifyProofPackage } from '../src/engine/index.js';
import { amendmentDemo as d } from '../demo/amendment-demo.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const input = { subject: d.subject, versions: d.versions, rows: d.rows, issues: d.issues, contractDate: d.contractDate, asOf: d.asOf, dataRecordedAt: d.dataRecordedAt };
const make = (extra = {}) => buildProofPackage({ ...input, ...extra });
const copy = (o) => JSON.parse(JSON.stringify(o));
const failed = (r) => r.checks.filter((c) => !c.ok).map((c) => c.id);

describe('proof package', () => {
  it('builds, round trips through a file, and verifies', () => {
    const pkg = make();
    assert.equal(pkg.schema, PROOF_SCHEMA);
    assert.equal(pkg.engine, ENGINE_ID);
    assert.match(pkg.digests.proof, /^[0-9a-f]{64}$/);
    const r = verifyProofPackage(copy(pkg));
    assert.deepEqual(r.problems, []);
    assert.equal(r.ok, true);
    assert.equal(r.proofDigest, pkg.digests.proof);
  });

  it('is deterministic: the same inputs give the same digests', () => {
    assert.deepEqual(make().digests, make().digests);
  });

  it('inputs given with undefined fields still verify after saving to a file', () => {
    const pkg = make({ issues: [{ key: 'A-1', statusCategory: 'done', resolution: undefined, dueDate: undefined }] });
    assert.equal(verifyProofPackage(copy(pkg)).ok, true);
  });

  it('chains to the previous proof digest, and changing the link changes the proof', () => {
    const first = make();
    const second = make({ previousProofDigest: first.digests.proof });
    assert.notEqual(second.digests.proof, first.digests.proof);
    assert.equal(verifyProofPackage(copy(second)).ok, true);
    const relinked = copy(second);
    relinked.inputs.previousProofDigest = 'a'.repeat(64);
    assert.ok(failed(verifyProofPackage(relinked)).includes('INPUT_DIGEST'));
  });
});

describe('trying to cheat the verifier', () => {
  it('flipping the verdict is caught', () => {
    const t = copy(make());
    t.receipt.verdict.outcome = 'not_achieved';
    const r = verifyProofPackage(t);
    assert.equal(r.ok, false);
    assert.ok(r.problems.includes('RESULT_MATCHES_REPLAY'));
    assert.ok(r.problems.includes('RESULT_DIGEST'));
  });

  it('editing one data point is caught', () => {
    const t = copy(make());
    t.inputs.dataset.rows[4].value = 90;
    const r = verifyProofPackage(t);
    assert.equal(r.ok, false);
    assert.ok(r.problems.includes('INPUT_DIGEST'));
    assert.ok(r.problems.includes('RESULT_MATCHES_REPLAY'));
  });

  it('rewriting the original target is caught', () => {
    const t = copy(make());
    t.inputs.versions[0].contract.target.value = 70;
    const r = verifyProofPackage(t);
    assert.equal(r.ok, false);
    assert.ok(r.problems.includes('INPUT_DIGEST'));
  });

  it('deleting the amendment, or moving its approval earlier, is caught', () => {
    const removed = copy(make());
    removed.inputs.versions.pop();
    assert.equal(verifyProofPackage(removed).ok, false);
    const moved = copy(make());
    moved.inputs.versions[1].approvedAt = '2026-06-15T10:00:00Z';
    const r = verifyProofPackage(moved);
    assert.equal(r.ok, false);
    assert.ok(r.problems.includes('INPUT_DIGEST'));
  });

  it('changing a Jira issue state is caught', () => {
    const t = copy(make());
    t.inputs.issues[0].statusCategory = 'new';
    assert.equal(verifyProofPackage(t).ok, false);
  });

  it('rewriting the receipt AND every digest is caught by the replay', () => {
    const t = copy(make());
    t.receipt.verdict.outcome = 'not_achieved';
    t.digests = { input: 'x', result: 'y', proof: 'z' };
    const r = verifyProofPackage(t);
    assert.equal(r.ok, false);
    assert.ok(r.problems.includes('RESULT_MATCHES_REPLAY'));
  });

  it('a forger who changes the inputs and rebuilds a consistent package passes alone, but not against the proof digest you kept', () => {
    const honest = make();
    const forgedVersions = copy(d.versions);
    forgedVersions[0].contract.target.value = 70;
    forgedVersions.pop();
    const forged = make({ versions: forgedVersions });
    assert.equal(verifyProofPackage(copy(forged)).ok, true, 'limit: a self consistent forgery verifies without an anchor');
    const anchored = verifyProofPackage(copy(forged), { expectProofDigest: honest.digests.proof });
    assert.equal(anchored.ok, false);
    assert.deepEqual(anchored.problems, ['EXPECTED_PROOF_DIGEST']);
    assert.equal(verifyProofPackage(copy(honest), { expectProofDigest: honest.digests.proof }).ok, true);
  });

  it('never throws on garbage and reports why', () => {
    for (const bad of [null, undefined, 42, 'x', {}, { schema: PROOF_SCHEMA }, { schema: PROOF_SCHEMA, inputs: {}, receipt: {}, digests: {} }]) {
      const r = verifyProofPackage(bad);
      assert.equal(r.ok, false);
      assert.ok(r.problems.length > 0);
    }
    const t = copy(make());
    t.inputs.dataset.rows[0].value = 'not a number';
    const r = verifyProofPackage(t);
    assert.equal(r.ok, false);
    assert.ok(r.problems.includes('REPLAY'));
  });

  it('a package from a different engine version is refused, not silently replayed', () => {
    const t = copy(make());
    t.engine = 'outcome-receipt-engine/9.9.9';
    assert.ok(verifyProofPackage(t).problems.includes('ENGINE_VERSION'));
  });
});

describe('verify-receipt command line tool', () => {
  const run = (...args) => spawnSync(process.execPath, [join(root, 'tools/verify-receipt.mjs'), ...args], { encoding: 'utf8' });
  const dir = mkdtempSync(join(tmpdir(), 'proof-'));
  const good = join(dir, 'good.json');
  const bad = join(dir, 'bad.json');
  const pkg = make();
  writeFileSync(good, JSON.stringify(pkg, null, 2));
  const tampered = copy(pkg);
  tampered.inputs.dataset.rows[2].value = 99;
  writeFileSync(bad, JSON.stringify(tampered, null, 2));

  it('exits 0 and says VERIFIED for an intact package', () => {
    const r = run(good);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /VERIFIED\. Proof digest [0-9a-f]{64}/);
  });

  it('exits 1 and says REJECTED for a tampered package', () => {
    const r = run(bad);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /REJECTED: .*INPUT_DIGEST/);
  });

  it('checks the expected proof digest', () => {
    assert.equal(run(good, '--expect-proof-digest', pkg.digests.proof).status, 0);
    assert.equal(run(good, '--expect-proof-digest', 'f'.repeat(64)).status, 1);
  });

  it('exits 2 for missing or unreadable input', () => {
    assert.equal(run().status, 2);
    assert.equal(run(join(dir, 'missing.json')).status, 2);
    assert.equal(run(good, '--expect-proof-digest').status, 2);
  });
});

describe('committed demo proof', () => {
  const path = join(root, 'demo/proofs/amended-demo-proof.json');
  it('verifies, and regenerating it gives the identical file', () => {
    const onDisk = readFileSync(path, 'utf8');
    assert.equal(verifyProofPackage(JSON.parse(onDisk)).ok, true);
    assert.equal(onDisk, JSON.stringify(make(), null, 2) + '\n');
  });

  it('tells the amended story: achieved against the revised promise, not the original', () => {
    const { receipt } = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(receipt.commitments.kind, d.expected.kind);
    assert.equal(receipt.commitments.drift.originalStatus, d.expected.originalStatus);
    assert.equal(receipt.commitments.drift.currentStatus, d.expected.currentStatus);
    assert.match(receipt.headline, /achieved against the current promise but not achieved against the original/);
  });
});
