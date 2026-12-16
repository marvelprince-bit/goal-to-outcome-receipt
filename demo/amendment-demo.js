/**
 * Demo: a promise that was amended after the results existed.
 * ALL NUMBERS ARE INVENTED FOR DEMONSTRATION. Issue keys are placeholders.
 * Original promise: retention up to 80, approved before the window opened.
 * Revised promise: retention up to 70, approved after the measurement data was recorded.
 * Observed 72 beats the revised target and misses the original one.
 */
const point = (date, value) => ({ date, value });

const window = {
  direction: 'increase',
  cadence: 'monthly',
  baseline: { start: '2026-01-01', end: '2026-03-31' },
  observation: { start: '2026-04-01', end: '2026-06-30' },
};

export const amendmentDemo = {
  subject: { type: 'contract', id: 'DEMO-AMEND', name: 'Demo: retention programme (amended target)' },
  versions: [
    { version: 1, approvedAt: '2026-03-31T10:00:00Z', contract: { ...window, target: { value: 80 } } },
    { version: 2, approvedAt: '2026-07-05T10:00:00Z', contract: { ...window, target: { value: 70 } } },
  ],
  rows: [
    point('2026-01-01', 64),
    point('2026-02-01', 65),
    point('2026-03-01', 66),
    point('2026-04-01', 71),
    point('2026-05-01', 72),
    point('2026-06-01', 73),
  ],
  issues: [
    { key: 'GTOR-51', statusCategory: 'done', resolution: 'Done', createdAt: '2026-01-10T09:00:00.000+0000' },
    { key: 'GTOR-52', statusCategory: 'done', resolution: 'Done', createdAt: '2026-01-12T09:00:00.000+0000' },
    { key: 'GTOR-53', statusCategory: 'done', resolution: 'Done', createdAt: '2026-02-02T09:00:00.000+0000' },
  ],
  contractDate: '2026-03-31',
  asOf: '2026-07-10',
  dataRecordedAt: '2026-07-01T08:00:00Z',
  expected: {
    originalStatus: 'not_achieved',
    currentStatus: 'achieved',
    kind: 'prospective_later_amended',
    originalProgress: 7 / 15,
    currentProgress: 7 / 5,
  },
};
