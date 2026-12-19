# Goal to Outcome Receipt

**Shipping the work is not the same as moving the number.** Teams close every Jira ticket in an epic and call the goal done, or the metric moves and everyone claims credit. Goal to Outcome Receipt is a Forge app for Jira that writes down what must change before the work starts, then issues a tamper-evident receipt that reports two separate verdicts:

1. **Delivery:** was the linked Jira work actually done? (completed, partly done, not completed)
2. **Outcome:** was the target change observed in the data? (achieved, not achieved, insufficient evidence)

It never says the work *caused* the outcome. Every receipt carries that caveat, and the Rovo agent refuses to claim causation even when asked.

Built for Atlassian Codegeist 2026.

## What it does

| Part | What you see |
| --- | --- |
| **Outcome contract** | Before looking at results: the metric, direction, target, baseline window, observation window, cadence and minimum data. |
| **Jira evidence** | Live read of the linked issues, as you (your Jira permissions apply). Load them by epic or JQL. Work closed as Won't Do or Duplicate is left out of the count, and work added after the contract date is flagged as added scope. |
| **Outcome data** | A CSV of the metric, or a Jira query the app runs itself (issues created or resolved per week or day, complete periods only). The app checks coverage per period (three readings in one month do not count as three months). |
| **Receipt** | Both verdicts, the numbers behind them, and every limitation, in plain language. |
| **Changed promises** | If the target is changed after the fact, the receipt reports the result against both the current and the original promise. Lowering the bar cannot hide a miss. |
| **Issue panel** | "Outcome receipts" on any Jira issue, including receipts for an epic's child work, plus the Atlassian goal the work contributes to (Teamwork Graph). |
| **Claim Gate** | Tick what a success statement says (work delivered, measure improved, target achieved, work caused the result). Each part is judged against the latest saved receipt: verified, contradicted or unknown. Cause is always unknown. It also shows the statement the evidence does support. No language model is involved. |
| **Gap investigation** | After a missed or weak outcome: the verified facts, the evidence gaps and cautions, the arithmetic of what recovery would take, and review actions that stay proposals for a person to decide. Each shows its current decision (pending, approved, rejected, needs more) and the Jira task if one was created, in the app, in Rovo and over MCP. It never proposes a cause and changes nothing. The facts, arithmetic and actions are computed without a language model. |
| **AI hypotheses** | Optional. After a gap investigation, an Atlassian hosted model proposes up to three hypotheses to test. Each must name one angle the evidence offers and cite its finding, declare every figure it uses with its role (checked against the evidence, signs included), take an angle no other hypothesis took, and may not state or suggest a cause. It is shown as untested. Anything that fails is dropped and the model gets one chance to replace it. |
| **Decision center** | Each proposed action can be approved, rejected or sent back for more investigation by a person. Every decision is kept (who, when, note) and none can be edited. Decisions attach to one investigation digest, so changed evidence never inherits an old approval. |
| **Approved Jira task** | After approval, one click creates one Jira task as you, labelled `outcome-receipt`, with acceptance criteria and a link back to the investigation digest. It is created once even on repeated clicks, never by the agent or the monitor. Needs the `write:jira-work` scope. |
| **Hourly monitor** | A scheduled trigger re-verifies saved receipts, records an investigation for any with gaps, and re-reads the Jira work each receipt links to (read only, as the app) to report when delivery has changed since the receipt was saved. A "Needs attention" list is waiting. It calls no model, changes no receipt and no Jira issue. Whether the app can read your projects as itself depends on your site's permissions; if it cannot, it says nothing rather than guessing. |
| **Sealed promise** | "Seal this promise" stores a fingerprint of the contract with the app's own clock before any result exists. A saved receipt then shows whether the app witnessed the promise before the observation window opened and before the first receipt was stored. It proves the app held that exact promise at that time, not who approved it or when. Unsealed promises are reported as taken as given. |
| **MCP tools** | The same five read-only actions are exposed through a `rovo:mcp` module, so Rovo Studio agents and (once an admin enables it) outside MCP clients can check a receipt or a success claim. Tools run as the calling user. |
| **Rovo agent** | "Outcome Receipt Agent" answers "did the onboarding work move retention?" from verified receipts only, and writes honest leadership summaries. |

## Why the receipts can be trusted

Each saved version is recomputed on the backend from live Jira data (the browser never sends a receipt) and stored with:

