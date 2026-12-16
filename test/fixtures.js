/** Build a monthly series starting on the 1st of startMonth (1 to 12) of year. */
export function monthly(year, startMonth, values) {
  return values.map((value, i) => {
    const m0 = startMonth - 1 + i;
    const y = year + Math.floor(m0 / 12);
    const mm = (m0 % 12) + 1;
    return { date: `${y}-${String(mm).padStart(2, '0')}-01`, value };
  });
}

/** Illustrative demo scenarios. These are invented numbers, not real project results. */
export const cancellations = {
  contract: {
    direction: 'decrease',
    cadence: 'monthly',
    baseline: { start: '2026-01-01', end: '2026-03-31' },
    observation: { start: '2026-07-01', end: '2026-09-30' },
    target: { value: 12 },
  },
  series: [...monthly(2026, 1, [20, 20, 20]), ...monthly(2026, 7, [12, 12, 12])],
  asOf: '2026-10-15',
};

export const retention = {
  contract: {
    direction: 'increase',
    cadence: 'monthly',
    baseline: { start: '2026-01-01', end: '2026-03-31' },
    observation: { start: '2026-07-01', end: '2026-09-30' },
    target: { value: 80 },
  },
  series: [...monthly(2026, 1, [70, 70, 70]), ...monthly(2026, 7, [71, 71, 71])],
  asOf: '2026-10-15',
};
