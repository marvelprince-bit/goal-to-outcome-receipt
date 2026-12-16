import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseSeriesCsv } from '../src/engine/index.js';
import { scenarios, toCsv } from '../demo/scenarios.js';
import { createHandlers } from '../forge-app/src/resolvers/handlers.js';
import { createReceiptHandlers } from '../forge-app/src/resolvers/receipt-handlers.js';
import { createReceiptStore, sealReceipt, verifyReceipt } from '../forge-app/src/storage/receipt-store.js';
import { fakeJira, jiraIssue, respond } from './jira-fixtures.js';
import { memoryKv } from './kv-fixture.js';

const jiraFor = (issues) =>
  fakeJira(
    Object.fromEntries(
      issues.map((i) => [
        i.key,
        respond(200, jiraIssue(i.key, { category: i.category, resolution: i.resolution, summary: i.summary, issueType: i.issueType, created: i.created })),
      ]),
    ),
  );

const inputs = (s, issues = s.issues) => ({
  contract: s.contract,
  contractDate: s.contractDate,
  subject: { id: s.id, name: s.name },
  keys: issues.map((i) => i.key),
  csvText: toCsv(s.series),
  asOf: s.asOf,
});

describe('demo scenarios: data hygiene', () => {
  it('every scenario is labelled as a demo and keys never repeat across scenarios', () => {
    assert.ok(scenarios.every((s) => s.name.startsWith('Demo:')));
    const keys = scenarios.flatMap((s) => s.issues.map((i) => i.key));
    assert.equal(new Set(keys).size, keys.length);
  });

  it('the CSV files in demo/csv match the scenario data exactly and parse cleanly', () => {
    for (const s of scenarios) {
      const text = readFileSync(new URL(`../demo/csv/${s.id}.csv`, import.meta.url), 'utf8');
      assert.equal(text, toCsv(s.series), `${s.id}.csv is out of date`);
      const parsed = parseSeriesCsv(text);
      assert.deepEqual(parsed.errors, []);
      assert.equal(parsed.rowCount, s.series.length);
    }
  });
});

describe('demo scenarios: each tells the story it claims, through the real handlers', () => {
  for (const s of scenarios) {
    it(`${s.id}: ${s.expected.delivery} and ${s.expected.outcome}`, async () => {
      const h = createHandlers({ fetchIssueRaw: jiraFor(s.issues) });
      const r = await h.previewReceipt(inputs(s));
      assert.equal(r.ok, true, JSON.stringify(r.error));
      assert.equal(r.receipt.verdict.delivery, s.expected.delivery);
      assert.equal(r.receipt.verdict.outcome, s.expected.outcome);
      if (s.expected.progress !== undefined) assert.ok(Math.abs(r.receipt.outcome.progress - s.expected.progress) < 1e-9);
      if (s.expected.excluded !== undefined) assert.equal(r.receipt.delivery.excluded, s.expected.excluded);
      assert.equal(r.receipt.limitations[0], r.receipt.attribution);
      assert.equal(verifyReceipt(sealReceipt({ ...r.receipt, version: 1, receiptId: `contract:${s.id}:v1` })).ok, true);
      assert.equal(verifyReceipt({ ...r.receipt, version: 1, receiptId: `contract:${s.id}:v1` }).ok, false, 'an unsealed receipt must not verify');
    });
  }

  it('DEMO-RET headline is the honest one', async () => {
    const s = scenarios.find((x) => x.id === 'DEMO-RET');
    const r = await createHandlers({ fetchIssueRaw: jiraFor(s.issues) }).previewReceipt(inputs(s));
    assert.equal(r.receipt.headline, 'Linked work is complete; the target outcome was not observed.');
  });

  it('DEMO-SUP refuses to judge and says why', async () => {
    const s = scenarios.find((x) => x.id === 'DEMO-SUP');
    const r = await createHandlers({ fetchIssueRaw: jiraFor(s.issues) }).previewReceipt(inputs(s));
    assert.ok(r.receipt.outcome.reasons.some((x) => /observation window has data in 2 months/.test(x)));
    assert.ok(r.receipt.limitations.some((x) => x.startsWith('Insufficient evidence:')));
    assert.equal(r.receipt.outcome.progress, null);
  });

  it('DEMO-ACT flags the pre-existing trend in the limitations', async () => {
    const s = scenarios.find((x) => x.id === 'DEMO-ACT');
    const r = await createHandlers({ fetchIssueRaw: jiraFor(s.issues) }).previewReceipt(inputs(s));
    assert.equal(r.receipt.outcome.preexistingTrend.flagged, true);
    assert.ok(r.receipt.limitations.some((x) => /already moving toward the target/.test(x)));
  });

  it('DEMO-CAN excludes the cancelled ticket from the count', async () => {
    const s = scenarios.find((x) => x.id === 'DEMO-CAN');
    const r = await createHandlers({ fetchIssueRaw: jiraFor(s.issues) }).previewReceipt(inputs(s));
    assert.equal(r.receipt.delivery.total, 3);
    assert.equal(r.receipt.delivery.excluded, 1);
  });
});

describe('demo: append only history over time (DEMO-RET)', () => {
  it('partly delivered becomes v1, finished work becomes v2, v1 is untouched', async () => {
    const s = scenarios.find((x) => x.id === 'DEMO-RET');
    const kv = memoryKv();
    const store = createReceiptStore(kv);
    const stamp = (iso) => () => new Date(iso);
    const run = async (issues, nowIso) => {
      const handlers = createHandlers({ fetchIssueRaw: jiraFor(issues) });
      return createReceiptHandlers({ preview: handlers.previewReceipt, store, now: stamp(nowIso) }).saveReceipt(inputs(s, issues));
    };

    const v1 = await run(s.issuesEarlier, '2026-10-01T12:00:00.000Z');
    assert.equal(v1.receipt.version, 1);
    assert.equal(v1.receipt.verdict.delivery, s.expected.earlierDelivery);
    assert.equal(v1.receipt.headline, 'Linked work is partly complete; the target outcome was not observed.');
    const v1Json = JSON.stringify(await kv.get(`receipt:contract:${s.id}:v1`));

    const v2 = await run(s.issues, '2026-10-15T12:00:00.000Z');
    assert.equal(v2.created, true);
    assert.equal(v2.receipt.version, 2);
    assert.equal(v2.receipt.supersedes, `contract:${s.id}:v1`);
    assert.equal(v2.receipt.verdict.delivery, 'completed');
    assert.equal(JSON.stringify(await kv.get(`receipt:contract:${s.id}:v1`)), v1Json);

    const again = await run(s.issues, '2026-10-16T12:00:00.000Z');
    assert.equal(again.created, false);

    const history = await store.history({ type: 'contract', id: s.id });
    assert.deepEqual(history.receipts.map((r) => r.version), [1, 2]);
    assert.equal(history.allVerified, true);
  });
});
