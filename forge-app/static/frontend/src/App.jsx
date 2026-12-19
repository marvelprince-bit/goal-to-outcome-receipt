import React, { useEffect, useMemo, useRef, useState } from 'react';
import { call, openUrl, where } from './api.js';
import { helpFor } from './errors.js';
import { EvidenceMap, OutcomeHero } from './Intelligence.jsx';

const TABS = ['1. Outcome contract', '2. Jira evidence', '3. Outcome data', '4. Receipt preview', 'Saved receipts'];
const today = () => new Date().toISOString().slice(0, 10);

const INITIAL_FORM = {
  id: '',
  name: '',
  direction: 'increase',
  cadence: 'monthly',
  contractDate: '',
  baselineStart: '',
  baselineEnd: '',
  baselineValue: '',
  observationStart: '',
  observationEnd: '',
  target: '',
  minPoints: '3',
  maxMissingRatio: '0.25',
  asOf: today(),
  approvedAt: '',
  dataRecordedAt: '',
};

const num = (s) => (String(s).trim() === '' ? undefined : Number(s));

/** Timestamps are shown in UTC for everyone, so two readers never see different times for the same record. */
export function fmtWhen(iso) {
  if (typeof iso !== 'string' || iso === '') return 'unknown time';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const hasTime = iso.length > 10;
  const date = d.toLocaleDateString('en-US', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' });
  return hasTime ? `${date}, ${d.toLocaleTimeString('en-US', { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' })} UTC` : date;
}

const FIELD_LABEL = {
  'target.value': 'Target',
  direction: 'Direction',
  cadence: 'Reporting cadence',
  'baseline.start': 'Baseline start',
  'baseline.end': 'Baseline end',
  'baseline.value': 'Baseline value',
  'observation.start': 'Observation start',
  'observation.end': 'Observation end',
  minPoints: 'Minimum data points',
  maxMissingRatio: 'Max missing ratio',
};
const fieldLabel = (path) => FIELD_LABEL[path] ?? path;

/**
 * A worked example a reviewer can load in one click: a retention promise of 75 that was lowered to 72 after the
 * results were in. ALL NUMBERS ARE INVENTED. Jira keys are left to the reader, because they differ on every site.
 */
const EXAMPLE = {
  form: {
    ...{ id: 'EXAMPLE-1', name: 'Example: win-back program, 90-day retention to 75%' },
    direction: 'increase',
    cadence: 'monthly',
    contractDate: '2026-08-25',
    baselineStart: '2026-06-01',
    baselineEnd: '2026-08-31',
    baselineValue: '',
    observationStart: '2026-09-01',
    observationEnd: '2026-11-30',
    target: '75',
    minPoints: '3',
    maxMissingRatio: '0.25',
    approvedAt: '2026-08-25T09:00',
    dataRecordedAt: '2026-12-05T09:00',
  },
  amendments: [{ approvedAt: '2026-12-10T10:00', target: '72', observationStart: '', observationEnd: '' }],
  csv: ['date,value', '2026-06-01,70', '2026-07-01,70.5', '2026-08-01,71', '2026-09-01,72.5', '2026-10-01,73', '2026-11-01,74.5'].join('\n'),
};

function buildContract(f) {
  const baseline = { start: f.baselineStart, end: f.baselineEnd };
  const bv = num(f.baselineValue);
  if (bv !== undefined) baseline.value = bv;
  const contract = {
    direction: f.direction,
    cadence: f.cadence,
    baseline,
    observation: { start: f.observationStart, end: f.observationEnd },
    target: { value: num(f.target) },
  };
  const mp = num(f.minPoints);
  const mm = num(f.maxMissingRatio);
  if (mp !== undefined) contract.minPoints = mp;
  if (mm !== undefined) contract.maxMissingRatio = mm;
  return contract;
}

/** datetime-local gives "YYYY-MM-DDTHH:mm". The engine takes ISO timestamps; the time is treated as UTC. */
const toIso = (v) => (v ? `${v}:00Z` : '');

/** Version 1 is the original promise. Each amendment changes only the fields it fills in, on top of the previous version. */
function buildVersions(form, amendments) {
  const first = buildContract(form);
  const versions = [{ approvedAt: toIso(form.approvedAt), contract: first }];
  let prev = first;
  for (const a of amendments) {
    const target = num(a.target);
    const contract = {
      ...prev,
      target: { ...prev.target, ...(target !== undefined ? { value: target } : {}) },
      observation: {
        start: a.observationStart || prev.observation.start,
        end: a.observationEnd || prev.observation.end,
      },
    };
    versions.push({ approvedAt: toIso(a.approvedAt), contract });
    prev = contract;
  }
  return versions;
}

function receiptPayload(form, amendments, keysText, csvText, metricSource = null) {
  return {
    subject: { id: form.id, name: form.name },
    versions: buildVersions(form, amendments),
    contractDate: form.contractDate,
    keys: keysText.split(/[\s,]+/).filter(Boolean),
    ...(metricSource ? { metricSource } : { csvText }),
    asOf: form.asOf,
    dataRecordedAt: toIso(form.dataRecordedAt) || null,
  };
}

const KIND_LABEL = {
  prospective_unamended: 'Promise set before the window opened and never changed',
  prospective_later_amended: 'Promise set before the window opened, amended later',
  retrospective: 'Promise set after the measurement window had opened',
};
const yesNo = (v) => (v === null ? 'unknown (no recording time given)' : v ? 'yes' : 'no');

function ErrorBox({ error }) {
  if (!error) return null;
  const h = helpFor(error.code);
  const problems = error.problems ?? [];
  return (
    <div className="box error" role="alert">
      <strong>{h.title}</strong>
      <div className="code">{error.code}</div>
      <p>{error.message}</p>
      {problems.length > 0 && (
        <ul>
          {problems.map((p, i) => (
            <li key={i}>{typeof p === 'string' ? p : `${p.key ? p.key + ': ' : ''}${p.message}`}</li>
          ))}
        </ul>
      )}
      {h.next && <p className="next">{h.next}</p>}
      {error.detail && <p className="detail">{error.detail}</p>}
    </div>
  );
}

function Warnings({ warnings }) {
  if (!warnings?.length) return null;
  return (
    <div className="box warn">
      <strong>Warnings</strong>
      <ul>
        {warnings.map((w, i) => (
          <li key={i}>{typeof w === 'string' ? w : w?.message}</li>
        ))}
      </ul>
    </div>
  );
}

function Field({ label, children, hint }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}

function SealPanel({ form, amendments }) {
  const [res, setRes] = useState(null);
  const [busy, setBusy] = useState(false);
  async function seal() {
    setBusy(true);
    try {
      setRes(await call('sealPromise', { subject: { id: form.id, name: form.name }, versions: buildVersions(form, amendments).map(({ contract }) => ({ contract })) }));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="box info seal">
      <strong>Seal the promise before you look at results</strong>
      <p className="note">The app stores a fingerprint of this contract with its own clock. Later, the receipt can say the app saw this exact promise before the observation window opened and before any result was stored. That is a time the app witnessed, not one that was typed in. The contract itself is not stored. It does not prove who approved the promise.</p>
      <div className="row"><button onClick={seal} disabled={busy || !form.id.trim()}>Seal this promise now</button></div>
      {res && !res.ok && <ErrorBox error={res.error} />}
      {res?.ok && (
        <ul className="seal-list">
          {res.seals.map((x) => (
            <li key={x.version}>
              Version {x.version}: {x.alreadySealed ? 'already sealed on' : 'sealed on'} {fmtWhen(x.sealedAt)}. Fingerprint {x.hash.slice(0, 16)}...
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ContractTab({ form, set, amendments, setAmendments, onExample }) {
  const bind = (k) => ({ value: form[k], onChange: (e) => set({ ...form, [k]: e.target.value }) });
  return (
    <section>
      <h2>Outcome contract</h2>
      <p className="lead">Write down what must change, by how much, and how it will be judged, before looking at the result.</p>
      <div className="box info example">
        <strong>New here?</strong> Load a worked example: a retention promise of 75 that was lowered to 72 after the results were in. It fills this form, one amendment and the CSV. You then add your own Jira work on the next tab. The numbers are invented.
        <div className="row"><button onClick={onExample}>Load the example</button></div>
      </div>
      <div className="grid">
        <Field label="Contract id"><input {...bind('id')} placeholder="RET-1" /></Field>
        <Field label="Name"><input {...bind('name')} placeholder="Improve 90 day retention" /></Field>
        <Field label="Direction">
          <select {...bind('direction')}>
            <option value="increase">Should increase</option>
            <option value="decrease">Should decrease</option>
          </select>
        </Field>
        <Field label="Reporting cadence">
          <select {...bind('cadence')}>
            <option value="daily">Daily</option>
            <option value="weekly">Weekly</option>
            <option value="monthly">Monthly</option>
          </select>
        </Field>
        <Field label="Target value"><input {...bind('target')} inputMode="decimal" placeholder="80" /></Field>
        <Field label="Contract date" hint="Work created in Jira after this date is counted as scope added. Jira records when an issue was created, not when it was linked to this receipt."><input type="date" {...bind('contractDate')} /></Field>
        <Field label="Baseline start"><input type="date" {...bind('baselineStart')} /></Field>
        <Field label="Baseline end"><input type="date" {...bind('baselineEnd')} /></Field>
        <Field label="Baseline value (optional)" hint="Leave blank to use the mean of the CSV inside the baseline window."><input {...bind('baselineValue')} inputMode="decimal" /></Field>
        <Field label="Observation start"><input type="date" {...bind('observationStart')} /></Field>
        <Field label="Observation end"><input type="date" {...bind('observationEnd')} /></Field>
        <Field label="Minimum data points"><input {...bind('minPoints')} inputMode="numeric" /></Field>
        <Field label="Max missing ratio" hint="0.25 means up to 25% of expected points may be missing."><input {...bind('maxMissingRatio')} inputMode="decimal" /></Field>
        <Field label="As of"><input type="date" {...bind('asOf')} /></Field>
        <Field label="Promise approved at (UTC)" hint="When this version of the promise was approved. Taken as given, not proven."><input type="datetime-local" {...bind('approvedAt')} /></Field>
        <Field label="Outcome data recorded at (UTC, optional)" hint="When the measurement data existed. Needed to tell whether an amendment came after the results."><input type="datetime-local" {...bind('dataRecordedAt')} /></Field>
      </div>
      <h3>Amendments</h3>
      <p className="lead">If the promise was changed after it was made, add each change here. The same evidence is then judged against the original and the current promise, and any difference is shown.</p>
      {amendments.map((a, i) => {
        const upd = (k, v) => setAmendments(amendments.map((x, j) => (j === i ? { ...x, [k]: v } : x)));
        return (
          <div className="amend" key={i}>
            <strong>Amendment {i + 1} (becomes version {i + 2})</strong>
            <div className="grid">
              <Field label="Approved at (UTC)"><input type="datetime-local" value={a.approvedAt} onChange={(e) => upd('approvedAt', e.target.value)} /></Field>
              <Field label="New target value" hint="Leave blank to keep the previous target."><input value={a.target} inputMode="decimal" onChange={(e) => upd('target', e.target.value)} /></Field>
              <Field label="New observation start" hint="Blank keeps the previous date."><input type="date" value={a.observationStart} onChange={(e) => upd('observationStart', e.target.value)} /></Field>
              <Field label="New observation end" hint="Blank keeps the previous date."><input type="date" value={a.observationEnd} onChange={(e) => upd('observationEnd', e.target.value)} /></Field>
            </div>
            <button className="link" onClick={() => setAmendments(amendments.filter((_, j) => j !== i))}>Remove this amendment</button>
          </div>
        );
      })}
      <div className="row"><button onClick={() => setAmendments([...amendments, { approvedAt: '', target: '', observationStart: '', observationEnd: '' }])}>Add an amendment</button></div>
      <SealPanel form={form} amendments={amendments} />
      <p className="note">The contract form itself is not stored. Saved receipts keep the full contract, every amendment and the proof; see the Saved receipts tab.</p>
    </section>
  );
}

function IssueCard({ issue }) {
  return (
    <div className="issue">
      <div className="issue-head">
        <strong>{issue.key}</strong>
        <span className={`pill ${issue.statusCategory}`}>{issue.statusCategory}</span>
      </div>
      <div>{issue.summary ?? <em>No summary</em>}</div>
      <dl>
        <dt>Type</dt><dd>{issue.issueType ?? 'unknown'}</dd>
        <dt>Status</dt><dd>{issue.statusName ?? 'unknown'}</dd>
        <dt>Resolution</dt><dd>{issue.resolution ?? 'none'}</dd>
      </dl>
    </div>
  );
}

function JiraTab({ keysText, setKeysText, form, evidence, setEvidence }) {
  const [single, setSingle] = useState('');
  const [issueResult, setIssueResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const keys = useMemo(() => keysText.split(/[\s,]+/).filter(Boolean), [keysText]);

  async function fetchOne() {
    setBusy(true);
    setIssueResult(await call('getIssue', { key: single }));
    setBusy(false);
  }
  async function check() {
    setBusy(true);
    setEvidence(await call('getDeliveryEvidence', { keys, contractDate: form.contractDate, asOf: form.asOf }));
    setBusy(false);
  }
  const [epicKey, setEpicKey] = useState('');
  const [jql, setJql] = useState('');
  const [found, setFound] = useState(null);
  async function find(by) {
    setBusy(true);
    const r = await call('findIssues', by === 'epic' ? { epicKey } : { jql });
    setFound(r);
    if (r.ok && r.keys.length) setKeysText(r.keys.join(', '));
    setBusy(false);
  }

  return (
    <section>
      <h2>Jira delivery evidence</h2>
      <p className="lead">Reads real issues as you, so Jira permissions apply. A failed or empty read is never counted as zero work.</p>

      <h3>Look up one issue</h3>
      <div className="row">
        <input value={single} onChange={(e) => setSingle(e.target.value)} placeholder="ABC-123" aria-label="Issue key" />
        <button onClick={fetchOne} disabled={busy || !single.trim()}>Fetch issue</button>
      </div>
      {issueResult?.ok && <IssueCard issue={issueResult.issue} />}
      {issueResult?.ok && <Warnings warnings={issueResult.warnings} />}
      {issueResult && !issueResult.ok && <ErrorBox error={issueResult.error} />}

      <h3>Find the linked work</h3>
      <p className="note">Load an epic's child issues, or any JQL. This fills the list below; you can still edit it.</p>
      <div className="row">
        <input value={epicKey} onChange={(e) => setEpicKey(e.target.value)} placeholder="Epic key, e.g. RET-10" aria-label="Epic key" />
        <button onClick={() => find('epic')} disabled={busy || !epicKey.trim()}>Load child issues</button>
      </div>
      <div className="row">
        <input value={jql} onChange={(e) => setJql(e.target.value)} placeholder='JQL, e.g. project = RET AND labels = retention' aria-label="JQL query" className="wide" />
        <button onClick={() => find('jql')} disabled={busy || !jql.trim()}>Run JQL</button>
      </div>
      {found && !found.ok && <ErrorBox error={found.error} />}
      {found?.ok && <p className="note">Found {found.keys.length} issue{found.keys.length === 1 ? '' : 's'} for <code>{found.query}</code>.</p>}
      {found?.ok && found.epicKey && <GoalLine issueKey={found.epicKey} />}
      {found?.ok && <Warnings warnings={found.warnings} />}

      <h3>Linked work for this receipt</h3>
      <textarea rows={4} value={keysText} onChange={(e) => setKeysText(e.target.value)} placeholder="ABC-1, ABC-2, ABC-3" aria-label="Linked issue keys" />
      <div className="row">
        <button onClick={check} disabled={busy}>Check delivery ({keys.length} issues)</button>
      </div>
      {evidence && !evidence.ok && <ErrorBox error={evidence.error} />}
      {evidence?.issues && (
        <div className="issues">
          {evidence.issues.map((r, i) =>
            r.ok ? <IssueCard key={i} issue={r.issue} /> : <ErrorBox key={i} error={r.error} />,
          )}
        </div>
      )}
      {evidence?.ok && (
        <div className={`box ${evidence.delivery.status === 'completed' ? 'ok' : 'info'}`}>
          <strong>Delivery: {evidence.delivery.status.replace(/_/g, ' ')}</strong>
          <p>{evidence.delivery.steps[0].formula} ({evidence.delivery.steps[0].result})</p>
          <p>Created in Jira after the contract date: {evidence.delivery.addedAfterContract}. Open past due: {evidence.delivery.overdueOpen}.</p>
        </div>
      )}
      {evidence?.ok && <Warnings warnings={evidence.warnings} />}
    </section>
  );
}

function MetricSourcePanel({ metricSource, setMetricSource, form }) {
  const [q, setQ] = useState({ jql: '', dateField: 'created', bucket: 'week', from: '', to: '' });
  const [res, setRes] = useState(null);
  const [busy, setBusy] = useState(false);
  const up = (k) => (e) => setQ({ ...q, [k]: e.target.value });
  const source = { type: 'jira_count', ...q };
  async function pull() {
    setBusy(true);
    const r = await call('pullMetric', { metricSource: source, asOf: form.asOf || undefined });
    setRes(r.ok ? { ...r, pulledSource: source } : r);
    setBusy(false);
  }
  return (
    <div className="box info">
      <h3>Or let the app pull the numbers from Jira</h3>
      <p className="lead">Counts the issues a JQL query matches in each complete week or day. The app reads Jira itself, so nobody pastes a CSV, and a saved receipt recomputes the series from Jira on the server. It counts only issues you can see. It measures a count (for example bugs created or resolved per week), not a rate or a figure held outside Jira.</p>
      <label>JQL (no ORDER BY)<textarea rows={2} value={q.jql} onChange={up('jql')} placeholder="project = SUP AND issuetype = Bug" aria-label="Metric JQL" /></label>
      <div className="row">
        <label>Count issues by<select value={q.dateField} onChange={up('dateField')} aria-label="Date field"><option value="created">created date</option><option value="resolved">resolved date</option></select></label>
        <label>Per<select value={q.bucket} onChange={up('bucket')} aria-label="Bucket"><option value="week">week (Monday to Sunday)</option><option value="day">day</option></select></label>
        <label>From<input type="date" value={q.from} onChange={up('from')} aria-label="From date" /></label>
        <label>To<input type="date" value={q.to} onChange={up('to')} aria-label="To date" /></label>
      </div>
      <div className="row">
        <button onClick={pull} disabled={busy || !q.jql.trim() || !q.from || !q.to}>Pull series from Jira</button>
        {metricSource && <button onClick={() => { setMetricSource(null); setRes(null); }}>Use pasted CSV instead</button>}
      </div>
      {res && !res.ok && <ErrorBox error={res.error} />}
      {res?.ok && (
        <div className="box ok">
          <strong>{res.rowCount} periods, {res.rows[0].date} to {res.rows[res.rows.length - 1].date}. {res.dataSource.issuesMatched} issues matched.</strong>
          <p className="mono">{res.rows.map((r) => `${r.date}: ${r.value}`).join('  |  ')}</p>
          <p className="mono">SHA-256 {res.hash}</p>
          <p className="note">{res.dataSource.note}</p>
          <div className="row"><button onClick={() => setMetricSource(res.pulledSource)}>Use this Jira series for the receipt</button></div>
        </div>
      )}
      {metricSource && <p className="note"><strong>The receipt will use the Jira series, not the pasted CSV.</strong> Query: {metricSource.jql}</p>}
    </div>
  );
}

function CsvTab({ csvText, setCsvText, csvResult, setCsvResult, metricSource, setMetricSource, form }) {
  const [busy, setBusy] = useState(false);
  async function onFile(e) {
    const file = e.target.files?.[0];
    if (file) setCsvText(await file.text());
  }
  async function validate() {
    setBusy(true);
    setCsvResult(await call('validateCsv', { csvText }));
    setBusy(false);
  }
  return (
    <section>
      <h2>CSV outcome data</h2>
      <p className="lead">Two columns, header exactly <code>date,value</code>, dates as YYYY-MM-DD. Percent signs and thousands separators are rejected, not guessed.</p>
      <input type="file" accept=".csv,text/csv" onChange={onFile} aria-label="Choose CSV file" />
      <textarea rows={10} value={csvText} onChange={(e) => setCsvText(e.target.value)} placeholder={'date,value\n2026-01-01,70\n2026-02-01,70'} aria-label="CSV text" />
      <div className="row">
        <button onClick={validate} disabled={busy || !csvText.trim()}>Validate CSV</button>
      </div>
      {csvResult && !csvResult.ok && <ErrorBox error={csvResult.error} />}
      {csvResult?.ok && (
        <div className="box ok">
          <strong>{csvResult.rowCount} rows, {csvResult.first.date} to {csvResult.last.date}</strong>
          <p className="mono">SHA-256 {csvResult.hash}</p>
        </div>
      )}
      <MetricSourcePanel metricSource={metricSource} setMetricSource={setMetricSource} form={form} />
    </section>
  );
}

function Verdict({ label: title, value, detail }) {
  return (
    <div className="verdict">
      <small>{title}</small>
      <strong>{label(value)}</strong>
      {detail && <small>{detail}</small>}
    </div>
  );
}

const pctText = (x) => (typeof x === 'number' && Number.isFinite(x) ? `${Math.round(x * 100)}%` : null);
const r2 = (x) => Math.round(x * 100) / 100;
/** Progress in words. Past the target it says by how much, never "189% of the way". */
function progressWords(progress, mean, target, which = '') {
  if (typeof progress !== 'number' || !Number.isFinite(progress)) return null;
  const t = typeof target === 'number' ? target : target?.value;
  if (progress >= 1) return typeof mean === 'number' && typeof t === 'number' ? `Reached the ${which}target: ${r2(mean)} against ${r2(t)}` : `Reached the ${which}target`;
  if (progress < 0) return `Moved away from the ${which}target`;
  return `${pctText(progress)} of the way to the ${which}target`;
}
const progressFromText = (txt, which = '') => {
  const n = Number(String(txt ?? '').replace('%', ''));
  if (!Number.isFinite(n)) return null;
  return n >= 100 ? `Reached the ${which}target` : n < 0 ? `Moved away from the ${which}target` : `${Math.round(n)}% of the way to the ${which}target`;
};

/** The receipt itself, identical for a preview and a saved version, so what is saved is exactly what was shown. */
/** Baseline, observed result and each promise's target on one scale. Each target is drawn with the result measured for it. */
function PromiseChart({ r }) {
  const o = r.outcome ?? {};
  const c = r.commitments;
  const tv = (t) => (typeof t === 'number' ? t : t?.value);
  const firstV = c?.versions?.[0];
  const amended = Boolean(c && c.amendments?.length > 0 && firstV);
  const cur = { base: o.baseline?.value, mean: o.observation?.mean, target: tv(o.target) };
  const orig = amended ? { base: firstV.outcome?.baseline?.value, mean: firstV.outcome?.observation?.mean, target: tv(firstV.contract?.target) } : cur;
  const nums = [orig.base, orig.mean, orig.target, cur.mean, cur.target].filter((x) => typeof x === 'number' && Number.isFinite(x));
  if (nums.length < 3 || typeof orig.base !== 'number' || typeof orig.mean !== 'number' || typeof orig.target !== 'number') return null;
  const lo = Math.min(...nums);
  const hi = Math.max(...nums);
  const pad = (hi - lo || 1) * 0.18;
  const min = lo - pad;
  const max = hi + pad;
  const W = 640;
  const L = 30;
  const R = W - 30;
  const x = (v) => L + ((v - min) / (max - min)) * (R - L);
  const marks = [
    { key: 'b', label: 'Baseline', v: orig.base, color: '#7a869a' },
    { key: 'o', label: amended && cur.mean !== orig.mean ? 'Observed (original window)' : 'Observed', v: orig.mean, color: '#0c66e4' },
    { key: 't', label: amended ? 'Original target' : 'Target', v: orig.target, color: '#6e5dc6' },
  ];
  if (amended && typeof cur.target === 'number') marks.push({ key: 'c', label: 'Current target', v: cur.target, color: '#c25100' });
  if (amended && typeof cur.mean === 'number' && cur.mean !== orig.mean) marks.push({ key: 'm', label: 'Observed (current window)', v: cur.mean, color: '#1f845a' });
  const sorted = [...marks].sort((a, b) => a.v - b.v);
  const placed = sorted.map((m, i) => ({ ...m, up: i % 2 === 0 }));
  const desc = placed.map((m) => `${m.label} ${m.v}`).join(', ');
  const y0 = 92;
  return (
    <figure className="promise-chart">
      <svg viewBox={`0 0 ${W} 190`} role="img" aria-label={`Scale: ${desc}`} width="100%">
        <line x1={L} y1={y0} x2={R} y2={y0} stroke="#c1c7d0" strokeWidth="2" />
        <rect x={Math.min(x(orig.base), x(orig.mean))} y={y0 - 6} width={Math.abs(x(orig.mean) - x(orig.base))} height="12" fill="#0c66e4" opacity="0.25" rx="2" />
        {placed.map((m) => (
          <g key={m.key}>
            <line x1={x(m.v)} y1={m.up ? y0 - 46 : y0 + 12} x2={x(m.v)} y2={m.up ? y0 - 8 : y0 + 50} stroke={m.color} strokeWidth="2" />
            <circle cx={x(m.v)} cy={y0} r="6" fill={m.color} />
            <text x={x(m.v)} y={m.up ? y0 - 62 : y0 + 66} textAnchor="middle" fontSize="12" fontWeight="600" fill={m.color}>{m.label}</text>
            <text x={x(m.v)} y={m.up ? y0 - 50 : y0 + 80} textAnchor="middle" fontSize="12" fill="#172b4d">{Math.round(m.v * 100) / 100}</text>
          </g>
        ))}
      </svg>
      <figcaption className="note">{amended ? 'Each promise is shown with the result measured for it. If the observation window changed, both results appear.' : 'The shaded band is how far the measure moved from baseline to observed.'}</figcaption>
    </figure>
  );
}


/** Metrics at a glance, drawn only from what the receipt already holds: delivery split, progress to target, and how the target moved. */
function MetricsPanel({ r }) {
  const d = r.delivery ?? {};
  const o = r.outcome ?? {};
  const c = r.commitments;
  const tv = (t) => (typeof t === 'number' ? t : t?.value);
  const total = Number(d.total);
  const done = Number(d.done);
  const hasDelivery = Number.isFinite(total) && total > 0 && Number.isFinite(done);
  const open = Number.isFinite(Number(d.open)) ? Number(d.open) : Math.max(0, total - done);
  const overdue = Math.min(open, Number(d.overdueOpen) || 0);
  const added = Number(d.addedAfterContract) || 0;
  const prog = typeof o.progress === 'number' && Number.isFinite(o.progress) ? o.progress : null;
  const versions = (c?.versions ?? []).map((v) => ({ at: Date.parse(v.approvedAt), target: tv(v.contract?.target), v: v.version })).filter((v) => Number.isFinite(v.at) && typeof v.target === 'number');
  if (!hasDelivery && prog === null && versions.length < 2) return null;
  const bar = (frac, color) => `${Math.max(0, Math.min(1, frac)) * 100}%`;
  const W = 640;
  let steps = null;
  if (versions.length >= 2) {
    const t0 = versions[0].at;
    const t1 = versions[versions.length - 1].at;
    const lo = Math.min(...versions.map((v) => v.target));
    const hi = Math.max(...versions.map((v) => v.target));
    const pad = (hi - lo || 1) * 0.3;
    const X = (t) => 40 + (t1 === t0 ? 0 : ((t - t0) / (t1 - t0)) * (W - 100));
    const Y = (v) => 20 + (1 - (v - (lo - pad)) / (hi - lo + 2 * pad)) * 70;
    const pts = [];
    versions.forEach((v, i) => { if (i > 0) pts.push([X(v.at), Y(versions[i - 1].target)]); pts.push([X(v.at), Y(v.target)]); });
    const path = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' ');
    steps = (
      <figure className="metric-card">
        <figcaption><strong>How the target moved</strong></figcaption>
        <svg viewBox={`0 0 ${W} 120`} width="100%" role="img" aria-label={`Target by version: ${versions.map((v) => `version ${v.v} ${v.target}`).join(', ')}`}>
          <path d={path} fill="none" stroke="#c25100" strokeWidth="2.5" />
          {versions.map((v) => (
            <g key={v.v}>
              <circle cx={X(v.at)} cy={Y(v.target)} r="5" fill="#c25100" />
              <text x={X(v.at) + 9} y={Y(v.target) + 4} textAnchor="start" fontSize="12" fontWeight="600" fill="#172b4d">{Math.round(v.target * 100) / 100}</text>
              <text x={X(v.at)} y="112" textAnchor="middle" fontSize="11" fill="#5e6c84">v{v.v}, {new Date(v.at).toISOString().slice(0, 10)}</text>
            </g>
          ))}
        </svg>
        <p className="note">Each step is an approved amendment. The first value is the original promise.</p>
      </figure>
    );
  }
  return (
    <section className="metrics-panel" aria-label="Metrics at a glance">
      <h4>Metrics at a glance</h4>
      <div className="metric-grid">
        {hasDelivery && (
          <figure className="metric-card">
            <figcaption><strong>Delivery</strong> {done} of {total} done</figcaption>
            <div className="stack" role="img" aria-label={`${done} done, ${open - overdue} open, ${overdue} open and overdue, of ${total}`}>
              <span style={{ width: bar(done / total), background: '#1f845a' }} />
              <span style={{ width: bar((open - overdue) / total), background: '#7a869a' }} />
              <span style={{ width: bar(overdue / total), background: '#c9372c' }} />
            </div>
            <p className="legend"><i style={{ background: '#1f845a' }} />done <i style={{ background: '#7a869a' }} />open <i style={{ background: '#c9372c' }} />open and overdue</p>
            {added > 0 && <p className="note">{added} of these {added === 1 ? 'was' : 'were'} created in Jira after the promise date.</p>}
          </figure>
        )}
        {prog !== null && (
          <figure className="metric-card">
            <figcaption><strong>Progress to target</strong> {prog >= 1 ? 'Reached' : prog < 0 ? 'Moved away' : pctText(prog)}</figcaption>
            <div className="stack" role="img" aria-label={progressWords(prog, o.observation?.mean, o.target) ?? ''}>
              <span style={{ width: bar(prog), background: prog >= 1 ? '#1f845a' : '#0c66e4' }} />
            </div>
            <p className="note">{prog >= 1 ? `${progressWords(prog, o.observation?.mean, o.target)}.` : prog < 0 ? 'The measure moved the other way from what the target asked for.' : 'Share of the movement the target asked for that was observed.'}</p>
          </figure>
        )}
      </div>
      {steps}
    </section>
  );
}

/**
 * Every date in the receipt, labelled by where it comes from: typed in by a person, or recorded by this app's own clock.
 * The two are never mixed: an entered date is a claim, a recorded one is a witness.
 */
function DatesBox({ r, witness }) {
  const d = r.delivery ?? {};
  const o = r.outcome ?? {};
  const rows = [];
  if (o.asOf) rows.push({ when: o.asOf, what: 'Assessed as of', src: 'entered', note: 'Readings dated after it are not counted. Jira work is judged as it stood on this date, using Jira\'s resolution and creation dates.' });
  for (const v of r.commitments?.versions ?? []) {
    if (v.approvedAt) rows.push({ when: fmtWhen(v.approvedAt), what: `Promise v${v.version} approved`, src: 'entered', note: 'Taken from the input. Not proof of when the promise was made.' });
  }
  for (const w of witness?.versions ?? []) {
    if (w.sealed) rows.push({ when: fmtWhen(w.sealedAt), what: `Promise v${w.version} sealed`, src: 'recorded', note: 'This app held this exact promise at this time.' });
  }
  if (r.createdAt) rows.push({ when: fmtWhen(r.createdAt), what: 'Receipt saved', src: 'recorded', note: 'Jira was read at this moment.' });
  if (rows.length === 0) return null;
  return (
    <div className="box info dates-box">
      <strong>Dates in this receipt</strong>
      <table>
        <tbody>
          {rows.map((x, i) => (
            <tr key={i}><th>{x.what}</th><td>{x.when}</td><td><em>{x.src === 'recorded' ? 'Recorded by this app' : 'Entered by a person'}</em></td><td className="note">{x.note}</td></tr>
          ))}
        </tbody>
      </table>
      {d.doneDatedFromStatusHistory ? <p className="note">{d.doneDatedFromStatusHistory} done item{d.doneDatedFromStatusHistory === 1 ? ' has' : 's have'} no resolution date in Jira. {d.doneDatedFromStatusHistory === 1 ? 'Its' : 'Their'} completion date is the day {d.doneDatedFromStatusHistory === 1 ? 'it' : 'they'} last moved into the current status, from Jira status history.</p> : null}
      {d.doneWithoutResolutionDate ? <p className="note">{d.doneWithoutResolutionDate} done item{d.doneWithoutResolutionDate === 1 ? ' has' : 's have'} no resolution date in Jira, so whether {d.doneWithoutResolutionDate === 1 ? 'it was' : 'they were'} finished by {o.asOf} cannot be checked. {d.doneWithoutResolutionDate === 1 ? 'It is' : 'They are'} counted as done.</p> : null}
      {(d.doneAfterAsOf || d.createdAfterAsOf) ? (
        <p className="note">
          {d.doneAfterAsOf ? `${d.doneAfterAsOf} linked item${d.doneAfterAsOf === 1 ? ' was' : 's were'} finished after ${o.asOf}, so ${d.doneAfterAsOf === 1 ? 'it is' : 'they are'} counted as open on that date. ` : ''}
          {d.createdAfterAsOf ? `${d.createdAfterAsOf} linked item${d.createdAfterAsOf === 1 ? ' was' : 's were'} created after ${o.asOf} and ${d.createdAfterAsOf === 1 ? 'is' : 'are'} left out.` : ''}
        </p>
      ) : null}
    </div>
  );
}

function ReceiptBody({ r, stamp, warnings, series = null, trust = { kind: 'preview', text: 'Preview, not saved' }, contractId = null, verified = null, witness = null }) {
  const d = r.delivery ?? {};
  const o = r.outcome ?? {};
  const drift = r.commitments?.drift;
  const progress = progressWords(o.progress, o.observation?.mean, o.target, drift?.differs ? 'current ' : '');
  return (
    <article className="receipt">
      <span className="stamp">{stamp}</span>
      <h3>{r.subject.name} <small>({r.subject.id}{r.createdAt ? `, saved ${fmtWhen(r.createdAt)}` : ''})</small></h3>
      <p className="headline">{r.headline}</p>
      <OutcomeHero r={r} series={series} trust={trust} />
      <div className="verdicts">
        <Verdict label="Delivery" value={r.verdict.delivery} detail={typeof d.total === 'number' ? `${d.done} of ${d.total} linked work items done` : null} />
        <Verdict label="Outcome" value={r.verdict.outcome} detail={progress} />
      </div>
      {drift?.differs && (
        <p className="note">The outcome verdict is against the current promise. Against the original promise it is {label(drift.originalStatus).toLowerCase()}.</p>
      )}
      <EvidenceMap r={r} contractId={contractId} verified={verified} witness={witness} />
      <DatesBox r={r} witness={witness} />
      <details className="more-views">
        <summary>More views of the same numbers</summary>
        <PromiseChart r={r} />
        <MetricsPanel r={r} />
      </details>
      {r.commitments && <CommitmentsView c={r.commitments} />}
      {(d.steps?.length || o.steps?.length) ? (
        <>
          <h4>How it was calculated</h4>
          <table>
            <tbody>
              {[...(d.steps ?? []), ...(o.steps ?? [])].map((s, i) => (
                <tr key={i}><th>{s.label}</th><td>{s.formula}</td><td><strong>{s.result}</strong></td></tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}
      {o.reasons?.length > 0 && <ul>{o.reasons.map((x, i) => <li key={i}>{x}</li>)}</ul>}
      {o.notes?.length > 0 && <ul className="note">{o.notes.map((x, i) => <li key={i}>{x}</li>)}</ul>}
      <h4>Limitations</h4>
      <ul>{r.limitations.map((l, i) => <li key={i}>{l}</li>)}</ul>
      <p className="mono">{r.dataset?.hash ? `Dataset ${r.dataset.hash.slice(0, 16)}... (${r.dataset.rowCount} rows). ` : ''}Fingerprint {r.fingerprint}</p>
      <Warnings warnings={warnings} />
    </article>
  );
}

function CommitmentsView({ c }) {
  return (
    <div className="commit">
      <h4>The promise</h4>
      <p>{KIND_LABEL[c.kind] ?? c.kind}.</p>
      {c.drift.differs ? (
        <div className="box info">
          <strong>Promise drift</strong>
          <p>The same evidence gives different results against the two promises: {label(c.drift.originalStatus).toLowerCase()} against the original, {label(c.drift.currentStatus).toLowerCase()} against the current one.</p>
        </div>
      ) : (
        <p>The result is the same against the original and the current promise.</p>
      )}
      {c.amendments.map((a, i) => (
        <div className="amend-read" key={i}>
          <strong>Version {a.from} to {a.to}, approved {fmtWhen(a.approvedAt)}</strong>
          <ul>
            {a.changes.map((x, j) => (
              <li key={j}>{fieldLabel(x.path)}: {String(x.from)} to {String(x.to)}</li>
            ))}
          </ul>
          <small>After the window opened: {yesNo(a.afterWindowOpened)}. After it closed: {yesNo(a.afterWindowClosed)}. After the data was recorded: {yesNo(a.afterDataRecorded)}.</small>
        </div>
      ))}
    </div>
  );
}

function ProofPanel({ proof }) {
  const [copied, setCopied] = useState(false);
  const text = useMemo(() => JSON.stringify(proof, null, 2), [proof]);
  const command = `node tools/verify-receipt.mjs proof.json --expect-proof-digest ${proof.digests.proof}`;
  const copyCommand = async () => {
    try { await navigator.clipboard.writeText(command); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { setCopied(false); }
  };
  const href = useMemo(() => `data:application/json;charset=utf-8,${encodeURIComponent(text)}`, [text]);
  return (
    <div className="proof">
      <h4>Proof package</h4>
      <p>Everything needed to recompute this receipt offline: the inputs, the result and three checksums. Checksums are not signatures. Anyone can recompute them, so keep the proof digest somewhere the receipt's author cannot edit.</p>
      <p className="mono">Proof digest {proof.digests.proof}</p>
      <div className="row">
        <a className="btn" href={href} download={`receipt-proof-${proof.digests.proof.slice(0, 12)}.json`}>Download proof package</a>
        <button type="button" className="btn" onClick={copyCommand}>{copied ? 'Copied' : 'Copy verify command'}</button>
      </div>
      <details>
        <summary>Show the package text (copy it if the download is blocked)</summary>
        <textarea rows={8} readOnly value={text} aria-label="Proof package JSON" onFocus={(e) => e.target.select()} />
      </details>
      <p className="note">To verify: save the text as proof.json, then run <code>node tools/verify-receipt.mjs proof.json --expect-proof-digest {proof.digests.proof}</code></p>
    </div>
  );
}

function ReceiptTab({ form, amendments, keysText, csvText, metricSource, preview, setPreview }) {
  const [busy, setBusy] = useState(false);
  const [gates, setGates] = useState(null);
  const [saved, setSaved] = useState(null);
  useEffect(() => {
    call('getIntegrationGates').then((r) => r.ok && setGates(r.gates));
  }, []);

  async function build() {
    setBusy(true);
    setPreview(
      await call('previewAmendedReceipt', receiptPayload(form, amendments, keysText, csvText, metricSource)),
    );
    setBusy(false);
  }

  async function save() {
    setBusy(true);
    setSaved(await call('saveReceipt', receiptPayload(form, amendments, keysText, csvText, metricSource)));
    setBusy(false);
  }

  const r = preview?.ok ? preview.receipt : null;
  return (
    <section>
      <h2>Receipt preview</h2>
      <p className="lead">Computed by the deterministic engine from your contract, live Jira issues and the CSV. A preview is not saved, versioned or published.</p>
      <div className="row"><button onClick={build} disabled={busy}>Build receipt preview</button></div>
      {preview && !preview.ok && <ErrorBox error={preview.error} />}
      {r && preview.dataSource && <div className="box info"><strong>Outcome data pulled from Jira by the app.</strong><p className="note">{preview.dataSource.issuesMatched} issues matched ({preview.dataSource.issuesCounted} in {preview.dataSource.periods} complete periods up to {preview.dataSource.lastPeriod}). Query: {preview.dataSource.jql}. {preview.dataSource.note}</p></div>}
      {r && <ReceiptBody r={r} stamp="PREVIEW, NOT SAVED" warnings={preview.warnings} series={preview.proof?.inputs?.dataset?.rows ?? null} />}
      {r && preview.proof && <ProofPanel proof={preview.proof} />}
      {r && (
        <div className="save">
          <h4>Save this receipt</h4>
          <p>Saving recomputes the receipt from live Jira data on the server and stores it as the next version. Older versions are never changed. Saving identical inputs again adds nothing.</p>
          <div className="row"><button onClick={save} disabled={busy}>Save this receipt version</button></div>
          {saved && !saved.ok && <ErrorBox error={saved.error} />}
          {saved?.ok && (
            <div className={`box ${saved.created ? 'ok' : 'info'}`}>
              <strong>{saved.created ? `Saved as version ${saved.receipt.version}` : `No change: identical to version ${saved.receipt.version}, nothing was added`}</strong>
              <p className="mono">Proof digest {saved.proofDigest}</p>
              {(saved.warnings ?? []).filter((w) => typeof w === 'string').map((w, i) => <p key={i} className="note">{w}</p>)}
              <p className="note">Open the Saved receipts tab to see it, with every earlier version of {saved.receipt.subject.id}.</p>
            </div>
          )}
        </div>
      )}
      <details className="gates-box">
      <summary>What this app connects to</summary>
      <ul className="gates">
        {gates?.map((g) => (
          <li key={g.id}>
            <span className={`pill ${g.status === 'implemented' ? 'indeterminate' : 'new'}`}>{g.status.replace(/_/g, ' ')}</span> {g.label}
            <small> {g.note}</small>
          </li>
        )) ?? <li>Loading...</li>}
      </ul>
      </details>
    </section>
  );
}

function Pill({ ok, yes, no, legacy = false }) {
  if (ok && legacy) return <span className="pill legacy" title="Saved by an earlier version of the app. Checked under the rules it was saved with.">legacy, {yes}</span>;
  return <span className={`pill ${ok ? 'done' : 'new bad'}`}>{ok ? yes : no}</span>;
}

/** Scroll an element to the top of the view. Harmless if the browser refuses (for example inside a sandboxed frame). */
function bringIntoView(el) {
  if (!el || typeof el.scrollIntoView !== 'function') return;
  try { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch { /* staying put is acceptable */ }
}

const CLAIM_ROWS = [
  ['workCompleted', 'The linked work was delivered'],
  ['outcomeImproved', 'The measure improved'],
  ['targetAchieved', 'The target was achieved'],
  ['causedByWork', 'The work caused the result'],
];
const VERDICT_WORD = { verified: 'Verified', contradicted: 'Contradicted', unknown: 'Unknown', not_claimed: 'Not claimed' };
const OVERALL_WORD = {
  supported_as_written: 'Supported as written',
  not_fully_supported: 'Not fully supported',
  rejected_as_written: 'Rejected as written',
  nothing_claimed: 'Nothing was claimed',
  receipt_not_verified: 'The receipt failed its check, so nothing can be checked against it',
};

/** Claim Gate: tick what a statement asserts, and see each part judged against the latest saved receipt. */
function ClaimGate({ contractId }) {
  const [claim, setClaim] = useState({ workCompleted: false, outcomeImproved: false, targetAchieved: false, causedByWork: false, targetBasis: 'unspecified' });
  const [res, setRes] = useState(null);
  const [busy, setBusy] = useState(false);
  const flip = (k) => setClaim((c) => ({ ...c, [k]: !c[k] }));
  async function run() {
    setBusy(true);
    try {
      setRes(await call('checkClaim', { subjectId: contractId, claim }));
    } catch (e) {
      setRes({ ok: false, error: { code: 'REQUEST_FAILED', message: String(e?.message ?? e), transient: true } });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="claim-gate">
      <h3>Claim Gate</h3>
      <p className="note">Tick what a success statement says. Each part is judged against the latest saved version of {contractId}. Cause is never verified.</p>
      <div className="claim-checks">
        {CLAIM_ROWS.map(([k, text]) => (
          <label key={k}><input type="checkbox" checked={claim[k]} onChange={() => flip(k)} /> {text}</label>
        ))}
      </div>
      {claim.targetAchieved && (
        <label className="claim-basis">Which target?{' '}
          <select value={claim.targetBasis} onChange={(e) => setClaim((c) => ({ ...c, targetBasis: e.target.value }))}>
            <option value="unspecified">Not stated (judged against the original)</option>
            <option value="original">The original promise</option>
            <option value="current">The current, amended promise</option>
          </select>
        </label>
      )}
      <div className="row">
        <button onClick={() => setClaim({ workCompleted: true, outcomeImproved: true, targetAchieved: true, causedByWork: true, targetBasis: 'unspecified' })} disabled={busy}>Use an example claim</button>
        <button onClick={run} disabled={busy || !CLAIM_ROWS.some(([k]) => claim[k])}>Check this claim</button>
      </div>
      {res && !res.ok && <ErrorBox error={res.error} />}
      {res?.ok && (
        <div className={`box ${res.overall === 'supported_as_written' ? 'ok' : res.overall === 'rejected_as_written' || res.overall === 'receipt_not_verified' ? 'error' : 'legacy'}`}>
          <strong>{OVERALL_WORD[res.overall] ?? res.overall}</strong>
          <small> Checked against version {res.version}.</small>
          <table className="claim-table">
            <tbody>
              {res.claims.filter((c) => c.claimed).map((c) => (
                <tr key={c.claim} className={`claim-${c.verdict}`}>
                  <th scope="row">{c.label}</th>
                  <td><strong>{VERDICT_WORD[c.verdict] ?? c.verdict}</strong></td>
                  <td>{c.evidence}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {res.supportedStatement && <p className="supported"><strong>What the evidence supports:</strong> {res.supportedStatement}</p>}
          {res.note && <p className="note">{res.note}</p>}
          <p className="note">{res.scope}</p>
        </div>
      )}
    </div>
  );
}

const FINDING_GROUPS = [
  ['verified_fact', 'Verified facts'],
  ['evidence_gap', 'Evidence gaps'],
  ['caution', 'Cautions'],
];

/** Gap investigation: what the evidence establishes, what is missing, what recovery needs, and what to review. */
function InvestigationPanel({ contractId }) {
  const [res, setRes] = useState(null);
  const [busy, setBusy] = useState(false);
  const [decisions, setDecisions] = useState({});
  // An investigation the monitor (or an earlier visit) already recorded for the current version is shown without a click.
  useEffect(() => {
    let live = true;
    call('listInvestigations', { subjectId: contractId }).then((x) => {
      if (!live || !x?.ok) return;
      const r = x.records.find((q) => q.current);
      if (!r) return;
      setDecisions(r.decisions ?? {});
      setRes((cur) => cur ?? { ok: true, contractId, version: r.version, digest: r.digest, ...r.investigation, hypothesesNote: '', recordedBy: r.source });
    }).catch(() => {});
    return () => { live = false; };
  }, [contractId]);
  async function run(withAi = false) {
    setBusy(true);
    try {
      const r = await call('investigateGap', { subjectId: contractId, withAi });
      setRes(r);
      if (r?.ok) {
        const o = await call('openInvestigation', { subjectId: contractId, digest: r.digest });
        setDecisions(o?.ok ? o.decisions : {});
      }
    } catch (e) {
      setRes({ ok: false, error: { code: 'REQUEST_FAILED', message: String(e?.message ?? e), transient: true } });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="claim-gate">
      <h3>Investigate the gap</h3>
      <p className="note">Works only from the latest saved receipt of {contractId}. It reports what is established, what is missing and what recovery would take. It does not guess causes.</p>
      <div className="row">
        <button onClick={() => run(false)} disabled={busy}>Investigate</button>
        <button onClick={() => run(true)} disabled={busy}>Investigate and suggest hypotheses (AI)</button>
      </div>
      {busy && <p className="note">Working...</p>}
      {res && !res.ok && <ErrorBox error={res.error} />}
      {res?.ok && (
        <div className="box legacy invest">
          <strong>Investigation of {contractId}, version {res.version}</strong>
          {res.gap && (
            <p className="gap-line">
              Baseline {res.gap.baseline}, observed {res.gap.observed}, original target {res.gap.originalTarget}. Gap to the original target: <strong>{res.gap.shortfallAgainstOriginal}</strong>
              {res.gap.shareOfRequiredMovement !== null ? `. ${res.gap.shareOfRequiredMovement}% of the required movement happened.` : '.'}
            </p>
          )}
          {FINDING_GROUPS.map(([kind, title]) => {
            const items = res.findings.filter((f) => f.kind === kind);
            return items.length === 0 ? null : (
              <div key={kind}>
                <h4>{title}</h4>
                <ul>{items.map((f) => <li key={f.id}><strong>{f.title}.</strong> {f.detail}</li>)}</ul>
              </div>
            );
          })}
          {res.recovery && (<><h4>What recovery would take</h4><p>{res.recovery.explanation}</p></>)}
          {res.actions.length > 0 && (
            <DecisionList contractId={contractId} digest={res.digest} actions={res.actions} decisions={decisions} setDecisions={setDecisions} />
          )}
          {res.ai && (
            <>
              <h4>Untested hypotheses (AI)</h4>
              {res.ai.hypotheses.length > 0 ? (
                <ul>
                  {res.ai.hypotheses.map((h) => (
                    <li key={h.id}>
                      <strong>{h.statement}</strong> <em>Untested.</em>
                      <div className="note">{h.angle ? `Angle: ${String(h.angle).replace(/_/g, ' ')}. ` : ''}Test: {h.testToRun} Evidence needed: {h.evidenceNeeded} Rests on: {h.basedOn.join(', ')}.{h.figures?.length ? ` Figures checked against the evidence: ${h.figures.map((f) => (f.role === 'from_finding' ? `${f.value} (from a cited finding)` : `${String(f.role).replace(/_/g, ' ')} ${f.value}`)).join(', ')}.` : ''}</div>
                    </li>
                  ))}
                </ul>
              ) : null}
              <p className="note">{res.ai.note}</p>
              {res.ai.rejectedDetails?.length > 0 && res.ai.hypotheses.length === 0 && (
                <>
                  <p className="note"><strong>What the checks dropped:</strong></p>
                  <ul>{res.ai.rejectedDetails.map((x, i) => <li key={i} className="note">{x}</li>)}</ul>
                </>
              )}
              {res.ai.diagnostic && <p className="mono">Technical detail: {JSON.stringify(res.ai.diagnostic)}</p>}
            </>
          )}
          <p className="note">{res.hypothesesNote}</p>
          <p className="supported"><strong>Status:</strong> {res.status}</p>
          <p className="mono">Investigation digest {res.digest.slice(0, 16)}...</p>
        </div>
      )}
    </div>
  );
}

const DECISION_LABEL = { approved: 'Approved', rejected: 'Rejected', needs_more: 'Needs more investigation' };

function DecisionList({ contractId, digest, actions, decisions, setDecisions }) {
  const [busy, setBusy] = useState(null);
  const [err, setErr] = useState(null);
  const [notes, setNotes] = useState({});
  const [confirm, setConfirm] = useState(null);
  async function act(name, payload, key) {
    setBusy(key);
    setErr(null);
    try {
      const r = await call(name, { subjectId: contractId, digest, ...payload });
      if (r?.ok) setDecisions(r.decisions ?? {});
      else setErr(r?.error ?? { code: 'REQUEST_FAILED', message: 'The request failed.' });
    } finally {
      setBusy(null);
      setConfirm(null);
    }
  }
  return (
    <div className="decisions">
      <h4>Decision center</h4>
      <p className="note">Each action is a proposal. Nothing happens until a person decides, and every decision is kept, with who made it and when. Approving does not create work by itself.</p>
      {err && <ErrorBox error={err} />}
      <ul className="decision-list">
        {actions.map((a) => {
          const d = decisions[a.id];
          const cur = d?.current;
          const task = d?.task;
          return (
            <li key={a.id} data-action={a.id}>
              <div>{a.text}</div>
              <div className="note">
                {task?.state === 'created'
                  ? `Approved. Jira task ${task.issueKey} was created.`
                  : cur
                    ? `${DECISION_LABEL[cur.status]} by a person on ${cur.at.slice(0, 10)}${cur.note ? `. Note: ${cur.note}` : '.'}`
                    : 'Pending approval.'}
                {d?.history?.length > 1 ? ` (${d.history.length} decisions kept)` : ''}
              </div>
              {!task && (
                <div className="row">
                  <input className="decision-note" placeholder="Optional note" maxLength={300} value={notes[a.id] ?? ''} onChange={(e) => setNotes({ ...notes, [a.id]: e.target.value })} aria-label={`Note for ${a.text}`} />
                  {['approved', 'rejected', 'needs_more'].map((st) => (
                    <button key={st} disabled={busy !== null} onClick={() => act('decideAction', { actionId: a.id, status: st, note: notes[a.id] ?? '' }, `${a.id}:${st}`)}>
                      {st === 'approved' ? 'Approve' : st === 'rejected' ? 'Reject' : 'Needs more'}
                    </button>
                  ))}
                </div>
              )}
              {!task && cur?.status === 'approved' && (
                confirm === a.id ? (
                  <div className="row">
                    <span className="note">This creates one Jira task in the linked project, as you, labelled outcome-receipt.</span>
                    <button disabled={busy !== null} onClick={() => act('createTask', { actionId: a.id }, `${a.id}:task`)}>Yes, create the task</button>
                    <button disabled={busy !== null} onClick={() => setConfirm(null)}>Cancel</button>
                  </div>
                ) : (
                  <div className="row"><button disabled={busy !== null} onClick={() => setConfirm(a.id)}>Create Jira task</button></div>
                )
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function NeedsAttention({ onOpen }) {
  const [res, setRes] = useState(null);
  const [more, setMore] = useState(false);
  useEffect(() => {
    let live = true;
    call('listNeedsAttention', {}).then((x) => live && setRes(x)).catch(() => {});
    return () => { live = false; };
  }, []);
  const next = async () => {
    setMore(true);
    try {
      const x = await call('listNeedsAttention', { cursor: res.next });
      if (x?.ok) setRes({ ...x, items: [...res.items, ...x.items] });
    } finally { setMore(false); }
  };
  if (!res?.ok) return null;
  const hb = res.monitor;
  // What the monitor could not check is said, never implied away.
  const limits = [];
  return (
    <div className="box legacy needs-attention">
      <strong>Needs attention</strong>
      {res.items.length === 0 ? (
        <p className="note">No saved receipt has actions waiting for a decision.{hb ? ` The monitor last checked ${hb.at.slice(0, 16).replace('T', ' ')} UTC.` : ' The monitor has not run yet; it checks once an hour.'}</p>
      ) : (
        <ul>
          {res.items.map((i) => (
            <li key={i.contractId}>
              <button onClick={() => onOpen(i.contractId)}>{i.contractId}</button> version {i.version}:
              {i.unchecked && <span className="note"> The monitor could not check this receipt's linked work live: {i.unchecked === 'too_many_issues' ? 'it links more than 25 issues' : 'the issues could not be read'}.</span>}
              {i.undecided > 0 && <> {i.undecided} action{i.undecided === 1 ? '' : 's'} waiting{i.shortfall !== null && i.shortfall !== undefined ? `, gap to the original target ${i.shortfall}` : ''} <span className="note">(found by {i.source === 'monitor' ? 'the hourly monitor' : 'a person'})</span></>}
              {i.deliveryChanged && (
                <div className="note">
                  {i.drift.stored.done === i.drift.live.done && i.drift.stored.total === i.drift.live.total
                    ? `The done count is the same (${i.drift.live.done} of ${i.drift.live.total}), but the status, resolution or dates of some linked issues differ from when this receipt was saved (checked ${i.drift.checkedAt.slice(0, 16).replace('T', ' ')} UTC).`
                    : `The linked Jira work has changed since this receipt was saved: ${i.drift.stored.done} of ${i.drift.stored.total} done then, ${i.drift.live.done} of ${i.drift.live.total} done on ${i.drift.checkedAt.slice(0, 16).replace('T', ' ')} UTC.`}
                  {' '}Open the receipt and save a new version if the change matters. Nothing was changed.
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {hb && res.items.length > 0 && <p className="note">The monitor last checked {hb.at.slice(0, 16).replace('T', ' ')} UTC. It re-reads the linked Jira work and reports changes. It changes nothing.</p>}
      {limits.length > 0 && <p className="note">Not checked by the monitor: {limits.join('; ')}.</p>}
      {res.more ? (
        <p className="note">
          Not every saved receipt has been checked yet.{' '}
          {res.next && <button className="link" onClick={next} disabled={more}>{more ? 'Checking...' : 'Check more'}</button>}
        </p>
      ) : null}
    </div>
  );
}

function SavedTab({ form }) {
  const [id, setId] = useState(form.id ?? '');
  const [list, setList] = useState(null);
  const [history, setHistory] = useState(null);
  const [detail, setDetail] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    call('listSavedReceipts', {})
      .then((x) => live && setList(x))
      .catch((e) => live && setList({ ok: false, error: { code: 'REQUEST_FAILED', message: String(e?.message ?? e) } }));
    return () => { live = false; };
  }, []);

  const historyRef = useRef(null);
  const detailRef = useRef(null);
  // Bring what was just loaded into view; the list above can push it off-screen.
  useEffect(() => { if (history) bringIntoView(historyRef.current); }, [history]);
  useEffect(() => { if (detail) bringIntoView(detailRef.current); }, [detail]);

  async function load(which = id) {
    setBusy(true);
    setId(which);
    setDetail(null);
    try {
      setHistory(await call('getReceiptHistory', { subjectId: which }));
    } catch (e) {
      setHistory({ ok: false, error: { code: 'REQUEST_FAILED', message: String(e?.message ?? e), transient: true } });
    } finally {
      setBusy(false);
    }
  }
  async function open(version) {
    setBusy(true);
    try {
      setDetail(await call('getSavedReceipt', { subjectId: id, version }));
    } catch (e) {
      setDetail({ ok: false, error: { code: 'REQUEST_FAILED', message: String(e?.message ?? e), transient: true } });
    } finally {
      setBusy(false);
    }
  }

  const d = detail?.ok ? detail : null;
  return (
    <section>
      <h2>Saved receipts</h2>
      <p className="lead">Every receipt you can see, newest first. Each one is re-checked every time it is loaded, so an edited record shows up as failed.</p>
      <NeedsAttention onOpen={(c) => load(c)} />
      {list === null && <p className="note">Loading saved receipts...</p>}
      {list && !list.ok && <ErrorBox error={list.error} />}
      {list?.ok && list.receipts.length === 0 && <p className="note">No saved receipts that you can see yet. Build one on the Receipt preview tab and save it.</p>}
      {list?.ok && list.receipts.length > 0 && (
        <ul className="saved-list">
          {list.receipts.map((x) => {
            const trusted = x.verification.receiptVerified && x.verification.proofVerified && x.verification.everyVersionVerified !== false;
            const rewritten = (x.verification.problems ?? []).some((p) => /PROMISE_REWRITTEN/.test(p));
            return (
              <li key={x.contractId}>
                <button className={`saved-item ${history?.ok && id === x.contractId ? 'current' : ''}`} onClick={() => load(x.contractId)} disabled={busy}>
                  <span className="saved-name"><strong>{x.contractName ?? x.contractId}</strong> <small>{x.contractId}, {x.versions} version{x.versions > 1 ? 's' : ''}, saved {fmtWhen(x.savedAt)}</small></span>
                  <span className="saved-verdicts">Delivery: {label(x.verdict.delivery)}. {x.promise?.drift?.differs ? `Original: ${label(x.promise.drift.originalStatus)}. Amended: ${label(x.promise.drift.currentStatus)}. Promise changed.` : `Outcome: ${label(x.verdict.outcome)}.`}</span>
                  <Pill ok={trusted} legacy={x.verification.legacy} yes="verified" no={rewritten ? 'promise rewritten' : 'failed its check'} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {list?.ok && list.truncated && (
        <p className="note">
          More saved receipts may be available.{' '}
          {list.next
            ? <button className="link" disabled={busy} onClick={async () => { const x = await call('listSavedReceipts', { cursor: list.next }); if (x?.ok) setList({ ...x, receipts: [...list.receipts, ...x.receipts] }); }}>Show more</button>
            : 'Look up an older one by its id below.'}
        </p>
      )}
      <div className="row">
        <input value={id} onChange={(e) => setId(e.target.value)} placeholder="Or enter a contract id, e.g. RET-1" aria-label="Contract id to look up" />
        <button onClick={() => load(id)} disabled={busy || !id.trim()}>Load history</button>
      </div>
      <div ref={historyRef} className="scroll-anchor" />
      {history && !history.ok && <ErrorBox error={history.error} />}
      {history?.ok && history.receipts.length === 0 && <p className="note">Nothing has been saved for this contract id.</p>}
      {history?.ok && history.receipts.length > 0 && (
        <>
          <div className={`box ${history.allVerified && history.proofs.every((p) => p.ok) ? 'ok' : 'error'}`}>
            <strong>{history.allVerified && history.proofs.every((p) => p.ok) ? `Every version of ${id} checks out` : history.integrity.some((i) => (i.problems ?? []).some((p) => /PROMISE_REWRITTEN/.test(p))) ? 'A version changed a promise that an earlier version recorded, without an amendment. Do not rely on this history.' : 'A stored version failed its check'}</strong>
          </div>
          {history.witness?.summary && (
            <div className={`box ${history.witness.versions?.[0]?.sealed && history.witness.versions[0].beforeWindowOpened ? 'ok' : 'info'}`}>
              <strong>Promise witness</strong>
              <div>{history.witness.summary}</div>
              {history.witness.versions.length > 1 && (
                <ul>
                  {history.witness.versions.map((v) => (
                    <li key={v.version}>Version {v.version}: {v.sealed ? `sealed ${fmtWhen(v.sealedAt)}` : 'not sealed with this app'}</li>
                  ))}
                </ul>
              )}
              <small className="note">{history.witness.note}</small>
            </div>
          )}
          {history.firstLinked && Object.keys(history.firstLinked).length > 0 && (
            <div className="box info">
              <strong>When each issue was first linked</strong>
              <div className="note">Recorded by this app, the first time a saved version included the issue. This is not the issue's Jira creation date.</div>
              <ul>
                {Object.entries(history.firstLinked).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([k, v]) => (
                  <li key={k}><code>{k}</code>: version {v.version}{v.at ? `, ${fmtWhen(v.at)}` : ''}</li>
                ))}
              </ul>
            </div>
          )}
          {history.acquisitionsWithheld > 0 && <p className="note">{history.acquisitionsWithheld} further entr{history.acquisitionsWithheld === 1 ? 'y' : 'ies'} in the evidence acquisition log {history.acquisitionsWithheld === 1 ? 'is' : 'are'} not shown, because {history.acquisitionsWithheld === 1 ? 'its origin' : 'their origins'} could not be checked against your Jira permissions.</p>}
          {history.acquisitions?.length > 0 && (
            <div className="box info">
              <strong>Evidence acquisition log</strong>
              <div>The same numbers were reached from a different origin. No new version was made, and the sealed source of each version is unchanged. This log is not sealed.</div>
              <ul>
                {history.acquisitions.map((a, i) => (
                  <li key={i}>{fmtWhen(a.at)}: {a.source?.description ?? 'a different source'} (version {a.version} is sealed with {a.sealedSource})</li>
                ))}
              </ul>
            </div>
          )}
          {history.integrity.some((i) => i.legacy) && (
            <div className="box legacy">Some versions were saved by an earlier version of this app, before sealing. They are checked under the rules they were saved with; their limitations and timestamps cannot be checked.</div>
          )}
          {history.receipts.map((r) => {
            const integ = history.integrity.find((x) => x.version === r.version);
            const pr = history.proofs.find((x) => x.version === r.version);
            return (
              <div className="version" key={r.receiptId}>
                <div className="issue-head">
                  <strong>Version {r.version}</strong>
                  <Pill ok={integ?.ok} legacy={integ?.legacy} yes="receipt verified" no="receipt failed check" />
                  <Pill ok={pr?.ok} legacy={pr?.legacy} yes="proof verified" no={pr?.present ? 'proof failed check' : 'no proof stored'} />
                </div>
                <p className="headline">{r.headline}</p>
                <small>Saved {fmtWhen(r.createdAt)}. Delivery: {label(r.verdict.delivery)}. Outcome: {label(r.verdict.outcome)}.</small>
                <p className="mono">Fingerprint {r.fingerprint.slice(0, 16)}... {pr?.digest ? `Proof ${pr.digest.slice(0, 16)}...` : ''}</p>
                {integ && !integ.ok && <ul>{integ.problems.map((p, j) => <li key={j}>{p}</li>)}</ul>}
                {pr && !pr.ok && <ul>{pr.problems.map((p, j) => <li key={j}>{p}</li>)}</ul>}
                {pr?.ok && pr.notes?.length > 0 && <p className="note">{pr.notes.join(' ')}</p>}
                <button onClick={() => open(r.version)} disabled={busy}>Show version {r.version}</button>
              </div>
            );
          })}
        </>
      )}
      {history?.ok && history.receipts.length > 0 && <InvestigationPanel key={`i-${id}`} contractId={id} />}
      {history?.ok && history.receipts.length > 0 && <ClaimGate key={id} contractId={id} />}
      <div ref={detailRef} className="scroll-anchor" />
      {detail && !detail.ok && <ErrorBox error={detail.error} />}
      {d?.dataSource && (
        <div className="box info">
          <strong>Outcome data was pulled from Jira by the app.</strong>
          <p className="note">
            Query: {d.dataSource.jql}. Counted by {d.dataSource.dateField} date per {d.dataSource.bucket}, {d.dataSource.from} to {d.dataSource.to}.
            {' '}{d.dataSource.issuesMatched} issues matched ({d.dataSource.issuesCounted} in {d.dataSource.periods} complete periods up to {d.dataSource.lastPeriod}). Recorded {d.dataSource.recordedAt}.
          </p>
          <p className="note">{d.dataSource.sealed
            ? (d.dataSource.matchesReceipt ? 'This source is sealed inside the saved version: changing it breaks the version\'s check. Only people who can see the same issues can open this receipt.' : 'This source does NOT match the sealed version. Do not rely on it.')
            : (d.dataSource.matchesReceipt ? 'This is a recorded note from an earlier app version. It is not sealed, so it could have been changed after saving.' : 'This recorded note does NOT match the receipt\'s data fingerprint. Do not rely on it.')} {d.dataSource.note}</p>
        </div>
      )}
      {d && (() => {
        const integ = history?.integrity?.find((x) => x.version === d.receipt.version);
        const pr = history?.proofs?.find((x) => x.version === d.receipt.version);
        const ok = Boolean(integ?.ok && pr?.ok);
        return <ReceiptBody r={d.receipt} stamp={`SAVED, VERSION ${d.receipt.version}`} series={d.proof?.inputs?.dataset?.rows ?? null} trust={ok ? { kind: 'ok', text: 'Evidence verified' } : { kind: 'bad', text: 'Check failed, do not rely on this' }} contractId={id} verified={ok} witness={history?.witness ?? null} />;
      })()}
      {d?.proof && <ProofPanel proof={d.proof} />}
    </section>
  );
}

/** The Atlassian goals an issue contributes to, live from Teamwork Graph. Shown beside receipts, never stored in them. */
function GoalLine({ issueKey }) {
  const [g, setG] = useState(null);
  const [why, setWhy] = useState(false);
  useEffect(() => {
    let live = true;
    if (issueKey) {
      call('getIssueGoals', { issueKey })
        .then((x) => live && setG(x))
        // Never leave the line silently blank: a failed request is shown as unavailable.
        .catch((e) => live && setG({ ok: false, error: { code: 'REQUEST_FAILED', message: String(e?.message ?? e), transient: true } }));
    }
    return () => { live = false; };
  }, [issueKey]);
  if (!issueKey || !g) return null;
  if (!g.ok) {
    // Quiet but honest: never shown as "no goal". Atlassian's exact message is one hover away.
    const text = g.error.transient ? 'Goal not available on this site right now.' : 'Goal could not be read.';
    return (
      <p className="note goal-line">
        {text}{' '}
        <button className="link" onClick={() => setWhy(!why)}>{why ? 'hide details' : 'details'}</button>
        {why && <span className="goal-why"> {g.error.code}: {g.error.message}</span>}
      </p>
    );
  }
  if (g.goals.length === 0 && g.parentUnchecked) {
    return <p className="note goal-line">{issueKey} has no goal of its own. Its parent {g.parentKey} could not be read, so a goal through the parent was not checked.</p>;
  }
  if (g.goals.length === 0) {
    // A new site often has no goal linked, and may have the Goals app switched off. Say how to fix it, in place.
    return (
      <div className="note goal-line">
        {issueKey} is not linked to an Atlassian goal that you can see.{' '}
        <button className="link" onClick={() => setWhy(!why)}>{why ? 'hide' : 'How to link one'}</button>
        {why && (
          <ol className="goal-how">
            <li>On {issueKey} in Jira, open the <strong>Goals</strong> field and choose a goal, or select <strong>Create goal</strong>.</li>
            <li>No Goals field? In space settings, open <strong>Fields</strong>, add <strong>Goals</strong>, then open <strong>Work types</strong>, pick this work type, select Goals and save.</li>
            <li>Field says goals are disabled by your organization? An organization admin gives users access in Atlassian Administration: <strong>Apps</strong>, <strong>Atlassian apps</strong>, <strong>Goals</strong>.</li>
            <li>Come back and load the work again. The goal shows here as soon as it is linked.</li>
          </ol>
        )}
      </div>
    );
  }
  return (
    <div className="goal-line">
      <span className="goal-label">Contributes to goal{g.goals.length > 1 ? 's' : ''}{g.via ? ` (through ${g.via})` : ''}</span>
      {g.goals.map((x) => (
        <span key={x.id ?? x.name} className="goal-chip">
          {x.url ? <button className="link" onClick={() => openUrl(x.url)}>{x.key ? `${x.key} ` : ''}{x.name}</button> : <strong>{x.name}</strong>}
          {x.archived && <small> (archived)</small>}
        </span>
      ))}
      {g.cached && (
        <small className="goal-cached" title={`Live goal check unavailable (${g.liveError?.code ?? 'unknown'}). Showing what you were last shown.`}>
          last confirmed {new Date(g.confirmedAt).toLocaleString()}
        </small>
      )}
    </div>
  );
}

const VERDICT_LABEL = {
  completed: 'Completed', partial: 'Partly done', not_completed: 'Not completed', no_linked_work: 'No linked work',
  achieved: 'Achieved', not_achieved: 'Not achieved', insufficient_evidence: 'Insufficient evidence',
};
const label = (v) => VERDICT_LABEL[v] ?? String(v ?? '').replace(/_/g, ' ');

function IssuePanel({ issueKey }) {
  const [r, setR] = useState(null);
  useEffect(() => {
    let live = true;
    call('getIssueReceipts', { issueKey }).then((x) => live && setR(x));
    return () => { live = false; };
  }, [issueKey]);

  if (!r) return <p className="note">Loading outcome receipts for {issueKey}...</p>;
  if (!r.ok) return <ErrorBox error={r.error} />;
  if (r.receipts.length === 0) {
    return (
      <div className="panel">
        <GoalLine issueKey={issueKey} />
        <p>No saved outcome receipt includes {issueKey} yet{r.partial ? ' (only part of storage was searched)' : ''}.</p>
        <p className="note">Open Apps, then Goal to Outcome Receipt, to write the promised outcome and link this work to it.</p>
      </div>
    );
  }
  return (
    <div className="panel">
      <GoalLine issueKey={issueKey} />
      {r.receipts.map((x) => {
        const trusted = x.verification.receiptVerified && x.verification.proofVerified && x.verification.everyVersionVerified !== false;
        return (
          <div className="panel-receipt" key={x.contractId}>
            <div className="issue-head">
              <strong>{x.contractName ?? x.contractId}</strong>
              <small>{x.contractId}, version {x.version} of {x.versions}{x.throughChildren ? `, covers child work of ${issueKey}` : ''}</small>
              <Pill ok={trusted} legacy={x.verification.legacy} yes="verified" no="failed its check" />
            </div>
            {!trusted && <div className="box error"><strong>Do not rely on this receipt.</strong> A stored record failed its integrity check.</div>}
            <p className="headline">{x.headline}</p>
            <div className="verdicts">
              <div className="verdict"><span>Delivery</span><strong>{label(x.verdict.delivery)}</strong>{x.delivery.completion && <small>{x.delivery.done} of {x.delivery.counted} done</small>}</div>
              <div className="verdict"><span>Outcome</span><strong>{label(x.verdict.outcome)}</strong>{x.outcome.progressToTarget && <small>{progressFromText(x.outcome.progressToTarget, x.promise?.drift?.differs ? 'current ' : '')}</small>}</div>
            </div>
            {x.promise?.drift?.differs && (
              <p className="note">The promise was changed after it was made. Against the original promise the outcome is {label(x.promise.drift.originalStatus).toLowerCase()}.</p>
            )}
            <p className="note attribution">{x.limitations[0]}</p>
          </div>
        );
      })}
    </div>
  );
}

export default function App() {
  const [place, setPlace] = useState(null);
  useEffect(() => {
    where().then(setPlace);
  }, []);
  if (place === null) return null;
  if (place.kind === 'issuePanel') return <main className="in-panel"><IssuePanel issueKey={place.issueKey} /></main>;
  return <FullApp hostShowsTitle={place.hostShowsTitle === true} />;
}

function FullApp({ hostShowsTitle = false }) {
  const [tab, setTab] = useState(0);
  const [form, setForm] = useState(INITIAL_FORM);
  const [keysText, setKeysText] = useState('');
  const [evidence, setEvidence] = useState(null);
  const [csvText, setCsvText] = useState('');
  const [csvResult, setCsvResult] = useState(null);
  const [metricSource, setMetricSource] = useState(null);
  const [preview, setPreview] = useState(null);
  const [amendments, setAmendments] = useState([]);

  return (
    <main>
      <header>
        <div className="brand">
          <svg className="brand-mark" viewBox="0 0 40 40" aria-hidden="true"><defs><linearGradient id="bm" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#4c8dff" /><stop offset="1" stopColor="#7c5cff" /></linearGradient></defs><rect width="40" height="40" rx="11" fill="url(#bm)" /><path d="M9 27l7-8 5 5 10-12" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" /><circle cx="31" cy="12" r="3" fill="#fff" /></svg>
          <div>
            {!hostShowsTitle ? <h1>Goal to Outcome Receipt</h1> : <div className="brand-name">Goal to Outcome Receipt</div>}
            <p className="brand-tag">Did the linked work ship, and did the outcome move? Two separate verdicts, never a claim of cause.</p>
          </div>
        </div>
        <nav role="tablist">
          {TABS.map((t, i) => (
            <button key={t} role="tab" aria-selected={tab === i} className={tab === i ? 'active' : ''} onClick={() => setTab(i)}>{t}</button>
          ))}
        </nav>
      </header>
      {tab === 0 && (
        <ContractTab
          form={form}
          set={setForm}
          amendments={amendments}
          setAmendments={setAmendments}
          onExample={() => {
            setForm({ ...form, ...EXAMPLE.form });
            setAmendments(EXAMPLE.amendments.map((a) => ({ ...a })));
            setCsvText(EXAMPLE.csv);
            setCsvResult(null);
            setPreview(null);
          }}
        />
      )}
      {tab === 1 && <JiraTab keysText={keysText} setKeysText={setKeysText} form={form} evidence={evidence} setEvidence={setEvidence} />}
      {tab === 2 && <CsvTab csvText={csvText} setCsvText={setCsvText} csvResult={csvResult} setCsvResult={setCsvResult} metricSource={metricSource} setMetricSource={setMetricSource} form={form} />}
      {tab === 4 && <SavedTab form={form} />}
      {tab === 3 && <ReceiptTab form={form} amendments={amendments} keysText={keysText} csvText={csvText} metricSource={metricSource} preview={preview} setPreview={setPreview} />}
    </main>
  );
}
