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
import { promiseViews } from './versions.js';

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

  // The original promise is judged with the measurement calculated for the original contract version (its own baseline,
  // window and verdict), never by pairing the original target with the current version's numbers.
  const views = promiseViews(receipt);
  const oo = views.original.outcome ?? {};
  const base = num(oo.baseline?.value);
  const mean = num(oo.observation?.mean);
  const dir = oo.direction ?? o.direction;
  const currentTarget = views.current.target;
  const originalTarget = views.original.target;
  const originalStatus = oo.status;
  const currentMean = num(o.observation?.mean);
  const amended = views.amended;

  // Verified facts
  if (d.status === 'completed' && d.doneWithoutResolutionDate > 0) {
    add('delivery', FINDING_KIND.CAUTION, 'Completion date not established', `${d.done} of ${d.total} counted issues are done now, but ${d.doneWithoutResolutionDate} ${d.doneWithoutResolutionDate === 1 ? 'has' : 'have'} no resolution date in Jira, so completion by the assessment date cannot be established.`);
  } else if (d.status === 'completed') add('delivery', FINDING_KIND.FACT, 'Linked work is complete', `${d.done} of ${d.total} counted issues are done.`);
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
      // Each promise is calculated with its own direction: an amendment can turn an increase into a decrease.
      shortfallAgainstCurrent: currentMean === null ? null : Math.max(r2((((views.current.outcome?.direction ?? dir) === 'decrease') ? -1 : 1) * (currentTarget - currentMean)), 0),
      shareOfRequiredMovement: required > 0 ? r2((moved / required) * 100) : null,
    };
    const preliminary = oo.status === 'insufficient_evidence';
    add(
      'measure',
      preliminary ? FINDING_KIND.CAUTION : FINDING_KIND.FACT,
      preliminary
        ? 'Preliminary movement, not a verified result'
        : moved > 0 ? 'The measure moved in the intended direction' : 'The measure did not move in the intended direction',
      `It went from ${gap.baseline} to ${gap.observed} (a change of ${moved}). The original target was ${gap.originalTarget}, so the remaining gap to it is ${gap.shortfallAgainstOriginal}.`,
    );
    if (amended) {
      add('amendment', FINDING_KIND.FACT, 'The promise was changed after it was made', `The target moved from ${gap.originalTarget} to ${gap.currentTarget}. Against the original it is ${originalStatus === 'achieved' ? 'achieved' : originalStatus === 'not_achieved' ? 'not achieved' : 'not yet judgeable'}; against the current promise the result is ${o.status === 'achieved' ? 'achieved' : o.status === 'not_achieved' ? 'not achieved' : 'not yet judgeable'}.`);
    }
  } else {
    add('measure', FINDING_KIND.GAP, 'Not enough measurement data', 'There is not enough data to judge how far the measure moved.');
  }

  // Evidence gaps and cautions
  const obs = o.observation ?? {};
  if (num(obs.expected) !== null && num(obs.periodsCovered) !== null && obs.periodsCovered < obs.expected) {
    add('coverage', FINDING_KIND.GAP, 'Measurement periods are missing', `${obs.periodsCovered} of ${obs.expected} expected periods have data.`);
  }
  // A baseline written into the contract needs no data, but a reader should know when the data does not back it up.
  const minP = num(receipt.contract?.minPoints) ?? 3;
  const bp = num(o.baseline?.periodsCovered);
  if (o.baseline?.source === 'contract' && bp !== null && bp < minP) {
    add('baseline', FINDING_KIND.CAUTION, 'The baseline is stated, not measured', `The contract states the baseline. The data has values in ${bp} baseline period${bp === 1 ? '' : 's'}, fewer than ${minP}, so the starting level is not confirmed by the data.`);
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

  // Recovery arithmetic, only when it is well defined: one reading per period and an open window. It is worked against
  // the original promise when that was missed, otherwise against the current promise when that is the one still missed.
  let recovery = null;
  const rv = originalStatus === 'not_achieved' ? { v: views.original, word: 'original' } : amended && o.status === 'not_achieved' ? { v: views.current, word: 'current' } : null;
  if (gap && rv) {
    const ro = rv.v.outcome ?? {};
    const robs = ro.observation ?? {};
    const rmean = num(robs.mean);
    const rtarget = rv.v.target;
    const e = num(robs.expected);
    const p = num(robs.points);
    const windowEnd = receipt.contract?.observation?.end;
    const windowOpen = typeof windowEnd === 'string' && typeof ro.asOf === 'string' ? ro.asOf < windowEnd : true;
    if (windowOpen && rmean !== null && rtarget !== null && e !== null && p !== null && robs.periodsCovered === p && p < e && p > 0) {
      const required = (rtarget * e - rmean * p) / (e - p);
      recovery = {
        kind: 'remaining_periods',
        basis: rv.word,
        periodsRemaining: e - p,
        requiredAverageInRemainingPeriods: r2(required),
        explanation: `To reach ${r2(rtarget)} on average across all ${e} periods, the remaining ${e - p} would need to average ${r2(required)}.`,
      };
    } else if (rmean !== null && rtarget !== null) {
      const sign = (ro.direction ?? dir) === 'decrease' ? -1 : 1;
      recovery = {
        kind: 'next_window',
        basis: rv.word,
        requiredAverage: r2(rtarget),
        explanation: `The observation window is complete. A new window would need to average ${sign < 0 ? 'at most' : 'at least'} ${r2(rtarget)} to meet the ${rv.word} target, ${Math.max(r2(sign * (rtarget - rmean)), 0)} ${sign < 0 ? 'below' : 'above'} the last result.${(num(robs.periodsCovered) ?? 0) < (e ?? 0) ? ' Periods in the closed window that have no data can be filled only from existing historical records, not by waiting.' : ''}`,
      };
    }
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
