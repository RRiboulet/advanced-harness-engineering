---
id: "wave1-08"
status: done
blocked-by: ["wave1-01"]
---

# wave1-08: Prepare reproducible vanilla Pi baseline pairing and run token-free preflight

**Parent:** [Wave 1 foundations integration specification](../2026-12-28-wave-1-foundations.md)
**Requirements:** R6
**Blocked by:** wave1-01
**Status:** done

## Scope

Prepare and record the token-free, offline part of the P1 BENCH-01 vanilla Pi baseline pairing. Recreate and preserve a reproducible localhost OpenAI-completions recording stub/protocol (no live model or network) matching the method in the [2026-12-28 assessment](../../strategy/assessments/2026-12-28-everyday-engineering.md): clean `git archive <recorded-commit> | tar -x` fixture snapshot at the same path length/string in both arms, isolated disposable `HOME`/`--agent-dir`/`--session-dir`, literal dummy key, `PI_OFFLINE=1`, `--no-session --offline --approve --thinking off`, prompt `Reply with only OK.`, vanilla arm `--no-extensions --no-skills --no-mcp` (or bench `--state vanilla --vanilla`), harness arm loading repository `.pi`/skills/extensions/`AGENTS.md`. Preserve the stub/procedure in the repository under the R6 boundary (`tools/bench` runner/tasks/results) so measurement does not depend on an ephemeral temp file; record fixed prompt/instruction overhead and setup time, protocol, versions, host load, failures, and limitations.

Prepare/validate clean fixtures for token-free bench preflight without touching dirty worktrees. Record that representative task acceptance results and live runs are deferred to wave1-09 pending explicit live spend authorization; make no efficiency comparison claim before acceptance.

Read-only preflight is allowed before wave1-01 completes; no worktree/fixture or repository mutation before wave1-01's preservation record.

## Exclusions

No live model/token/network spend or real credentials (wave1-09), no running on dirty fixtures, no benchmark runner redesign or task manipulation to improve results, no efficiency claim without acceptance results, no modifying real host profiles/config. No dependency of P0 tickets on wave1-09.

## Acceptance criteria

- [x] The localhost recording stub and offline measurement protocol are preserved reproducibly in the repository (or documented tracked command/artifact under `tools/bench`), using a clean pinned-commit fixture, isolated disposable dirs, dummy key, `PI_OFFLINE=1`, fixed prompt/options, and vanilla vs harness arms; repeating the run confirms stable sizes/prompt hash.
- [x] Baseline records fixed prompt/instruction overhead (request/system/tool/context sizes and `chars/4` estimate with limitation noted) and setup time for vanilla Pi with the same model/repository snapshot; protocol, versions, host load, failures, and limitations are recorded.
- [x] Token-free bench preflight passes: `--list`; clean-fixture `--dry-run` per README; bench unit tests; no live tokens or network requests; fixtures validated clean (dirty fixture refusal exercised/recorded).
- [x] Evidence clearly marks live representative task runs/acceptance results as pending wave1-09 authorization and makes no efficiency comparison/acceptance claim from the offline measurement alone.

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

## Evidence

### Revision, preserved artifacts, and environment

- Branch/worktree: local `w1-bench` at `.worktrees/w1-bench`, created from `feature/wave1-foundations` HEAD `05728ad72975b93a2576d53381953f95e7aeab69` (descendant of `dev` `315be72`). The measurement fixture is pinned to that recorded commit (`--ref 05728ad`), and the committed artifacts are:
  - `tools/bench/offline-paired.mjs` — preserved localhost OpenAI-completions recording stub and offline paired protocol (no live model/network, no dependency on the old `/tmp/pi-baseline-paired/measure.mjs`).
  - `tools/bench/README.md` — protocol, reproduction command, guarantees, timing note, and limitations.
  - `tools/bench/results/offline/paired-first-request.json` — recorded result artifact (not a live model run).
- Versions recorded by the artifact: Pi `1.12.0`, Node `v24.22.2`, Git `git version 2.43.0`, host `Linux 7.0.0-1016-oracle arm64`, 2 CPUs. Host load (`cat /proc/loadavg`) around the recorded measurement: before `1.50 1.32 2.14 4/590 2284028`, after `1.70 1.36 2.15 4/586 2287920`; validation shell later `1.22 1.36 2.10 3/550 2293958`. Concurrent CPU activity was present (`ps` showed other `pi` processes at 5.8% and 2.4% CPU and a `MainThread` at 66.6%), so timing values are explicitly load-sensitive.

### Preserved offline protocol and recorded result

Exact recorded command (exit `0`, `failures: []`):

```sh
node tools/bench/offline-paired.mjs \
  --ref 05728ad --runs 2 \
  --work-dir /tmp/pi-baseline-offline-05728ad \
  --out tools/bench/results/offline/paired-first-request.json
```

