# Benchmark output. Real baselines are committed here; smoke runs belong in /tmp.

`offline/paired-first-request.json` is the reproducible token-free localhost-stub
first-request artifact from `tools/bench/offline-paired.mjs` (see
`tools/bench/README.md`), not a live model run. Live representative task results
written by `run.mjs` go in `<state>/<encoded-model>/<task>.json` only after
wave1-09's explicit live spend authorization.
