// Writes receipts with the real v5 code and dumps the raw storage, so new code can be tested against true legacy data.
const root = process.argv[2];
const out = process.argv[3];
const { createHandlers } = await import(`${root}/forge-app/src/resolvers/handlers.js`);
const { createReceiptHandlers } = await import(`${root}/forge-app/src/resolvers/receipt-handlers.js`);
const { createReceiptStore } = await import(`${root}/forge-app/src/storage/receipt-store.js`);
const { amendmentDemo } = await import(`${root}/demo/amendment-demo.js`);
const { memoryKv } = await import(`${root}/test/kv-fixture.js`);
const { fakeJira, jiraIssue, respond } = await import(`${root}/test/jira-fixtures.js`);
const fs = await import('node:fs');
const KEYS = ['GTOR-51', 'GTOR-52'];
const csv = ['date,value', ...amendmentDemo.rows.map((p) => `${p.date},${p.value}`)].join('\n');
const pl = (id, t) => { const v = amendmentDemo.versions.map(({ approvedAt, contract }) => ({ approvedAt, contract: JSON.parse(JSON.stringify(contract)) })); if (t) v[1].contract.target.value = t; return { subject: { id, name: id }, versions: v, contractDate: amendmentDemo.contractDate, keys: KEYS, csvText: csv, asOf: amendmentDemo.asOf, dataRecordedAt: amendmentDemo.dataRecordedAt }; };
const base = createHandlers({ fetchIssueRaw: fakeJira(Object.fromEntries(KEYS.map((k) => [k, respond(200, jiraIssue(k, { created: '2026-01-10T09:00:00.000+0000' }))]))) });
const kv = memoryKv();
const h = createReceiptHandlers({ preview: (p) => base.previewAmendedReceipt(p), store: createReceiptStore(kv) });
for (const [id, t] of [['LEGACY-1', null], ['LEGACY-1', 75]]) { const r = await h.saveReceipt(pl(id, t)); if (!r.ok) throw new Error(JSON.stringify(r)); }
fs.writeFileSync(out, JSON.stringify(Object.fromEntries(kv.data), null, 1));
console.log(Object.keys(Object.fromEntries(kv.data)));
