import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createReceiptStore } from '../forge-app/src/storage/receipt-store.js';
import { buildReceiptCore, computeDelivery, computeOutcome } from '../src/engine/index.js';
import { retention } from './fixtures.js';
import { memoryKv } from './kv-fixture.js';

const src = readFileSync(new URL('../forge-app/src/storage/receipt-store.js', import.meta.url), 'utf8');
describe('evidence acquisition log', () => {
  it('is stored as one create-only record per acquisition, not one shared list', () => {
    assert.match(src, /acqKey\(s\.subject, n\)/);
    assert.doesNotMatch(src, /kv\.set\(acqKey\(s\.subject\),/);
  });
  it('the history handler checks the reader against the origins in the log too', () => {
    const h = readFileSync(new URL('../forge-app/src/resolvers/receipt-handlers.js', import.meta.url), 'utf8');
    assert.match(h, /distinctSources\(\[\.\.\.\(h\.acquisitions/);
  });
});

const core = () => buildReceiptCore({
  subject: { type: 'contract', id: 'RET-1', name: 'Improve retention' },
  contract: retention.contract,
  delivery: computeDelivery({ issues: [{ key: 'PROJ-1', statusCategory: 'done', resolution: 'Done' }], contractDate: '2026-01-01', asOf: retention.asOf }),
  outcome: computeOutcome({ contract: retention.contract, series: retention.series, asOf: retention.asOf }),
  dataset: { hash: 'h1', rowCount: retention.series.length },
});
const jq = (q) => ({ type: 'jira', jql: q, dateField: 'created', bucket: 'month', from: '2026-01-01', to: '2026-03-31', datasetHash: 'h1' });

describe('acquisition log behaviour', () => {
  it('two simultaneous source changes are both kept, each as its own record', async () => {
    const kv = memoryKv();
    const store = createReceiptStore(kv);
    assert.equal((await store.append(core(), '2026-04-01T00:00:00Z', null, jq('project = A'))).ok, true);
    const [a, b] = await Promise.all([
      store.append(core(), '2026-04-02T00:00:00Z', null, jq('project = B')),
      store.append(core(), '2026-04-02T00:00:00Z', null, jq('project = C')),
    ]);
    assert.equal(a.created, false);
    assert.equal(b.created, false);
    const h = await store.history({ type: 'contract', id: 'RET-1' });
    assert.equal(h.acquisitions.length, 2);
    assert.deepEqual(h.acquisitions.map((x) => x.source.jql).sort(), ['project = B', 'project = C']);
  });
});
