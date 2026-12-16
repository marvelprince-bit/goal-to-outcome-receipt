import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ATTRIBUTION_NOTE,
  ContractError,
  DELIVERY_STATUS,
  OUTCOME_STATUS,
  buildReceiptCore,
  computeDelivery,
  computeOutcome,
  expectedPoints,
  nextReceiptVersion,
  parseISODate,
  parseSeriesCsv,
} from '../src/engine/index.js';
import { cancellations, retention } from './fixtures.js';

const issue = (key, statusCategory, extra = {}) => ({ key, statusCategory, ...extra });
const DELIVERY_ARGS = { contractDate: '2026-01-01', asOf: '2026-10-15' };

describe('dates', () => {
  it('rejects impossible calendar dates', () => {
    assert.equal(parseISODate('2026-02-30'), null);
    assert.equal(parseISODate('2026-13-01'), null);
    assert.equal(parseISODate('26-01-01'), null);
    assert.notEqual(parseISODate('2028-02-29'), null);
    assert.equal(parseISODate('2027-02-29'), null);
  });

  it('counts expected points per cadence', () => {
    const s = parseISODate('2026-07-01');
    const e = parseISODate('2026-09-30');
    assert.equal(expectedPoints('monthly', s, e), 3);
    assert.equal(expectedPoints('daily', s, e), 92);
    assert.equal(expectedPoints('weekly', s, e), 14);
    assert.equal(expectedPoints('monthly', parseISODate('2026-11-15'), parseISODate('2027-02-10')), 4);
  });
});

describe('computeDelivery', () => {
  it('completed when every counted item is done', () => {
    const d = computeDelivery({ issues: [issue('A-1', 'done'), issue('A-2', 'done')], ...DELIVERY_ARGS });
    assert.equal(d.status, DELIVERY_STATUS.COMPLETED);
    assert.equal(d.completionRatio, 1);
  });

  it('partial, not completed, and no linked work', () => {
    assert.equal(
      computeDelivery({ issues: [issue('A-1', 'done'), issue('A-2', 'new')], ...DELIVERY_ARGS }).status,
      DELIVERY_STATUS.PARTIAL,
    );
    assert.equal(
      computeDelivery({ issues: [issue('A-1', 'new'), issue('A-2', 'indeterminate')], ...DELIVERY_ARGS }).status,
      DELIVERY_STATUS.NOT_COMPLETED,
    );
    const none = computeDelivery({ issues: [], ...DELIVERY_ARGS });
    assert.equal(none.status, DELIVERY_STATUS.NO_LINKED_WORK);
    assert.equal(none.completionRatio, null);
  });

  it('leaves cancelled and duplicate work out of the count', () => {
    const d = computeDelivery({
      issues: [
        issue('A-1', 'done', { resolution: 'Done' }),
        issue('A-2', 'done', { resolution: "Won't Do" }),
        issue('A-3', 'done', { resolution: 'Duplicate' }),
      ],
      ...DELIVERY_ARGS,
    });
    assert.equal(d.total, 1);
    assert.equal(d.excluded, 2);
    assert.equal(d.status, DELIVERY_STATUS.COMPLETED);
  });

  it('counts scope added after the contract date and open items past due', () => {
    const d = computeDelivery({
      issues: [
        issue('A-1', 'done', { createdAt: '2025-12-01T10:00:00.000+0000' }),
        issue('A-2', 'new', { createdAt: '2026-03-01T09:00:00.000+0000', dueDate: '2026-06-01' }),
        issue('A-3', 'done', { createdAt: '2026-04-01', dueDate: '2026-05-01' }),
      ],
      ...DELIVERY_ARGS,
    });
    assert.equal(d.addedAfterContract, 2);
    assert.equal(d.overdueOpen, 1);
  });

  it('rejects bad input', () => {
    assert.throws(() => computeDelivery({ issues: 'x', contractDate: 'bad', asOf: '2026-10-15' }), ContractError);
  });
});

describe('parseSeriesCsv', () => {
  it('parses a valid file and sorts by date', () => {
    const r = parseSeriesCsv('date,value\n2026-02-01,5\n2026-01-01,4.5\n');
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.rows, [
      { date: '2026-01-01', value: 4.5 },
      { date: '2026-02-01', value: 5 },
    ]);
    assert.equal(r.rowCount, 2);
    assert.match(r.hash, /^[0-9a-f]{64}$/);
  });

  it('handles a byte order mark, Windows line endings, blank lines and header case', () => {
    const r = parseSeriesCsv('﻿Date,Value\r\n2026-01-01,1\r\n\r\n2026-02-01,2\r\n');
    assert.deepEqual(r.errors, []);
    assert.equal(r.rowCount, 2);
  });

  it('the hash ignores row order but changes when a value changes', () => {
    const a = parseSeriesCsv('date,value\n2026-01-01,1\n2026-02-01,2\n');
    const b = parseSeriesCsv('date,value\n2026-02-01,2\n2026-01-01,1\n');
    const c = parseSeriesCsv('date,value\n2026-01-01,1\n2026-02-01,3\n');
    assert.equal(a.hash, b.hash);
    assert.notEqual(a.hash, c.hash);
  });

  it('reports every bad row with its line number and gives no hash', () => {
    const r = parseSeriesCsv('date,value\n2026-01-01,1\nnot-a-date,2\n2026-03-01,abc\n2026-01-01,9\n2026-04-01\n');
    assert.equal(r.hash, null);
    assert.equal(r.errors.length, 4);
    assert.match(r.errors[0], /Line 3/);
    assert.match(r.errors[1], /Line 4/);
    assert.match(r.errors[2], /Line 5: duplicate date/);
    assert.match(r.errors[3], /Line 6: expected 2 columns/);
  });

  it('rejects a wrong header, an empty file, and a file with only a header', () => {
    assert.match(parseSeriesCsv('day,amount\n2026-01-01,1').errors[0], /header must be exactly/);
    assert.deepEqual(parseSeriesCsv('   \n').errors, ['The file is empty.']);
    assert.deepEqual(parseSeriesCsv('date,value\n').errors, ['The file has no data rows.']);
  });

  it('rejects percent signs and thousands separators rather than guessing', () => {
    const r = parseSeriesCsv('date,value\n2026-01-01,12%\n2026-02-01,"1,200"\n');
    assert.ok(r.errors.length >= 1);
    assert.equal(r.hash, null);
  });

  it('feeds straight into the outcome engine', () => {
    const csv = [
      'date,value',
      '2026-01-01,20',
      '2026-02-01,20',
      '2026-03-01,20',
      '2026-07-01,12',
      '2026-08-01,12',
      '2026-09-01,12',
    ].join('\n');
    const parsed = parseSeriesCsv(csv);
    const r = computeOutcome({ contract: cancellations.contract, series: parsed.rows, asOf: cancellations.asOf });
    assert.equal(r.status, OUTCOME_STATUS.ACHIEVED);
  });
});

