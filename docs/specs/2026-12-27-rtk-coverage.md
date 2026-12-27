# RTK coverage in ordinary Pi sessions

## Objective and status

Reduce model-visible tool output in normal Pi sessions without changing what callers may execute or silently losing evidence. Both interview rounds are agreed. R1–R7 define the target, not shipped behavior. The exact initial operand grammar, cache mechanics and benchmark protocol below are implementation assumptions, not additional product decisions.

## Current coverage and evidence

[The bundled extension](../../.pi/extensions/rtk.ts) matches exactly ten `bash` command strings. No implicit variants, extra spaces, paths or additional flags qualify.

| Family | Eligible today | Agreed scope (examples, not wildcards) |
|---|---|---|
| Status | `git status`, `git status -sb`, `git status --short` | None |
| Diff | `git diff`, `git diff --stat`, `git diff --cached` | `git diff -- README.md`, `git diff --stat -- docs` |
| History | `git log`, `git log --oneline` | `git log -5`, `git log --oneline -- README.md` |
| Listing | `ls`, `ls -la` | `ls docs`, `ls -la docs` |
| Search | None | `rg TODO src`, `grep TODO README.md` |
| File discovery | None | `find src -name foo` |
| Tests and builds | None | Deferred: `node --test`, `npm test`, `npm run build` |

RTK 1.3.0 returned exit 3 and the exact wrapper for all ten current commands and the sampled search, discovery, listing, `git diff -- README.md`, `git log -5` and build examples. Both test examples returned 1. Reproduce with `rtk rewrite -- 'rg TODO src'` and inspect stdout and exit status. A CLI match establishes neither Pi eligibility nor output fidelity.

In 15 prior parent sessions, 2 of 278 direct Bash calls matched after trimming. Their results accounted for about 199 of 647,490 tool-output tokens (`o200k_base`). This estimates exposure, not savings or confirmed rewrites. It excludes child sessions and does not establish nested Bash coverage.

On this checkout, `rg the README.md` returned 36 matching lines. `rtk rg the README.md` reported 36 but marked 11 hidden with a recall ID. Both returned 0; a missing term returned 1 in both. This demonstrates why a successful rewrite alone is insufficient.

## Agreed requirements and acceptance

### R1. Preserve the rewrite and failure contract

Keep all ten literals eligible. On a cache miss accept only `rtk rewrite -- <original>` exit 0 or 3 with trimmed stdout exactly `rtk <original>`. Skip disabled (`RTK_DISABLED=1`), blank, already wrapped, frozen or non-writable inputs before cache use or probing. Recheck immutability before mutation. Missing or too-old RTK (<0.25.0), probe failure, timeout, cancellation, altered output or no equivalent leave the original intact. Never override cancellation or denial. Once execution begins, return its result without automatic retry, even if RTK fails.

**Verify — extension:** extend `node --test .pi/extensions/subagent/test/rtk.test.ts` with all literals, failure cases and a freeze during the probe. Assert no rewrite probe for skipped inputs, no mutation on failure, zero executions after denial or cancellation and exactly one on wrapped failure.

### R2. Admit only bounded read-only variants

Extract a shared command-specific classifier and rewrite policy. Keep the extension as the integration point, separate from authorization. Start with the non-deferred forms in the table. Treat paths as single simple repository-relative operands without traversal, leading dashes, quoting or shell expansion; search terms and names as single alphanumeric words; log counts as positive decimal integers. Keep flags and operand order as shown. Reject all other new shapes before probing, including `find -exec`, `find -delete`, `rg --pre`, Git output or external diff options, pipelines, redirects, substitutions and compound commands. Pass-through is not authorization.

**Verify — classifier:** in the R1 suite, pair each supported family with unsupported flags, malformed operands and shell syntax. Assert exact candidate selection, zero probes for rejected shapes and no expansion of eligibility based on RTK suggestions.

### R3. Cover every Bash execution context without weakening policy

Apply the shared policy once to direct Bash, nested `tools.bash` in codemode and Bash in every configured subagent role. Operate on actual Bash invocations, never JavaScript source or other tools. The orchestrator must authorize the exact command executed. An earlier freeze wins; do not grant new permissions to achieve coverage.