- a **seal** over every field, so an edited record is caught;
- a **proof package** with the exact inputs, so anyone can replay the calculation and compare;
- a **chain**: each proof names the previous version's proof, so a removed or reordered version is caught.
- **promise continuity**: a new version may add an amendment but never edit, drop or replace a promise an earlier version recorded. A save that tries is refused, and a stored history that did so under an older app version is reported as "promise rewritten" and is never treated as verified;
- a **whole-history check**: the Claim Gate, the monitor, Rovo and MCP trust a receipt only when every version in its history checks out, not only the newest.

Every stored record is re-checked each time it is read. Someone who cannot see all of a receipt's linked Jira work can neither read it nor add a version to it. Details, failure handling and what is not proven: [docs/STORAGE_AND_INTEGRITY.md](docs/STORAGE_AND_INTEGRITY.md).

You can verify a downloaded proof without the app:

```
node tools/verify-receipt.mjs demo/proofs/amended-demo-proof.json
```

## Atlassian platform used

- **Forge** (Node.js 24 runtime), Custom UI
- **Jira modules:** global page, Apps menu page, issue panel
- **Rovo:** agent with five read only actions (list receipts, get a receipt, check live delivery, check a success claim, investigate a gap)
- **Forge LLMs** (optional): untested hypotheses after a gap investigation. Fenced and validated by the app, cached, capped per day, and the app works fully without it.
- **Teamwork Graph** (Preview): `jiraWorkItemGoals`, read as the user
- **Forge storage** (KVS) with create-only writes
- **Jira REST API v3**, including enhanced JQL search, always as the user

Scopes: `read:jira-work`, `storage:app`, `read:graph:issue:jira`, `read:graph:goal:atlassian`, `write:jira-work`. The only Jira write is creating the task a person approved, as that person.

## Run it

```
# Calculation engine and resolver tests (no dependencies)
npm test

# Forge app
cd forge-app
npm install
npm --prefix static/frontend install
npm run build:ui
forge register        # replaces the placeholder app id in manifest.yml
forge deploy
forge install --site <your-site>.atlassian.net --product jira
```

Open it from Jira's Apps menu. To see the panel on an issue, add "Outcome receipts" from the issue's apps button.

## Tests

519 tests (`npm test`): the engine, the resolvers against Jira responses in the REST v3 shape, storage under crashes and concurrent saves, permission checks, the Rovo actions, and receipts saved by earlier app versions (fixtures written by the real older code). A local UI harness in `tools/ui-harness` drives the built interface in a browser. `npm run eval` runs a reproducible evaluation (claim cases, determinism, tamper, and an adversarial corpus for the hypothesis fence). Its results, including what it cannot judge, are in `docs/EVALUATION.md`.

## Not built, and not claimed

- Publishing a receipt to Confluence.
- Starting from an Atlassian goal and finding its work (today the app goes from work to goal).
- Teamwork Graph is a Preview service and was intermittent on our site; when it is down, the panel shows the goal you were last shown, labelled with when it was confirmed.
- Demo numbers in `demo/` are invented for the demonstration.
- One contract can hold at most 20 versions counted from Jira queries, because each is re-checked as the reader when the history is opened. The 21st is refused with a clear message.
- Approval and as-of dates in the future are refused.
- Delivery is judged as of the assessment date. A done issue with no resolution date in Jira is dated from its status history (the day it last moved into its current status) and the receipt says so. If the history cannot be read in full, the issue stays undated, is disclosed, and the Claim Gate answers unknown for completion. Receipts made under older rules keep replaying under them; a calculation change always gets a new rule (see `src/engine/delivery.js`).

## Repository layout

```
src/engine/      calculation engine (pure functions, no dependencies)
forge-app/       the Forge app: manifest, resolvers, storage, Rovo actions, Custom UI
test/            tests and fixtures
demo/            demo scenarios, CSV files and a sample proof
docs/            storage and integrity design
tools/           proof verifier, fixture and demo generators, UI harness
```

## Pulled outcome data: who can see it, and what is sealed

When the outcome series is counted from a Jira query, the query, range, counts and as-of day are sealed inside the saved version, so changing them in storage fails that version's check. Because the figures come from issues other than the linked work, a reader is shown such a receipt only if running the stored query as that reader reproduces the same data fingerprint. A reader who sees fewer or more issues, or whose check cannot be completed, is not shown it (it fails closed). Limit: the offline proof package does not include the source; provenance is sealed in the stored record. Receipts saved by v39 keep an unsealed note, shown as such.
