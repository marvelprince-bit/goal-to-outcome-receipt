import { createHash } from 'node:crypto';
import { parseISODate } from './dates.js';

/**
 * Parse a two column CSV (header: date,value) into a validated series.
 * Returns { rows, errors, rowCount, hash }. `hash` is a SHA-256 over the normalized, date-sorted rows,
 * so it does not change when rows are reordered or whitespace differs, but it does change if any value changes.
 * If `errors` is non-empty the series must not be used for a receipt.
 */
export function parseSeriesCsv(text) {
  const errors = [];
  const rows = [];
  if (typeof text !== 'string' || text.trim() === '') {
    return { rows, errors: ['The file is empty.'], rowCount: 0, hash: null };
  }
  const clean = text.replace(/^﻿/, '');
  const lines = clean.split(/\r?\n/);

  let headerIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== '') {
      headerIndex = i;
      break;
    }
  }
  const header = lines[headerIndex].split(',').map((h) => h.trim().toLowerCase());
  if (header.length !== 2 || header[0] !== 'date' || header[1] !== 'value') {
    return {
      rows,
      errors: [`Line ${headerIndex + 1}: the header must be exactly "date,value".`],
      rowCount: 0,
      hash: null,
    };
  }

  const seen = new Set();
  for (let i = headerIndex + 1; i < lines.length; i++) {
    const raw = lines[i];
    if (raw.trim() === '') continue;
    const lineNo = i + 1;
    const parts = raw.split(',').map((p) => p.trim());
    if (parts.length !== 2) {
      errors.push(`Line ${lineNo}: expected 2 columns, found ${parts.length}.`);
      continue;
    }
    const [date, valueText] = parts;
    if (parseISODate(date) === null) {
      errors.push(`Line ${lineNo}: "${date}" is not a valid date (use YYYY-MM-DD).`);
      continue;
    }
    if (valueText === '' || !/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(valueText)) {
      errors.push(`Line ${lineNo}: "${valueText}" is not a number.`);
      continue;
    }
    const value = Number(valueText);
    if (!Number.isFinite(value)) {
      errors.push(`Line ${lineNo}: "${valueText}" is not a finite number.`);
      continue;
    }
    if (seen.has(date)) {
      errors.push(`Line ${lineNo}: duplicate date ${date}.`);
      continue;
    }
    seen.add(date);
    rows.push({ date, value });
  }

  if (rows.length === 0 && errors.length === 0) errors.push('The file has no data rows.');

  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const hash = errors.length
    ? null
    : createHash('sha256')
        .update(rows.map((r) => `${r.date}:${r.value}`).join('\n'))
        .digest('hex');
  return { rows, errors, rowCount: rows.length, hash };
}
