export function createTtlCache({ ttlMs = 60000, maxEntries = Infinity, now = () => Date.now() } = {}) {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new TypeError("ttlMs must be a positive finite number");
  if (!(maxEntries === Infinity || (Number.isInteger(maxEntries) && maxEntries > 0))) {
    throw new TypeError("maxEntries must be a positive integer or Infinity");
  }
  if (typeof now !== "function") throw new TypeError("now must be a function");

  const entries = new Map();
  const inflight = new Map();

  function store(key, value) {
    entries.delete(key);
    entries.set(key, { value, expiresAt: now() + ttlMs });
    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value;
      entries.delete(oldestKey);
    }
  }

  function getOrLoad(key, load) {
    if (typeof load !== "function") {
      return Promise.reject(new TypeError("load must be a function"));
    }
    const cached = entries.get(key);
    if (cached) {
      if (now() < cached.expiresAt) {
        entries.delete(key);
        entries.set(key, cached);
        return Promise.resolve(cached.value);
      }
      entries.delete(key);
    }
    const pending = inflight.get(key);
    if (pending) return pending.promise;

    const record = { promise: null };
    let result;
    try {
      result = load(key);
    } catch (err) {
      return Promise.reject(err);
    }
    record.promise = Promise.resolve(result).then(
      (value) => {
        if (inflight.get(key) === record) {
          inflight.delete(key);
          store(key, value);
        }
        return value;
      },
      (err) => {
        if (inflight.get(key) === record) inflight.delete(key);
        throw err;
      },
    );
    inflight.set(key, record);
    return record.promise;
  }

  function invalidate(key) {
    entries.delete(key);
    inflight.delete(key);
  }

  function clear() {
    entries.clear();
    inflight.clear();
  }

  return { getOrLoad, invalidate, clear };
}
