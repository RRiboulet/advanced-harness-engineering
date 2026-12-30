---
id: "wave5-08"
status: done
blocked-by: []
---

# wave5-08: Blind evaluation of workflow claims

**Parent:** [Wave 5 native engineering workflows specification](../2026-12-29-wave-5-native-engineering-workflows.md)
**Requirements:** W5-R8
**Blocked by:** None (waves 01-07 complete; offline fixtures/protocol need no live authorization)
**Status:** done
**Conflict group:** Universal one writer per shared path across ALL wave5 tickets (wave5-01–10), including explicit overlaps 01 vs 09 and 06 vs 02/07; serialize shared doc/guidance/test edits, timed/bench runs, and final integration. Paths: `tools/bench/{run,summarize,skills,offline-paired}.mjs`, task/fixture/result metadata and authorization gate, `tools/bench/supplemental/{supplemental.test.mjs,scope-audit.mjs,tasks,oracles}`, bench docs/tests (no live runs)

## Scope
Build only the offline blind-evaluation protocol/preregistration fixture (W5-R8), reusing existing `tools/bench` tasks/fixtures/results, isolated worktrees, oracles, redaction, and supplemental `scope-audit.mjs`; no new platform/schema rewrite. Preregister all fields with explicit open, unselected placeholders for first-claim tasks, sample sizes, stop/promote/acceptance thresholds, preregistration location, and live-authorization ownership; do not choose them. Offline fixtures/protocol checks need no live authorization and must not block on open or live decisions; do not run live/network/credentials/spend. Acceptance precedes efficiency (`BENCH-03`); retain every cell incl. failure/timeout/blocked; unknown stays unknown/null; env filtering/scope-audit is never a sandbox. W4 stays opt-in shadow only (full uncached gate authoritative, `--no-cache` not write-free); delta/cache needs W4 closure/security closure + separate approval else full fallback; supplemental stays separate from `final_gate`.

## Exclusions
No unblinded/arm-labelled prompts/repos/graders; no leaked outputs/checks/rubrics/oracles/fixtures/results/sibling candidates or grading hints; no post-hoc changes/cherry-picked cells; no mismatched models/snapshots/prompts/checks/permissions; no efficiency-first or legacy/mixed/unknown cells; no hidden failure/timeout/blocked cell; no live call, network, credential, or unrecorded auth/cell; no audit-as-isolation; no cached-as-fresh, shadow as proof, `--no-cache` write-free, unverified delta/cache as signoff, supplemental covered by `final_gate`, or default promotion; no choosing open first-claim/threshold/live decisions; no new platform/schema rewrite.

## Acceptance criteria
- [x] Offline protocol/preregistration fixture covers arms/variants, tasks, candidate-visible prompts, hidden checks/oracles/rubric, exclusions, sample count, stop/promote thresholds, model/runner/versions, scoring; first-claim tasks, sample sizes, stop/promote/acceptance thresholds, preregistration location, and live-authorization ownership stay explicit open, unselected placeholders and do not block offline fixtures/checks.
- [x] Sanitized candidate workspaces/prompts/labels remove arm labels, expected outputs, hidden checks, rubrics, sibling diffs, prior results, oracle/fixture/result paths, and grading hints; hidden grading stays outside candidate workspace; synthetic-capture scope-audit detects leaks; env filtering/advisory scope-audit never claimed as isolation.
- [x] Offline fixtures reuse existing bench tasks/fixtures/results, worktrees, oracle validation, redaction, `scope-audit.mjs`; match actual captured models (mixed/missing/unknown marked, never same-model), clean snapshot/tree hash, prompt/check hashes, permissions, host load; retain every cell incl. failure/timeout/blocked; acceptance precedes efficiency; fresh/cached/simulated counts separate; unknown stays unknown/null.
- [x] Negative: no live auth/cell/network/credential created; no verified-delta/cache-reuse/shadow-as-proof/`--no-cache` write-free/supplemental-covered/default-promotion claim; W4 stays shadow-only with full uncached fallback; supplemental separate; open first-claim/live decisions stay unchosen.

## Failure conditions
Any unmet criterion or exclusion above fails the ticket.

## Validation
```sh
node --test tools/bench/run.test.mjs tools/bench/supplemental/supplemental.test.mjs
node tools/bench/run.mjs --list
node tools/bench/run.mjs --state smoke --tasks-dir tools/bench/supplemental/tasks --tasks supplemental-retry-bug --models offline-model --dry-run
```
Manual fixture: inspect preregistration/sanitized prompt for no arm labels, hidden grading, leaks, or sibling results; verify matched arm metadata, acceptance-first summary, scope-audit over synthetic captures, clean-fixture offline dry-run; confirm open placeholders are recorded/unselected and do not block offline checks; no live auth/cell written; W4 shadow-only/full fallback and supplemental listed/run separately.

## Evidence

- **Implementation:** added tracked offline fixture files `tools/bench/fixtures/blind-protocol/preregistration.json`, `candidate-visible/prompt.txt`, and `captures/{parent-clean,worker-clean,worker-leak}.jsonl`; added `tools/bench/blind-protocol.test.mjs` (imported by `tools/bench/supplemental/supplemental.test.mjs`) and documented the fixture in `tools/bench/README.md`. Open first-claim/sample/stop-promote/acceptance/location/live-authorization decisions remain explicit `selected: false` placeholders; W4 shadow-only/full fallback, supplemental separation, and no-live-auth claims remain recorded.
- **Regression W5-SEC-BLIND-SANITIZER-HOLE (revision 438125f):** Added red tests first (observed failures on session result paths, binary/unsupported workspace entries, grader files/source paths, and candidate surface separation), then removed the `result-path` negative-lookahead exemptions so any `results/` or `result/` path (including `results/session/prior.json files`, singular/plural result session paths) is flagged, rephrased the clean fixture prose to `prior result or session files` and updated the pinned prompt SHA-256, made `scanLeaks` fail closed on NUL/invalid-UTF-8 binary files and symlink/non-regular entries, moved candidate-visible prompt bytes to `fixtures/blind-protocol/candidate-visible/prompt.txt` separated from hidden preregistration/rubric/oracle, and limited the standalone temp candidate to copied `prompt.txt` + clean workspace while scanning the entire exposed surface (prompt bytes, workspace paths/content, labels) for hidden checks, grader files, and source paths.
- **Green:** `node --test tools/bench/run.test.mjs tools/bench/supplemental/supplemental.test.mjs` → 115/115 pass, 0 fail; `node --test tools/bench/offline-paired.test.mjs tools/bench/skills.test.mjs tools/bench/blind-protocol.test.mjs` → 21/21 pass, 0 fail; `node --test tools/bench/blind-protocol.test.mjs` → 5/5 pass, 0 fail after the final result-path lookahead removal and clean-prose rephrase; `node tools/bench/run.mjs --list` passed; isolated `PI_CODING_AGENT_DIR` smoke offline dry-run for `supplemental-retry-bug` passed without live auth/cell/network/credential writes.
- **Validation note:** a separate-clone check was denied repository identity; the offline dry-run is rerun isolated on the pinned clean checkout during wave5-10.
