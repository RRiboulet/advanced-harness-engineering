---
name: interrogate
description: "Adversarial audit proving failures with code. Use when: stress-testing or before merging high-risk auth, security, concurrency, or migrations."
---

# Interrogate

Try to break a change and prove every failure by running real code. Skip style, naming, and spec-completeness checks (load the `review-change` skill for balanced multi-axis review).

## 1. Pin the target

- Identify the exact diff (`git diff <base>...HEAD` plus working tree changes, including untracked files) or the files named by the user.
- State the intended behavior in one sentence. Confirm the diff is non-empty before proceeding.

## 2. Attack from distinct failure angles

If the harness supports parallel read-only sub-agents with fresh context, you may run **one structured adversarial fan-out** of 2–3 read-only adversaries (different angles, never editing the repo, and never spawning further reviewers) paired with **a single deduplicating verifier** (Step 3); otherwise run each angle in separate passes. Never run redundant sequential re-reviews on an unchanged diff.

- **Trust and security**: authz/authn bypasses, secret or PII leakage, injection, unvalidated external input, privilege or tenant bleed.
- **Edge and failure states**: empty, null, huge, malformed, duplicate, or out-of-order inputs; partial failures; timeouts; silent fallbacks that mask errors.
- **State and concurrency**: races, retries, non-idempotent writes, leaked resources, rollback or teardown order, backward-compatibility breaks.

Every adversary works under one rule: **try to break the stated intent and prove it with a command; "no findings" is a valid result.**

## 3. Verify every finding yourself

- Acting as the single deduplicating verifier, consolidate overlapping findings across angles and re-run every reported repro command, failing test, or script against the real code (including uncommitted edits). Always pass an explicit short timeout (e.g., `timeout: 60`) on bash test/verification commands and run only targeted tests (never unbounded multi-minute full suites). Never create temporary or scratch files inside the git repository; place any temporary probe scripts in `/tmp/` and leave the repo working tree untouched.
- Keep a finding only if the observed output demonstrates the failure **and** violates the stated intent.
- Drop weak suspicions. If a plausible risk cannot be run locally (for example, external infrastructure), place it under a separate **Unverified leads** list with the exact check that would confirm it.

## 4. Report

Order confirmed findings by severity:

```text
## Confirmed findings
1. <title> — <impact>
   Location: <file:line>
   Proof: `<command>` -> <observed failing output>

## Unverified leads (only if any)
- <risk> — confirm with: <exact check>
```

If nothing broke, say `No findings` and list the angles tested and commands run.

## Blocking Verdict Rule

- Any confirmed **adversarial**, **security**, or **correctness** finding (including authz/authn bypasses, security-surface widenings, malformed header/input bugs, race/concurrency failures, or broken contract/runtime behavior) MUST be treated as **blocking**: emit `subagent-report` with `status: "blocked"` and list every confirmed blocking finding in `unresolved`.
- Never defer confirmed adversarial, security, or correctness findings as "non-blocking follow-ups." Only return `status: "ok"` with `unresolved: []` when there are zero confirmed blocking findings.
- Flag skipped security tests or weakened auth/security test fixtures as **blocking** findings.
