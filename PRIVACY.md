# Privacy policy: Goal to Outcome Receipt

Last updated: December 16, 2026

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

Saved receipts are never changed after saving. Anyone on your site can see a receipt only if they can see all of the Jira work it links to.

## Rovo agent

If you use the Outcome Receipt Agent in Rovo, your questions and the agent's answers are handled by Atlassian Rovo under Atlassian's terms. The agent only reads saved receipts and Jira work you can already see.

## Removing data

Uninstalling the app removes its access to your site. Storage of Forge app data follows Atlassian's data handling for Forge apps.

## Contact

Questions about this policy: open an issue at https://github.com/marvelprince-bit/goal-to-outcome-receipt/issues
