import { MAX_SOURCES, sourceIdentity } from '../source-limit.js';
import { createHash } from 'node:crypto';
import { buildHeadline, canonicalJson, ENGINE_ID, nextReceiptVersion, PRIOR_ENGINE_IDS, verifyAmendedReceipt, verifyProofPackage } from '../../../src/engine/index.js';

/**
 * Append only receipt storage over an injected key value interface:
 *   kv.get(key)                -> value | undefined
 *   kv.set(key, value)         -> void
 *   kv.setIfAbsent(key, value) -> boolean   (true only if this call created the key)
 *
 * Layout per subject:  receipt:<type>:<id>:v<N>        one immutable record per version: the sealed receipt with its
 *                                                       proof package embedded (proofPackage), written in ONE create-only
 *                                                       write, so a version and its proof can never be separated
 *                      receipt:<type>:<id>:v<N>:proof  legacy only: proofs saved before 2026-12-16 lived beside the version
 *                      receipt:<type>:<id>:index       { latestVersion, latestFingerprint, updatedAt } (a hint, repaired on read)
 *                      link:issue:<KEY>:<type>:<id>    which contracts include a Jira issue (backfilled once for old data)
 *                      link:pending:<type>:<id>:v<N>   written after a version, removed once all its issue links are
 *                                                       written; the issue panel re-writes links for any left behind
 *
 * Guarantees: a version is written once and never overwritten. A new version is accepted only if its proof names the
 * actual previous version's proof as predecessor, so a save that raced another save cannot break the chain. Every
 * stored record is re-checked on read. Records from before sealing are reported as legacy, not as tampered.
 */

const TYPE = /^[a-z][a-z0-9-]{0,31}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const fail = (code, message, extra = {}) => ({ ok: false, error: { code, message, ...extra } });
const plain = (v) => JSON.parse(JSON.stringify(v));

export function validateSubject(subject) {
  if (!subject || typeof subject.type !== 'string' || typeof subject.id !== 'string' || !TYPE.test(subject.type) || !ID.test(subject.id)) {
    return fail(
      'SUBJECT_INVALID',
      'Subject type must be lowercase letters, digits or hyphens, and the id letters, digits, dot, underscore or hyphen (up to 64 characters).',
    );
  }
  return { ok: true, subject: { type: subject.type, id: subject.id } };
}

const base = (s) => `receipt:${s.type}:${s.id}`;
const versionKey = (s, n) => `${base(s)}:v${n}`;
const indexKey = (s) => `${base(s)}:index`;
const proofKey = (s, n) => `${versionKey(s, n)}:proof`;
// Where a version's outcome numbers came from when the app pulled them from Jira. Kept beside the version, never
// inside it, so it cannot affect the seal or any older record. It is checked against the version's own data fingerprint.
const acqPrefix = (s) => `${base(s)}:acq:`;
const acqKey = (s, n) => `${acqPrefix(s)}${String(n).padStart(6, '0')}`;
const ACQ_MAX = 200;
const sourceKey = (s, n) => `${versionKey(s, n)}:source`;
const linkKey = (issueKey, s) => `link:issue:${issueKey}:${s.type}:${s.id}`;
const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/;
const BACKFILL_FLAG = 'link:backfill:v1';
const PENDING_PREFIX = 'link:pending:';
const pendingKey = (s, n) => `${PENDING_PREFIX}${s.type}:${s.id}:v${n}`;

const MAX_RECORD_BYTES = 230 * 1024;
const SCHEMAS = ['outcome-receipt/1', 'outcome-receipt/2'];

/** Digest over every stored field except the seal itself, so limitations, attribution and timestamps are covered. */
const sealOf = (r) => {
  const { seal: _seal, proofPackage: _proof, ...rest } = r;
  return sha256(canonicalJson(rest));
};
export const sealReceipt = (r) => {
  const { proofPackage: _proof, ...rest } = plain(r);
  return { ...rest, seal: sealOf(rest) };
};
/** The receipt as callers see it: the embedded proof is returned separately. */
const receiptOf = (record) => {
  if (!record || typeof record !== 'object') return record;
  const { proofPackage: _proof, ...r } = record;
  return r;
};

/**
 * True for records saved before sealing existed (2026-12-16): no seal, no embedded proof, and a proof (if any) made by
 * an older engine. Only such records are judged as legacy. A current record with its seal removed is not legacy,
 * because current records always embed a proof made by the current engine.
 */
export function isLegacyRecord(record, proof) {
  return !!record && typeof record === 'object' && record.seal === undefined && record.proofPackage === undefined && (!proof || proof.engine !== ENGINE_ID);
}

/**
 * verifyReceipt with the rules that applied when the record was saved. A legacy record is not failed for lacking a
 * seal; that gap is reported as a note instead, so the reader knows which fields could not be checked.
 */
export function assessReceipt(record, proof) {
  const r = receiptOf(record);
  const v = verifyReceipt(r);
  if (!isLegacyRecord(record, proof)) return { ...v, legacy: false, notes: [] };
  const problems = v.problems.filter((p) => !p.startsWith('UNSEALED'));
  return { ok: problems.length === 0, problems, legacy: true, notes: ['Saved before sealing existed, so its limitations and timestamps cannot be checked.'] };
}