- Clean fixture: `git archive 05728ad | tar -x -C /tmp/pi-baseline-offline-05728ad/fixture` (archive 9,738,240 B, 727 files, archive SHA-256 `ec0514731d5c885c4743c4eef77d739e96dca61ea1a967758023f8cc5722343a`, tree SHA-256 `8e35d06d9b47272468910ec77296cdbcb3d7c9574932d2bd016db51e463d7196`); the same fixture path string/length was used for both arms. Every run verified the fixture tree hash was unchanged and clean (`fixtureClean: true`, 0 failures).
- Each arm/run used fresh disposable `HOME`/`XDG_*`/`--agent-dir`/`--session-dir`, only local `models.json` + empty `settings.json`, literal dummy key `offline-placeholder`, loopback `127.0.0.1` stub, and `PI_OFFLINE=1`. Flags: `--mode json --offline --approve --no-session --thinking off --provider local-offline --model offline-model`, prompt `Reply with only OK.` (19 chars, SHA-256 `97c0832775f8ea3aa1b557c6ae5aff5502772df664ff3ee1d73fc975d3b8c040`). Vanilla adds `--no-extensions --no-skills --no-mcp`; harness loads repository `.pi`, skills, extensions and `AGENTS.md`.
- Fixed prompt/instruction overhead (first request; `chars/4` estimate is `ceil(request body JSON chars / 4)` and the breakdown sums system+user+tools chars/4):

| Metric | Vanilla Pi | Harness | Delta |
|---|---:|---:|---:|
| Request body | 13,073 B / 13,065 chars | 28,816 B / 28,798 chars | +15,743 B (2.20x) |
| System prompt | 9,830 chars / 9,838 B | 16,038 chars / 16,046 B | +6,208 chars |
| Tool definitions | 4 tools / 2,841 B | 9 tools / 9,199 B | +6,358 B (3.24x) |
| User/context text | 19 chars | 2,968 chars | +2,949 injected `<context-delta>` chars |
| `chars/4` estimate (body JSON) | 3,267 | 7,200 | +3,933 (2.20x) |
| `chars/4` breakdown (system+user+tools) | 3,174 | 7,052 | +3,878 (2.22x) |

- Stable hashes: vanilla system prompt `04f878019e47d90d90b9049d470ab98c2100bf8c6c5b8b684064bc526df14927`, harness system prompt `ba2b46fd38a85992ec26496bd28542f84324531345b5b8a68de8536c1afd3257`, tools JSON `98d02b1a...` vs `e3dfbe8f...`, prompt messages `97c08327...` in both arms. Two runs per arm (`--runs 2`) and a second reproduction invocation with the same `--ref`/`--work-dir` (written to a temporary `/tmp` output, then compared and removed) produced identical sizes, system-prompt hashes, tool hashes and fixture tree hash. Harness `requestBodySha256` varied between runs only because each session injects a fresh `<context-delta delta-id=...>`; `repeatStability` records that as informational and checks deterministic fields (`stable: true` for both arms).
- Setup timing (wall-clock, concurrent load above; not a deterministic overhead): fixture export `177.8 ms`; per-run directory/config `setupMs` vanilla `[0.7, 0.4] ms`, harness `[0.4, 0.3] ms`; Pi launch-to-first-request vanilla `[727.2, 689.4] ms`, harness `[1433.2, 1410.6] ms`; total process wall vanilla `[814.8, 760.6] ms`, harness `[1551.6, 1529.7] ms`. This separates deterministic directory/config setup from process startup, which is noisy under the recorded concurrent host load; request sizes/hashes are the comparison.
- Manual offline/isolation observation: `offline-paired.mjs` builds the child environment from the fixed key list recorded in the artifact (`HOME`, `XDG_*`, `PI_CODING_AGENT_DIR`, `PI_OFFLINE`, minimal `PATH`, Git offline settings; no credential/host-profile env inherited), points `HOME`/`XDG`/agent/session dirs inside the disposable work root, configures only the loopback provider, and records every request received (exactly 1 per run, no unexpected URLs). No live model tokens or external network calls were made; the result artifact lives in the repository rather than only under `/tmp`.
- Limitations recorded in the artifact and README: `chars/4` is a heuristic, not a tokenizer count or real usage; localhost openai-completions shape may differ from real providers; model/provider/cwd/fixture path are baked into bytes; only the initial request is measured (no tool-result turns, task acceptance, wall time or cost); timing is load-sensitive; harness runs with isolated default config (no host packages/settings/MCP/Jira credentials, rtk disabled unless present); `<context-delta>` delta-id makes `requestBodySha256` vary while sizes/system prompt hash stay stable. **No efficiency comparison or acceptance claim is made from this offline measurement; representative task acceptance and live runs remain deferred to wave1-09 pending explicit live spend authorization.**

### Token-free preflight commands and results

- `node tools/bench/run.mjs --list` → exit `0`; listed 14 tasks and effective repos plus `models` line.
- Clean fixture dry-run: cloned local disposable checkout at `05728ad` in `/tmp/w1-bench-clean-fixture` (clean before), then `node tools/bench/run.mjs --state vanilla --vanilla --tasks head-hash --models fast-model --dry-run --repo /tmp/w1-bench-clean-fixture` → exit `0`, output `vanilla fast-model head-hash /tmp/w1-bench-clean-fixture` and `1 cell(s)`.
- Dirty refusal exercised on the same disposable clone after appending `# dirty fixture probe` to `README.md`: the same `--dry-run` → exit `1`, `bench: 1 task repo(s) cannot run, so no cell was started: head-hash: /tmp/w1-bench-clean-fixture is dirty (M README.md)...`; no cell started. The disposable clone was removed afterward; no existing worktree was dirtied.
- `node --test tools/bench/run.test.mjs .pi/extensions/subagent/test/bench.test.ts` → exit `0`, `75` tests, `75` pass, `0` fail, `0` cancelled, `0` skipped, `0` todo (`duration_ms 17066.492204`).
- No live token spend or network requests occurred in any preflight/offline command.
