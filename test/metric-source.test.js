import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildCountSeries, parseSeriesCsv, rowsToCsvText, validateMetricSource } from '../src/engine/index.js';
import { createHandlers } from '../forge-app/src/resolvers/handlers.js';
import { fakeJira, jiraIssue, respond } from './jira-fixtures.js';

const src = (o = {}) => ({ type: 'jira_count', jql: 'project = SUP AND type = Bug', dateField: 'created', bucket: 'week', from: '2026-10-05', to: '2026-12-13', ...o });
const at = (d) => `${d}T09:30:00.000-0600`;

describe('metric source: validation', () => {
  it('accepts a well formed source and trims the JQL', () => {
    const v = validateMetricSource(src({ jql: '  project = SUP  ' }));
    assert.equal(v.ok, true);
    assert.equal(v.source.jql, 'project = SUP');
  });
  it('rejects ORDER BY, bad fields, bad dates, reversed range and oversize range', () => {
    assert.equal(validateMetricSource(src({ jql: 'project = SUP ORDER BY created' })).ok, false);
    assert.equal(validateMetricSource(src({ dateField: 'updated' })).ok, false);
    assert.equal(validateMetricSource(src({ bucket: 'month' })).ok, false);
    assert.equal(validateMetricSource(src({ from: '2026-02-30' })).ok, false);
    assert.equal(validateMetricSource(src({ from: '2026-12-14', to: '2026-12-01' })).ok, false);
    assert.equal(validateMetricSource(src({ from: '2018-01-01', to: '2026-12-13' })).ok, false);
    assert.equal(validateMetricSource(null).ok, false);
    assert.equal(validateMetricSource(src({ type: 'sql' })).ok, false);
    assert.equal(validateMetricSource(src({ jql: '' })).ok, false);
  });
});

describe('metric source: weekly counts', () => {
  it('counts per Monday to Sunday week, keeps empty weeks as zero, and drops weeks that are not over', () => {
    // 2026-10-05 is a Monday. Weeks start 10-05, 10-12, 10-19 ...
    const dates = [at('2026-10-05'), at('2026-10-11'), at('2026-10-12'), at('2026-10-26'), at('2026-10-27'), at('2026-10-28')];
    const r = buildCountSeries({ dates, source: src({ to: '2026-11-01' }), asOf: '2026-12-18' });
    assert.equal(r.ok, true);
    assert.deepEqual(r.rows, [
      { date: '2026-10-05', value: 2 },
      { date: '2026-10-12', value: 1 },
      { date: '2026-10-19', value: 0 },
      { date: '2026-10-26', value: 3 },
    ]);
    assert.equal(r.issuesMatched, 6);
    assert.equal(r.issuesCounted, 6);
  });
  it('treats the day of asOf as not finished, so the current week is left out', () => {
    const dates = [at('2026-12-07'), at('2026-12-14')];
    const r = buildCountSeries({ dates, source: src({ from: '2026-12-07', to: '2026-12-20' }), asOf: '2026-12-18' });
    assert.equal(r.ok, true);
    assert.deepEqual(r.rows, [{ date: '2026-12-07', value: 1 }]);
    assert.equal(r.issuesOutsideCompletePeriods, 1);
  });
  it('a week that began before `from` is not counted as a partial week', () => {
    const dates = [at('2026-10-07'), at('2026-10-13')];
    const r = buildCountSeries({ dates, source: src({ from: '2026-10-07', to: '2026-10-24' }), asOf: '2026-12-18' });
    assert.deepEqual(r.rows.map((x) => x.date), ['2026-10-12']);
    assert.equal(r.rows[0].value, 1);
  });
  it('refuses a query that matches nothing, unreadable dates, and a range with no complete period', () => {
    assert.equal(buildCountSeries({ dates: [], source: src(), asOf: '2026-12-18' }).ok, false);
    assert.match(buildCountSeries({ dates: ['not a date'], source: src(), asOf: '2026-12-18' }).errors[0], /could not be read/);
    assert.equal(buildCountSeries({ dates: [at('2026-12-15')], source: src({ from: '2026-12-14', to: '2026-12-20' }), asOf: '2026-12-18' }).ok, false);
  });
  it('daily buckets count each day', () => {
    const r = buildCountSeries({ dates: [at('2026-11-02'), at('2026-11-02'), at('2026-11-04')], source: src({ bucket: 'day', from: '2026-11-02', to: '2026-11-04' }), asOf: '2026-12-18' });
    assert.deepEqual(r.rows, [{ date: '2026-11-02', value: 2 }, { date: '2026-11-03', value: 0 }, { date: '2026-11-04', value: 1 }]);
  });
  it('produces a series the CSV parser accepts, with the same hash as a pasted copy of it', () => {
    const r = buildCountSeries({ dates: [at('2026-10-05'), at('2026-10-14')], source: src({ to: '2026-10-18' }), asOf: '2026-12-18' });
    const a = parseSeriesCsv(rowsToCsvText(r.rows));
    const b = parseSeriesCsv('date,value\n2026-10-05,1\n2026-10-12,1\n');
    assert.deepEqual(a.errors, []);
    assert.equal(a.hash, b.hash);
  });
});

