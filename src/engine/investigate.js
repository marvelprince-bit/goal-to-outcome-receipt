/**
 * Gap investigation.
 *
 * Reads one verified receipt and reports, without a language model: what the evidence establishes, what evidence is
 * missing or weak, what recovery would require in plain arithmetic, and which review actions follow from those gaps.
 * It never proposes a cause. Every finding is either a verified fact, an evidence gap, or a caution, and every
 * proposed action names the findings it rests on. Nothing here changes a target or a stored receipt.
 */
import { createHash } from 'node:crypto';
import { canonicalJson } from './receipt.js';

export const INVESTIGATION_SCHEMA = 'outcome-investigation/1';
export const FINDING_KIND = Object.freeze({ FACT: 'verified_fact', GAP: 'evidence_gap', CAUTION: 'caution' });
export const ACTION_STATUS = 'pending_approval';
export const STATUS_LINE = 'Pending approval. No target or historical receipt has been modified.';

const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const r2 = (x) => Math.round(x * 100) / 100;
const targetValue = (t) => num(t) ?? num(t?.value);
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export function investigateReceipt({ receipt, receiptVerified }) {
  if (receiptVerified !== true) {
    return { ok: false, code: 'RECEIPT_NOT_VERIFIED', message: 'The receipt failed verification, so it cannot be investigated.' };
  }
  const o = receipt.outcome ?? {};
  const d = receipt.delivery ?? {};
  const c = receipt.commitments ?? null;
  const findings = [];
  const add = (id, kind, title, detail) => findings.push({ id, kind, title, detail });

  const base = num(o.baseline?.value);
  const mean = num(o.observation?.mean);
  const dir = o.direction;
  const currentTarget = targetValue(o.target);
  const originalTarget = targetValue(c?.versions?.[0]?.contract?.target) ?? currentTarget;
  const amended = Boolean(c && c.amendments?.length > 0);

  // Verified facts
  if (d.status === 'completed') add('delivery', FINDING_KIND.FACT, 'Linked work is complete', `${d.done} of ${d.total} counted issues are done.`);
  else if (d.status === 'partial' || d.status === 'not_completed') add('delivery', FINDING_KIND.FACT, 'Linked work is not complete', `${d.done} of ${d.total} counted issues are done, ${d.open ?? d.total - d.done} still open.`);
  else add('delivery', FINDING_KIND.GAP, 'No linked work', 'No Jira work is linked, so delivery cannot be judged.');

  let gap = null;
  if (base !== null && mean !== null && currentTarget !== null && (dir === 'increase' || dir === 'decrease')) {
    const sign = dir === 'increase' ? 1 : -1;
    const moved = r2(sign * (mean - base));
    const required = r2(sign * (originalTarget - base));
    const shortfall = r2(sign * (originalTarget - mean));
    gap = {
      direction: dir,
      baseline: r2(base),
      observed: r2(mean),
      originalTarget: r2(originalTarget),
      currentTarget: r2(currentTarget),
      moved,
      required,
      shortfallAgainstOriginal: Math.max(shortfall, 0),
      shortfallAgainstCurrent: Math.max(r2(sign * (currentTarget - mean)), 0),
      shareOfRequiredMovement: required > 0 ? r2((moved / required) * 100) : null,
    };
    add(
      'measure',
      FINDING_KIND.FACT,
      moved > 0 ? 'The measure moved in the intended direction' : 'The measure did not move in the intended direction',
      `It went from ${gap.baseline} to ${gap.observed} (a change of ${moved}). The original target was ${gap.originalTarget}, so the remaining gap to it is ${gap.shortfallAgainstOriginal}.`,
    );
    if (amended) {
      add('amendment', FINDING_KIND.FACT, 'The promise was changed after it was made', `The target moved from ${gap.originalTarget} to ${gap.currentTarget}. Against the original it is ${o.status === 'achieved' && gap.shortfallAgainstOriginal === 0 ? 'achieved' : 'not achieved'}; against the current promise the result is ${o.status === 'achieved' ? 'achieved' : 'not achieved'}.`);
    }
  } else {
    add('measure', FINDING_KIND.GAP, 'Not enough measurement data', 'There is not enough data to judge how far the measure moved.');
  }

  // Evidence gaps and cautions
  const obs = o.observation ?? {};
  if (num(obs.expected) !== null && num(obs.periodsCovered) !== null && obs.periodsCovered < obs.expected) {
    add('coverage', FINDING_KIND.GAP, 'Measurement periods are missing', `${obs.periodsCovered} of ${obs.expected} expected periods have data.`);
  }
  if (o.preexistingTrend?.flagged === true) {
    add('trend', FINDING_KIND.CAUTION, 'A trend began before the work', 'The measure was already moving before the observation window, so movement during it may not be new.');
  }
  if (num(d.addedAfterContract) > 0) {
    add('scope', FINDING_KIND.CAUTION, 'Work was added after the promise', `${d.addedAfterContract} counted issues were created after the contract date.`);
  }
  if (num(d.overdueOpen) > 0) {
    add('overdue', FINDING_KIND.CAUTION, 'Open work is overdue', `${d.overdueOpen} open issues are past their due date.`);
  }
  if (num(d.excluded) > 0) {
    add('excluded', FINDING_KIND.CAUTION, 'Some work was left out of the count', `${d.excluded} issues closed as cancelled or duplicate are not counted.`);
  }
  if (c?.kind === 'retrospective') {
    add('retro', FINDING_KIND.CAUTION, 'The original promise was not made in advance', 'It was approved on or after the observation window opened, so this is a retrospective assessment.');
  }
  for (const a of c?.amendments ?? []) {
    if (a.afterDataRecorded === true) add(`late-${a.to}`, FINDING_KIND.CAUTION, `Version ${a.to} was approved after the data was recorded`, 'The target was changed after results existed.');
    else if (a.afterDataRecorded === null) add(`unknown-time-${a.to}`, FINDING_KIND.GAP, `Unknown whether version ${a.to} preceded the data`, 'The time the data was first recorded was not given.');
  }

  // Recovery arithmetic, only when it is well defined: one reading per period and an open window.
  let recovery = null;
  const e = num(obs.expected);
  const p = num(obs.points);
  if (gap && o.status === 'not_achieved' && e !== null && p !== null && obs.periodsCovered === p && p < e && p > 0) {
    const required = (originalTarget * e - mean * p) / (e - p);
    recovery = {
      kind: 'remaining_periods',
      periodsRemaining: e - p,
      requiredAverageInRemainingPeriods: r2(required),
      explanation: `To reach ${gap.originalTarget} on average across all ${e} periods, the remaining ${e - p} would need to average ${r2(required)}.`,
    };
  } else if (gap && o.status === 'not_achieved') {
    recovery = {
      kind: 'next_window',
      requiredAverage: gap.originalTarget,
      explanation: `The observation window is complete. A new window would need to average at least ${gap.originalTarget} to meet the original target, ${gap.shortfallAgainstOriginal} above the last result.`,
    };
  }

  // Review actions: each one rests on named findings. None is a cause.
  const actions = [];
  const act = (id, text, basedOn) => actions.push({ id, text, basedOn, status: ACTION_STATUS });
  const has = (id) => findings.some((f) => f.id === id);
  if (has('coverage')) act('collect-data', 'Collect the missing measurement periods, then rebuild the receipt as a new version.', ['coverage']);
  if (has('trend')) act('check-trend', 'Review whether the measure was already improving before the work, using earlier periods.', ['trend']);
  if (has('scope')) act('review-scope', 'Review the work added after the promise and decide whether the promise should be re-approved.', ['scope']);
  if (has('overdue')) act('close-overdue', 'Review the overdue open issues with their owners.', ['overdue']);
  if (findings.some((f) => f.id.startsWith('late-') || f.id.startsWith('unknown-time-') || f.id === 'retro')) {
    act('review-promise-history', 'Review when the promise was approved and changed, and record when the data was first stored.', findings.filter((f) => f.id.startsWith('late-') || f.id.startsWith('unknown-time-') || f.id === 'retro').map((f) => f.id));
  }
  if (o.status === 'not_achieved' && d.status === 'completed' && !has('coverage')) {
    act('form-hypotheses', 'The work was delivered and measurement is complete, so this receipt cannot explain the shortfall. Decide what to examine next and propose a test. No cause has been assumed.', ['delivery', 'measure']);
  }
  if (recovery) act('decide-next-step', 'Decide whether to continue, adjust or stop, using the recovery figure above. A target change must be recorded as an amendment, not made silently.', ['measure']);

  const body = {
    schema: INVESTIGATION_SCHEMA,
    receipt: { fingerprint: receipt.fingerprint ?? null, version: receipt.version ?? null },
    gap,
    findings,
    recovery,
    actions,
  };
  return {
    ok: true,
    ...body,
    hypotheses: [],
    hypothesesNote: 'This investigation does not guess causes. Anything proposed as an explanation must be labelled an untested hypothesis.',
    status: STATUS_LINE,
    digest: sha256(canonicalJson(body)),
  };
}
