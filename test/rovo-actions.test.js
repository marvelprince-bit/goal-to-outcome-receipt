import fs from 'node:fs';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHandlers } from '../forge-app/src/resolvers/handlers.js';
import { createReceiptHandlers } from '../forge-app/src/resolvers/receipt-handlers.js';
import { createReceiptStore } from '../forge-app/src/storage/receipt-store.js';
import { createAgentActions } from '../forge-app/src/rovo/actions.js';
import { amendmentDemo } from '../demo/amendment-demo.js';
import { memoryKv } from './kv-fixture.js';
import { fakeJira, jiraIssue, respond } from './jira-fixtures.js';

const KEYS = ['GTOR-51', 'GTOR-52', 'GTOR-53'];
const csv = ['date,value', ...amendmentDemo.rows.map((p) => `${p.date},${p.value}`)].join('\n');
const payload = (id, versions = amendmentDemo.versions) => ({
  subject: { id, name: `Demo ${id}` },
  versions: versions.map(({ approvedAt, contract }) => ({ approvedAt, contract })),
  contractDate: amendmentDemo.contractDate,
  keys: KEYS,
  csvText: csv,
  asOf: amendmentDemo.asOf,
  dataRecordedAt: amendmentDemo.dataRecordedAt,
});

function setup({ jira, kvOpts } = {}) {
  const kv = memoryKv(kvOpts);
  const store = createReceiptStore(kv);
  const base = createHandlers({ fetchIssueRaw: jira ?? fakeJira(Object.fromEntries(KEYS.map((k) => [k, respond(200, jiraIssue(k, { created: '2026-01-10T09:00:00.000+0000' }))]))) });
  const save = createReceiptHandlers({ preview: (p) => base.previewAmendedReceipt(p), store });
  const actions = createAgentActions({ store, getDeliveryEvidence: (p) => base.getDeliveryEvidence(p), now: () => new Date('2026-07-10T12:00:00Z') });
  return { kv, store, save, actions };
}

