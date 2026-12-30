---
id: "wave7-07"
status: blocked
blocked-by: ["wave7-01"]
---

# wave7-07: Refresh the offline paired first-request baseline at a pinned revision (W7-R5)

**Parent:** [Wave 7 stabilization and measurement specification](../2026-12-30-wave-7-stabilization-and-measurement.md)
**Requirements:** W7-R5 (BENCH-01, PERF-02)
**Blocked by:** wave7-01
**Status:** blocked
**External conditions:** A stable pinned commit and stable measurement inputs are required; if an input changes, repin and re-run rather than compare mismatched inputs. No native host evidence, route approval or live-spend authorization is required; this ticket is independent of host/live work.
**Conflict group:** `tools/bench/results/offline/` result/evidence artifacts and offline benchmark outputs, plus any timing-sensitive bench execution, are one-owner-at-a-time; preserve the historical file, serialize with any concurrent timed bench work, and do not edit wave7-08 live authorization/results or R1 loader files.

## Scope
Use the [localhost offline paired protocol](../../../tools/bench/README.md#offline-paired-first-request-baseline), isolated homes, the identical archived fixture and prompt, and two runs per arm at a recorded stable revision. Record commit, tool versions, host load, arm settings, per-run request bytes and component sizes, variation and limitations. Label any token estimates explicitly. Preserve the historical [paired-first-request.json](../../../tools/bench/results/offline/paired-first-request.json) untouched. Reject missing arms, mismatched snapshots, external connections or credential use, and do not report a winner from a stub. Pin after measurement-affecting changes; if measurement inputs change between pin and run, repin instead of comparing.

## Exclusions
No overwriting or deleting the historical result file; no provider/live call, network access, credential use or external connection; no native host or live-spend dependency; no winner, current-token or accepted-change efficiency claim from the localhost stub; no missing/mismatched arm reported; no dirty-tree measurement via `git archive`; no edits to the historical benchmark protocol or unrelated files.

## Acceptance criteria
- [ ] The pinned commit is recorded and the archive-based measurement is limited to committed content; measurement inputs (archived fixture, prompt, runner/protocol, isolated home) are recorded as stable before the run, and any change triggers a repin/new run instead of a mismatched comparison.
- [ ] Both arms run with two runs per arm through the localhost protocol; resulting JSON is inspected for both arms including failed attempts, with no missing arms, mismatched snapshots, external connections or credentials.
- [ ] Record commit, tool versions, host load, arm settings, per-run request bytes, component sizes, variation and limitations; any token estimates are explicitly labeled as estimates.
- [ ] The historical `paired-first-request.json` remains byte-preserved; no winner or current-token claim is made from the stub, and evidence remains independent of native host/live authorization.

## Failure conditions
Overwriting/removing the historical file; measuring uncommitted content or claiming a dirty checkout as the pinned revision; missing/mismatched arm or snapshot; external/network/credential use; missing failed attempts; reporting a winner/current overhead/accepted outcome from the stub; changing inputs without repinning; or depending on host/live work.

## Validation
```sh
ref=$(git rev-parse --verify HEAD) && out=$(mktemp -d) &&
node tools/bench/offline-paired.mjs --ref "$ref" --runs 2 \
  --work-dir "$out/work" --out "$out/pair.json"
```
Manual: before the run record the pinned commit, tool versions, host load, instrument/inputs and fixture/prompt snapshot hashes; if any measurement input changed, repin and restart. Inspect both arms and failed attempts in the resulting JSON, record per-run request bytes and component sizes, variation and limitations, and verify the historical file's hash/bytes are unchanged. Confirm no external connection or credential is used; report no winner from the stub.

## Evidence
Pending. Initial parent-spec context at `71a6ce6`: the historical file measured 13,073 vanilla versus 28,816 harness request bytes at `05728ad`; it is historical only, neither current token usage nor evidence of a better/worse accepted change. Record the pinned revision, exact command/exit, resulting JSON path/content or sanitized summary, input-stability check, historical-file preservation check, host load/tool versions, both arms including failures, limitations and explicit token-estimate labels.
