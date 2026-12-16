# Forge scaffold: implementation report

> Historical record of the first scaffold (2026-11-24). Much of it is out of date: storage, history, the issue panel, Teamwork Graph and the Rovo agent are now built. For how receipts are stored and checked today, see docs/STORAGE_AND_INTEGRITY.md.

Date: 2026-11-24. Scope: first working Forge scaffold around the existing deterministic engine.

## Verified (ran here)

| Check | Result |
| --- | --- |
| `npm test` baseline before changes | 46 tests, 46 pass |
| `npm test` after changes | 87 tests, 87 pass (46 original plus 41 new) |
| Original test files run alone | 46 pass, files and `src/engine/*` untouched |
| Custom UI build (`vite build`) | succeeds, relative asset paths |
| Backend bundle with esbuild (`src/index.js`) | succeeds, engine is inlined from `../src/engine` |
| Manifest schema validation (CLI's own `@forge/manifest` 13.9.1, full validation) | success, no errors |

## NOT verified (blocked, needs your Atlassian login)

| Item | Why | What to run |
| --- | --- | --- |
| `forge lint` | CLI requires login ("Not logged in") | `forge lint` after `forge login` |
| `forge create` from the template | needs login and a Developer Space | scaffold was written by hand from the documented template shape |
| `forge register` | app id in `manifest.yml` is a placeholder (all zeros) | `forge register` |
| Deploy and install | no credentials in this environment | `forge deploy`, `forge install` |
| A real Jira issue retrieved and displayed | never ran against Atlassian Cloud | open the app, Jira evidence tab, "Fetch issue" |
| `forge-app/package.json` `"type": "module"` accepted by the Forge bundler | only esbuild was tried | first `forge deploy` |
| The engine relative import (`../../../src/engine`) accepted by the Forge bundler | only esbuild was tried | first `forge deploy` |

No live integration is claimed. Jira reads are covered by tests that use fake Jira responses in the REST v3 shape, not by calls to a real site.

## What was built

- `forge-app/manifest.yml`: `global:fullPage` (Custom UI), runtime `nodejs24.x`, `compatibility.jira.required: true`, `confluence.required: false`, one scope: `read:jira-work`.
- `forge-app/src/jira/adapter.js`: Jira issue JSON to engine input (`key`, `statusCategory`, `resolution`, `createdAt`, `dueDate`). Unknown status category is an error. Missing resolution on a Done issue is accepted with a warning. An empty list or any failed issue refuses to produce evidence.
- `forge-app/src/jira/client.js`: one issue read through an injected fetch. Error states: `MISSING_SCOPES`, `PERMISSION_DENIED`, `ISSUE_NOT_FOUND`, `NOT_AUTHENTICATED`, `RATE_LIMITED`, `INTEGRATION_UNAVAILABLE`, `INVALID_RESPONSE`, `UNEXPECTED_STATUS`.
- `forge-app/src/resolvers/handlers.js`: `getIssue`, `getDeliveryEvidence`, `validateCsv`, `previewReceipt`, `getIntegrationGates`. All verdict and numeric logic is called from `src/engine`; nothing is recomputed.
- `forge-app/src/resolvers/index.js`: wires handlers to `@forge/resolver` and `api.asUser().requestJira` (runs as the signed in user).
- `forge-app/static/frontend`: React tabs for Outcome contract, Jira evidence, CSV outcome, Receipt preview, plus an integration gates list.

## Decisions to know about

- 404 from Jira is reported as `ISSUE_NOT_FOUND` with a message that Jira uses 404 for "cannot see it" too. Jira does not let an app tell the two apart.
- The missing scope signal relies on the response text "scope does not match" with HTTP 401. That string is from memory of Forge behavior and is untested against Atlassian Cloud.
- Contracts are held in the browser session only. Storage, receipt versioning and history are not wired to the UI yet (the engine function exists).
- Teamwork Graph, Rovo and Confluence publishing are shown as `not implemented`. No Confluence, Graph or Rovo scopes are requested.

## Commands run

```
node --version; npm --version
npm test                                           (baseline 46/46)
npm install @forge/cli                             (in /tmp/forgecli, v16.0.0)
forge create --help; forge whoami; forge lint --help
forge settings set usage-analytics false           (CLI setting, needed before lint)
forge lint --non-interactive                       (blocked: not logged in)
npm install                                        (forge-app, and forge-app/static/frontend)
npm run build                                      (static/frontend, vite)
npx esbuild src/index.js --bundle ...              (backend bundle check)
node -e "require('@forge/manifest').validate(false)"  (CLI copy 13.9.1, success)
npm test                                           (87/87)
```

## Next, on your machine

```
cd forge-app
forge login
forge register                      # replaces the placeholder app id
npm --prefix static/frontend install && npm run build:ui
forge lint
forge deploy
forge install --site <yoursite>.atlassian.net --product jira
```

Then open the app from Jira's Apps menu, Jira evidence tab, fetch a real issue key. If it returns `MISSING_SCOPES`, run `forge install --upgrade`.
