import { createHash } from 'node:crypto';
import { buildAmendedReceiptCore, ENGINE_ID } from './amendments.js';
import { parseSeriesCsv } from './csv.js';
import { computeDelivery, readingsOf } from './delivery.js';
import { ContractError } from './errors.js';
import { canonicalJson } from './receipt.js';

export const PROOF_SCHEMA = 'outcome-receipt-proof/1';

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
/** A JSON round trip, so a package hashes the same before and after it is saved to a file. */
const clean = (v) => JSON.parse(JSON.stringify(v));
const rowsToCsv = (rows) => ['date,value', ...rows.map((r) => `${r.date},${r.value}`)].join('\n') + '\n';

function replay(inputs, ruleLevel = (readingsOf(inputs.deliveryRule) ?? [null])[0]) {
  const parsed = parseSeriesCsv(rowsToCsv(inputs.dataset.rows));
  if (parsed.errors.length) throw new ContractError(parsed.errors);
  // The rule is part of the inputs, so it is covered by the input digest. A proof without one was made before rules existed.
  if (ruleLevel === null || ruleLevel === undefined) throw new ContractError([`It was made under the rule "${inputs.deliveryRule}", which this engine does not know.`]);
  const delivery = computeDelivery({ issues: inputs.issues, contractDate: inputs.contractDate, asOf: inputs.asOf, ruleLevel, readOn: inputs.readOn ?? null });
  return clean(
    buildAmendedReceiptCore({
      subject: inputs.subject,
      versions: inputs.versions,
      series: parsed.rows,
      asOf: inputs.asOf,
      delivery,
      dataset: { hash: parsed.hash, rowCount: parsed.rowCount },
      dataRecordedAt: inputs.dataRecordedAt,
      ruleLevel,
    }),
  );
}

function digestsFor(inputs, receipt, engine = ENGINE_ID) {
  const input = sha256(canonicalJson({ engine, inputs }));
  const result = sha256(canonicalJson(receipt));
  const proof = sha256(`${input}\n${result}\n${inputs.previousProofDigest ?? 'none'}`);
  return { input, result, proof };
}

/**
 * Package everything needed to recompute a receipt, together with the receipt and three digests.
 * Anyone can replay it offline with verifyProofPackage. The digests are checksums, not signatures.
 */
export function buildProofPackage({ subject, versions, rows, issues, contractDate, asOf, dataRecordedAt = null, previousProofDigest = null, deliveryRule = null, readOn = null }) {
  const parsed = parseSeriesCsv(rowsToCsv(rows));
  if (parsed.errors.length) throw new ContractError(parsed.errors);
  const inputs = clean({
    subject,
    versions,
    dataset: { rows: parsed.rows },
    issues,
    contractDate,
    asOf,
    dataRecordedAt,
    previousProofDigest,
    // Left out entirely when not set, so packages made without it stay byte for byte what they were.
    ...(deliveryRule ? { deliveryRule } : {}),
    // The day Jira was read. Recorded from rule 2, so whether a completion date matters can be replayed.
    ...(readOn ? { readOn } : {}),
  });
  const receipt = replay(inputs);
  return { schema: PROOF_SCHEMA, engine: ENGINE_ID, inputs, receipt, digests: digestsFor(inputs, receipt) };
}

/**
 * Recompute a proof package from its inputs and compare. Returns every check, never throws on bad input.
 * Pass expectProofDigest (kept somewhere you trust) to also catch a forger who rewrites the package AND all of its digests.
 */
export function verifyProofPackage(pkg, { expectProofDigest = null } = {}) {
  const checks = [];
  const add = (id, ok, message) => checks.push({ id, ok, message });

  if (!pkg || typeof pkg !== 'object' || pkg.schema !== PROOF_SCHEMA || !pkg.inputs || !pkg.receipt || !pkg.digests) {
    add('PACKAGE_SHAPE', false, 'This is not a proof package this tool understands.');
    return { ok: false, proofDigest: null, checks, problems: ['PACKAGE_SHAPE'] };
  }
  add('PACKAGE_SHAPE', true, 'The package has the expected parts.');

  const engineOk = pkg.engine === ENGINE_ID;
  add('ENGINE_VERSION', engineOk, engineOk ? `Engine ${ENGINE_ID} matches.` : `Package was made by ${pkg.engine}; this verifier is ${ENGINE_ID}, so it cannot replay it.`);

  // Replaying with a different engine would compare two different calculations, so it is only done when they match.
  let recomputed = null;
  if (engineOk) {
    // Each recorded rule names the calculation it was made with. A label released with more than one calculation is
    // replayed under each, and the receipt must equal one of them exactly.
    const readings = readingsOf(pkg.inputs?.deliveryRule);
    try {
      if (!readings) throw new ContractError([`It was made under the rule "${pkg.inputs.deliveryRule}", which this engine does not know.`]);
      const stated = canonicalJson(clean(pkg.receipt));
      let match = null;
      for (const level of readings) {
        const r = replay(clean(pkg.inputs), level);
        recomputed = recomputed ?? r;
        if (canonicalJson(r) === stated) { match = level; recomputed = r; break; }
      }
      add('REPLAY', true, 'The receipt was recomputed from the inputs.');
      const rule = pkg.inputs?.deliveryRule;
      const era = rule ? (match === readings[0] ? 'up to v63' : 'by v64') : (match === readings[0] ? 'up to v60' : 'by v61');
      const note = match !== null && readings.length > 1 && match !== readings[0] ? ` (${rule ? `rule "${rule}"` : 'no rule recorded'}, as calculated ${era})` : '';
      add('RESULT_MATCHES_REPLAY', match !== null, match !== null ? `The stated receipt is exactly what the inputs produce${note}.` : 'The stated receipt differs from what the inputs produce.');
    } catch (e) {
      add('REPLAY', false, `The inputs cannot be replayed: ${e.message}`);
    }
  }
  // The digests need no replay, so they are always checked, with the engine the package says made it. An older
  // package's digests can still be confirmed even though this engine cannot replay it.
  const digests = digestsFor(clean(pkg.inputs), clean(pkg.receipt), String(pkg.engine));
  for (const key of ['input', 'result', 'proof']) {
    const ok = pkg.digests[key] === digests[key];
    add(`${key.toUpperCase()}_DIGEST`, ok, ok ? `The ${key} digest matches.` : `The ${key} digest does not match the package contents.`);
  }

  if (expectProofDigest !== null) {
    const ok = digests.proof === String(expectProofDigest).toLowerCase();
    add('EXPECTED_PROOF_DIGEST', ok, ok ? 'The proof digest equals the one you supplied.' : 'The proof digest is not the one you supplied.');
  }

  const problems = checks.filter((c) => !c.ok).map((c) => c.id);
  const digestsOk = ['INPUT_DIGEST', 'RESULT_DIGEST', 'PROOF_DIGEST'].every((id) => !problems.includes(id));
  return { ok: problems.length === 0, proofDigest: digests.proof, checks, problems, engine: pkg.engine, replayed: recomputed !== null, digestsOk };
}
