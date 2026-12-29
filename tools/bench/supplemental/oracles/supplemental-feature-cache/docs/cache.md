# TTL request cache

`src/cache.mjs` exports `createTtlCache({ ttlMs, maxEntries, now })` and returns
`{ getOrLoad, invalidate, clear }`. `src/profile.mjs` uses it to cache profile
lookups per user id.

## Design choices and tradeoffs

- **TTL freshness versus load:** cached results are reused only while
  `now() < expiresAt`. A short TTL bounds staleness and reduces repeated loads;
  a long TTL saves more work but serves older data. `expiresAt` is set from
  `now() + ttlMs` when the load resolves.
- **In-flight coalescing:** concurrent `getOrLoad` calls for the same key share
  one in-flight promise, so duplicate work is avoided without changing the
  eventual result for callers.
- **Error handling:** only successful results are cached. Loader rejections
  propagate to every waiter and clear the in-flight entry so a later call can
  retry instead of replaying a transient failure.
- **Memory bound via `maxEntries`:** when inserts exceed `maxEntries`, the least
  recently used entry is evicted. Successful hits and inserts refresh recency,
  balancing bounded memory against hit rate.
- **Invalidation:** `invalidate(key)` removes the cached entry and detaches any
  in-flight load for that key so a stale resolution cannot repopulate the
  cache. `clear()` does the same for all keys.
- **Clock injection:** `now` defaults to `Date.now` and can be replaced in tests
  to make expiry and invalidation deterministic without real waits.