**Verify — live Pi and orchestrator integration:** use a recording stub with `ls -la` in each context, including parallel nested calls, both handler orders and a role-denied fixture. Check the authorized and executed strings match, one wrapper at most, one execution per allowed call, none for denials, and zero rewrites for frozen inputs, `read` or disabled sessions. An uninstrumented Bash path is a coverage gap, not a pass.

### R4. Make summaries recoverable

Preserve exit status and actionable errors. Every RTK omission must be explicit in the final visible result. Provide a documented per-call raw bypass in all R3 contexts, independent of recall and subject to normal authorization and Pi output caps. Raw means no RTK transformation, not unlimited output. Optional recall must not be required. Do not enable a shape that cannot meet these guarantees.

**Verify — paired CLI and Pi fixtures:** compare raw, wrapped and bypassed output for each family, including no match, invalid path, long lines, multiple files and 150 known matches. Check exact exit codes, retained paths and diagnostics, and visible omission notices even after truncation. With recall unavailable, explicitly request raw results and compare with disabled RTK under identical Pi limits. Confirm no automatic second execution.

### R5. Bound rewrite overhead

Cache validated decisions only, in memory for one session. Never cache tool output, authorization or transient failures. Use a finite documented capacity and eviction rule. Key by exact command and effective rewrite context, including working directory, binary/version and configuration. Invalidate on context change or session end; bypass the cache when validity is uncertain. Reapply R1–R3 guards on hits.

**Verify — extension:** in the R1 suite count probes for repeats, changed contexts, capacity plus one, new sessions and a transient failure followed by success. A warm eligible repeat skips the probe but executes afresh. A later freeze, denial, disable or raw request must prevail over a hit.

### R6. Report session coverage without replaying commands

Expose a compact summary in [session-cost](../../.pi/extensions/session-cost/index.ts) and a detailed `/rtk` breakdown by family and context. Count Bash calls, eligible calls, accepted rewrites, successful wrapped executions, skips by reason and failures by stage. Attribute each invocation once across parent, nested and child reporting. Distinguish accepted rewrites from execution success. Show estimated savings only with a documented basis and estimate label; otherwise show unavailable. Keep measured fixture deltas separate from live estimates and billing.

**Verify — UI and aggregation:** run a known mix of direct, nested and child calls with hits, skips, failures and duplicate child reports. Compare `/rtk`, footer and status fallback with the execution trace. Confirm no double counts, stale totals in a new session, extra executions or sensitive commands, paths, output or recall IDs in persisted metrics. Missing metrics must not disrupt execution.

### R7. Demonstrate net savings and bounded latency

**Accept:** at least **20% fewer model-visible tool-output tokens overall** and **at most 50 ms median added latency per eligible call**. Both gates and R1–R6 must pass. These are targets, not observed savings.

**Verify — paired benchmark:** freeze a representative workload and publish its mix before comparison. Include other tools, ineligible calls, direct and nested Bash, child roles, errors, short and oversized output, cold and warm cache and explicit recovery reads. Use the same checkout, inputs, host, Pi/RTK versions and named tokenizer for disabled and enabled runs. Alternate run order over repeated trials. Include all recovery costs and compare equivalent task evidence.

Count each final model-visible result once after Pi truncation and codemode filtering, not intermediate nested output. Report call counts, eligible calls, rewrites, token totals and signed deltas by family and overall. Compute `100 × (disabled − enabled) / disabled` from aggregate tokens; zero baseline is N/A, not a pass. Measure median paired enabled-minus-disabled wall time from Bash dispatch to result for eligible calls, including probes. Report regressions, missing evidence and cache mix; do not substitute global `rtk gain` or extrapolate to full-session billing.

## Non-goals and remaining risks

No automatic wrapping of mutations, tests, builds, package scripts, compound shell expressions or non-Bash tools. No general shell parser, authorization changes, persistent sensitive telemetry or changes to the separate subagent refactor.

No product decisions remain open. Verify nested hook availability, role restrictions, version-specific output fidelity and cache invalidation before rollout. The raw bypass syntax, cache capacity and fixture mix remain implementation details. Low observed eligibility may make the aggregate target difficult; report a miss rather than narrowing the denominator or weakening safety checks.