function makeCore(scenario, issues, hash = 'h1', asOf = scenario.asOf) {
  const outcome = computeOutcome({ contract: scenario.contract, series: scenario.series, asOf });
  const delivery = computeDelivery({ issues, contractDate: '2026-01-01', asOf });
  return buildReceiptCore({
    subject: { type: 'goal', id: 'G-1', name: 'Illustrative goal' },
    contract: scenario.contract,
    delivery,
    outcome,
    dataset: { hash, rowCount: scenario.series.length },
  });
}

const allDone = [issue('A-1', 'done'), issue('A-2', 'done')];

describe('receipts', () => {
  it('delivered but target missed: the headline says so and attribution is never claimed', () => {
    const core = makeCore(retention, allDone);
    assert.deepEqual(core.verdict, { delivery: 'completed', outcome: 'not_achieved' });
    assert.equal(core.headline, 'Linked work is complete; the target outcome was not observed.');
    assert.equal(core.attribution, ATTRIBUTION_NOTE);
    assert.equal(core.limitations[0], ATTRIBUTION_NOTE);
    assert.ok(core.limitations.some((l) => /Small sample: the verdict rests on 3/.test(l)));
  });

  it('delivered and target met', () => {
    const core = makeCore(cancellations, allDone);
    assert.equal(core.headline, 'Linked work is complete; the target outcome was observed.');
  });

  it('insufficient evidence carries the reasons into the limitations', () => {
    const scenario = { ...retention, series: retention.series.slice(0, 4) };
    const core = makeCore(scenario, allDone);
    assert.equal(core.verdict.outcome, 'insufficient_evidence');
    assert.match(core.headline, /evidence is not yet sufficient/);
    assert.ok(core.limitations.some((l) => l.startsWith('Insufficient evidence:')));
  });

  it('target met although the work is not delivered is called out as such', () => {
    const core = makeCore(cancellations, [issue('A-1', 'new')]);
    assert.equal(core.headline, 'Linked work is not complete; the target outcome was observed.');
  });

  it('first receipt is version 1 and frozen', () => {
    const { receipt, created } = nextReceiptVersion([], makeCore(retention, allDone), '2026-10-15T12:00:00Z');
    assert.equal(created, true);
    assert.equal(receipt.version, 1);
    assert.equal(receipt.receiptId, 'goal:G-1:v1');
    assert.equal(receipt.supersedes, null);
    assert.throws(() => {
      receipt.headline = 'edited';
    }, TypeError);
    assert.throws(() => {
      receipt.outcome.status = 'achieved';
    }, TypeError);
  });

  it('identical inputs do not create a new version, even if the as-of date moves', () => {
    const first = nextReceiptVersion([], makeCore(retention, allDone), '2026-10-15T12:00:00Z').receipt;
    const again = nextReceiptVersion([first], makeCore(retention, allDone, 'h1', '2026-10-20'), '2026-10-20T12:00:00Z');
    assert.equal(again.created, false);
    assert.equal(again.receipt, first);
  });

  it('a changed dataset creates version 2 and leaves version 1 untouched', () => {
    const v1 = nextReceiptVersion([], makeCore(retention, allDone, 'h1'), '2026-10-15T12:00:00Z').receipt;
    const updated = makeCore(retention, allDone, 'h2');
    const { receipt: v2, created } = nextReceiptVersion([v1], updated, '2026-11-01T12:00:00Z');
    assert.equal(created, true);
    assert.equal(v2.version, 2);
    assert.equal(v2.supersedes, 'goal:G-1:v1');
    assert.equal(v1.dataset.hash, 'h1');
    assert.equal(v2.dataset.hash, 'h2');
    assert.notEqual(v1.fingerprint, v2.fingerprint);
  });

  it('changed delivery also creates a new version', () => {
    const v1 = nextReceiptVersion([], makeCore(retention, [issue('A-1', 'new')]), '2026-10-15T12:00:00Z').receipt;
    const { created } = nextReceiptVersion([v1], makeCore(retention, allDone), '2026-10-16T12:00:00Z');
    assert.equal(created, true);
  });
});
