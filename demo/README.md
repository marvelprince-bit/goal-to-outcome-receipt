# Demo data and 3 minute script

All numbers here are invented for demonstration. Say so in the video and the write-up. Do not present them as real results.

## What is in this folder

- `scenarios.js`: four scenarios (contract, data series, Jira issues, expected verdict). The tests run every one through the real resolver code.
- `csv/*.csv`: the data files you upload on the CSV tab. They are generated from `scenarios.js`, and a test fails if they drift apart.

## Create the Jira issues (in your GTOR project)

The issue keys in `scenarios.js` are placeholders (GTOR-11 and so on). Create these issues, note the real keys Jira gives them, and type those keys on the Jira evidence tab. Set the status and resolution as shown. "Done" must be a status in the Done category.

| Scenario | Summary | Type | Status | Resolution | Note |
| --- | --- | --- | --- | --- | --- |
| DEMO-RET | Redesign onboarding checklist | Story | Done | Done | |
| DEMO-RET | Add day 7 check in email | Story | Done | Done | |
| DEMO-RET | Launch in-app tips | Story | Done | Done | |
| DEMO-RET | Customer success playbook | Task | In Progress first, then Done | Done | Shows version history: save a receipt first, then move it to Done and save again |
| DEMO-CAN | Cancellation survey | Story | Done | Done | |
| DEMO-CAN | Save offer flow | Story | Done | Done | |
| DEMO-CAN | Billing reminder emails | Story | Done | Done | |
| DEMO-CAN | Loyalty tier pilot | Story | Done | Won't Do | Excluded from the count on purpose. If your Jira has no "Won't Do" resolution, add it under Settings, Issues, Resolutions |
| DEMO-SUP | Auto triage rules | Story | Done | Done | |
| DEMO-SUP | Macro library | Task | Done | Done | |
| DEMO-ACT | Guided setup wizard | Story | Done | Done | |
| DEMO-ACT | Sample data on first login | Story | Done | Done | |

Created dates matter a little: the contract date is 2026-01-01, and issues created after it are reported as scope added. Issues you create now will count as added after the contract date. That is correct behavior, and it shows up as a limitation on the receipt.

## Contracts to type in (Outcome contract tab)

| Field | DEMO-RET | DEMO-CAN | DEMO-SUP | DEMO-ACT |
| --- | --- | --- | --- | --- |
| Direction | increase | decrease | decrease | increase |
| Cadence | monthly | monthly | monthly | monthly |
| Target | 80 | 12 | 40 | 20 |
| Contract date | 2026-01-01 | 2026-01-01 | 2026-01-01 | 2026-01-01 |
| Baseline window | 2026-01-01 to 2026-03-31 | same | same | 2026-01-01 to 2026-04-30 |
| Baseline value | blank | blank | 60 | blank |
| Observation window | 2026-07-01 to 2026-09-30 | same | same | 2026-06-01 to 2026-08-31 |
| As of | 2026-10-15 | 2026-10-15 | 2026-10-15 | 2026-09-15 |

## 3 minute story (use this order)

1. 0:00 to 0:20. The problem: a dashboard says "all tickets done" and everyone assumes the goal was met. Nobody checks whether the number moved.
2. 0:20 to 1:20. DEMO-RET. Show the four finished issues, upload the CSV, build the receipt. The headline reads "Linked work is complete; the target outcome was not observed." Point at progress 0.1, with the formula shown.
3. 1:20 to 1:50. DEMO-ACT. The target was met, yet the receipt warns the metric was already rising. The tool refuses to over-credit the project.
4. 1:50 to 2:15. DEMO-SUP. Too little data, so it declines to judge and says exactly why.
5. 2:15 to 2:45. Trust: the "attribution not assessed" line, the dataset hash, and version history (DEMO-RET v1 partly done, v2 complete, v1 untouched).
6. 2:45 to 3:00. What it is not: no AI makes the verdict, every number is shown with its formula, and it never claims the work caused the change.

Only show what is installed and working on your site when you record. If Teamwork Graph or Rovo are not proven by then, leave them out of the video and the write-up.

## Amended promise demo and offline verifier (new in v3)

`demo/amendment-demo.js` is a promise that was amended after the results existed. All numbers are invented.
The original target (80) was approved before the observation window opened. The revised target (70) was approved on 2026-07-05, after the data was recorded on 2026-07-01. Observed 72 beats the revised target and misses the original.

The generated proof package is `demo/proofs/amended-demo-proof.json`. Replay it offline, with no Atlassian account and no network:

```
node tools/verify-receipt.mjs demo/proofs/amended-demo-proof.json --expect-proof-digest 7f9da9a243d31cc95511383357d224b697422fded88d67d2bd755ebe8d75b603
```

Expect VERIFIED. Change any value in the JSON file (a data point, the original target, the verdict) and run it again: it is rejected.
Limit: the digests are checksums, not signatures. Someone who rewrites the inputs and rebuilds every digest produces a package that verifies on its own. Keeping the proof digest somewhere you trust, and passing it with `--expect-proof-digest`, is what catches that.
Regenerate the file with `node tools/make-demo-proof.mjs`.
