# Privacy policy: Goal to Outcome Receipt

Last updated: December 18, 2026

Goal to Outcome Receipt is a Forge app for Jira. This page explains what data it reads, what it stores, and where that data goes.

## Where the app runs

The app runs entirely on Atlassian's Forge platform. It makes no calls to servers outside Atlassian, uses no analytics or tracking, and sells or shares no data with anyone. The developer cannot see your site's data.

## What the app reads

- **Jira work items** you link to a receipt (status, resolution, created date, due date, summary). They are read as you, so Jira permissions apply and you only see what you are already allowed to see.
- **Atlassian goals** linked to those work items, through Teamwork Graph, read as you.
- **Outcome data** you paste or upload as CSV (dates and values). The app's Forge functions use it to build a preview; it is stored only when you save a receipt.

## What the app stores

When you save a receipt, it is stored in the app's own Forge storage on your Atlassian site:

- the outcome promise you wrote (name, target, dates, any amendments and their approval times),
- the linked Jira issue keys with their status, resolution, created date and due date at the time of saving (not their titles or descriptions),
- the outcome values used, the computed verdicts and the proof package (checksums of all of the above).

The app also keeps a short-lived cache of the goal shown next to a work item, keyed by your Atlassian account id, so the goal can still be shown when the goal service is briefly unavailable.

Investigations and decisions are also stored: the investigation's numbers and review actions, and for each decision the Atlassian account id of the person, the time, their choice and an optional note of up to 300 characters. Decisions are never edited, only added to. If a person approves an action and creates a task, the Jira issue key is stored with it. A scheduled monitor runs hourly. It reads this storage, records investigations, and re-reads the Jira work that saved receipts link to (status, resolution and dates only, as the app, read only) to record whether that work has changed since the receipt. It calls no model and changes nothing in Jira.

A sealed promise stores only a fingerprint of the contract (not its content), the time, and the Atlassian account id of the person who sealed it.

Creating a task uses the `write:jira-work` scope and runs as the person who clicked, so Jira's own permissions apply. The app never creates or edits Jira work on its own.

Saved receipts are never changed after saving. Anyone on your site can see a receipt only if they can see all of the Jira work it links to.

## AI hypotheses (optional)

When you ask the app to suggest hypotheses after a gap investigation, it sends the investigation's findings to an Atlassian hosted language model through the Forge LLMs API. This is the only AI call the app makes, and it goes to Atlassian, not to the developer or any other company.

- **What is sent:** the numbers and the sentences the app itself wrote for that investigation (for example baseline, observed value, target, and findings such as "3 of 3 counted issues are done"). No Jira titles, descriptions, comments or people are sent.
- **What comes back** is shown as untested hypotheses, checked by the app before display, and never changes a receipt, a target or any Jira work.
- **What is stored:** the accepted hypotheses for an investigation, so the same investigation is not sent twice, and a daily counter of AI runs for your site. Both live in the app's own Forge storage.
- The app works fully without this feature. If the AI service is unavailable or at its usage limit, the app says so and carries on.

## Rovo agent

If you use the Outcome Receipt Agent in Rovo, your questions and the agent's answers are handled by Atlassian Rovo under Atlassian's terms. The agent only reads saved receipts and Jira work you can already see.

## Removing data

Uninstalling the app removes its access to your site. Storage of Forge app data follows Atlassian's data handling for Forge apps.

## Contact

Questions about this policy: open an issue at https://github.com/marvelprince-bit/goal-to-outcome-receipt/issues