describe('rovo agent actions', () => {
  it('lists saved contracts, and says so when there are none', async () => {
    const { save, actions } = setup();
    const empty = await actions.listReceipts();
    assert.equal(empty.ok, true);
    assert.equal(empty.count, 0);
    assert.match(empty.note, /no saved receipts/);
    await save.saveReceipt(payload('RET-1'));
    await save.saveReceipt(payload('RET-2', amendmentDemo.versions.slice(0, 1)));
    const r = await actions.listReceipts();
    assert.equal(r.count, 2);
    assert.deepEqual(r.contracts.map((c) => c.contractId).sort(), ['RET-1', 'RET-2']);
    assert.equal(r.contracts[0].latestVersion, 1);
  });

  it('listing pages through storage and ignores version and proof keys', async () => {
    const { kv, save, actions } = setup();
    kv.opts.pageSize = 2;
    for (const id of ['A-1', 'B-1', 'C-1']) await save.saveReceipt(payload(id));
    const r = await actions.listReceipts();
    assert.deepEqual(r.contracts.map((c) => c.contractId).sort(), ['A-1', 'B-1', 'C-1']);
  });

  it('returns the stored verdicts verbatim with drift, amendments and attribution first', async () => {
    const { save, actions } = setup();
    const saved = await save.saveReceipt(payload('RET-1'));
    const r = await actions.getReceipt({ contractId: 'RET-1' });
    assert.equal(r.ok, true);
    const x = r.receipt;
    assert.equal(x.headline, saved.receipt.headline);
    assert.deepEqual(x.verdict, saved.receipt.verdict);
    assert.equal(x.verdict.outcome, 'achieved');
    assert.equal(x.promise.drift.differs, true);
    assert.equal(x.promise.drift.originalStatus, 'not_achieved');
    assert.deepEqual(x.promise.amendments[0].changes, ['target.value: 80 to 70']);
    assert.equal(x.promise.amendments[0].approvedAfterDataRecorded, true);
    assert.match(x.limitations[0], /^Attribution not assessed/);
    assert.equal(x.verification.receiptVerified, true);
    assert.equal(x.verification.proofVerified, true);
    assert.equal(x.proofDigest, saved.proofDigest);
    assert.ok(r.rules.some((t) => /caused/.test(t)));
  });

  it('flags a tampered receipt instead of repeating its verdict as trustworthy', async () => {
    const { kv, save, actions } = setup();
    await save.saveReceipt(payload('RET-1'));
    kv.data.get('receipt:contract:RET-1:v1').verdict.outcome = 'not_achieved';
    const r = await actions.getReceipt({ contractId: 'RET-1' });
    assert.equal(r.receipt.verification.receiptVerified, false);
    assert.equal(r.receipt.verification.everyVersionVerified, false);
    assert.ok(r.receipt.verification.problems.length > 0);
  });

  it('selects a version, and rejects versions and ids the model made up', async () => {
    const { save, actions } = setup();
    await save.saveReceipt(payload('RET-1', amendmentDemo.versions.slice(0, 1)));
    await save.saveReceipt(payload('RET-1'));
    assert.equal((await actions.getReceipt({ contractId: 'RET-1' })).receipt.version, 2);
    assert.equal((await actions.getReceipt({ contractId: 'RET-1', version: 1 })).receipt.version, 1);
    assert.equal((await actions.getReceipt({ contractId: 'RET-1', version: 7 })).error.code, 'NOT_FOUND');
    assert.equal((await actions.getReceipt({ contractId: 'RET-1', version: 1.5 })).error.code, 'NOT_FOUND');
    assert.equal((await actions.getReceipt({ contractId: 'NOPE-1' })).error.code, 'NOT_FOUND');
    assert.equal((await actions.getReceipt({ contractId: 'a b; drop' })).error.code, 'CONTRACT_ID_INVALID');
    assert.equal((await actions.getReceipt({})).error.code, 'CONTRACT_ID_INVALID');
    assert.equal((await actions.getReceipt({ contractId: '  RET-1  ' })).receipt.contractId, 'RET-1');
  });

  it('checks live delivery, lists each issue, and says outcome is out of scope', async () => {
    const { actions } = setup();
    const r = await actions.checkDelivery({ issueKeys: 'gtor-51, GTOR-52;GTOR-53' });
    assert.equal(r.ok, true);
    assert.equal(r.delivery.counted, 3);
    assert.equal(r.issues.length, 3);
    assert.equal(r.issues[0].key, 'GTOR-51');
    assert.equal(r.delivery.addedAfterContract, null);
    assert.match(r.note, /not assessed/);
    assert.match(r.scope, /delivery only/i);
    const withDate = await actions.checkDelivery({ issueKeys: 'GTOR-51', contractDate: '2026-03-31' });
    assert.equal(withDate.delivery.addedAfterContract, 0);
    assert.equal(withDate.note, undefined);
  });

  it('never reports delivery when a Jira read failed', async () => {
    const jira = fakeJira({ 'GTOR-51': respond(200, jiraIssue('GTOR-51')), 'GTOR-52': respond(404, {}) });
    const { actions } = setup({ jira });
    const r = await actions.checkDelivery({ issueKeys: 'GTOR-51, GTOR-52' });
    assert.equal(r.ok, false);
    assert.equal(r.delivery, undefined);
    assert.equal((await actions.checkDelivery({ issueKeys: '' })).error.code, 'NO_ISSUES_PROVIDED');
    assert.equal((await actions.checkDelivery({ issueKeys: 'GTOR-1', contractDate: 'yesterday' })).error.code, 'INVALID_DATE');
  });

  it('reports storage failures instead of an empty answer', async () => {
    const { actions } = setup({ kvOpts: { failGet: true } });
    assert.equal((await actions.listReceipts()).error.code, 'STORAGE_UNAVAILABLE');
    assert.equal((await actions.getReceipt({ contractId: 'RET-1' })).error.code, 'STORAGE_UNAVAILABLE');
  });
});

describe('agent manifest and prompt', () => {
  it('declares only GET actions wired to exported functions, and the prompt carries the non-negotiable rules', async () => {
    const m = fs.readFileSync(new URL('../forge-app/manifest.yml', import.meta.url), 'utf8');
    const verbs = [...m.matchAll(/actionVerb: (\w+)/g)].map((x) => x[1]);
    assert.deepEqual(verbs, ['GET', 'GET', 'GET', 'GET', 'GET']);
    const exported = Object.keys(await import('../forge-app/src/rovo/index.js'));
    for (const fn of ['listReceipts', 'getReceipt', 'checkDelivery', 'checkClaim', 'investigateGap']) {
      assert.ok(exported.includes(fn));
      assert.match(m, new RegExp(`handler: index\\.${fn}`));
    }
    const p = fs.readFileSync(new URL('../forge-app/prompts/outcome-agent.md', import.meta.url), 'utf8');
    assert.match(p, /Never decide/);
    assert.match(p, /Never say or imply that the linked work caused/);
    assert.match(p, /integrity check/);
    assert.doesNotMatch(p, /[–—]/);
    assert.ok(/name: Outcome Receipt Agent/.test(m) && 'Outcome Receipt Agent'.length <= 30);
  });
});

