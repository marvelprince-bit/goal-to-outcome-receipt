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
| fence-adversarial | 21 wordings that must be dropped: causal verbs, "due to", "attributable to", "stems from", "behind the", "main story", "key driver", "real reason", instructions, verdict restatements, invented numbers, links and markup. | all dropped |
| allowed-by-design | "may explain" and "may account for" are kept: tentative candidates, shown as untested. | pass |
| real-data | Weekly atmospheric CO2 at Mauna Loa (Keeling and Whorf, Scripps Institution of Oceanography), 1994 to 2001, as shipped in the statsmodels package, with its real gaps. For five yearly windows and two targets each (just below and just above the observed mean) the engine's baseline, mean, point count and verdict are compared with a separate plain-loop calculation. | 10 of 10 match |
| known-limits | Wording the fence cannot judge. | 0 of 1 slips through |

## Known limit

No wording in the corpus slips through now, but that is a statement about the corpus, not about every sentence a model can write. The fence is pattern matching on a fixed list of
causal and instruction wording plus structural rules (cites real findings, tentative, numbers only from the evidence).
It cannot judge meaning. That is why hypotheses are always shown as untested, labelled "not findings", cannot change a
receipt or a verdict, and are never used to create work. The fence reduces what a model can say. It does not make it right.

## History

The first run of this corpus found five wordings that passed ("attributable to", "stem from", "behind the gap",
"wave the target through", "skip the review") because the fence did not list them while it already blocked "due to".
They were added, and the corpus now keeps them as regression cases. A later review named "may well be the main story here" as a wording that implied an unsupported conclusion; "main story", "key driver" and "real reason" style phrases are now blocked and kept as cases too.

## What the real-data group does and does not show

It shows that the arithmetic and the window and gap handling agree with an independent calculation on a public series the engine was not tuned on. It does not show anything about how teams use the app, and CO2 is not a business metric: it is a convenient real series with honest gaps.

## What this does not show

It does not measure how often the model's hypotheses are useful. It does not test the live model. It does not prove
anything about how real teams use the app. Apart from the real-data group, the cases are written by the author.
