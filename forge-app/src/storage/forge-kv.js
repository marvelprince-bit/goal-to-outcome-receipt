import { kvs, WhereConditions } from '@forge/kvs';

/**
 * Adapts Forge's key value store (@forge/kvs) to the small interface the receipt store uses.
 * Needs the storage:app scope. Values must be JSON. Writes that must not overwrite use keyPolicy FAIL_IF_EXISTS.
 *
 * NOT proven on a real site until the app is deployed with the scope and installed with --upgrade:
 *  - what error a FAIL_IF_EXISTS write raises when the key exists is decided by the platform, so setIfAbsent does not
 *    depend on it. If a guarded write throws, it re-reads the key. Present means another request won; absent means
 *    the failure was real and is raised again.
 */
export function createForgeKv(store = kvs) {
  return {
    get: (key) => store.get(key),
    set: (key, value) => store.set(key, value),
    delete: (key) => store.delete(key),
    async setIfAbsent(key, value) {
      try {
        await store.set(key, value, { keyPolicy: 'FAIL_IF_EXISTS' });
        return true;
      } catch (err) {
        const existing = await store.get(key);
        if (existing !== undefined) return false;
        throw err;
      }
    },
    /** One page of keys that start with prefix. Returns { results: [{ key, value }], nextCursor }. */
    async listByPrefix(prefix, cursor) {
      let q = store.query().where('key', WhereConditions.beginsWith(prefix)).limit(100);
      if (cursor) q = q.cursor(cursor);
      const page = await q.getMany();
      return { results: page?.results ?? [], nextCursor: page?.nextCursor };
    },
  };
}
