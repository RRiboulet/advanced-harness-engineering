# Offline accounting fixtures (wave21-03/wave21-04)

Token-free fixture result cells under `results/` exercise captured actual
parent/worker model accounting and same-model comparison gating. They are
synthetic v1 cells for offline reads only, not live benchmark evidence.

Each state contains one `typo` cell under
`results/<state>/<encoded-model>/typo.json`:

- `verified-current-warn` vs `verified-candidate`: captured parent and worker
  are both `openai-codex/gpt-6.3-astra`; accepted and efficiency-comparable.
- `mixed-current-warn` vs `mixed-candidate`: parent is
  `openai-codex/gpt-6.3-astra`, worker is
  `opencode-go/deepseek-v4.1-flash`; marked `mixed` and excluded from
  efficiency/same-model claims (matching the observed pilot mismatch pattern).
- `missing-current-warn` vs `missing-candidate`: a recorded subagent spawn has
  no captured worker trace/model; `tokens.known: false`, `tokens.total: null`,
  marked `missing` (unknown is never zero, protocol model is not substituted).
- `legacy-current-warn` vs `legacy-candidate`: old v1 cells with no
  `accounting` block; load without crashing, marked `legacy-missing`, and
  excluded from same-model/efficiency claims while acceptance is retained.
- `crossmismatch-current-warn` vs `crossmismatch-candidate`: each cell is
  internally verified, but captured actual identities differ across compared
  arms (bare protocol model `shared-model`); the comparison reports a
  `capturedModel:mismatch` protocol mismatch and fails the gate.

Secret-like redaction is covered by the offline `run.mjs` stub test in
`tools/bench/run.test.mjs` (env secret plus `sk-…` captured string redacted to
`[REDACTED]`); no real credentials are stored in these fixtures.

Manual offline checks (write outputs under `/tmp`, not here):

```sh
node tools/bench/summarize.mjs --state legacy-current-warn --results-dir tools/bench/fixtures/accounting/results --out /tmp/legacy.json
node tools/bench/summarize.mjs --compare verified-current-warn verified-candidate --results-dir tools/bench/fixtures/accounting/results --out /tmp/verified.json
node tools/bench/summarize.mjs --compare mixed-current-warn mixed-candidate --results-dir tools/bench/fixtures/accounting/results --out /tmp/mixed.json
node tools/bench/summarize.mjs --compare missing-current-warn missing-candidate --results-dir tools/bench/fixtures/accounting/results --out /tmp/missing.json
node tools/bench/summarize.mjs --compare legacy-current-warn legacy-candidate --results-dir tools/bench/fixtures/accounting/results --out /tmp/legacy-compare.json
node tools/bench/summarize.mjs --compare crossmismatch-current-warn crossmismatch-candidate --results-dir tools/bench/fixtures/accounting/results --out /tmp/cross.json
```
