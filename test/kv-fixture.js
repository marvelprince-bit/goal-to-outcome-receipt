/** In memory stand in for the key value interface used by the receipt store, with failure injection. */
export function memoryKv({ failGet = false, failSet = false, loseRace = false } = {}) {
  const data = new Map();
  const kv = {
    data,
    writes: [],
    opts: { failGet, failSet, loseRace },
    async get(key) {
      if (kv.opts.failGet) throw new Error('kv get failed');
      return data.has(key) ? JSON.parse(JSON.stringify(data.get(key))) : undefined;
    },
    async set(key, value) {
      if (kv.opts.failSet) throw new Error('kv set failed');
      kv.writes.push(['set', key]);
      data.set(key, JSON.parse(JSON.stringify(value)));
    },
    async delete(key) {
      if (kv.opts.failSet) throw new Error('kv delete failed');
      kv.writes.push(['delete', key]);
      data.delete(key);
    },
    async setIfAbsent(key, value) {
      if (kv.opts.failSet) throw new Error('kv set failed');
      if (kv.opts.loseRace || data.has(key)) return false;
      kv.writes.push(['setIfAbsent', key]);
      data.set(key, JSON.parse(JSON.stringify(value)));
      return true;
    },
    async listByPrefix(prefix, cursor) {
      if (kv.opts.failGet) throw new Error('kv list failed');
      const keys = [...data.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const page = keys.slice(start, start + (kv.opts.pageSize ?? 100));
      const next = start + page.length < keys.length ? String(start + page.length) : undefined;
      return { results: page.map((key) => ({ key, value: JSON.parse(JSON.stringify(data.get(key))) })), nextCursor: next };
    },
  };
  return kv;
}
