# How receipts are stored and checked

Updated 2026-12-16 (app v22, engine `outcome-receipt-engine/0.5.0`).

## What is stored

Forge app storage (`storage:app`), one record per version, never overwritten:

| Key | Holds |
| --- | --- |
| `receipt:contract:<id>:v<N>` | The receipt, its seal, and its proof package (`proofPackage`), written in one create-only write |
| `receipt:contract:<id>:index` | Latest version number. A hint only: reads look past it and repair it |
| `link:issue:<KEY>:contract:<id>` | Which contracts include a Jira issue, for the issue panel |
| `link:pending:contract:<id>:v<N>` | Written after a version is saved and removed once all its issue links are written. The issue panel re-writes links for any marker left behind |
| `receipt:contract:<id>:v<N>:proof` | Old layout only (v5 to v16): the proof stored beside its version. Still read; never written now |

The browser never sends a receipt. It sends the inputs, and the backend recomputes the receipt from live Jira data before saving.

## What is checked on every read

1. **Seal.** A SHA-256 over every receipt field (headline, verdicts, limitations, attribution, timestamps, links). Any edit to the record without the seal being recomputed is caught.
2. **Proof.** The proof package holds the exact inputs. The receipt is recomputed from them and must match, and the stored record must match the proof's receipt field by field. This catches an edit even when someone recomputed the seal.
3. **Chain.** Each proof names the previous version's proof digest. A missing, swapped or reordered version breaks the chain.

## Guarantees under failure and concurrency

| Situation | Behaviour |
| --- | --- |
| Two people save the same contract at once | One wins the create-only write. The other's proof names a stale predecessor, so it is refused and recomputed against the new latest version (up to 3 attempts). The chain stays intact |
| Crash during the save | The version and its proof are one write, so either both exist or neither does. "Nothing was saved" is only said when that is true |
| Crash after the save (links or index) | Reported as saved, with a warning. Reads repair the index. Missing issue links are re-written the next time any issue panel is opened. If storage also failed to record that repair is needed, the warning says to save again, and saving the same receipt again writes any missing links without creating a version |
| Two identical saves at once | No second version. Both callers get the digest of the proof actually stored |
| Someone without access to the linked Jira work | Cannot read the receipt, cannot add a version to it, and is not told which issues are hidden. Access is checked against exactly the versions the new one would follow: if anyone saves in between, the check runs again, so a save that started before the contract existed cannot slip in afterwards. A brand new contract can be saved by anyone who can run the app |
| Receipts saved before issue links existed | Links are backfilled once per site on first panel use, so no receipt drops out of the panel |

## What counts as new evidence

The receipt's fingerprint covers the delivery evidence itself, not only its counts: the sorted list of linked issue keys with each issue's status category, resolution, created date and due date (`delivery.evidence`, from engine 0.5.0). Swapping one done issue for another, or swapping which issue is done, gives a new version even when every count is the same. The same issues in a different order do not.

## Engine upgrades

A receipt is replayed with the engine that made it. When the engine changes (0.4.0 changed the wording of two limitation sentences; 0.5.0 added the evidence list to the delivery summary), receipts made by an earlier engine are not turned into failures:

- Their digests are still checked, computed with the engine named in the proof, so any edit is caught.
- They are not recomputed, and the app, the Rovo agent and `tools/verify-receipt.mjs` all say so ("digests verified, not recomputed").
- Only engines that really produced receipts (0.2.0, 0.3.0 and 0.4.0) get this allowance. A proof naming any other engine is rejected.

## Receipts saved by earlier versions (legacy)

Receipts saved by v5 to v8 have no seal and a proof made by engine 0.2.0. They are labelled **legacy**, not failed:

- Their proof digests are checked with the engine version that made them, so edits are still caught.
- This engine does not replay them, because it calculates coverage differently. The UI and the Rovo agent say so.
- Their limitations and timestamps cannot be checked, because there was no seal. The UI says so.
- New versions can be added on top of them, and the chain links to the legacy proof.

A current receipt cannot pass as legacy by having its seal removed: legacy rules apply only when there is no seal, no embedded proof, and the proof (if any) was made by an older engine.

## Not proven

- That the stored digests have not all been rewritten together by someone with direct storage access. Pinning each proof digest outside app storage (for example on the Jira issue) would close that gap; it is not built.
- How Forge KVS behaves under real concurrent writers. The create-only write (`FAIL_IF_EXISTS`) is the documented primitive; the race was tested against an in-memory store.

Tests: `test/review-defects-2.test.js`, `test/review-defects-3.test.js`, `test/legacy-receipts.test.js` (fixtures written by the real v5, v8 and v16 code with `tools/make-legacy-fixture.mjs`).
