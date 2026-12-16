export const DAY_MS = 86400000;
export const CADENCES = ['daily', 'weekly', 'monthly'];

/** Parse a strict YYYY-MM-DD string to UTC milliseconds. Returns null if invalid (including 2026-02-30). */
export function parseISODate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const [y, m, d] = s.split('-').map(Number);
  const t = Date.UTC(y, m - 1, d);
  const dt = new Date(t);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return t;
}

export function toISODate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

export function daysBetween(aMs, bMs) {
  return Math.round((bMs - aMs) / DAY_MS);
}

/** Number of data points expected in an inclusive window for a reporting cadence. */
export function expectedPoints(cadence, startMs, endMs) {
  if (endMs < startMs) return 0;
  if (cadence === 'daily') return daysBetween(startMs, endMs) + 1;
  if (cadence === 'weekly') return Math.floor(daysBetween(startMs, endMs) / 7) + 1;
  if (cadence === 'monthly') {
    const s = new Date(startMs);
    const e = new Date(endMs);
    return e.getUTCFullYear() * 12 + e.getUTCMonth() - (s.getUTCFullYear() * 12 + s.getUTCMonth()) + 1;
  }
  throw new Error(`Unknown cadence: ${cadence}`);
}

/**
 * Number of distinct reporting periods (days, weeks or calendar months, counted from startMs) that hold at least one
 * point. Several points in one period count once, so three readings in April do not stand in for May and June.
 */
export function periodsCovered(cadence, startMs, times) {
  const s = new Date(startMs);
  const bucket = (t) => {
    if (cadence === 'daily') return daysBetween(startMs, t);
    if (cadence === 'weekly') return Math.floor(daysBetween(startMs, t) / 7);
    if (cadence === 'monthly') {
      const d = new Date(t);
      return d.getUTCFullYear() * 12 + d.getUTCMonth() - (s.getUTCFullYear() * 12 + s.getUTCMonth());
    }
    throw new Error(`Unknown cadence: ${cadence}`);
  };
  return new Set(times.map(bucket)).size;
}
