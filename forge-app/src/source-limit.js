/**
 * How many distinct Jira-counted data sources one receipt history may carry. Every distinct source is re-pulled as the
 * reader when the history is opened (metric-access.js), so the number must stay small enough to check in one request.
 * The save refuses the source that would exceed it, so a history can never grow past what can be checked.
 */
export const MAX_SOURCES = 20;
export const sourceIdentity = (s) => [s.jql, s.dateField, s.bucket, s.from, s.to, s.asOf ?? '', s.datasetHash ?? '', s.issueSetHash ?? ''].join('\u0001');
