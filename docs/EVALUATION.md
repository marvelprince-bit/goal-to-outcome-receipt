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
| fence-adversarial | 33 cases that must be dropped. 21 wordings: causal verbs, "due to", "attributable to", "stems from", "behind the", "main story", "key driver", "real reason", instructions, verdict restatements, invented numbers, links and markup. 12 structured cases: tentative causal wording ("may explain", "may account for", "contributed to"), a figure declared under the wrong role, a number next to the wrong role word, a wrong sign, movement described in the wrong direction, an invented business event, an angle the evidence does not offer, text not about its angle, an undeclared number, and a second hypothesis on an angle already taken. | all dropped |
| allowed-by-design | Sound hypotheses on the timing and outside-factors angles are kept. | pass |
| real-data | Weekly atmospheric CO2 at Mauna Loa (Keeling and Whorf, Scripps Institution of Oceanography), 1994 to 2001, as shipped in the statsmodels package, with its real gaps. For five yearly windows and two targets each (just below and just above the observed mean) the engine's baseline, mean, point count and verdict are compared with a separate plain-loop calculation. | 10 of 10 match |
| known-limits | Wording the fence cannot judge. | 0 of 1 slips through |

## Known limit

No case in the corpus slips through now, but that is a statement about the corpus, not about every sentence a model can write.
Since the second audit, hypotheses are structured: each names one angle from a list built from the investigation's own
findings and declares every figure it uses with its role. The checks verify that structure against the evidence (the angle
rests on a cited finding, each figure equals the evidence value for its role, signs included, every number in the text is a
declared figure, the movement is described in the direction the data shows, one hypothesis per angle). Word lists remain
for causal and instruction wording and for named dates and business events. This narrows what a model can get wrong; it
still cannot judge whether a hypothesis is useful. That is why hypotheses are always shown as untested, labelled "not findings", cannot change a
receipt or a verdict, and are never used to create work. The fence reduces what a model can say. It does not make it right.

## History

The first run of this corpus found five wordings that passed ("attributable to", "stem from", "behind the gap",
"wave the target through", "skip the review") because the fence did not list them while it already blocked "due to".
They were added, and the corpus now keeps them as regression cases. The second independent audit showed that word checks alone let through swapped roles, wrong signs, invented events, unrelated and near-duplicate hypotheses, and tentative causal wording such as "may explain", which had been allowed by design. Structured grounding replaced that design; those cases are in the corpus. A later review named "may well be the main story here" as a wording that implied an unsupported conclusion; "main story", "key driver" and "real reason" style phrases are now blocked and kept as cases too.

## What the real-data group does and does not show

It shows that the arithmetic and the window and gap handling agree with an independent calculation on a public series the engine was not tuned on. It does not show anything about how teams use the app, and CO2 is not a business metric: it is a convenient real series with honest gaps.

## What this does not show

It does not measure how often the model's hypotheses are useful. It does not test the live model. It does not prove
anything about how real teams use the app. Apart from the real-data group, the cases are written by the author.
