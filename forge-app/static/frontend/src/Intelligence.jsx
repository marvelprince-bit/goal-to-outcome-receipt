import React, { useEffect, useMemo, useState } from 'react';
import { call } from './api.js';

/**
 * Outcome Intelligence views. Everything drawn here comes from the receipt the engine produced (and, for the map, from the
 * investigation and decisions the app has recorded). Nothing is invented: a stage that has not happened is drawn dim and
 * says so. Animation is used only to show a change the data really contains, and is skipped for people who ask for less motion.
 */

const reducedMotion = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const tv = (t) => (typeof t === 'number' ? t : t?.value);
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const r2 = (x) => Math.round(x * 100) / 100;
const day = (iso) => (typeof iso === 'string' ? iso.slice(0, 10) : '');
const WORDS = {
  completed: 'Completed', partial: 'Partly done', not_completed: 'Not completed', no_linked_work: 'No linked work',
  achieved: 'Achieved', not_achieved: 'Not achieved', insufficient_evidence: 'Insufficient evidence',
};
const word = (v) => WORDS[v] ?? String(v ?? '').replace(/_/g, ' ');
const tone = (v) => (v === 'achieved' || v === 'completed' ? 'good' : v === 'not_achieved' || v === 'not_completed' ? 'bad' : 'mid');