describe('verdict labels for people', () => {
  it('summaries carry plain words for each verdict, so the agent never shows raw values', async () => {
    const { summarizeReceipt } = await import('../forge-app/src/rovo/actions.js');
    const s = summarizeReceipt({ subject: { id: 'X' }, version: 1, verdict: { delivery: 'not_completed', outcome: 'insufficient_evidence' }, delivery: {}, outcome: {} }, { ok: true, problems: [] }, { ok: true, problems: [] }, true);
    assert.deepEqual(s.verdictLabel, { delivery: 'Not completed', outcome: 'Insufficient evidence' });
  });
});

describe('rovo checkClaim', () => {
  it('rejects the executive claim as written against a saved receipt, and never verifies causation', async () => {
    const { save, actions } = setup();
    await save.saveReceipt(payload('RET-1'));
    const r = await actions.checkClaim({ contractId: 'RET-1', workCompleted: true, outcomeImproved: true, targetAchieved: true, causedByWork: true });
    assert.equal(r.ok, true);
    assert.ok(['rejected_as_written', 'not_fully_supported'].includes(r.overall));
    const cause = r.claims.find((c) => c.claim === 'causedByWork');
    assert.equal(cause.verdict, 'unknown');
    assert.match(r.supportedStatement, /not established/);
    assert.match(r.scope, /changed nothing/);
  });
  it('validates inputs and writes nothing', async () => {
    const { kv, save, actions } = setup();
    await save.saveReceipt(payload('RET-1'));
    const before = JSON.stringify(await kv.dump?.());
    assert.equal((await actions.checkClaim({ contractId: '../x' })).error.code, 'CONTRACT_ID_INVALID');
    assert.equal((await actions.checkClaim({ contractId: 'NOPE-1', targetAchieved: true })).error.code, 'NOT_FOUND');
    assert.equal((await actions.checkClaim({ contractId: 'RET-1', targetAchieved: 'maybe' })).error.code, 'CLAIM_INVALID');
    assert.equal(JSON.stringify(await kv.dump?.()), before);
  });
  it('a claim with a causation sentence only is unknown, not supported', async () => {
    const { save, actions } = setup();
    await save.saveReceipt(payload('RET-1'));
    const r = await actions.checkClaim({ contractId: 'RET-1', causedByWork: true });
    assert.equal(r.overall, 'not_fully_supported');
  });
});

describe('rovo investigateGap', () => {
  it('investigates a saved receipt, proposes only pending review actions and writes nothing', async () => {
    const { kv, save, actions } = setup();
    await save.saveReceipt(payload('RET-1'));
    const r = await actions.investigateGap({ contractId: 'RET-1' });
    assert.equal(r.ok, true);
    assert.match(r.status, /not checked/);
    assert.equal(r.decisionState, 'not_checked');
    assert.ok(r.findings.length > 0);
    assert.ok(r.actions.every((a) => a.status === 'pending_approval'));
    assert.deepEqual(r.hypotheses, []);
    assert.match(r.scope, /changed nothing/);
    assert.equal((await actions.investigateGap({ contractId: '../x' })).error.code, 'CONTRACT_ID_INVALID');
    assert.equal((await actions.investigateGap({ contractId: 'NOPE-1' })).error.code, 'NOT_FOUND');
  });
});

describe('investigateGap with AI hypotheses', () => {
  const good = { statement: 'The measure might have been counted differently in the observation window.', testToRun: 'Compare the written definition of the measure used in each window.', evidenceNeeded: 'The definition of the measure for both windows.', basedOn: ['measure'], angle: 'measurement_change', figures: [] };
  const llmOk = async () => ({ choices: [{ message: { tool_calls: [{ function: { name: 'submit_hypotheses', arguments: JSON.stringify({ hypotheses: [good] }) } }] } }] });
  const withLlm = async (llm) => {
    const { generateHypotheses } = await import('../forge-app/src/hypotheses.js');
    const s = setup();
    const actions = createAgentActions({ store: s.store, getDeliveryEvidence: () => ({ ok: false }), hypothesize: (inv) => generateHypotheses({ inv, llm, kv: s.kv }) });
    await s.save.saveReceipt(payload('RET-1'));
    return { ...s, actions };
  };
  it('adds untested hypotheses beside the deterministic investigation, not inside it', async () => {
    const { actions } = await withLlm(llmOk);
    const r = await actions.investigateGap({ contractId: 'RET-1' });
    assert.equal(r.ai.state, 'generated');
    assert.equal(r.ai.hypotheses[0].label, 'untested_hypothesis');
    assert.deepEqual(r.hypotheses, []);
  });
  it('the investigation is unchanged when the model fails', async () => {
    const { actions } = await withLlm(async () => { throw new Error('down'); });
    const r = await actions.investigateGap({ contractId: 'RET-1' });
    assert.equal(r.ok, true);
    assert.equal(r.ai.state, 'unavailable');
    assert.ok(r.findings.length > 0);
  });
  it('the digest does not depend on whether the AI ran', async () => {
    const a = await (await withLlm(llmOk)).actions.investigateGap({ contractId: 'RET-1' });
    const b = await (await withLlm(null)).actions.investigateGap({ contractId: 'RET-1' });
    assert.equal(a.digest, b.digest);
  });
});