/**
 * Recomputes what can be recomputed from a stored receipt. The fingerprint covers subject, contract, delivery,
 * outcome (without asOf), dataset and verdict, and the headline is re-derived from the verdict. The seal covers every
 * other stored field (limitations, attribution, timestamps, supersedes). Neither stops someone who can rewrite storage
 * and recompute both: that needs a digest kept outside the app (see the proof digest note in the UI).
 */
export function verifyReceipt(r) {
  const problems = [];
  if (!r || typeof r !== 'object') return { ok: false, problems: ['Receipt is missing or not an object.'] };
  if (!SCHEMAS.includes(r.schema)) problems.push('Unknown receipt schema.');
  if (!Number.isInteger(r.version) || r.version < 1) problems.push('Version is not a positive integer.');
  if (r.subject && r.receiptId !== `${r.subject.type}:${r.subject.id}:v${r.version}`) problems.push('Receipt id does not match subject and version.');
  if (r.schema === 'outcome-receipt/2') {
    problems.push(...verifyAmendedReceipt(r));
  } else {
    try {
      const { asOf: _asOf, ...outcomeFp } = r.outcome;
      const fp = sha256(
        canonicalJson({ subject: r.subject, contract: r.contract, delivery: r.delivery, outcome: outcomeFp, dataset: r.dataset, verdict: r.verdict }),
      );
      if (fp !== r.fingerprint) problems.push('FINGERPRINT_MISMATCH: stored content no longer matches its fingerprint.');
      if (r.headline !== buildHeadline(r.verdict.delivery, r.verdict.outcome)) problems.push('HEADLINE_MISMATCH: headline does not match the verdict.');
    } catch {
      problems.push('Receipt content is incomplete and cannot be verified.');
    }
  }
  if (typeof r.seal !== 'string') problems.push('UNSEALED: the receipt has no seal, so its limitations and timestamps cannot be checked.');
  else if (sealOf(r) !== r.seal) problems.push('SEAL_MISMATCH: a stored field (such as limitations, attribution or a timestamp) was changed after saving.');
  return { ok: problems.length === 0, problems };
}

/**
 * Checks a stored proof package against its receipt: the package must replay and match its digests, describe the same
 * receipt (same fingerprint), and, from version 2 on, name the previous version's proof digest as its predecessor.
 */
export function checkStoredProof(receipt, proof, previousDigest, { legacy = false } = {}) {
  if (proof === undefined || proof === null) return { present: false, ok: false, digest: null, problems: ['No proof package was stored for this version.'] };
  const v = verifyProofPackage(proof);
  // Readable sentences, not bare check ids. A proof made by an earlier engine that really existed cannot be replayed
  // here (the calculation or its wording has since changed); that is a note, not a failure, as long as its digests,
  // computed with its own engine, still match its contents. Unknown engine names are not given this allowance.
  const olderEngine = PRIOR_ENGINE_IDS.includes(proof.engine);
  const replayIds = ['ENGINE_VERSION', 'REPLAY', 'RESULT_MATCHES_REPLAY'];
  const notes = olderEngine ? [`Made by ${proof.engine}; this version cannot replay it, but its digests were checked.`] : [];
  const problems = (v.checks ?? []).filter((c) => !c.ok && !(olderEngine && replayIds.includes(c.id))).map((c) => c.message);
  if (!v.ok && problems.length === 0 && !olderEngine) problems.push(...v.problems);
  if (proof?.receipt?.fingerprint !== receipt.fingerprint) {
    problems.push('The proof package describes a different receipt.');
  } else if (proof?.receipt && typeof proof.receipt === 'object') {
    // The proof replays the engine from its inputs, so its receipt is recomputed truth. Every field it holds must match.
    const changed = Object.keys(proof.receipt).filter((k) => canonicalJson(proof.receipt[k]) !== canonicalJson(receipt[k] ?? null));
    if (changed.length) problems.push(`The stored receipt differs from what its proof recomputes: ${changed.join(', ')}.`);
  }
  if ((proof?.inputs?.previousProofDigest ?? null) !== (previousDigest ?? null)) problems.push('The proof chain is broken: the predecessor digest does not match the previous version.');
  return { present: true, ok: problems.length === 0, digest: proof?.digests?.proof ?? null, problems, legacy: legacy === true && olderEngine, olderEngine, notes };
}

/**
 * The Jira issue keys a set of stored proofs links to. complete is false when any version has no readable proof, in
 * which case the linked work, and so who may see the receipt, cannot be determined.
 */
export function linkedOf(proofs) {
  const keys = new Set();
  let complete = proofs.length > 0;
  for (const p of proofs) {
    const issues = p?.inputs?.issues;
    if (!Array.isArray(issues)) {
      complete = false;
      continue;
    }
    for (const i of issues) if (typeof i?.key === 'string') keys.add(i.key);
  }
  return { keys: [...keys].sort(), complete };
}


