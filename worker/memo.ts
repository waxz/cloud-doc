// Small things kept in this isolate's memory so that D1 isn't asked for them again and again. Each is short-lived, and
// all of them are dropped whenever this isolate handles a request that may change something.

let generation = 0;
const stores: Map<string, unknown>[] = [];

export function memo<T>(ttlMs: number) {
  const values = new Map<string, { value: T; until: number }>();
  stores.push(values);
  return async (key: string, load: () => Promise<T>, keep: (value: T) => boolean = () => true): Promise<T> => {
    const hit = values.get(key);
    if (hit && hit.until > Date.now()) return hit.value;
    const before = generation;
    const value = await load();
    // Not if something changed while it was being read: it may already be out of date.
    if (before === generation && keep(value)) {
      if (values.size >= 1000) values.clear();
      values.set(key, { value, until: Date.now() + ttlMs });
    }
    return value;
  };
}

export function forgetMemos(): void {
  generation++;
  for (const store of stores) store.clear();
}