const contract = {
  direction: 'decrease',
  cadence: 'weekly',
  baseline: { start: '2026-10-05', end: '2026-10-25' },
  observation: { start: '2026-10-26', end: '2026-11-15' },
  target: { value: 3 },
};
const datesFor = () => [
  // baseline: 5 bugs a week for three weeks; observation: 2 a week for three weeks
  ...['2026-10-05', '2026-10-06', '2026-10-07', '2026-10-08', '2026-10-09', '2026-10-12', '2026-10-13', '2026-10-14', '2026-10-15', '2026-10-16', '2026-10-19', '2026-10-20', '2026-10-21', '2026-10-22', '2026-10-23'],
  ...['2026-10-26', '2026-10-27', '2026-11-02', '2026-11-03', '2026-11-09', '2026-11-10'],
].map(at);

function page(dates, { status = 200, isLast = true, nextPageToken } = {}) {
  return respond(status, { issues: dates.map((d, i) => ({ key: `SUP-${i + 1}`, fields: { created: d } })), isLast, ...(nextPageToken ? { nextPageToken } : {}) });
}

describe('handlers: a metric source replaces the pasted CSV', () => {
  const issueMap = { 'SUP-1': respond(200, jiraIssue('SUP-1')) };
  const make = (searchPageRaw) => createHandlers({ fetchIssueRaw: fakeJira(issueMap), searchPageRaw, now: () => new Date('2026-12-18T12:00:00Z') });
  const base = { subject: { id: 'BUGS-1', name: 'Fewer support bugs' }, contract, contractDate: '2026-10-01', keys: ['SUP-1'], asOf: '2026-12-18', metricSource: src({ from: '2026-10-05', to: '2026-11-15' }) };

  it('pulls the series itself, scores it with the unchanged engine, and reports where the data came from', async () => {
    const h = make(async () => page(datesFor()));
    const r = await h.previewReceipt(base);
    assert.equal(r.ok, true);
    assert.equal(r.receipt.outcome.baseline.value, 5);
    assert.equal(r.receipt.outcome.observation.mean, 2);
    assert.equal(r.receipt.verdict.outcome, 'achieved');
    assert.equal(r.dataSource.issuesMatched, 21);
    assert.equal(r.dataSource.periods, 6);
    assert.match(r.dataSource.note, /as the person who ran it/);
  });

  it('gives the same receipt fingerprint as pasting the identical series', async () => {
    const h = make(async () => page(datesFor()));
    const a = await h.previewReceipt(base);
    const csvText = 'date,value\n2026-10-05,5\n2026-10-12,5\n2026-10-19,5\n2026-10-26,2\n2026-11-02,2\n2026-11-09,2\n';
    const b = await h.previewReceipt({ ...base, metricSource: undefined, csvText });
    assert.equal(a.receipt.dataset.hash, b.receipt.dataset.hash);
    assert.equal(a.receipt.fingerprint, b.receipt.fingerprint);
  });

  it('the browser cannot override the pulled data: when a source is given, pasted CSV is ignored', async () => {
    const h = make(async () => page(datesFor()));
    const r = await h.previewReceipt({ ...base, csvText: 'date,value\n2026-10-05,1\n2026-10-12,1\n2026-10-19,1\n2026-10-26,1\n2026-11-02,1\n2026-11-09,1\n' });
    assert.equal(r.receipt.outcome.baseline.value, 5);
  });

  it('reads every page, and sends an exclusive upper bound on the day after `to`, so the last day is not lost', async () => {
    const seen = [];
    const all = datesFor();
    const h = make(async (jql, token, field) => {
      seen.push({ jql, token, field });
      return token ? page(all.slice(9), { isLast: true }) : page(all.slice(0, 9), { isLast: false, nextPageToken: 'T2' });
    });
    const r = await h.pullMetric({ metricSource: src({ from: '2026-10-05', to: '2026-11-15' }), asOf: '2026-12-18' });
    assert.equal(r.ok, true);
    assert.equal(r.dataSource.issuesMatched, 21);
    assert.equal(seen.length, 2);
    assert.equal(seen[1].token, 'T2');
    assert.match(seen[0].jql, /^\(project = SUP AND type = Bug\) AND created >= "2026-10-05" AND created < "2026-11-16" ORDER BY created ASC$/);
  });

  it('uses the resolution date field for a "resolved" measure', async () => {
    let field;
    const h = make(async (j, t, f) => {
      field = f;
      return respond(200, { issues: datesFor().map((d) => ({ key: 'SUP-1', fields: { resolutiondate: d } })), isLast: true });
    });
    const r = await h.pullMetric({ metricSource: src({ dateField: 'resolved', from: '2026-10-05', to: '2026-11-15' }), asOf: '2026-12-18' });
    assert.equal(field, 'resolutiondate');
    assert.equal(r.ok, true);
  });

  it('fails clearly, never with a made up series, when Jira refuses, errors, is unreachable or the query is wrong', async () => {
    const run = (fn) => make(fn).pullMetric({ metricSource: base.metricSource, asOf: '2026-12-18' });
    assert.equal((await run(async () => respond(400, { errorMessages: ['Field "foo" does not exist.'] }))).error.code, 'JQL_INVALID');
    assert.equal((await run(async () => respond(403, {}))).error.code, 'JIRA_FORBIDDEN');
    assert.equal((await run(async () => respond(500, {}))).error.code, 'JIRA_ERROR');
    assert.equal((await run(async () => { throw new Error('socket'); })).error.code, 'JIRA_UNREACHABLE');
    assert.equal((await run(async () => page([]))).error.code, 'METRIC_SERIES_INVALID');
    assert.equal((await run(async () => respond(200, 'not json'))).error.code, 'JIRA_ERROR');
  });

  it('refuses to truncate: more than 5000 matches is an error', async () => {
    const big = Array.from({ length: 100 }, () => at('2026-10-05'));
    let n = 0;
    const h = make(async () => { n += 1; return page(big, { isLast: false, nextPageToken: `T${n}` }); });
    const r = await h.pullMetric({ metricSource: base.metricSource, asOf: '2026-12-18' });
    assert.equal(r.error.code, 'METRIC_TOO_LARGE');
  });

  it('an invalid source is reported with its problems', async () => {
    const r = await make(async () => page(datesFor())).pullMetric({ metricSource: src({ jql: 'x ORDER BY y' }), asOf: '2026-12-18' });
    assert.equal(r.error.code, 'METRIC_SOURCE_INVALID');
    assert.ok(r.error.problems.length > 0);
  });

  it('is unavailable, not silently empty, when the backend has no search function', async () => {
    const r = await createHandlers({ fetchIssueRaw: fakeJira(issueMap) }).pullMetric({ metricSource: base.metricSource });
    assert.equal(r.error.code, 'BACKEND_UNAVAILABLE');
  });
});

