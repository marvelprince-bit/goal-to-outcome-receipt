/**
 * Paging tokens for lists of receipts. The position in storage stays on the server; the reader gets a random token
 * that works only for them, for one kind of list, for an hour. A storage position handed to the browser could be
 * compared between pages to estimate how many receipts this reader was not allowed to see.
 */
import { randomUUID } from 'node:crypto';

const TTL_MS = 60 * 60 * 1000;
const TOKEN = /^[0-9a-f-]{36}$/;

export async function issueCursor(kv, { kind, by, offset, nowMs = Date.now() }) {
  if (!kv || typeof kv.set !== 'function') return null;
  const token = randomUUID();
  await kv.set(`listcursor:${token}`, { kind, by: by ?? null, offset, atMs: nowMs });
  return token;
}

/** The position a token stands for, or 0 when there is no usable token (start from the beginning). */
export async function readCursor(kv, token, { kind, by, nowMs = Date.now() }) {
  if (!kv || typeof token !== 'string' || !TOKEN.test(token)) return 0;
  const c = await kv.get(`listcursor:${token}`);
  if (!c || c.kind !== kind || (c.by ?? null) !== (by ?? null) || !(nowMs - c.atMs < TTL_MS)) return 0;
  return Number.isInteger(c.offset) && c.offset > 0 ? c.offset : 0;
}