/**
 * The promise a receipt judges, as the list of contract versions it states. An unamended receipt states one version
 * (its own contract, with no recorded approval time); an amended one states every version with its approval time.
 */
function promiseOf(receipt) {
  const v = receipt?.commitments?.versions;
  if (Array.isArray(v) && v.length > 0) return v.map((x) => ({ approvedAt: x?.approvedAt ?? null, contract: x?.contract ?? null }));
  return [{ approvedAt: null, contract: receipt?.contract ?? null }];
}

/**
 * Append only promises. A new version of a receipt may add later contract versions (amendments) but may never change,
 * drop or reorder the ones the saved receipt already states, least of all the original one. Without this a later save
 * could simply present a different target as if it had always been the promise, with no amendment recorded.
 * Returns null when the new receipt continues the old one, otherwise a message.
 */
// What a promise is: the direction, windows, baseline, target and the data rules. Labels and formatting are not part of it,
// and a field left empty is the same as a field left out, so a re-save by a later app version is not mistaken for a change.
const describeSource = (x) => (x && typeof x === 'object' && x.jql ? `a Jira query (${x.jql})` : 'data entered as CSV');
/** Whether two versions' data sources differ: Jira against CSV, or a different query or window. */
function sourceChanged(was, now) {
  const q = (x) => (x && typeof x === 'object' && x.jql ? JSON.stringify([x.jql, x.dateField, x.bucket, x.from, x.to]) : 'csv');
  if (q(was) !== q(now)) return true;
  // The same query matching a different set of issues is a different origin, even when the counts agree. Compared only
  // when both sides carry the fingerprint, so a source saved before it existed is not reported as changed.
  const set = (x) => (x && typeof x === 'object' && typeof x.issueSetHash === 'string' ? x.issueSetHash : null);
  return set(was) !== null && set(now) !== null && set(was) !== set(now);
}

function promiseKey(c) {
  if (!c || typeof c !== 'object') return 'null';
  const v = (x) => (x === undefined || x === null || x === '' ? null : x);
  const t = c.target && typeof c.target === 'object' ? c.target.value : c.target;
  return canonicalJson({
    direction: v(c.direction), cadence: v(c.cadence),
    baseline: { start: v(c.baseline?.start), end: v(c.baseline?.end), value: v(c.baseline?.value) },
    observation: { start: v(c.observation?.start), end: v(c.observation?.end) },
    target: v(t), minPoints: v(c.minPoints), maxMissingRatio: v(c.maxMissingRatio ?? c.maxMissing),
  });
}

/** Names what differs between two promises, for example "target 75 to 80", so a refusal says exactly what changed. */
function promiseDiff(a, b) {
  const pa = JSON.parse(promiseKey(a));
  const pb = JSON.parse(promiseKey(b));
  const out = [];
  const walk = (x, y, path) => {
    if (x && typeof x === 'object' && y && typeof y === 'object') { for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) walk(x[k], y[k], path ? `${path} ${k}` : k); return; }
    if (JSON.stringify(x) !== JSON.stringify(y)) out.push(`${path} ${x ?? 'not set'} to ${y ?? 'not set'}`);
  };
  walk(pa, pb, '');
  return out.join(', ');
}

export function promiseBreak(previous, next) {
  if (!previous) return null;
  const was = promiseOf(previous);
  const now = promiseOf(next);
  if (now.length < was.length) return `The saved receipt records ${was.length} contract version${was.length === 1 ? '' : 's'}; this save states only ${now.length}. An amendment cannot be removed.`;
  for (let i = 0; i < was.length; i += 1) {
    if (promiseKey(was[i].contract) !== promiseKey(now[i].contract)) {
      const what = promiseDiff(was[i].contract, now[i].contract);
      return i === 0
        ? `This save changes the original promise (${what}). The original contract of a saved receipt cannot be replaced: keep it as version 1 and add the new contract as a later version, so the change is recorded as an amendment.`
        : `This save changes contract version ${i + 1} (${what}), which the saved receipt already records. Earlier versions cannot be edited; add a new later version instead.`;
    }
    if (was[i].approvedAt !== null && now[i].approvedAt !== null && was[i].approvedAt !== now[i].approvedAt) {
      return `This save changes when contract version ${i + 1} was approved (${was[i].approvedAt} to ${now[i].approvedAt}). Recorded approval times cannot be edited.`;
    }
  }
  return null;
}