import { createReceiptHandlers } from '../forge-app/src/resolvers/receipt-handlers.js';
import { createReceiptStore } from '../forge-app/src/storage/receipt-store.js';
import { memoryKv } from './kv-fixture.js';

describe('a saved receipt keeps where its Jira data came from', () => {
  const issueMap = { 'SUP-1': respond(200, jiraIssue('SUP-1')) };
  async function setup() {
    const kv = memoryKv();
    const store = createReceiptStore(kv);
    const base = createHandlers({ fetchIssueRaw: fakeJira(issueMap), searchPageRaw: async () => page(datesFor()), now: () => new Date('2026-12-18T12:00:00Z') });
    const h = createReceiptHandlers({ preview: (p) => base.previewAmendedReceipt(p), store, canViewIssues: Object.assign(async () => ({ ok: true, allowed: true }), { metricSources: async () => ({ ok: true, allowed: true }) }), now: () => new Date('2026-12-18T12:00:00Z') });
    return { kv, store, h };
  }
  const payload = {
    subject: { id: 'BUGS-1', name: 'Fewer support bugs' },
    versions: [{ approvedAt: '2026-10-01T12:00:00Z', contract }],
    contractDate: '2026-10-01',
    keys: ['SUP-1'],
    asOf: '2026-12-18',
    metricSource: src({ from: '2026-10-05', to: '2026-11-15' }),
  };

  it('seals the query inside the saved version and says it matches the receipt data fingerprint', async () => {
    const { h } = await setup();
    const saved = await h.saveReceipt(payload);
    assert.equal(saved.ok, true);
    assert.equal(saved.created, true);
    const got = await h.getSavedReceipt({ subjectId: 'BUGS-1', version: 1 });
    assert.equal(got.ok, true);
    assert.equal(got.dataSource.jql, 'project = SUP AND type = Bug');
    assert.equal(got.dataSource.issuesMatched, 21);
    assert.equal(got.dataSource.asOf, '2026-12-18');
    assert.equal(got.dataSource.sealed, true);
    assert.equal(got.dataSource.matchesReceipt, true);
  });

  it('the source lives inside the sealed record, not under a separate key, and the version still verifies', async () => {
    const { kv, store, h } = await setup();
    await h.saveReceipt(payload);
    assert.equal([...kv.data.keys()].some((k) => k.endsWith(':v1:source')), false);
    const hist = await store.history({ type: 'contract', id: 'BUGS-1' });
    assert.equal(hist.allVerified, true);
    assert.equal(hist.proofs.every((p) => p.ok), true);
    assert.equal(hist.sources.length, 1);
    assert.equal(hist.sources[0].sealed, true);
  });

  it('saving the identical receipt again adds nothing', async () => {
    const { store, h } = await setup();
    await h.saveReceipt(payload);
    const again = await h.saveReceipt(payload);
    assert.equal(again.created, false);
    assert.equal((await store.history({ type: 'contract', id: 'BUGS-1' })).receipts.length, 1);
  });

  it('a pasted CSV receipt has no source note', async () => {
    const { h } = await setup();
    const csvText = 'date,value\n2026-10-05,5\n2026-10-12,5\n2026-10-19,5\n2026-10-26,2\n2026-11-02,2\n2026-11-09,2\n';
    const { metricSource: _m, ...rest } = payload;
    assert.equal((await h.saveReceipt({ ...rest, csvText })).ok, true);
    assert.equal((await h.getSavedReceipt({ subjectId: 'BUGS-1', version: 1 })).dataSource, null);
  });

  it('changing the stored query, range or counts makes the version fail verification and the source stop matching', async () => {
    for (const change of [{ jql: 'project = OTHER' }, { from: '2026-09-01' }, { issuesMatched: 3 }, { asOf: '2026-12-19' }]) {
      const { kv, store, h } = await setup();
      await h.saveReceipt(payload);
      const key = [...kv.data.keys()].find((k) => k.endsWith(':v1'));
      const rec = kv.data.get(key);
      kv.data.set(key, { ...rec, dataSource: { ...rec.dataSource, ...change } });
      const hist = await store.history({ type: 'contract', id: 'BUGS-1' });
      assert.equal(hist.allVerified, false, JSON.stringify(change));
      assert.equal((await h.getSavedReceipt({ subjectId: 'BUGS-1', version: 1 })).dataSource?.matchesReceipt ?? false, false);
    }
  });

  it('removing the sealed source from a version also fails verification', async () => {
    const { kv, store, h } = await setup();
    await h.saveReceipt(payload);
    const key = [...kv.data.keys()].find((k) => k.endsWith(':v1'));
    const { dataSource: _d, ...rest } = kv.data.get(key);
    kv.data.set(key, rest);
    assert.equal((await store.history({ type: 'contract', id: 'BUGS-1' })).allVerified, false);
  });

  it('a version saved before sealing (a loose note beside it) is shown as a note, never as sealed', async () => {
    const { kv, store, h } = await setup();
    const { metricSource: _m, ...rest } = payload;
    const csvText = 'date,value\n2026-10-05,5\n2026-10-12,5\n2026-10-19,5\n2026-10-26,2\n2026-11-02,2\n2026-11-09,2\n';
    await h.saveReceipt({ ...rest, csvText });
    const rec = kv.data.get([...kv.data.keys()].find((k) => k.endsWith(':v1')));
    await store.putDataSource({ type: 'contract', id: 'BUGS-1' }, 1, { type: 'jira_count', jql: 'project = SUP', dateField: 'created', bucket: 'week', from: '2026-10-05', to: '2026-11-15', datasetHash: rec.dataset.hash }, '2026-12-18T09:00:00.000Z');
    const got = await h.getSavedReceipt({ subjectId: 'BUGS-1', version: 1 });
    assert.equal(got.dataSource.sealed, false);
    assert.equal(got.dataSource.matchesReceipt, true);
  });
});