describe('manifest rules the Forge linter enforces', () => {
  const m = fs.readFileSync(new URL('../forge-app/manifest.yml', import.meta.url), 'utf8');
  it('no description line is over 255 characters, and no plain description contains ": "', () => {
    for (const line of m.split('\n')) {
      const d = /^\s*description: (.*)$/.exec(line);
      if (!d) continue;
      assert.ok(d[1].length <= 255, `description too long (${d[1].length}): ${d[1].slice(0, 60)}`);
      if (!/^["'>|]/.test(d[1])) assert.ok(!d[1].includes(': '), `colon-space breaks YAML: ${d[1].slice(0, 60)}`);
    }
  });
});

describe('conversation starters', () => {
  it('are plain sentences: a colon-space would make YAML read them as a key and a value', () => {
    const m = fs.readFileSync(new URL('../forge-app/manifest.yml', import.meta.url), 'utf8');
    const block = m.split('conversationStarters:')[1].split('followUpPrompt:')[0];
    for (const line of block.split('\n').filter((l) => l.trim().startsWith('- '))) {
      assert.ok(!line.slice(line.indexOf('- ') + 2).includes(': '), `colon in starter: ${line.trim()}`);
    }
  });
});

describe('conversation starter length', () => {
  it('each starter is at most 85 characters, the linter limit', () => {
    const m = fs.readFileSync(new URL('../forge-app/manifest.yml', import.meta.url), 'utf8');
    const block = m.split('conversationStarters:')[1].split('followUpPrompt:')[0];
    for (const line of block.split('\n').filter((l) => l.trim().startsWith('- '))) {
      assert.ok(line.slice(line.indexOf('- ') + 2).length <= 85, `starter too long: ${line.trim()}`);
    }
  });
});

describe('rovo:mcp module and app.rovo metadata', () => {
  const m = fs.readFileSync(new URL('../forge-app/manifest.yml', import.meta.url), 'utf8');
  const lines = m.split('\n');
  const actionKeys = [...m.matchAll(/^\s+- key: ([\w-]+)\n\s+name: [^\n]*\n\s+function:/gm)].map((x) => x[1]);
  const block = (start) => {
    const i = lines.findIndex((l) => l === start);
    const out = [];
    for (let n = i + 1; n < lines.length && /^(\s{4,}|\s*$)/.test(lines[n]); n++) out.push(lines[n]);
    return out;
  };
  it('declares exactly one rovo:mcp module whose tools are existing read-only actions', () => {
    assert.equal(lines.filter((l) => l === '  rovo:mcp:').length, 1);
    const b = block('  rovo:mcp:');
    const name = /name: (.*)/.exec(b.join('\n'))[1];
    assert.ok(name.length <= 30, 'MCP server name is at most 30 characters');
    const tools = b.filter((l) => /^\s+- [\w-]+$/.test(l)).map((l) => l.trim().slice(2));
    assert.equal(tools.length, 5);
    for (const t of tools) {
      assert.ok(actionKeys.includes(t), `${t} is an action`);
      assert.ok(t.length < 64);
    }
    // every tool is a GET: nothing exposed over MCP can change anything
    const verbs = [...m.matchAll(/key: ([\w-]+)\n\s+name: [^\n]*\n\s+function: [^\n]*\n\s+actionVerb: (\w+)/g)];
    for (const [, k, v] of verbs) if (tools.includes(k)) assert.equal(v, 'GET', `${k} must be GET`);
  });
  it('app.rovo metadata respects the Forge limits', () => {
    const b = block('  rovo:').join('\n');
    assert.ok(/tag: (\w{1,8})\n/.test(b), 'tag is at most 8 characters');
    assert.ok(/description: (.{1,100})\n/.test(b), 'description is at most 100 characters');
    const kws = [...b.matchAll(/^\s+- ([\w-]+)$/gm)].map((x) => x[1]);
    assert.ok(kws.join('').length <= 50, 'keywords total at most 50 characters');
  });
});

describe('investigateGap shows current human decisions', () => {
  it('reports approved and created for a decided action, pending for the rest, and writes nothing', async () => {
    const { createDecisionStore, keys } = await import('../forge-app/src/decisions.js');
    const { kv, store, save, actions: plain } = setup();
    await save.saveReceipt(payload('RET-1'));
    const base = await plain.investigateGap({ contractId: 'RET-1' });
    assert.equal(base.decisionState, 'not_checked');
    assert.doesNotMatch(base.status, /^Pending approval/);
    assert.match(base.status, /not checked/);
    assert.ok(base.actions.every((a) => !a.decision));

    const decisions = createDecisionStore(kv);
    const fresh = createAgentActions({ store, decisions, getDeliveryEvidence: () => ({ ok: false }), now: () => new Date('2026-07-10T12:00:00Z') });
    const first = base.actions[0].id;
    const { digest, contractId } = base;
    const inv = { ...base };
    delete inv.rules; delete inv.scope; delete inv.decisionState; delete inv.proposalStatus;
    inv.status = base.proposalStatus;
    await decisions.saveInvestigation({ contractId, investigation: inv, source: 'user', by: 'u1', nowIso: '2026-07-10T12:00:00Z' });
    assert.equal((await decisions.decide({ contractId, digest, actionId: first, status: 'approved', by: 'u1', nowIso: '2026-07-10T12:01:00Z' })).ok, true);
    await kv.setIfAbsent(keys.task(contractId, digest, first), { state: 'created', issueKey: 'GTOR-17', by: 'u1', at: '2026-07-10T12:02:00Z' });

    const before = JSON.stringify([...kv.data.entries()]);
    const writesBefore = kv.writes.length;
    const r = await fresh.investigateGap({ contractId: 'RET-1' });
    assert.equal(r.decisionState, 'checked');
    const byId = Object.fromEntries(r.actions.map((a) => [a.id, a]));
    assert.deepEqual(byId[first].decision, { state: 'approved', taskKey: 'GTOR-17' });
    assert.equal(byId[first].status, 'pending_approval', 'the immutable proposal keeps its generated status');
    for (const a of r.actions.filter((x) => x.id !== first)) assert.equal(a.decision.state, 'pending');
    assert.match(r.rules.join(' '), /only when its decision\.state is pending/);
    assert.equal(kv.writes.length, writesBefore);
    assert.equal(JSON.stringify([...kv.data.entries()]), before);
  });
});

describe('getReceipt shows decision counts', () => {
  it('summarises the newest recorded investigation without changing the receipt summary', async () => {
    const { createDecisionStore, keys } = await import('../forge-app/src/decisions.js');
    const { kv, store, save, actions: plain } = setup();
    await save.saveReceipt(payload('RET-1'));
    const decisions = createDecisionStore(kv);
    const agent = createAgentActions({ store, decisions, getDeliveryEvidence: () => ({ ok: false }) });
    assert.equal((await agent.getReceipt({ contractId: 'RET-1' })).actionDecisions, undefined);
    const base = await plain.investigateGap({ contractId: 'RET-1' });
    const inv = { ...base }; delete inv.rules; delete inv.scope; delete inv.decisionState; delete inv.proposalStatus; inv.status = base.proposalStatus;
    await decisions.saveInvestigation({ contractId: 'RET-1', investigation: inv, source: 'user', by: 'u1', nowIso: '2026-07-10T12:00:00Z' });
    const [a0, a1] = base.actions;
    await decisions.decide({ contractId: 'RET-1', digest: base.digest, actionId: a0.id, status: 'approved', by: 'u1', nowIso: '2026-07-10T12:01:00Z' });
    await kv.setIfAbsent(keys.task('RET-1', base.digest, a0.id), { state: 'created', issueKey: 'GTOR-17' });
    await decisions.decide({ contractId: 'RET-1', digest: base.digest, actionId: a1.id, status: 'rejected', by: 'u1', nowIso: '2026-07-10T12:02:00Z' });
    const writes = kv.writes.length;
    const r = await agent.getReceipt({ contractId: 'RET-1' });
    assert.equal(kv.writes.length, writes);
    assert.deepEqual(r.actionDecisions, { investigationDigest: base.digest, total: base.actions.length, pending: base.actions.length - 2, approved: 1, rejected: 1, needsMore: 0, tasks: ['GTOR-17'] });
    assert.equal(r.ok, true);
    assert.ok(r.receipt);
  });
});