/** Counts from one number to another once, so a figure arrives instead of just appearing. */
function useCount(to, { from = 0, decimals = 0, ms = 1100 } = {}) {
  const [v, setV] = useState(() => (reducedMotion() ? to : from));
  useEffect(() => {
    if (!isNum(to)) return undefined;
    if (reducedMotion()) { setV(to); return undefined; }
    let raf;
    let t0;
    const step = (t) => {
      if (t0 === undefined) t0 = t;
      const p = Math.min(1, (t - t0) / ms);
      setV(from + (to - from) * (1 - Math.pow(1 - p, 3)));
      if (p < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [to, from, ms]);
  return isNum(to) ? v.toFixed(decimals) : '';
}

function Kpi({ title, value, decimals = 0, from = 0, suffix = '', sub, chip, chipTone, delay = 0 }) {
  const shown = useCount(value, { from, decimals });
  return (
    <div className="kpi" style={{ animationDelay: `${delay}ms` }}>
      <small>{title}</small>
      <strong>{isNum(value) ? <>{shown}{suffix}</> : '\u2013'}</strong>
      {sub && <span className="kpi-sub">{sub}</span>}
      {chip && <em className={`chip ${chipTone ?? 'mid'}`}>{chip}</em>}
    </div>
  );
}

/** The series chart: the data draws itself in, both promises are lines, and the amended target slides in from the original. */
function OutcomeChart({ r, rows }) {
  const c = r.commitments;
  const o = r.outcome ?? {};
  const first = c?.versions?.[0];
  const last = c?.versions?.[c.versions.length - 1];
  const amended = Boolean(c && c.versions.length > 1);
  const all = useMemo(() => rows.map((x) => ({ t: Date.parse(x.date), v: Number(x.value), d: x.date })).filter((p) => Number.isFinite(p.t) && Number.isFinite(p.v)).sort((a, b) => a.t - b.t), [rows]);
  // Under the as-of rule (receipts that carry the aggregation line) readings dated after the assessment date are not
  // counted. They are drawn apart, hollow and outside the line, so the chart never shows them as observed results.
  const asOfMs = typeof o.aggregation === 'string' && o.asOf ? Date.parse(`${o.asOf}T00:00:00Z`) : NaN;
  const late = Number.isFinite(asOfMs) ? all.filter((p) => p.t > asOfMs) : [];
  const pts = late.length ? all.filter((p) => !(p.t > asOfMs)) : all;
  const [go, setGo] = useState(reducedMotion());
  useEffect(() => { if (go) return undefined; const id = setTimeout(() => setGo(true), 1500); return () => clearTimeout(id); }, [go]);
  if (pts.length < 2) return null;
  const origT = isNum(tv(first?.contract?.target)) ? tv(first.contract.target) : tv(o.target);
  const curT = isNum(tv(last?.contract?.target)) ? tv(last.contract.target) : tv(o.target);
  const base = o.baseline?.value;
  const vals = [...all.map((p) => p.v), origT, curT, base].filter(isNum);
  const lo = Math.min(...vals);
  const hi = Math.max(...vals);
  const pad = (hi - lo || 1) * 0.15;
  const W = 720; const H = 300; const L = 52; const R = 28; const T = 22; const B = 44;
  const t0 = all[0].t; const t1 = all[all.length - 1].t;
  const X = (t) => L + (t1 === t0 ? 0 : ((t - t0) / (t1 - t0)) * (W - L - R));
  const Y = (v) => T + (1 - (v - (lo - pad)) / (hi - lo + 2 * pad)) * (H - T - B);
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${X(p.t).toFixed(1)} ${Y(p.v).toFixed(1)}`).join(' ');
  const area = `${line} L${X(t1).toFixed(1)} ${H - B} L${X(t0).toFixed(1)} ${H - B} Z`;
  const ticks = Array.from({ length: 5 }, (_, i) => lo - pad + ((hi - lo + 2 * pad) * i) / 4);
  const win = (w, cls, text) => {
    const a = Date.parse(w?.start); const b = Date.parse(w?.end);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    const x1 = Math.max(L, X(Math.max(a, t0))); const x2 = Math.min(W - R, X(Math.min(b, t1)));
    if (x2 <= x1) return null;
    return (<g key={cls}><rect x={x1} y={T} width={x2 - x1} height={H - T - B} className={cls} /><text x={x1 + 6} y={T + 13} className="win-label">{text}</text></g>);
  };
  const origY = Y(origT); const curY = Y(curT);
  const approved = day(last?.approvedAt);
  const dy = origY - curY;
  const label = (v) => (Number.isInteger(v) ? v : r2(v));
  return (
    <figure className="ichart">
      <figcaption>
        <strong>Outcome performance</strong>
        <span className="legend-inline"><i className="lg series" />Observed <i className="lg base" />Baseline <i className="lg orig" />{amended ? 'Original target' : 'Target'}{amended && <><i className="lg cur" />Amended target</>}</span>
      </figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label={`Observed values by date with baseline ${isNum(base) ? r2(base) : 'not set'}, original target ${label(origT)}${amended ? ` and amended target ${label(curT)}` : ''}.`}>
        <defs>
          <linearGradient id="iarea" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#4c8dff" stopOpacity="0.28" /><stop offset="1" stopColor="#4c8dff" stopOpacity="0" /></linearGradient>
        </defs>
        {ticks.map((v) => (<g key={v}><line x1={L} x2={W - R} y1={Y(v)} y2={Y(v)} className="grid" /><text x={L - 8} y={Y(v) + 4} textAnchor="end" className="axis">{r2(v)}</text></g>))}
        {win(first?.contract?.baseline, 'win base', 'Baseline window')}
        {win(first?.contract?.observation, 'win obs', 'Observation window')}
        <path d={area} fill="url(#iarea)" className="fade-in" />
        {isNum(base) && <line x1={L} x2={W - R} y1={Y(base)} y2={Y(base)} className="ref base" />}
        <line x1={L} x2={W - R} y1={origY} y2={origY} className="ref orig" />
        <text x={W - R - 4} y={origY - 6} textAnchor="end" className="ref-label orig">{amended ? 'Original target' : 'Target'} {label(origT)}</text>
        {amended && (
          <g style={{ transform: `translateY(${go ? 0 : dy}px)`, transition: reducedMotion() ? 'none' : 'transform 1.4s cubic-bezier(.2,.8,.2,1)' }}>
            <line x1={L} x2={W - R} y1={curY} y2={curY} className="ref cur" />
            <text x={W - R - 4} y={curY + (curY > origY ? 16 : -6)} textAnchor="end" className="ref-label cur">Amended target {label(curT)}{approved ? `, approved ${approved}` : ''}</text>
          </g>
        )}
        <path d={line} className="series-line" pathLength="1" fill="none" />
        {pts.map((p, i) => (
          <circle key={p.d} cx={X(p.t)} cy={Y(p.v)} r="4.5" className="series-dot" style={{ animationDelay: `${300 + (i * 900) / pts.length}ms` }}><title>{`${p.d}: ${label(p.v)}`}</title></circle>
        ))}
        {late.map((p) => (
          <circle key={`late${p.d}`} cx={X(p.t)} cy={Y(p.v)} r="4.5" className="series-dot late"><title>{`${p.d}: ${label(p.v)}, dated after the assessment date ${o.asOf}, not counted`}</title></circle>
        ))}
        {all.map((p, i) => (i % Math.ceil(all.length / 8) === 0 ? <text key={`x${p.d}`} x={X(p.t)} y={H - 16} textAnchor="middle" className="axis">{p.d.slice(0, 7)}</text> : null))}
      </svg>
      {late.length > 0 && <figcaption className="ichart-note">{late.length} reading{late.length === 1 ? ' is' : 's are'} dated after the assessment date {o.asOf}. {late.length === 1 ? 'It is' : 'They are'} drawn hollow and {late.length === 1 ? 'is' : 'are'} not counted in any figure.</figcaption>}
      {amended && <figcaption className="ichart-note">The amended target is drawn on the same data for comparison. It was approved on {approved || 'a later date'}, after the original promise was recorded; the original line stays.</figcaption>}
    </figure>
  );
}

/** The headline band: what happened, in four figures, with the receipt's own two verdicts. */
export function OutcomeHero({ r, series, trust }) {
  const d = r.delivery ?? {};
  const o = r.outcome ?? {};
  const c = r.commitments;
  const total = Number(d.total); const done = Number(d.done);
  const pct = total > 0 ? (done / total) * 100 : null;
  const base = o.baseline?.value; const mean = o.observation?.mean;
  const amended = Boolean(c?.amendments?.length > 0);
  const origTarget = isNum(tv(c?.versions?.[0]?.contract?.target)) ? tv(c.versions[0].contract.target) : tv(o.target);
  const curTarget = tv(o.target);
  const origStatus = c?.drift?.originalStatus ?? r.verdict.outcome;
  const curStatus = c?.drift?.currentStatus ?? r.verdict.outcome;
  const delta = isNum(base) && isNum(mean) ? mean - base : null;
  const dec = (x) => (isNum(x) && !Number.isInteger(x) ? 2 : 0);
  const shortfall = isNum(mean) && isNum(origTarget) && origStatus === 'not_achieved' ? Math.abs(origTarget - mean) : null;
  return (
    <section className="hero" aria-label="Outcome intelligence summary">
      <div className="hero-top">
        <div>
          <small className="eyebrow">Outcome intelligence</small>
          <span className="hero-id">{r.subject.id}{r.version ? `, version ${r.version}` : ''}</span>
        </div>
        <span className={`trust ${trust.kind}`}><i />{trust.text}</span>
      </div>
      <div className="kpis">
        <Kpi title="Delivery completion" value={pct} decimals={0} suffix="%" sub={isNum(total) ? `${done} of ${total} Jira issues completed` : null} chip={word(r.verdict.delivery)} chipTone={tone(r.verdict.delivery)} />
        <Kpi title="Observed average" value={mean} from={isNum(base) ? base : 0} decimals={dec(mean)} sub={isNum(delta) ? `${delta >= 0 ? '+' : ''}${r2(delta)} from baseline ${r2(base)}` : null} delay={80} />
        <Kpi title={amended ? 'Original target' : 'Target'} value={origTarget} decimals={dec(origTarget)} chip={word(origStatus)} chipTone={tone(origStatus)} sub={amended ? 'The promise as first recorded' : null} delay={160} />
        {amended && <Kpi title="Amended target" value={curTarget} from={isNum(origTarget) ? origTarget : 0} decimals={dec(curTarget)} chip={word(curStatus)} chipTone={tone(curStatus)} sub="Approved after the original was recorded" delay={240} />}
      </div>
      {(() => {
        const bp = o.baseline?.points; const op = o.observation?.points;
        const stated = o.baseline?.source === 'contract' || o.baseline?.source === 'stated';
        const thin = (isNum(bp) && bp <= 3) || (isNum(op) && op <= 3) || stated;
        if (!thin) return null;
        const parts = [isNum(bp) ? `the baseline rests on ${bp} point${bp === 1 ? '' : 's'}` : null, isNum(op) ? `the result on ${op}` : null, stated ? 'the baseline was stated in the contract, not measured' : null].filter(Boolean);
        return <p className="hero-caution"><strong>Thin evidence.</strong> {parts.join('; ')}. Treat the verdicts as provisional until more periods are recorded.</p>;
      })()}
      {(() => {
        // How much of each window has data, by distinct reporting period. The verdict depends on it, so it is shown up front.
        const bc = o.baseline?.periodsCovered; const be = o.baseline?.expected;
        const oc = o.observation?.periodsCovered; const oe = o.observation?.expected;
        if (!isNum(oc) && !isNum(bc)) return null;
        const unit = { daily: 'days', weekly: 'weeks', monthly: 'months' }[o.cadence] ?? 'periods';
        return (
          <p className="hero-coverage">
            <strong>Evidence coverage.</strong>{' '}
            {o.baseline?.source === 'series' && isNum(bc) ? `Baseline: ${bc}${isNum(be) ? ` of ${be}` : ''} ${unit} with data. ` : o.baseline?.source ? 'Baseline: stated in the contract. ' : ''}
            {isNum(oc) ? `Observation: ${oc}${isNum(oe) ? ` of ${oe}` : ''} ${unit} with data.` : ''}
            {o.aggregation ? ` ${o.aggregation}` : ''}
          </p>
        );
      })()}
      {shortfall !== null && <p className="hero-gap"><strong>{r2(shortfall)}</strong> short of the original target. The result for the amended target is shown separately; it does not replace the original.</p>}
      {Array.isArray(series) && series.length > 1 && <OutcomeChart r={r} rows={series} />}
    </section>
  );
}

const STAGE = {
  goal: 'Atlassian goal', commit: 'Outcome commitment', jira: 'Jira execution', verify: 'Outcome verification',
  amend: 'Target amendment', ai: 'AI investigation', decide: 'Human approval', action: 'New Jira action',
};

/** Clickable map of how the goal, the promise, the work, the result, the investigation and the decisions connect. */
export function EvidenceMap({ r, contractId, verified, witness = null }) {
  const [rec, setRec] = useState(null);
  const [goals, setGoals] = useState(null);
  const [open, setOpen] = useState('verify');
  const d = r.delivery ?? {};
  const o = r.outcome ?? {};
  const c = r.commitments;
  const keys = d.evidence?.issueKeys ?? [];
  useEffect(() => {
    let live = true;
    if (contractId) {
      call('listInvestigations', { subjectId: contractId }).then((x) => {
        if (live && x?.ok) setRec(x.records.find((q) => q.current) ?? null);
      }).catch(() => {});
    }
    return () => { live = false; };
  }, [contractId, r.version]);
  useEffect(() => {
    let live = true;
    if (keys[0]) {
      call('getIssueGoals', { issueKey: keys[0] }).then((x) => live && setGoals(x?.ok ? x : { ok: false })).catch(() => live && setGoals({ ok: false }));
    }
    return () => { live = false; };
  }, [keys[0]]);

  const inv = rec?.investigation;
  const hyp = inv?.ai?.hypotheses ?? [];
  const decs = rec?.decisions ?? {};
  const decList = Object.entries(decs).map(([id, v]) => ({ id, status: v?.current?.status, task: v?.task, text: inv?.actions?.find((a) => a.id === id)?.text }));
  const approved = decList.filter((x) => x.status === 'approved');
  const tasks = decList.filter((x) => x.task?.state === 'created');
  const amended = Boolean(c && c.versions?.length > 1);
  const v1 = c?.versions?.[0];
  // Sealed means this app recorded the promise before the result existed. An approval date alone proves nothing of the kind.
  const w1 = witness?.versions?.find((x) => x.version === 1) ?? witness?.versions?.[0] ?? null;
  const sealNote = w1 ? (w1.sealed ? `sealed ${day(w1.sealedAt)}${w1.beforeWindowOpened ? ', before the window opened' : ''}` : 'not sealed with this app') : 'not sealed yet';

  const nodes = [
    { id: 'goal', done: goals?.ok && goals.goals?.length > 0, title: goals?.ok && goals.goals?.length ? goals.goals[0].name : goals?.ok ? (goals.parentUnchecked ? 'Parent epic not checked' : 'No goal linked') : 'Goal not read', meta: goals?.ok ? (goals.cached ? `last confirmed ${day(goals.confirmedAt)}, live check unavailable` : 'via Teamwork Graph') : 'Teamwork Graph unavailable' },
    { id: 'commit', done: true, title: `Target ${v1 ? tv(v1.contract.target) : tv(o.target)}`, meta: v1 ? `v1 approved ${day(v1.approvedAt)}, ${sealNote}` : 'recorded' },
    { id: 'jira', done: keys.length > 0, title: `${keys.length} linked issue${keys.length === 1 ? '' : 's'}`, meta: `${d.done ?? 0} done` },
    { id: 'verify', done: true, title: c?.drift?.differs ? `${word(c.drift.originalStatus)} against the original` : word(c?.drift?.originalStatus ?? r.verdict.outcome), meta: `${c?.drift?.differs ? `${word(c.drift.currentStatus)} against the amended. ` : ''}${verified === true ? 'Receipt verified' : verified === false ? 'Check failed' : 'Preview'}` },
    ...(amended ? [{ id: 'amend', done: true, title: `${tv(v1.contract.target)} \u2192 ${tv(o.target)}`, meta: `v${c.versions.length}, ${day(c.versions[c.versions.length - 1].approvedAt)}` }] : []),
    { id: 'ai', done: Boolean(inv), title: inv ? `${inv.findings?.length ?? 0} findings${hyp.length ? `, ${hyp.length} hypotheses` : ''}` : 'Not run yet', meta: inv ? 'human review required' : 'optional' },
    { id: 'decide', done: decList.some((x) => x.status), title: decList.length ? `${approved.length} approved of ${decList.length}` : 'No decisions yet', meta: decList.length ? 'kept with who and when' : 'a person decides' },
    { id: 'action', done: tasks.length > 0, title: tasks.length ? tasks.map((t) => t.task.issueKey).join(', ') : 'No task created', meta: tasks.length ? 'created in Jira' : 'only after approval' },
  ];

  const detail = (() => {
    switch (open) {
      case 'goal':
        return goals?.ok && goals.goals?.length
          ? <><p>{keys[0]} contributes to {goals.goals.map((g) => g.name).join(', ')}.</p><p className="note">Read live from Teamwork Graph when this page opened. It is shown beside the receipt and is not part of what the receipt seals.</p></>
          : !keys[0] ? <p>No Jira issue is linked yet. Nothing is assumed.</p>
          : goals?.ok === false ? <p>Teamwork Graph could not be read, so whether {keys[0]} has a goal is not known. This is not the same as having no goal. Nothing is assumed.</p>
          : goals?.parentUnchecked ? <p>{keys[0]} has no goal of its own, and its parent {goals.parentKey} could not be read, so a goal through the parent was not checked. Nothing is assumed.</p>
          : <p>{keys[0]} is not linked to an Atlassian goal that you can see. Nothing is assumed.</p>;
      case 'commit':
        return <><p>The promise as first recorded: {v1 ? `target ${tv(v1.contract.target)}, observation ${v1.contract.observation?.start} to ${v1.contract.observation?.end}, baseline ${v1.contract.baseline?.start} to ${v1.contract.baseline?.end}` : `target ${tv(o.target)}`}.</p>{v1?.approvedAt && <p className="note">Approved {day(v1.approvedAt)}; {sealNote}. {w1?.sealed ? '' : 'The approval date is taken from the input and is not proof of when the promise was made. '}Later versions can amend it, but never rewrite it.</p>}</>;
      case 'jira':
        return <><p>{d.done} of {d.total} linked work items are done{d.addedAfterContract ? `; ${d.addedAfterContract} created in Jira after the promise date` : ''}${d.doneAfterAsOf ? `; ${d.doneAfterAsOf} finished after ${o.asOf ?? 'the assessment date'} and counted as open` : ''}.</p><p className="keys">{keys.map((k) => <code key={k}>{k}</code>)}</p><p className="mono">Evidence digest {d.evidence?.digest?.slice(0, 24)}...</p></>;
      case 'verify':
        return <><p>{r.headline}</p>{(d.steps ?? []).concat(o.steps ?? []).map((s) => <p key={s.label} className="step"><b>{s.label}</b> {s.formula} <strong>{s.result}</strong></p>)}<p className="mono">Fingerprint {String(r.fingerprint).slice(0, 24)}...</p></>;
      case 'amend':
        return <><p>{c?.drift?.differs ? `The same evidence gives ${word(c.drift.originalStatus).toLowerCase()} against the original promise and ${word(c.drift.currentStatus).toLowerCase()} against the amended one.` : 'The result is the same against both promises.'}</p>{c?.amendments?.map((a) => <p key={a.version ?? a.approvedAt} className="note">Approved {day(a.approvedAt)}{a.reason ? `: ${a.reason}` : '.'}</p>)}</>;
      case 'ai':
        return inv
          ? <><p>{inv.findings?.length ?? 0} findings established from the receipt. {hyp.length ? 'Hypotheses below are untested and checked against the evidence, never presented as causes.' : 'No AI hypotheses recorded for this version.'}</p>{hyp.map((h, i) => <p key={h.id} className="hyp" style={{ animationDelay: `${i * 160}ms` }}><b>{h.statement}</b><br /><span className="note">Test: {h.testToRun}</span></p>)}</>
          : <p>No investigation has been recorded for this version. Open it on the Investigate panel below, or the hourly monitor records one.</p>;
      case 'decide':
        return decList.length
          ? <ul>{decList.map((x) => <li key={x.id}>{x.text ?? x.id}: <strong>{x.status ? word(x.status) : 'Pending'}</strong></li>)}</ul>
          : <p>Nothing is approved on its own. Actions appear after an investigation, and each waits for a person.</p>;
      default:
        return tasks.length
          ? <p>{tasks.map((t) => t.task.issueKey).join(', ')} created in Jira after approval, labelled outcome-receipt.</p>
          : <p>No Jira task has been created. Approving an action never creates work by itself; a person confirms the task as a second step.</p>;
    }
  })();

  return (
    <section className="emap" aria-label="Evidence map">
      <div className="emap-head"><h4>Evidence map</h4><span className="note">Select a stage to see the evidence behind it.</span></div>
      <ol className="emap-flow">
        {nodes.map((n, i) => (
          <li key={n.id} className={`${n.done ? 'on' : 'off'} ${open === n.id ? 'sel' : ''}`} style={{ animationDelay: `${i * 110}ms` }}>
            <button type="button" aria-pressed={open === n.id} onClick={() => setOpen(n.id)}>
              <small>{STAGE[n.id]}</small>
              <strong>{n.title}</strong>
              <span>{n.meta}</span>
              {n.id === 'verify' && verified === true && <b className="pulse" aria-hidden="true" />}
            </button>
          </li>
        ))}
      </ol>
      <div className="emap-detail" key={open} role="region" aria-live="polite"><h5>{STAGE[open]}</h5>{detail}</div>
    </section>
  );
}
