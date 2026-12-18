import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHandlers } from '/home/claude/outcome-receipt/forge-app/src/resolvers/handlers.js';
import { fakeJira, jiraIssue, respond } from '/home/claude/outcome-receipt/test/jira-fixtures.js';
const jira = fakeJira(Object.fromEntries(['GTOR-50', 'GTOR-51', 'GTOR-52', 'GTOR-53'].map((k) => [k, respond(200, jiraIssue(k, { created: '2026-01-10T09:00:00.000+0000' }))])));
import { createReceiptHandlers } from '/home/claude/outcome-receipt/forge-app/src/resolvers/receipt-handlers.js';
import { createReceiptStore } from '/home/claude/outcome-receipt/forge-app/src/storage/receipt-store.js';
import { generateHypotheses } from '/home/claude/outcome-receipt/forge-app/src/hypotheses.js';
import { createDecisionStore } from '/home/claude/outcome-receipt/forge-app/src/decisions.js';
import { createDecisionHandlers } from '/home/claude/outcome-receipt/forge-app/src/resolvers/decision-handlers.js';
import { monitorTick } from '/home/claude/outcome-receipt/forge-app/src/monitor.js';
import { memoryKv } from '/home/claude/outcome-receipt/test/kv-fixture.js';
import { createSealStore } from '/home/claude/outcome-receipt/forge-app/src/seals.js';
const kv = memoryKv();
const search = async (jql) => respond(200, { isLast: true, issues: /parent = GTOR-50/.test(jql) ? ['GTOR-51', 'GTOR-52', 'GTOR-53'].map((k) => jiraIssue(k)) : [] });
// The harness can switch goals off (POST /harness/goals-off) to show the "no goal linked" guidance.
let goalsOff = false;
const requestGraph = async () => ({ status: 200, json: async () => ({ data: { jiraWorkItemGoals: { edges: goalsOff ? [] : [{ node: { id: 'g1', key: 'GOAL-7', name: 'Raise 90-day retention to 80%', url: 'https://example.com/goal/7', archived: false } }] } } }) });
const base0 = createHandlers({ fetchIssueRaw: jira, searchIssuesRaw: search, requestGraph });
const base = { ...base0, getIssueGoals: (p) => base0.getIssueGoals(p, { cloudId: '3fba37e9-abbb-4141-b02b-c0c986f2fa6b' }) };
// A fake model that answers with one good and one bad hypothesis, so the page and the fence are both exercised.
const fakeLlm = async () => ({ choices: [{ message: { tool_calls: [{ function: { name: 'submit_hypotheses', arguments: JSON.stringify({ hypotheses: [
  { statement: 'The measure might have been counted differently in the observation window.', testToRun: 'Compare the written definition of the measure used in each window.', evidenceNeeded: 'The definition of the measure for both windows.', basedOn: ['measure'], angle: 'measurement_change', figures: [] },
  { statement: 'The new pricing caused the shortfall.', testToRun: 'Look at pricing.', evidenceNeeded: 'Pricing change dates.', basedOn: ['measure'], angle: 'other_factors', figures: [] },
] }) } }] } }] });
const hypothesize = (inv) => generateHypotheses({ inv, llm: fakeLlm, kv });
const store = createReceiptStore(kv);
const decisions = createDecisionStore(kv);
let created = 0;
// Fake Jira write: creates KAN-n tasks, so the click through proves the flow without touching a real site.
const jiraWrite = { createIssue: async () => { created += 1; return { status: 201, json: async () => ({ key: `KAN-${100 + created}`, id: String(100 + created) }), text: async () => '' }; } };
const canViewIssues = async () => ({ ok: true, allowed: true });
const h = { ...base, ...createReceiptHandlers({ preview: (p) => base.previewAmendedReceipt(p), store, hypothesize, seals: createSealStore(kv) }), ...createDecisionHandlers({ store, decisions, kv, canViewIssues, jira: jiraWrite }) };
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
http.createServer(async (req, res) => {
  if (req.method === 'POST' && req.url === '/harness/goals-off') { goalsOff = true; return res.end('ok'); }
  if (req.method === 'POST' && req.url === '/invoke') {
    let b = ''; for await (const c of req) b += c;
    const { name, payload } = JSON.parse(b);
    const out = await (h[name] ? h[name](payload, { accountId: 'harness-user' }) : { ok: false, error: { code: 'NO_SUCH', message: name } });
    res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(out));
  }
  if (req.method === 'POST' && req.url === '/harness/monitor') { const r = await monitorTick({ store, decisions }); res.setHeader('content-type','application/json'); return res.end(JSON.stringify({ ...r, created })); }
  if (req.url === '/tamper') {
    const r = kv.data.get('receipt:contract:DEMO-SAVE:v1');
    r.verdict.outcome = 'not_achieved';
    res.setHeader('content-type', 'application/json'); return res.end('{"tampered":true}');
  }
  const u = req.url.split('?')[0];
  const f = path.join('/tmp/harness/dist', u === '/' ? 'index.html' : u);
  if (!fs.existsSync(f)) { res.statusCode = 404; return res.end('nf'); }
  res.setHeader('content-type', types[path.extname(f)] ?? 'application/octet-stream'); res.end(fs.readFileSync(f));
}).listen(8765, () => console.log('up'));
