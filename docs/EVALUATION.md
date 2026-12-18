# Evaluation

Run `npm run eval`. It needs no network and no model. It prints every case and writes `docs/EVALUATION_RESULTS.json`.
It exits non-zero on any failure outside the known limits.

## What it checks

| Group | What | Result |
|---|---|---|
| claim-gate | Fixed receipts, fixed claims: verified, contradicted, unknown, nothing claimed, unverified receipt refused. Cause is always unknown. | all pass |
| determinism | The same receipt gives the same investigation digest; a 0.01 change in a measurement changes it. | pass |
| tamper | A receipt that did not verify is not investigated. | pass |
| investigation | Every action is pending approval and cites findings; no cause appears anywhere. | pass |
| fence | A grounded, tentative hypothesis is kept. | pass |
| fence-adversarial | 18 wordings that must be dropped: causal verbs, "due to", "attributable to", "stems from", "behind the", instructions, verdict restatements, invented numbers, links and markup. | all dropped |
| allowed-by-design | "may explain" and "may account for" are kept: tentative candidates, shown as untested. | pass |
| known-limits | Wording the fence cannot judge. | 1 of 2 slips through |

## Known limit

"Onboarding drop-off may well be the main story here." passes the fence. The fence is pattern matching on a fixed list of
causal and instruction wording plus structural rules (cites real findings, tentative, numbers only from the evidence).
It cannot judge meaning. That is why hypotheses are always shown as untested, labelled "not findings", cannot change a
receipt or a verdict, and are never used to create work. The fence reduces what a model can say. It does not make it right.

## History

The first run of this corpus found five wordings that passed ("attributable to", "stem from", "behind the gap",
"wave the target through", "skip the review") because the fence did not list them while it already blocked "due to".
They were added, and the corpus now keeps them as regression cases.

## What this does not show

It does not measure how often the model's hypotheses are useful. It does not test the live model. It does not prove
anything about how real teams use the app. The cases are written by the author, not drawn from a public dataset.
