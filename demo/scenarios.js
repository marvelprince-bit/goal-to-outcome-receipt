/**
 * Demo scenarios for Goal to Outcome Receipt.
 * ALL NUMBERS ARE INVENTED FOR DEMONSTRATION. They are not results from any real company, project or Jira site.
 * Issue keys are placeholders: replace them with the keys of the issues you create in your own project.
 */

const monthly = (year, startMonth, values) =>
  values.map((value, i) => {
    const m0 = startMonth - 1 + i;
    return { date: `${year + Math.floor(m0 / 12)}-${String((m0 % 12) + 1).padStart(2, '0')}-01`, value };
  });

const issue = (key, summary, issueType, category, extra = {}) => ({ key, summary, issueType, category, created: '2026-01-15T09:00:00.000+0000', ...extra });

export const scenarios = [
  {
    id: 'DEMO-RET',
    name: 'Demo: Improve 90 day retention',
    story: 'Hero story. All the work shipped, but the metric barely moved. Most dashboards would call this a success. The receipt does not.',
    contractDate: '2026-01-01',
    asOf: '2026-10-15',
    contract: {
      direction: 'increase',
      cadence: 'monthly',
      baseline: { start: '2026-01-01', end: '2026-03-31' },
      observation: { start: '2026-07-01', end: '2026-09-30' },
      target: { value: 80 },
    },
    series: [...monthly(2026, 1, [69, 70, 71]), ...monthly(2026, 7, [70, 71, 72])],
    issues: [
      issue('GTOR-11', 'Redesign onboarding checklist', 'Story', 'done', { resolution: 'Done' }),
      issue('GTOR-12', 'Add day 7 check in email', 'Story', 'done', { resolution: 'Done' }),
      issue('GTOR-13', 'Launch in-app tips', 'Story', 'done', { resolution: 'Done' }),
      issue('GTOR-14', 'Customer success playbook', 'Task', 'done', { resolution: 'Done' }),
    ],
    // Earlier state used to show append only history: the last item was still in progress.
    issuesEarlier: [
      issue('GTOR-11', 'Redesign onboarding checklist', 'Story', 'done', { resolution: 'Done' }),
      issue('GTOR-12', 'Add day 7 check in email', 'Story', 'done', { resolution: 'Done' }),
      issue('GTOR-13', 'Launch in-app tips', 'Story', 'done', { resolution: 'Done' }),
      issue('GTOR-14', 'Customer success playbook', 'Task', 'indeterminate'),
    ],
    expected: { delivery: 'completed', outcome: 'not_achieved', earlierDelivery: 'partial', progress: 0.1 },
  },
  {
    id: 'DEMO-CAN',
    name: 'Demo: Reduce monthly cancellations',
    story: 'The clean win. Work delivered and the target observed. One cancelled ticket is excluded rather than inflating the count.',
    contractDate: '2026-01-01',
    asOf: '2026-10-15',
    contract: {
      direction: 'decrease',
      cadence: 'monthly',
      baseline: { start: '2026-01-01', end: '2026-03-31' },
      observation: { start: '2026-07-01', end: '2026-09-30' },
      target: { value: 12 },
    },
    series: [...monthly(2026, 1, [21, 20, 19]), ...monthly(2026, 7, [13, 12, 11])],
    issues: [
      issue('GTOR-21', 'Cancellation survey', 'Story', 'done', { resolution: 'Done' }),
      issue('GTOR-22', 'Save offer flow', 'Story', 'done', { resolution: 'Done' }),
      issue('GTOR-23', 'Billing reminder emails', 'Story', 'done', { resolution: 'Done' }),
      issue('GTOR-24', 'Loyalty tier pilot', 'Story', 'done', { resolution: "Won't Do" }),
    ],
    expected: { delivery: 'completed', outcome: 'achieved', excluded: 1, progress: 1 },
  },
  {
    id: 'DEMO-SUP',
    name: 'Demo: Reduce support backlog',
    story: 'Honesty under thin data. Only two of the three required observation points exist, so the receipt refuses to judge.',
    contractDate: '2026-01-01',
    asOf: '2026-10-15',
    contract: {
      direction: 'decrease',
      cadence: 'monthly',
      baseline: { start: '2026-01-01', end: '2026-03-31', value: 60 },
      observation: { start: '2026-07-01', end: '2026-09-30' },
      target: { value: 40 },
    },
    series: monthly(2026, 7, [45, 42]),
    issues: [
      issue('GTOR-31', 'Auto triage rules', 'Story', 'done', { resolution: 'Done' }),
      issue('GTOR-32', 'Macro library', 'Task', 'done', { resolution: 'Done' }),
    ],
    expected: { delivery: 'completed', outcome: 'insufficient_evidence' },
  },
  {
    id: 'DEMO-ACT',
    name: 'Demo: Lift activation rate',
    story: 'The target was met, but the metric was already climbing before the work started. The receipt flags it so nobody over-credits the project.',
    contractDate: '2026-01-01',
    asOf: '2026-09-15',
    contract: {
      direction: 'increase',
      cadence: 'monthly',
      baseline: { start: '2026-01-01', end: '2026-04-30' },
      observation: { start: '2026-06-01', end: '2026-08-31' },
      target: { value: 20 },
    },
    series: [...monthly(2026, 1, [10, 12, 14, 16]), ...monthly(2026, 6, [18, 20, 22])],
    issues: [
      issue('GTOR-41', 'Guided setup wizard', 'Story', 'done', { resolution: 'Done' }),
      issue('GTOR-42', 'Sample data on first login', 'Story', 'done', { resolution: 'Done' }),
    ],
    expected: { delivery: 'completed', outcome: 'achieved', trendFlagged: true },
  },
];

export const toCsv = (series) => ['date,value', ...series.map((p) => `${p.date},${p.value}`)].join('\n') + '\n';
