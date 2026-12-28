---
id: "wave1-08"
status: ready
blocked-by: ["wave1-01"]
---

# wave1-08: Prepare reproducible vanilla Pi baseline pairing and run token-free preflight

**Parent:** [Wave 1 foundations integration specification](../2026-12-28-wave-1-foundations.md)
**Requirements:** R6
**Blocked by:** wave1-01
**Status:** ready

## Scope

Prepare and record the token-free, offline part of the P1 BENCH-01 vanilla Pi baseline pairing. Recreate and preserve a reproducible localhost OpenAI-completions recording stub/protocol (no live model or network) matching the method in the [2026-12-28 assessment](../../strategy/assessments/2026-12-28-everyday-engineering.md): clean `git archive <recorded-commit> | tar -x` fixture snapshot at the same path length/string in both arms, isolated disposable `HOME`/`--agent-dir`/`--session-dir`, literal dummy key, `PI_OFFLINE=1`, `--no-session --offline --approve --thinking off`, prompt `Reply with only OK.`, vanilla arm `--no-extensions --no-skills --no-mcp` (or bench `--state vanilla --vanilla`), harness arm loading repository `.pi`/skills/extensions/`AGENTS.md`. Preserve the stub/procedure in the repository under the R6 boundary (`tools/bench` runner/tasks/results) so measurement does not depend on an ephemeral temp file; record fixed prompt/instruction overhead and setup time, protocol, versions, host load, failures, and limitations.

Prepare/validate clean fixtures for token-free bench preflight without touching dirty worktrees. Record that representative task acceptance results and live runs are deferred to wave1-09 pending explicit live spend authorization; make no efficiency comparison claim before acceptance.

Read-only preflight is allowed before wave1-01 completes; no worktree/fixture or repository mutation before wave1-01's preservation record.

## Exclusions

No live model/token/network spend or real credentials (wave1-09), no running on dirty fixtures, no benchmark runner redesign or task manipulation to improve results, no efficiency claim without acceptance results, no modifying real host profiles/config. No dependency of P0 tickets on wave1-09.

## Acceptance criteria

- [ ] The localhost recording stub and offline measurement protocol are preserved reproducibly in the repository (or documented tracked command/artifact under `tools/bench`), using a clean pinned-commit fixture, isolated disposable dirs, dummy key, `PI_OFFLINE=1`, fixed prompt/options, and vanilla vs harness arms; repeating the run confirms stable sizes/prompt hash.
- [ ] Baseline records fixed prompt/instruction overhead (request/system/tool/context sizes and `chars/4` estimate with limitation noted) and setup time for vanilla Pi with the same model/repository snapshot; protocol, versions, host load, failures, and limitations are recorded.
- [ ] Token-free bench preflight passes: `--list`; clean-fixture `--dry-run` per README; bench unit tests; no live tokens or network requests; fixtures validated clean (dirty fixture refusal exercised/recorded).
- [ ] Evidence clearly marks live representative task runs/acceptance results as pending wave1-09 authorization and makes no efficiency comparison/acceptance claim from the offline measurement alone.

## Failure conditions

- Measurement depends on ephemeral temp files/paths rather than a preserved reproducible stub/procedure.
- Runs occur on dirty fixtures, spend live tokens/network without authorization, read real host profiles/credentials, or fail to isolate dirs.
- Protocol, versions, failures, limitations, or fixed overhead/setup-time records are missing.
- Efficiency or acceptance is claimed without representative task acceptance results; wave1-09 is pulled into the P0 dependency chain.

## Validation

Run and record from the repository root:

```sh
node tools/bench/run.mjs --list
node tools/bench/run.mjs --state vanilla --vanilla --tasks head-hash --models fast-model --dry-run
node --test tools/bench/run.test.mjs .pi/extensions/subagent/test/bench.test.ts
```

For `--dry-run`, use clean fixtures matching `tools/bench/README.md` (or a clean `--repo` checkout) and record that dirty fixtures are refused. Run the preserved localhost-stub offline measurement against clean exported fixtures with isolated temporary dirs; record the exact command/procedure, prompt sizes/hash, versions, host load (`cat /proc/loadavg`), and limitations. Manual observation: verify no real host config/credentials were read, no live network/model calls occurred, and the result/protocol artifact is preserved in the repo rather than only under `/tmp`.