// `legacyNoPromiseCheck` reproduces app versions before 2026-12-18, which saved without the promise check. Tests only.
export function createReceiptStore(kv, { legacyNoPromiseCheck = false } = {}) {
  /** A version's proof: embedded in the record, or (legacy) stored beside it. */
  async function proofFor(subject, n, record) {
    if (record && record.proofPackage) return record.proofPackage;
    const p = await kv.get(proofKey(subject, n));
    return p ?? null;
  }

  async function loadVerified(subject, n) {
    const record = await kv.get(versionKey(subject, n));
    if (record === undefined) return { missing: true };
    const proof = await proofFor(subject, n, record);
    const v = assessReceipt(record, proof);
    if (!v.ok) return { corrupt: true, problems: v.problems, version: n };
    if (record.version !== n) return { corrupt: true, problems: [`Stored version ${record.version} found under v${n}.`], version: n };
    return { receipt: receiptOf(record), proof };
  }

  /** Finds the latest verified version, adopting versions left past the index by an interrupted write. */
  async function resolveLatest(subject) {
    const idx = await kv.get(indexKey(subject));
    let n = idx === undefined ? 0 : idx.latestVersion;
    let latest = null;
    let latestProof = null;
    if (n > 0) {
      const l = await loadVerified(subject, n);
      if (l.missing) return fail('STORAGE_CORRUPT', `The index points to version ${n}, which is missing.`);
      if (l.corrupt) return fail('STORAGE_CORRUPT', `Version ${n} failed verification.`, { problems: l.problems });
      latest = l.receipt;
      latestProof = l.proof;
    }
    let repaired = false;
    for (;;) {
      const next = await loadVerified(subject, n + 1);
      if (next.missing) break;
      if (next.corrupt) return fail('STORAGE_CORRUPT', `Version ${n + 1} failed verification.`, { problems: next.problems });
      if ((next.receipt.supersedes ?? null) !== (latest?.receiptId ?? null)) {
        return fail('STORAGE_CORRUPT', `Version ${n + 1} does not follow version ${n}.`);
      }
      latest = next.receipt;
      latestProof = next.proof;
      n += 1;
      repaired = true;
    }
    if (repaired) {
      try {
        await kv.set(indexKey(subject), { latestVersion: n, latestFingerprint: latest.fingerprint, updatedAt: latest.createdAt });
      } catch {
        // The index is only a hint; reads probe past it.
      }
    }
    return { ok: true, latest, latestProof, repaired };
  }

  async function writeLinks(subject, version, proof, nowIso) {
    const warnings = [];
    for (const key of linkedOf(proof ? [proof] : []).keys) {
      try {
        await kv.set(linkKey(key, subject), { contractId: subject.id, version, updatedAt: nowIso });
      } catch {
        warnings.push(`The link from ${key} to this receipt could not be written.`);
      }
    }
    return warnings;
  }

  /**
   * Writes only the issue links that are absent, so a repeated save makes no writes when nothing is missing. When it
   * wrote any and all succeeded, any repair marker for the version is no longer needed.
   */
  async function writeMissingLinks(subject, version, proof, nowIso) {
    const warnings = [];
    let wrote = 0;
    for (const key of linkedOf(proof ? [proof] : []).keys) {
      try {
        if ((await kv.get(linkKey(key, subject))) !== undefined) continue;
        await kv.set(linkKey(key, subject), { contractId: subject.id, version, updatedAt: nowIso });
        wrote += 1;
      } catch {
        warnings.push(`The link from ${key} to this receipt could not be written.`);
      }
    }
    if (wrote > 0 && warnings.length === 0) await clearPending(subject, version);
    return warnings;
  }

  async function clearPending(subject, n) {
    if (typeof kv.delete !== 'function') return;
    try {
      await kv.delete(pendingKey(subject, n));
    } catch {
      // A marker left behind only costs one idempotent repair later.
    }
  }

  /**
   * Re-writes issue links for versions whose link writes did not all succeed. Bounded to one page of markers per call.
   * A marker is removed only once every link for its version is written, so a repair that fails is retried next time.
   */
  async function repairPendingLinks(nowIso) {
    const page = await kv.listByPrefix(PENDING_PREFIX);
    let remaining = 0;
    for (const { key } of page.results) {
      const m = /^([a-z][a-z0-9-]{0,31}):(.+):v(\d+)$/.exec(key.slice(PENDING_PREFIX.length));
      if (!m) continue;
      const subject = { type: m[1], id: m[2] };
      const n = Number(m[3]);
      if (!validateSubject(subject).ok) continue;
      const record = await kv.get(versionKey(subject, n));
      if (record === undefined) {
        // Markers are written only after the version, so this one is left from storage that was later cleared.
        await clearPending(subject, n);
        continue;
      }
      const proof = await proofFor(subject, n, record);
      const w = await writeLinks(subject, n, proof, nowIso);
      if (w.length === 0) await clearPending(subject, n);
      else remaining += 1;
    }
    return { remaining: remaining + (page.nextCursor ? 1 : 0) };
  }

  return {
    /**
     * Adds a receipt version, or returns the existing latest one if nothing that matters changed.
     * An optional proof package is stored beside the version. It is written first, so a crash leaves at worst an
     * orphan proof, never a version without one.
     */
    async append(core, nowIso, proof = null, source = null) {
      const s = validateSubject(core?.subject);
      if (!s.ok) return s;
      let stored;
      let provenance = null;
      try {
        const cur = await resolveLatest(s.subject);
        if (!cur.ok) return cur;
        const broken = legacyNoPromiseCheck ? null : promiseBreak(cur.latest, core);
        if (broken) return fail('PROMISE_CHANGED', broken);
        const { receipt, created } = nextReceiptVersion(cur.latest ? [cur.latest] : [], core, nowIso);
        // Nothing new: report the proof that is actually stored, which may come from a save that landed first. Also
        // re-write the stored version's issue links (idempotent), so saving again repairs links an earlier save could
        // not write, even when its repair marker failed too.
        if (!created) {
          const relink = await writeMissingLinks(s.subject, cur.latest.version, cur.latestProof, nowIso);
          const same = { ok: true, receipt: cur.latest, created: false, proofDigest: cur.latestProof?.digests?.proof ?? null };
          // The numbers are identical, so no new version is made. If the data source differs from the one sealed in the stored
          // version, say so: the saved version keeps its original source and the new one is not recorded.
          const sealedSource = cur.latest.dataSource ?? null;
          const note = [];
          if (sourceChanged(sealedSource, source)) {
            note.push(`The data now comes from ${describeSource(source)}, but the saved version records ${describeSource(sealedSource)}. The numbers are identical, so no new version was made and the sealed source of version ${cur.latest.version} is unchanged. This change of origin is kept in the evidence acquisition log.`);
            // The same numbers reached from a different origin are evidence too. Keep it in a separate log beside the
            // versions (not sealed, capped), so the history shows the origin changed without forcing a new receipt.
            // Each acquisition is its own record under the next free number (create-only), so two at once never overwrite each other.
            try {
              const entry = { at: nowIso, version: cur.latest.version, source: source && typeof source === 'object' ? { ...plain(source), description: describeSource(source) } : { description: describeSource(source) }, sealedSource: describeSource(sealedSource), numbersIdentical: true };
              let n = 1;
              if (typeof kv.listByPrefix === 'function') {
                let cursor;
                n = 0;
                do { const page = await kv.listByPrefix(acqPrefix(s.subject), cursor); n += page.results.length; cursor = page.nextCursor; } while (cursor && n < ACQ_MAX);
                n += 1;
              }
              let written = false;
              for (let i = 0; i < 8 && n <= ACQ_MAX; i += 1, n += 1) {
                if (await kv.setIfAbsent(acqKey(s.subject, n), entry)) { written = true; break; }
              }
              // Say what actually happened: a full log keeps nothing, and the warning must not claim otherwise.
              if (!written) note[note.length - 1] = note[note.length - 1].replace(' This change of origin is kept in the evidence acquisition log.', n > ACQ_MAX ? ` The evidence acquisition log is full (${ACQ_MAX} entries), so this change of origin was not recorded.` : ' The evidence acquisition log could not record this change of origin.');
            } catch { note[note.length - 1] = note[note.length - 1].replace(' This change of origin is kept in the evidence acquisition log.', ' The evidence acquisition log could not be written.'); }
          }
          const warn = [...relink, ...note];
          return warn.length ? { ...same, warnings: warn } : same;
        }
        // The new proof must name the proof of the version it follows. If another save landed in between, the
        // predecessor is stale and the chain would break, so the caller recomputes and retries instead.
        if (proof) {
          const expected = cur.latestProof?.digests?.proof ?? null;
          if ((proof.inputs?.previousProofDigest ?? null) !== expected) {
            return fail('VERSION_CONFLICT', 'Another save landed first. Recompute against the latest version and try again.', { retryable: true });
          }
        }
        // A change of data source between versions is recorded in each version and reported, never silent.
        if (cur.latest && sourceChanged(cur.latest.dataSource ?? null, source)) {
          provenance = `The outcome data for this version comes from ${describeSource(source)}; version ${cur.latest.version} used ${describeSource(cur.latest.dataSource ?? null)}. Each version keeps its own source.`;
        }
        // Each distinct Jira source is re-checked as the reader whenever the history is opened. Refuse the one that would
        // take the history past what one request can check, so the history never becomes unreadable.
        if (source && typeof source === 'object' && cur.latest) {
          const ids = new Set([sourceIdentity(source)]);
          for (let n = 1; n <= cur.latest.version; n += 1) {
            const rec = await kv.get(versionKey(s.subject, n));
            const src = rec?.dataSource ?? (await kv.get(sourceKey(s.subject, n)));
            if (src && typeof src === 'object') ids.add(sourceIdentity(src));
          }
          if (ids.size > MAX_SOURCES) {
            return fail('TOO_MANY_SOURCES', `This contract already has ${MAX_SOURCES} versions counted from Jira, the most whose access can be re-checked when it is opened. Nothing was saved. Start a new contract id for later results.`);
          }
        }
        // Where the outcome numbers came from, when the app pulled them from Jira, is stored INSIDE the record, so the
        // seal covers it: changing the query or its details later makes the version fail verification.
        stored = sealReceipt(source && typeof source === 'object' ? { ...receipt, dataSource: plain(source) } : receipt);
        const record = proof ? { ...stored, proofPackage: plain(proof) } : stored;
        // Forge storage holds at most 240 KiB per value. Refuse clearly before the write, with room to spare.
        if (Buffer.byteLength(JSON.stringify(record), 'utf8') > MAX_RECORD_BYTES) {
          return fail('RECEIPT_TOO_LARGE', 'This receipt is too large to store. Use fewer outcome rows or a weekly or monthly data series. Nothing was saved.');
        }
        // One create-only write: the version and its proof appear together or not at all. A competing writer for the
        // same version number loses here.
        const won = await kv.setIfAbsent(versionKey(s.subject, stored.version), record);
        if (!won) return fail('VERSION_CONFLICT', `Version ${stored.version} was written by another request.`, { retryable: true });
      } catch (e) {
        return fail('STORAGE_UNAVAILABLE', 'Receipt storage could not be reached. Nothing was saved.', { detail: e instanceof Error ? e.message : String(e) });
      }
      // From here the version is saved. Links and the index are hints that reads can do without, so failures are
      // reported as warnings and never as "nothing was saved".
      // Mark the links as pending first, so a failure writing them is repaired by the issue panel instead of hiding
      // the receipt there. The marker is removed once every link is written.
      const hasLinks = linkedOf(proof ? [proof] : []).keys.length > 0;
      let marked = false;
      if (hasLinks) {
        try {
          await kv.set(pendingKey(s.subject, stored.version), { contractId: s.subject.id, version: stored.version, at: nowIso });
          marked = true;
        } catch {
          // Reported below only if the links themselves also fail.
        }
      }
      const warnings = await writeLinks(s.subject, stored.version, proof, nowIso);
      if (warnings.length === 0) {
        if (marked) await clearPending(s.subject, stored.version);
      } else if (marked) {
        warnings.push('The issue panel will add the missing links the next time it is opened.');
      } else {
        warnings.push('The missing links could not be queued for repair either. The receipt is saved and shows on the Saved receipts page; save it again to restore it in the issue panel.');
      }
      try {
        await kv.set(indexKey(s.subject), { latestVersion: stored.version, latestFingerprint: stored.fingerprint, updatedAt: nowIso });
      } catch {
        warnings.unshift('Saved, but the index update failed. It is repaired automatically on the next save.');
      }
      const proofDigest = proof?.digests?.proof ?? null;
      if (provenance) warnings.push(provenance);
      return warnings.length ? { ok: true, receipt: stored, created: true, proofDigest, warnings } : { ok: true, receipt: stored, created: true, proofDigest };
    },

    /** Records how a version's data was pulled from Jira. Create-only: a version's source is never rewritten. */
    async putDataSource(subjectInput, version, source, nowIso) {
      const s = validateSubject(subjectInput);
      if (!s.ok) return s;
      if (!Number.isInteger(version) || version < 1 || !source || typeof source !== 'object') return fail('SOURCE_INVALID', 'Not a data source.');
      try {
        await kv.setIfAbsent(sourceKey(s.subject, version), { ...plain(source), recordedAt: nowIso });
        return { ok: true };
      } catch (e) {
        return fail('STORAGE_UNAVAILABLE', 'The data source could not be recorded.', { detail: e instanceof Error ? e.message : String(e) });
      }
    },

    /**
     * The source of a version's data, or null. A source saved from v40 on lives inside the sealed record: if it was
     * changed, the version fails verification, and it is reported as sealed. A source saved before that is a loose note
     * beside the version: it is shown as a note, never as verified. Both are checked against the version's own data
     * fingerprint.
     */
    async getDataSource(subjectInput, version) {
      const s = validateSubject(subjectInput);
      if (!s.ok) return s;
      try {
        const record = await kv.get(versionKey(s.subject, version));
        const hash = record?.dataset?.hash ?? null;
        if (record?.dataSource && typeof record.dataSource === 'object') {
          const sealOk = typeof record.seal === 'string' && sealOf(record) === record.seal;
          return { ok: true, dataSource: { ...plain(record.dataSource), sealed: true, matchesReceipt: sealOk && typeof record.dataSource.datasetHash === 'string' && record.dataSource.datasetHash === hash } };
        }
        const rec = await kv.get(sourceKey(s.subject, version));
        if (rec === undefined) return { ok: true, dataSource: null };
        return { ok: true, dataSource: { ...rec, sealed: false, matchesReceipt: typeof rec.datasetHash === 'string' && rec.datasetHash === hash } };
      } catch (e) {
        return fail('STORAGE_UNAVAILABLE', 'Receipt storage could not be reached.', { detail: e instanceof Error ? e.message : String(e) });
      }
    },

    /** Digest of the latest stored proof, or null when there is none yet. Used to chain the next version's proof. */
    async latestProofDigest(subjectInput) {
      const s = validateSubject(subjectInput);
      if (!s.ok) return s;
      try {
        const cur = await resolveLatest(s.subject);
        if (!cur.ok) return cur;
        if (!cur.latest) return { ok: true, digest: null, version: 0 };
        return { ok: true, digest: cur.latestProof?.digests?.proof ?? null, version: cur.latest.version };
      } catch (e) {
        return fail('STORAGE_UNAVAILABLE', 'Receipt storage could not be reached.', { detail: e instanceof Error ? e.message : String(e) });
      }
    },

    /** One stored version with its proof package and a verification result for both. */
    async getVersion(subjectInput, n) {
      const s = validateSubject(subjectInput);
      if (!s.ok) return s;
      try {
        const record = await kv.get(versionKey(s.subject, n));
        if (record === undefined) return fail('NOT_FOUND', `Version ${n} does not exist.`);
        const proof = await proofFor(s.subject, n, record);
        const prevRecord = n > 1 ? await kv.get(versionKey(s.subject, n - 1)) : undefined;
        const prevProof = n > 1 ? await proofFor(s.subject, n - 1, prevRecord) : null;
        const receiptCheck = assessReceipt(record, proof);
        const receipt = receiptOf(record);
        return {
          ok: true,
          receipt,
          proof: proof ?? null,
          receiptCheck,
          proofCheck: checkStoredProof(receipt, proof, prevProof?.digests?.proof ?? null, { legacy: receiptCheck.legacy }),
        };
      } catch (e) {
        return fail('STORAGE_UNAVAILABLE', 'Receipt storage could not be reached.', { detail: e instanceof Error ? e.message : String(e) });
      }
    },

    /**
     * Writes issue links for every saved contract, from every version's proof, then records that it ran. Receipts
     * saved before links existed are covered this way, so the index can be trusted afterwards. Bounded: if the
     * listing was truncated it does not mark itself done.
     */
    async backfillLinks(nowIso = new Date().toISOString()) {
      const list = await this.listSubjects({ type: 'contract' });
      if (!list.ok) return list;
      let written = 0;
      for (const sub of list.subjects) {
        const subject = { type: 'contract', id: sub.id };
        for (let n = 1; n <= sub.latestVersion; n += 1) {
          const record = await kv.get(versionKey(subject, n));
          if (record === undefined) continue;
          const proof = await proofFor(subject, n, record);
          const w = await writeLinks(subject, n, proof, nowIso);
          written += linkedOf(proof ? [proof] : []).keys.length - w.length;
        }
      }
      if (!list.truncated) await kv.set(BACKFILL_FLAG, { at: nowIso, contracts: list.subjects.length });
      return { ok: true, contracts: list.subjects.length, written, complete: !list.truncated };
    },

    /**
     * Contract ids whose saved receipts link to a Jira issue, from the link index. The first call on a site backfills
     * links for receipts saved before links existed, so older receipts never disappear when newer ones are indexed.
     */
    async contractsForIssue(issueKey) {
      if (typeof issueKey !== 'string' || !ISSUE_KEY.test(issueKey)) return fail('INVALID_ISSUE_KEY', 'Not a Jira issue key.');
      if (typeof kv.listByPrefix !== 'function') return fail('STORAGE_UNAVAILABLE', 'This storage cannot list keys.');
      try {
        let partial = false;
        if ((await kv.get(BACKFILL_FLAG)) === undefined) {
          const b = await this.backfillLinks();
          if (!b.ok) return b;
          partial = !b.complete;
        }
        const repair = await repairPendingLinks(new Date().toISOString());
        if (repair.remaining > 0) partial = true;
        const ids = new Set();
        let cursor;
        do {
          const page = await kv.listByPrefix(`link:issue:${issueKey}:contract:`, cursor);
          for (const { value } of page.results) if (typeof value?.contractId === 'string' && ID.test(value.contractId)) ids.add(value.contractId);
          cursor = page.nextCursor;
        } while (cursor);
        return { ok: true, contractIds: [...ids].sort(), method: 'index', partial };
      } catch (e) {
        return fail('STORAGE_UNAVAILABLE', 'Receipt storage could not be reached.', { detail: e instanceof Error ? e.message : String(e) });
      }
    },

    /** All versions in order with a verification result for each. An empty history is a normal result, not an error. */
    /**
     * Every subject of a type that has at least one saved version, newest save first. Scans keys by prefix, so it is
     * bounded: it stops after maxKeys keys and says so (truncated) instead of silently returning a partial list.
     */
    async listSubjects({ type = 'contract', maxKeys = 2000 } = {}) {
      if (!TYPE.test(type)) return fail('SUBJECT_INVALID', 'Unknown subject type.');
      if (typeof kv.listByPrefix !== 'function') return fail('STORAGE_UNAVAILABLE', 'This storage cannot list keys.');
      const prefix = `receipt:${type}:`;
      try {
        const byId = new Map();
        let cursor;
        let scanned = 0;
        let truncated = false;
        do {
          const page = await kv.listByPrefix(prefix, cursor);
          for (const { key, value } of page.results) {
            scanned += 1;
            const m = /^(.+):v(\d+)$/.exec(key.slice(prefix.length));
            if (!m || !ID.test(m[1])) continue;
            const n = Number(m[2]);
            const cur = byId.get(m[1]);
            if (!cur || n > cur.latestVersion) byId.set(m[1], { id: m[1], latestVersion: n, updatedAt: value?.createdAt ?? null });
          }
          cursor = page.nextCursor;
          if (cursor && scanned >= maxKeys) {
            truncated = true;
            break;
          }
        } while (cursor);
        const subjects = [...byId.values()].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
        return { ok: true, subjects, truncated };
      } catch (e) {
        return fail('STORAGE_UNAVAILABLE', 'Receipt storage could not be reached.', { detail: e instanceof Error ? e.message : String(e) });
      }
    },

    async history(subjectInput) {
      const s = validateSubject(subjectInput);
      if (!s.ok) return s;
      try {
        const idx = await kv.get(indexKey(s.subject));
        let latest = idx === undefined ? 0 : idx.latestVersion;
        // A save whose index update failed leaves newer versions past the index. Find them instead of hiding them.
        while ((await kv.get(versionKey(s.subject, latest + 1))) !== undefined) latest += 1;
        const receipts = [];
        const proofsRaw = [];
        const integrity = [];
        const proofs = [];
        const sources = [];
        let previousDigest = null;
        let previousReceipt = null;
        for (let n = 1; n <= latest; n += 1) {
          const record = await kv.get(versionKey(s.subject, n));
          if (record === undefined) {
            integrity.push({ version: n, ok: false, problems: ['Version is missing.'] });
            proofs.push({ version: n, present: false, ok: false, digest: null, problems: ['Version is missing.'] });
            previousDigest = null;
            previousReceipt = null;
            continue;
          }
          const r = receiptOf(record);
          receipts.push(r);
          // A source sealed in the record, or (versions saved before sealing) the loose note beside it.
          if (record.dataSource && typeof record.dataSource === 'object') sources.push({ version: n, sealed: true, ...plain(record.dataSource) });
          else {
            const loose = await kv.get(sourceKey(s.subject, n));
            if (loose && typeof loose === 'object') sources.push({ version: n, sealed: false, ...plain(loose) });
          }
          const proof = await proofFor(s.subject, n, record);
          const v = assessReceipt(record, proof);
          const problems = [...v.problems];
          if (n > 1 && (r.supersedes ?? null) !== `${s.subject.type}:${s.subject.id}:v${n - 1}`) problems.push('Supersedes link is broken.');
          // Each version must keep every promise the version before it recorded. A version saved before this rule existed
          // that replaced or edited an earlier promise is reported here, so it is never shown as verified.
          const rewritten = previousReceipt ? promiseBreak(previousReceipt, r) : null;
          if (rewritten) {
            const detail = (rewritten.match(/\(([^)]*)\)/) ?? [])[1];
            problems.push(`PROMISE_REWRITTEN: version ${n} changes or drops a promise that version ${n - 1} recorded, without recording an amendment${detail ? ` (${detail})` : ''}.`);
          }
          previousReceipt = r;
          integrity.push({ version: n, ok: problems.length === 0, problems, legacy: v.legacy, notes: v.notes });
          proofsRaw.push(proof);
          const pc = checkStoredProof(r, proof, previousDigest, { legacy: v.legacy });
          proofs.push({ version: n, ...pc });
          previousDigest = proof?.digests?.proof ?? null;
        }
        let acquisitions = [];
        try {
          if (typeof kv.listByPrefix === 'function') {
            let cursor;
            do { const page = await kv.listByPrefix(acqPrefix(s.subject), cursor); for (const r of page.results) if (r.value && typeof r.value === 'object') acquisitions.push({ key: r.key, ...r.value }); cursor = page.nextCursor; } while (cursor && acquisitions.length < ACQ_MAX);
            acquisitions.sort((a, b) => (a.key < b.key ? -1 : 1));
            acquisitions = acquisitions.slice(-50).map(({ key: _k, ...rest }) => rest);
          }
        } catch { /* a hint only */ }
        // When each issue first appeared in a saved version. That date is recorded by this app; Jira does not record when
        // an issue was linked to a receipt, and its creation date is a different thing.
        const firstLinked = {};
        proofsRaw.forEach((p, i) => {
          const at = receipts[i]?.createdAt ?? null;
          for (const it of Array.isArray(p?.inputs?.issues) ? p.inputs.issues : []) {
            if (typeof it?.key === 'string' && !firstLinked[it.key]) firstLinked[it.key] = { version: receipts[i]?.version ?? i + 1, at };
          }
        });
        // The rule the latest version was calculated under, so the monitor can re-read its evidence the same way.
        const latestRule = proofsRaw.length ? proofsRaw[proofsRaw.length - 1]?.inputs?.deliveryRule ?? null : null;
        return { ok: true, receipts, integrity, proofs, sources, acquisitions, firstLinked, latestRule, linked: linkedOf(proofsRaw), latestLinked: linkedOf(proofsRaw.slice(-1)), allVerified: integrity.every((i) => i.ok), chainVerified: integrity.length > 0 && integrity.every((i) => i.ok) && proofs.every((p) => p.ok === true) };
      } catch (e) {
        return fail('STORAGE_UNAVAILABLE', 'Receipt storage could not be reached.', { detail: e instanceof Error ? e.message : String(e) });
      }
    },
  };
}
