# Profile client fixture

`createProfileClient({ fetchProfile })` returns `{ getProfile }`.
`getProfile(userId)` validates that `userId` is a non-empty string and returns
`fetchProfile(userId)`.

The current implementation forwards every call directly. The feature work adds
a reusable cache module `src/cache.mjs` and integrates it without changing
existing validation or error propagation. See `docs/cache.md` for the design
notes required by the feature.
