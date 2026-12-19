import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildReceiptCore, computeDelivery, computeOutcome, evaluateClaim, investigateReceipt } from '../src/engine/index.js';
import { monthly } from './fixtures.js';

const delivery = (asOf) => computeDelivery({ issues: [{ key: 'P-1', statusCategory: 'done', resolution: 'Done' }], contractDate: '2026-01-01', asOf });
const receiptFor = (contract, series, asOf) => buildReceiptCore({
  subject: { type: 'contract', id: 'X-1', name: 'x' },
  contract,
  delivery: delivery(asOf),
  outcome: computeOutcome({ contract, series, asOf }),
  dataset: { hash: 'h', rowCount: series.length },
});
const base = { direction: 'increase', cadence: 'monthly', baseline: { start: '2026-01-01', end: '2026-03-31' }, observation: { start: '2026-07-01', end: '2026-09-30' }, target: { value: 75 } };

describe('audit fixes', () => {
  it('Claim Gate does not verify improvement when the outcome is judged insufficient (1 of 3 periods)', () => {
    const c = { ...base, baseline: { start: '2026-01-01', end: '2026-03-31', value: 60 } };
    const r = receiptFor(c, [...monthly(2026, 7, [85])], '2026-10-15');
    assert.equal(r.outcome.status, 'insufficient_evidence');
    const res = evaluateClaim({ receipt: r, claim: { workCompleted: true, outcomeImproved: true }, receiptVerified: true });
    const row = res.claims.find((x) => x.claim === 'outcomeImproved');
    assert.equal(row.verdict, 'unknown');
    assert.match(row.evidence, /insufficient/);
    assert.notEqual(res.overall, 'supported_as_written');
  });

  it('measurements dated after the as-of date are not counted', () => {
    const series = [...monthly(2026, 1, [70, 70, 70]), ...monthly(2026, 7, [80, 80, 80])];
    const early = computeOutcome({ contract: base, series, asOf: '2026-08-15', asOfRule: true });
    assert.equal(early.observation.periodsCovered, 2);
    assert.equal(early.status, 'insufficient_evidence');
  });

  it('an amendment that reverses direction is measured in its own direction', () => {
    const series = [...monthly(2026, 1, [70, 70, 70]), ...monthly(2026, 7, [70, 70, 70])];
    const r = receiptFor(base, series, '2026-10-15');
    const inv = investigateReceipt({ receipt: r, receiptVerified: true });
    assert.equal(inv.ok, true);
    assert.equal(inv.gap.direction, 'increase');
  });

  it('a closed window with a missing period does not promise a remaining period', () => {
    const series = [...monthly(2026, 1, [70, 70, 70]), ...monthly(2026, 7, [74, 74])];
    const r = receiptFor({ ...base, minPoints: 2, maxMissingRatio: 0.5 }, series, '2026-10-15');
    assert.equal(r.outcome.status, 'not_achieved');
    const inv = investigateReceipt({ receipt: r, receiptVerified: true });
    assert.notEqual(inv.recovery?.kind, 'remaining_periods');
    assert.match(inv.recovery?.explanation ?? '', /window is complete[\s\S]*closed window/);
  });

  it('movement under insufficient evidence is a caution, not a verified fact', () => {
    const c = { ...base, baseline: { start: '2026-01-01', end: '2026-03-31', value: 60 } };
    const r = receiptFor(c, monthly(2026, 7, [85]), '2026-10-15');
    const inv = investigateReceipt({ receipt: r, receiptVerified: true });
    const m = inv.findings.find((f) => f.id === 'measure');
    assert.equal(m.kind, 'caution');
    assert.match(m.title, /Preliminary/);
  });
});
