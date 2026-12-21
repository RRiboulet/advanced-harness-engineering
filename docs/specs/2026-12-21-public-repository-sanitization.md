# Public repository sanitization

## Objective
Agreed objective: remove company-identifying and internal traces from every advertised ref and all reachable history without reprinting sensitive values, while preserving distinct `main`/`dev` features and unrelated work. Full advertised-ref/reachable-history sanitization remains the default; only R16's dated owner decision may define a narrower current-only scope, which never implies historical clearance or waives another gate. The remediation and R11–R15 delivery/release actions below are **proposed, separately owner-approved work only**; this spec performs and authorizes no remote change, destructive action or permission grant.

Clearance requires sensitive objects and contaminated history/metadata, including provider-managed copies, to be unreachable; it does **not** require every pre-sanitization object to disappear. Verified clean unchanged content-addressed blobs/trees may retain their OIDs. Maintain the protected inventory across before/after states and scan newly introduced content as well as retained content.

## Observed current behavior — read-only checks, not a repository certification
- The original conversation audit is a **historical snapshot**, not a current inventory: published `main` at `a9a5d21` had 289 files; 4 branch heads, 3 PR heads, no tags, 23 distinct commits and 420 distinct blobs.
- A read-only 2026-12-21 `git ls-remote` recheck found 5 branch heads and 3 PR heads. New `docs/public-repository-sanitization` at `5aae4ef` is the fifth head and was excluded from the old snapshot; R1 must refresh and reconcile every ref before reliance.
- Read-only object/API checks found generic scanner assets on the current feature branch but not advertised `dev`/`main`; hosted workflows list only `checks`. The private runner is local/untracked with local README/test edits, so synthetic local tests are not hosted trusted-CI activation.
- No trusted initial bootstrap, external required scanner workflow, hosted public/private scanner activation, branch protection or ruleset is verified: `dev`/`main` protection queries returned 404 and the repository/parent rulesets query returned empty.
- The audit found no confirmed live secrets (22 synthetic-looking redaction hits), employee/customer fixture PII, or company Jira keys. `PROJ` placeholders and `RB`/`AC` test IDs remain subject to review, not blanket clearance; public GitHub attribution is a separate decision.
- In that original snapshot, the published-main parent and all 6 non-main advertised ref tips retained internal host/account/deployment traces and the old presentation with sensitive benchmark/security details. The audited presentation still contains simulated `Live Harness State`, unsupported comparisons/ROI, notes, and model examples. Tip cleaning or “no confirmed secret” is not historical clearance.

## Data and interface decisions
- Inventory ref names/OIDs, commit/tree/blob IDs, messages and author/committer metadata, paths, presentation source/rendering/notes/hidden/embedded content, fixtures, CI and provider copies. Keep mappings in a protected private inventory; public evidence contains only redacted counts, dispositions and pass/fail.
- Preserve approved public behavior, distinct feature content and unrelated edits. Treat ref topology, commit identity, file paths, presentation structure and CI interfaces as compatibility surfaces; any intentional change needs an owner-approved, redacted mapping.
- Delivery evidence must bind owner approval, exact branch/PR/commit/tag OIDs, check-run ID/event/head SHA, trusted workflow source revision/digest and before/after results. Record explicit negative evidence, including absent/wrong-source checks and protected-data scans; never infer safety from a green or same-named check. Keep protected inputs/raw logs private and publish only redacted outcomes.

## Proposed requirements
**Order:** R16 is logically first. R11 → R12 → R13 → R14 → R15 is the delivery sequence; R1–R9 apply at their existing inventory/sanitization/verification stages, and post-release R9 followed by R10 is mandatory. No PR authorizes its own bootstrap, protection, merge or release, and no scope decision silently waives a gate.

1. **Freeze and inventory before/after.**
   - **Acceptance:** Before containment or rewriting, a named owner authorizes a pre-provisioned, complete, non-shallow, non-partial bare mirror of the exact approved origin, including every advertised branch, tag and PR head. Record each ref's exact literal OID from protected `git ls-remote --symref` snapshots and compare the complete approved and actual-mirror ref/OID maps both before and after the object walk; repeat for the after-inventory and reconcile each old ref to a sanitized successor or approved retirement. Preserve per-ref coverage when shared objects are deduplicated, distinguish sensitive/contaminated objects and metadata from verified clean unchanged content-addressed blobs/trees, and add and scan all new content.
   - **Failure:** An unrecorded/extra/missing ref (including a PR ref), wrong configured origin, non-bare/shallow/partial repository, advertised-or-mirror ref/OID drift during an audit, malformed snapshot, missing object, pipeline error, unexplained count change, unclassified blob or unscanned new content blocks progress.
   - **Boundary:** Read-only inventory; R1 never clones or fetches and uses only the separately authorized pre-provisioned mirror. Deduplicate shared objects by OID only for the walk, never ref coverage. Never use stale local ref names in place of snapshot OIDs. No rewrite or push.
   - **Check:** Extract and run the [shared repository validation procedure](#shared-repository-validation-procedure) in `r1` mode with ticket 11's explicit inputs. It validates the configured origin and mirror refspec, repeated approved snapshots and actual `show-ref --head` maps before and after the exact-OID walk, and fails closed on malformed input, drift or missing objects. Keep raw snapshots and manifests protected. Manually classify the walked objects and reconcile protected before/after sanitization states per ref; those expected states are separate R1 runs, not drift hidden by local ref names. A clean unchanged blob/tree may retain its OID only after verification; sensitive/contaminated history and metadata must be unreachable.
2. **Contain, approve and rehearse reversibly.**
   - **Acceptance:** A named owner approves scope, chosen containment, protected backup and rollback; an isolated rehearsal proves sanitation and restoration without exposing sensitive or contaminated objects, history or metadata.
   - **Failure:** Missing approval, an unprotected backup, rehearsal against a live remote, or rollback that re-exposes sensitive or contaminated refs, objects or metadata stops work.
   - **Boundary:** This spec authorizes no production mutation. Backups are access-controlled with approved retention; rollback is rehearsal-only and must never republish protected material.
   - **Check:** Manually observe the approval, isolated rehearsal, backup-restore and rollback records; evidence is redacted.
3. **Preserve distinct work.**
   - **Acceptance:** Approved `main`/`dev` baselines retain their distinct features and unrelated work; every intentional removal is mapped and tests pass.
   - **Failure:** Dropped hunks, accidental branch merging, feature regressions or unexplained diffs stop for owner review.
   - **Boundary:** Sanitization is not feature development; conflict resolution may not silently discard work.
   - **Check:** In the protected rehearsal, review `git diff <approved-baseline> <candidate>` and `git range-diff <before-range> <after-range>`, then run the existing tests; publish counts only.
4. **Sanitize tips and history.**
   - **Acceptance:** Every advertised ref and all reachable history are clean, including messages, author/committer metadata, tags/notes and other ref metadata. The local-only isolated bare candidate must exactly match an independent protected approved candidate ref/OID manifest, not a snapshot generated from the candidate itself. Every sensitive object or contaminated commit/tree/tag and its metadata must be unreachable from every advertised ref and provider-managed copy; verified clean unchanged content-addressed blobs/trees may retain their OIDs, and all new content must be inventoried and scanned.
   - **Failure:** Any residual trace, sensitive metadata, reachable sensitive/contaminated object, unscanned new content, missing object or pipeline error blocks clearance. Extra or missing candidate refs, including `refs/stash` and `refs/remotes/*`, fail even when they share approved OIDs. Do not demand removal of a verified clean unchanged blob/tree merely because its OID is old.
   - **Boundary:** Tip-only edits are insufficient. Rehearsal is local-only with no live contact; unrelated public attribution changes require the separate owner decision below.
   - **Check:** Extract and run the [shared repository validation procedure](#shared-repository-validation-procedure) in `r4` mode with ticket 18's explicit inputs. Inspect the nonempty protected history and object outputs using only exact literal OIDs from the independent approved manifest, manually review history/metadata and restoration, and release only redacted mismatch counts.
5. **Resolve provider-managed copies.**
   - **Acceptance:** Inventory and disposition GitHub-managed PR refs, caches, logs/artifacts, forks and other provider copies; sensitive objects and contaminated history/metadata must be unreachable from every copy that can serve them, while verified clean unchanged content-addressed blobs/trees may remain. External readback uses an absolute `EXTERNAL_GIT_DIR` newly provisioned as a fresh, complete, non-shallow, non-partial bare mirror and validates its configured origin and actual ref/OID maps against the exact `APPROVED_URL` before and after the walk. Escalate uncontrolled retention with redacted evidence and a tracked owner action.
   - **Failure:** Branch rewriting alone, an unaddressed PR/cache/fork copy that can still serve sensitive or contaminated objects/history/metadata, a normal checkout, wrong origin (even with identical contents), stale or malformed mirror/snapshots, missing refs/objects, shallow/partial state or pipeline error blocks signoff.
   - **Boundary:** No remote change is authorized here; validation is read-only and never fetches into or reuses the external mirror. Do not access others' forks without authorization or assume provider deletion is immediate.
   - **Check:** Extract and run the [shared repository validation procedure](#shared-repository-validation-procedure) in `r5` mode with ticket 20's explicit inputs, then manually reconcile provider API/ref inventory, cache/artifact review and escalation responses; `git ls-remote` alone is insufficient.
6. **Review Jira references and fixtures.**
   - **Acceptance:** Review current/historical fixtures, docs, examples and logs for employee/customer PII and company Jira keys; replace confirmed exposure with synthetic data and record redacted dispositions.
   - **Failure:** Confirmed or unresolved real PII/keys block; never print a matched value to prove it.
   - **Boundary:** The 22 baseline hits are synthetic-looking, not universally safe; retain placeholders/test IDs unless review finds actual exposure. Attribution remains separate.
   - **Check:** Manually review protected hit contexts and record counts/dispositions only; do not copy raw matches into tickets or evidence.
7. **Sanitize the full presentation.**
   - **Acceptance:** Clean visible slides, speaker notes, comments, hidden slides/elements, metadata, embedded media/data and model examples; label simulation accurately and substantiate or remove comparisons/ROI and sensitive benchmark/security detail.
   - **Failure:** Hidden/embedded residue, unsupported claims or a rendered deck that differs from the scanned source blocks.
   - **Boundary:** No unrelated redesign; visible-text scanning alone is insufficient, and legitimate public attribution is handled separately.
   - **Check:** Manually review every rendered slide plus notes, hidden content, embeds and metadata against the protected source.
8. **Add pinned, fail-closed regression scanning.**
   - **Acceptance:** Pin Gitleaks by version/digest and config; trusted private CI applies protected company regressions, while untrusted PR CI has no secrets/denylist access. Generate synthetic positive fixtures only in temporary test directories, scan each fixture by an explicit path with no path exemptions, and remove the directory on success and error with an EXIT/signal-safe trap. Synthetic positives must alert, negatives must pass, and scanner/config/artifact errors must fail closed. Do not log or upload fixture contents or raw hits; retain only redacted outcomes, and preserve trusted-versus-untrusted isolation.
   - **Failure:** An unpinned scanner, public/logged denylist, exposed CI secret, missed synthetic positive, path exemption, fixture retained after success/error, fixture/raw-hit logging or upload, or error treated as success blocks.
   - **Boundary:** Use synthetic fixtures only in temporary test directories; never commit real sensitive samples or a reversible denylist, and do not treat generic public scanning as sole clearance. Protected regressions remain in trusted private CI only.
   - **Check:** Run the pinned CI jobs against explicitly scanned temporary synthetic positive/negative fixtures with no path exemptions, verify cleanup after success and forced error, force scanner/config failure, and manually inspect untrusted-PR permissions and redacted outcomes without logging or uploading fixtures.
9. **Independently rescan every blob fresh.**
   - **Acceptance:** After provider changes, a second reviewer/tool uses the shared procedure's `r9-before` mode to make a fresh independent `git clone --mirror --no-local` in a new empty protected audit root. This R9 clone is distinct from R1's authorized pre-provisioned mirror. The mirror enumerates every advertised ref and reachable distinct blob using exact literal OIDs from a fresh protected `git ls-remote --symref` snapshot. After independent scanning, `r9-after` compares the complete mirror and advertised ref/OID sets with the protected before-state, re-walks the same literal OIDs and compares object output, fails on drift, missing objects or pipeline errors, and the reviewer reruns generic and protected company scans over all retained and new content, explaining before/after counts. Sensitive/contaminated objects and history/metadata must be unreachable; verified clean unchanged content-addressed blobs/trees may retain their OIDs.
   - **Failure:** A stale/local-only or tip-only scan, reused R1 mirror, unscanned ref/blob/new content, advertised-set mismatch or drift, missing object, pipeline error, unexplained count mismatch, raw hit or leaked-content evidence link blocks.
   - **Boundary:** A clean rescan does not prove erasure from caches, forks or uncontrolled copies and is not a guarantee that no secret exists.
   - **Check:** Extract and run the [shared repository validation procedure](#shared-repository-validation-procedure) in `r9-before` mode with ticket 21's inputs, perform the independent all-blob generic/protected scans, then run `r9-after` against the same protected audit root to repeat the comparisons and exact-OID object walk. Raw snapshots and manifests stay protected. Any difference during this audit is drift: stop and rerun the entire fresh-mirror audit rather than reusing stale OIDs. Expected sanitization before/after states are separate R1 snapshots; manually observe the independent scans and redacted report and reconcile the protected manifests per ref.
10. **Withhold unconditional signoff for unresolved exposure.**
   - **Acceptance:** Final clearance lists each of R1–R16 (16/16), evidence, residual risk, owner and review/expiry; any confirmed or suspected unresolved exposure is explicitly **not cleared** and has a next action.
   - **Failure:** Green tip scans, synthetic-looking hits, missing provider evidence or an unaccounted requirement may not be converted into unconditional approval.
   - **Boundary:** This spec is not signoff or publication authorization; only the named owner may accept a documented residual risk.
   - **Check:** Manually inspect the final redacted report for all 16 requirement rows, open exposures, conditional wording, named owners and expired/missing reviews.

11. **Scope and publish only the private-scanner implementation.**
   - **Acceptance:** A named owner approves the exact scanner-only paths, `dev` base and feature branch; protected review of the staged diff, committed blobs and pushed tip confirms only that approval and no protected rules, live digests, credentials, internal/PII data, inventories or raw hits.
   - **Failure:** Any unapproved path/base/branch, out-of-scope or unscanned blob, protected datum, raw evidence or pushed-head mismatch stops delivery.
   - **Boundary:** This is a proposed scoped commit/push only; never push `dev`/`main`, include protected inputs in code/PR/logs/artifacts, or grant access.
   - **Check:** Two reviewers compare protected name-status/full diffs and exact before/after OIDs with the approval, scan every new blob, and retain redacted clean/negative evidence plus branch-push readback.
12. **Bootstrap trust independently and activate hosted scanners.**
   - **Acceptance:** Before reliance, an owner/organization independently reviews and lands the initial workflow, scanner assets and pin manifest on each intended `dev`/`main` base through a trusted non-PR rollout; an owner-controlled external workflow independently verifies its trusted source/assets and activates both hosted generic public PR scanning and hosted trusted private regression scanning with externally supplied protected pins/config, for designation as the required trusted check under R13.
   - **Failure:** A self-bootstrapping PR, circular base-pin trust, PR-controlled required logic, missing independent approval, absent/failed hosted public or private job, or any bypass blocks activation.
   - **Boundary:** Local workflows/runners and CODEOWNERS are insufficient; missing initial base assets fail closed, protected private inputs never enter public CI, and this spec grants no permissions or exception.
   - **Check:** Inspect trusted rollout provenance, external workflow/pin identities and hosted run records for both scanner classes; negative evidence must show no PR-controlled execution, no unapproved bypass and no protected data in public logs/artifacts.
13. **Protect `dev`/`main` and prove required-check identity.**
   - **Acceptance:** Owner/organization protection covers both `dev` and `main` and requires relevant CI plus external trusted scanner checks; each satisfying record binds repository, base branch, exact head SHA, event, workflow path and trusted source revision/digest, and missing/wrong-source/stale/failed checks cannot satisfy enforcement.
   - **Failure:** An unprotected branch, optional/bypassable check, same-name spoiler, untrusted/PR-controlled source, identity mismatch or absent negative test blocks merges/release.
   - **Boundary:** Protection is separately approved configuration, not a permission grant or sanitization; local check success and CODEOWNERS alone prove neither source identity nor enforcement.
   - **Check:** Read back rulesets/required-check configuration and run/attempt metadata; owner-observed negative evidence records denial for absent, failed, stale and wrong-source/same-name checks at the exact head, with redacted results.
14. **Merge an authorized feature PR with same-head verification.**
   - **Acceptance:** A named owner authorizes one feature PR from the approved `dev`-based branch; independent review and all required checks pass on that exact PR head SHA, then an authorized squash into `dev` is followed by verification of the resulting `dev` head, approved diff, tests and scans.
   - **Failure:** Wrong/stale base, foreign commits, missing approval, old/merge-commit-only or wrong-source green checks, non-squash integration, unrelated diff or postmerge failure blocks.
   - **Boundary:** The feature PR cannot authorize its own bootstrap, protection or release; no direct `dev`/`main` push or unrelated feature work is allowed.
   - **Check:** Protectively correlate approval, PR head, check-run IDs/SHAs, squash and postmerge `dev` OIDs; compare the approved change and postmerge CI/scan outcomes, publishing only redacted evidence.
15. **Release only under separate approval and reverify afterward.**
   - **Acceptance:** Under a separate named-owner release approval, inventory/reconcile divergent `main` and approve any cleanup without dropping unrelated work; follow repo policy for a non-squash `dev` → `main` merge PR, retain `dev`, tag the `main` merge commit, sync `dev`/tags/version/installed checkout, prove isolated rollback without disclosure, then rerun R9 and R10.
   - **Failure:** Unreconciled divergence, unauthorized cleanup/release, squash release, lost `dev`, wrong/missing tag or sync, disclosure during rollback, or missing/failed post-release R9/R10 blocks closure.
   - **Boundary:** Every release, cleanup, tag, sync and rollback action is proposed separately approved work only; this spec supplies no destructive recipe, permission grant or authorization to republish protected material.
   - **Check:** Review the protected release manifest and exact dev/main/PR/merge/tag OIDs, merge parentage, divergence disposition, retained-`dev`/release-sync results and isolated rollback evidence; attach fresh post-release R9 all-blob and R10 16-requirement reports with redacted outcomes.
16. **Decide historical scope explicitly first.**
   - **Acceptance:** Before R11 or any containment/delivery, a named owner records a dated scope decision: full advertised refs and reachable history (default), or an exact current-only ref/OID scope with rationale, residual risk and review/expiry; current-only requires explicit dated acceptance, states history is not cleared, and dispositions every otherwise applicable gate.
   - **Failure:** Missing/late owner/date/scope, ambiguous tip-only clearance, unapproved expansion, or silent omission/waiver of R1–R15 or final R9/R10 blocks work.
   - **Boundary:** Current-only never means full historical clearance, declassification, publication approval or erasure; full remains default and every exception needs explicit owner-approved rationale without weakening safety.
   - **Check:** Inspect the dated decision before delivery; maintain all 16 traceability rows and, before final R10, require evidence or explicit owner-approved not-applicable rationale for each, repeating unresolved historical risk.

## Shared repository validation procedure

This is the single reusable implementation for R1, R4, R5 and R9; tickets provide only mode-specific invocations and inputs. Extract the fenced Bash block verbatim to an absolute temporary path outside every repository, set `VALIDATION_PROCEDURE` to that path, and invoke it with `bash "$VALIDATION_PROCEDURE"` as shown in the tickets. Do not add the extracted file to version control. Use a dedicated shell and new empty absolute protected audit directories (`AUDIT_ROOT` for R9); only `r9-after` reuses its R9 audit root. Files are created with owner-only permissions, console output is suppressed, and diagnostics/raw manifests remain protected; publish only pass/fail and redacted counts.

| Mode | Required inputs | Purpose and contact boundary |
| --- | --- | --- |
| `r1` | `APPROVED_URL`, `PREPROVISIONED_MIRROR`, `AUDIT_DIR` | Validate an authorized pre-provisioned mirror and walk its inventory. Never clone or fetch; `ls-remote` is read-only. |
| `r4` | `CANDIDATE_REPO`, `APPROVED_CANDIDATE_MANIFEST`, `AUDIT_DIR` | Validate a local-only bare candidate and produce nonempty history/object reviews. Never contact an origin or generate the approved manifest from the candidate. |
| `r5` | `APPROVED_URL`, `EXTERNAL_GIT_DIR`, `AUDIT_DIR` | Validate a fresh external bare mirror and walk external readback. `EXTERNAL_GIT_DIR` must be absolute; never clone, fetch or reuse it. |
| `r9-before` | `APPROVED_URL`, `AUDIT_ROOT` | A second reviewer/tool creates the independent fresh mirror with `clone --mirror --no-local`, then captures and walks the before-state. |
| `r9-after` | `APPROVED_URL`, `AUDIT_ROOT` | After independent scans, recheck the same R9 mirror/approved origin and re-walk objects without cloning or fetching. |

For R4, `APPROVED_CANDIDATE_MANIFEST` is an absolute protected file produced independently by the approver with `git ls-remote --symref` against the approved candidate before the no-contact rehearsal; it must be outside both the candidate and audit directory. For R5, freshness is a provisioning precondition: use a previously nonexistent mirror path in a new isolated audit setting immediately before validation. The procedure rejects stale content through exact current before/after comparisons, but does not claim to prove wall-clock age from timestamps. Likewise, R4 manifest independence and R1 authorization are provenance requirements; reuse or self-approval fails the audit even if bytes happen to match.

All modes require a complete bare, non-shallow, non-partial repository, reject replacement refs, grafts and alternate object stores, clear inherited Git object/config overrides, run from the protected audit directory, set `GIT_NO_REPLACE_OBJECTS=1` and `GIT_NO_LAZY_FETCH=1`, and use `set -euo pipefail`. Live-mirror modes additionally require exactly one configured `remote.origin.url` equal to `APPROVED_URL`, `remote.origin.mirror=true`, and the complete `+refs/*:refs/*` fetch refspec. Actual maps come from `show-ref --head`, so extra/missing heads, tags, PR refs, stash, remotes and other real refs fail even when OIDs are shared. Only validated full literal OIDs feed `log --stdin` or the object walk; ref names are never substituted for snapshot OIDs. Raw approved input must retain the exact tab-separated `ls-remote` format; whitespace-normalized or otherwise malformed rows fail. Missing objects and every pipeline component failure are fatal.

**HEAD and peeled tags:** raw `ls-remote --symref` output can contain a symbolic `ref: ... HEAD` row, a `HEAD` OID row, real refs, and annotated-tag peeled pseudo-refs ending in `^{}`. The canonical comparison includes the HEAD OID and every real ref, and separately compares the symbolic HEAD target. It excludes only peeled pseudo-refs from the real-ref map; the procedure derives the expected peeled OID from each exact literal tag OID and requires the complete peeled sets to match. Thus a peeled row is neither ignored nor mistaken for an extra mirror ref. The `before`/`after` files within one invocation detect drift during that walk; expected sanitization states remain separate protected R1 inventories.

No mode pushes, rewrites, deletes or changes production refs. Only `r9-before` creates a new local mirror; R1, R4 and R5 do not clone or fetch.

```bash
#!/usr/bin/env bash
set -euo pipefail
umask 077
export LC_ALL=C
export GIT_NO_REPLACE_OBJECTS=1
export GIT_NO_LAZY_FETCH=1
export GIT_TERMINAL_PROMPT=0
export GIT_PAGER=cat
export PAGER=cat
export GIT_CONFIG_NOSYSTEM=1
export GIT_CONFIG_GLOBAL=/dev/null
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY
unset GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_NAMESPACE GIT_SHALLOW_FILE
unset GIT_GRAFT_FILE GIT_CONFIG GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT
exec 2>/dev/null

fail() {
  exit 1
}

require_absolute() {
  case "$1" in
    /*) ;;
    *) fail ;;
  esac
  case "$1" in
    *'
'*) fail ;;
  esac
}

canonicalize_directory() {
  require_absolute "$1"
  local dir="$1"
  while test "$dir" != "/" && test "${dir%/}" != "$dir"; do
    dir="${dir%/}"
  done
  if test -L "$dir" || ! test -d "$dir"; then
    fail
  fi
  (cd "$dir" && pwd -P) || fail
}

require_empty_directory() {
  local dir entries
  dir="$(canonicalize_directory "$1")" || fail
  if ! entries="$(find "$dir" -mindepth 1 -maxdepth 1 -print -quit)"; then
    fail
  fi
  if test -n "$entries"; then
    fail
  fi
  printf '%s\n' "$dir"
}

validate_repository() {
  local repo="$1"
  require_absolute "$repo"
  test -d "$repo"
  test "$(git --git-dir="$repo" rev-parse --is-bare-repository)" = true
  test "$(git --git-dir="$repo" rev-parse --is-shallow-repository)" = false
  local status
  git --git-dir="$repo" config --get extensions.partialClone >/dev/null 2>&1 && fail
  status="$?"
  test "$status" -eq 1
  git --git-dir="$repo" config --get-regexp '^remote\..*\.(promisor|partialclonefilter)$' >/dev/null 2>&1 && fail
  status="$?"
  test "$status" -eq 1
  test -z "$(git --git-dir="$repo" for-each-ref --format='%(refname)' refs/replace)"
  test ! -s "$repo/info/grafts"
  test ! -s "$repo/objects/info/alternates"
  git --git-dir="$repo" config --get core.alternateRefsCommand >/dev/null 2>&1 && fail
  status="$?"
  test "$status" -eq 1
}

validate_mirror_origin() {
  local repo="$1"
  local approved_url="$2"
  local audit_dir="$3"
  local prefix="$4"
  require_absolute "$repo"
  case "$approved_url" in
    *'
'*) fail ;;
  esac
  git --git-dir="$repo" config --get-all remote.origin.url > "$audit_dir/$prefix.origin-url"
  git --git-dir="$repo" config --get-all remote.origin.mirror > "$audit_dir/$prefix.origin-mirror"
  git --git-dir="$repo" config --get-all remote.origin.fetch > "$audit_dir/$prefix.origin-fetch"
  printf '%s\n' "$approved_url" > "$audit_dir/$prefix.expected-origin-url"
  printf 'true\n' > "$audit_dir/$prefix.expected-origin-mirror"
  printf '+refs/*:refs/*\n' > "$audit_dir/$prefix.expected-origin-fetch"
  cmp -s "$audit_dir/$prefix.expected-origin-url" "$audit_dir/$prefix.origin-url"
  cmp -s "$audit_dir/$prefix.expected-origin-mirror" "$audit_dir/$prefix.origin-mirror"
  cmp -s "$audit_dir/$prefix.expected-origin-fetch" "$audit_dir/$prefix.origin-fetch"
}

canonicalize_advertised() {
  local raw="$1"
  local map="$2"
  local head_target="$3"
  local peeled="$4"
  : > "$head_target"
  : > "$peeled"
  awk -F '\t' -v head_target="$head_target" -v peeled="$peeled" '
    {
      if (NF != 2 || $1 == "" || $2 == "" || $2 ~ /[[:space:]]/) exit 1
      if ($1 ~ /^ref: /) {
        target = substr($1, 6)
        if ($2 != "HEAD" || target !~ /^refs\// || target ~ /[[:space:]]/ || seen_target++) exit 1
        print target > head_target
        next
      }
      if ($1 !~ /^[0-9a-f]+$/ || (length($1) != 40 && length($1) != 64)) exit 1
      if (seen[$2]++ || ($2 != "HEAD" && $2 !~ /^refs\//)) exit 1
      if ($2 ~ /\^\{\}$/) {
        print $1 " " $2 > peeled
        next
      }
      print $1 " " $2
    }
  ' "$raw" | sort > "$map"
  test -s "$map"
}

capture_advertised() {
  local url="$1"
  local prefix="$2"
  case "$url" in
    *'
'*) fail ;;
  esac
  git ls-remote --symref "$url" > "$prefix.raw"
  git ls-remote --symref "$url" > "$prefix.repeat.raw"
  cmp -s "$prefix.raw" "$prefix.repeat.raw"
  canonicalize_advertised "$prefix.raw" "$prefix.map" "$prefix.head-target" "$prefix.peeled"
}

capture_actual() {
  local repo="$1"
  local prefix="$2"
  local status
  git --git-dir="$repo" show-ref --head > "$prefix.show-ref"
  awk '
    NF != 2 || $1 !~ /^[0-9a-f]+$/ || (length($1) != 40 && length($1) != 64) { exit 1 }
    seen[$2]++ || ($2 != "HEAD" && $2 !~ /^refs\//) { exit 1 }
    { print $1 " " $2 }
  ' "$prefix.show-ref" | sort > "$prefix.map"
  test -s "$prefix.map"
  if git --git-dir="$repo" symbolic-ref -q HEAD > "$prefix.head-target"; then
    :
  else
    status="$?"
    test "$status" -eq 1
    : > "$prefix.head-target"
  fi
}

validate_peeled() {
  local repo="$1"
  local prefix="$2"
  local tag_oid tag_ref object_type peeled_oid
  awk '$2 ~ /^refs\/tags\// { print $1 " " $2 }' "$prefix.map" > "$prefix.tags"
  : > "$prefix.expected-peeled"
  while read -r tag_oid tag_ref; do
    object_type="$(git --git-dir="$repo" cat-file -t "$tag_oid")"
    if test "$object_type" = tag; then
      peeled_oid="$(git --git-dir="$repo" rev-parse --verify "$tag_oid^{}")"
      printf '%s %s^{}\n' "$peeled_oid" "$tag_ref" >> "$prefix.expected-peeled"
    fi
  done < "$prefix.tags"
  sort "$prefix.peeled" > "$prefix.peeled.sorted"
  sort "$prefix.expected-peeled" > "$prefix.expected-peeled.sorted"
  cmp -s "$prefix.peeled.sorted" "$prefix.expected-peeled.sorted"
}

compare_advertised_actual() {
  local repo="$1"
  local advertised_prefix="$2"
  local actual_prefix="$3"
  cmp -s "$advertised_prefix.map" "$actual_prefix.map"
  cmp -s "$advertised_prefix.head-target" "$actual_prefix.head-target"
  validate_peeled "$repo" "$advertised_prefix"
}

write_oids() {
  local map="$1"
  local output="$2"
  awk '{ print $1 }' "$map" | sort -u > "$output"
  test -s "$output"
}

walk_objects() {
  local repo="$1"
  local oids="$2"
  local output="$3"
  git --git-dir="$repo" rev-list --objects --no-object-names --stdin < "$oids" |
    git --git-dir="$repo" cat-file --batch-check='%(objectname) %(objecttype)' |
    awk 'NF != 2 || $1 !~ /^[0-9a-f]+$/ || (length($1) != 40 && length($1) != 64) || $2 !~ /^(commit|tree|blob|tag)$/ { exit 1 } { print }' > "$output"
  test -s "$output"
}

validate_live_mirror() {
  local repo="$1"
  local approved_url="$2"
  local audit_dir="$3"
  audit_dir="$(require_empty_directory "$audit_dir")" || fail
  case "$audit_dir" in
    "$repo"/*) fail ;;
  esac
  exec 2> "$audit_dir/validation.stderr"
  cd "$audit_dir"
  validate_repository "$repo"
  validate_mirror_origin "$repo" "$approved_url" "$audit_dir" before
  capture_advertised "$approved_url" "$audit_dir/advertised.before"
  capture_actual "$repo" "$audit_dir/mirror.before"
  compare_advertised_actual "$repo" "$audit_dir/advertised.before" "$audit_dir/mirror.before"
  write_oids "$audit_dir/advertised.before.map" "$audit_dir/advertised.oids"
  walk_objects "$repo" "$audit_dir/advertised.oids" "$audit_dir/objects.before"
  capture_advertised "$approved_url" "$audit_dir/advertised.after"
  capture_actual "$repo" "$audit_dir/mirror.after"
  cmp -s "$audit_dir/advertised.before.raw" "$audit_dir/advertised.after.raw"
  cmp -s "$audit_dir/mirror.before.map" "$audit_dir/mirror.after.map"
  cmp -s "$audit_dir/mirror.before.head-target" "$audit_dir/mirror.after.head-target"
  cmp -s "$audit_dir/advertised.before.map" "$audit_dir/advertised.after.map"
  compare_advertised_actual "$repo" "$audit_dir/advertised.after" "$audit_dir/mirror.after"
  validate_mirror_origin "$repo" "$approved_url" "$audit_dir" after
}

validate_candidate() {
  local repo="$1"
  local approved_manifest="$2"
  local audit_dir="$3"
  require_absolute "$approved_manifest"
  test -f "$approved_manifest"
  audit_dir="$(require_empty_directory "$audit_dir")" || fail
  case "$audit_dir" in
    "$repo"/*) fail ;;
  esac
  case "$approved_manifest" in
    "$repo"/*|"$audit_dir"/*) fail ;;
  esac
  exec 2> "$audit_dir/validation.stderr"
  cd "$audit_dir"
  validate_repository "$repo"
  cp -- "$approved_manifest" "$audit_dir/approved.manifest.frozen"
  canonicalize_advertised "$audit_dir/approved.manifest.frozen" "$audit_dir/approved.map" "$audit_dir/approved.head-target" "$audit_dir/approved.peeled"
  capture_actual "$repo" "$audit_dir/candidate.before"
  compare_advertised_actual "$repo" "$audit_dir/approved" "$audit_dir/candidate.before"
  write_oids "$audit_dir/approved.map" "$audit_dir/candidate.oids"
  git --git-dir="$repo" log --no-show-signature --format=fuller --stdin < "$audit_dir/candidate.oids" > "$audit_dir/candidate.history"
  test -s "$audit_dir/candidate.history"
  walk_objects "$repo" "$audit_dir/candidate.oids" "$audit_dir/candidate.objects"
  cmp -s "$audit_dir/approved.manifest.frozen" "$approved_manifest"
  capture_actual "$repo" "$audit_dir/candidate.after"
  cmp -s "$audit_dir/candidate.before.map" "$audit_dir/candidate.after.map"
  cmp -s "$audit_dir/candidate.before.head-target" "$audit_dir/candidate.after.head-target"
  compare_advertised_actual "$repo" "$audit_dir/approved" "$audit_dir/candidate.after"
}

validate_r9_before() {
  local approved_url="$1"
  local audit_root="$2"
  audit_root="$(require_empty_directory "$audit_root")" || fail
  local mirror="$audit_root/mirror"
  case "$approved_url" in
    *'
'*) fail ;;
  esac
  exec 2> "$audit_root/validation.stderr"
  cd "$audit_root"
  git clone --mirror --no-local -- "$approved_url" "$mirror"
  validate_repository "$mirror"
  validate_mirror_origin "$mirror" "$approved_url" "$audit_root" before
  capture_advertised "$approved_url" "$audit_root/advertised.before"
  capture_actual "$mirror" "$audit_root/mirror.before"
  compare_advertised_actual "$mirror" "$audit_root/advertised.before" "$audit_root/mirror.before"
  write_oids "$audit_root/advertised.before.map" "$audit_root/advertised.oids"
  walk_objects "$mirror" "$audit_root/advertised.oids" "$audit_root/objects.before"
}

validate_r9_after() {
  local approved_url="$1"
  local audit_root="$2"
  audit_root="$(canonicalize_directory "$audit_root")" || fail
  local mirror="$audit_root/mirror"
  test -f "$audit_root/advertised.before.raw"
  test -f "$audit_root/advertised.oids"
  test -f "$audit_root/objects.before"
  test -f "$audit_root/mirror.before.map"
  exec 2>> "$audit_root/validation.stderr"
  cd "$audit_root"
  validate_repository "$mirror"
  validate_mirror_origin "$mirror" "$approved_url" "$audit_root" after
  capture_advertised "$approved_url" "$audit_root/advertised.after"
  capture_actual "$mirror" "$audit_root/mirror.after"
  cmp -s "$audit_root/advertised.before.raw" "$audit_root/advertised.after.raw"
  cmp -s "$audit_root/mirror.before.map" "$audit_root/mirror.after.map"
  cmp -s "$audit_root/mirror.before.head-target" "$audit_root/mirror.after.head-target"
  cmp -s "$audit_root/advertised.before.map" "$audit_root/advertised.after.map"
  compare_advertised_actual "$mirror" "$audit_root/advertised.after" "$audit_root/mirror.after"
  write_oids "$audit_root/advertised.after.map" "$audit_root/advertised.after.oids"
  cmp -s "$audit_root/advertised.oids" "$audit_root/advertised.after.oids"
  walk_objects "$mirror" "$audit_root/advertised.after.oids" "$audit_root/objects.after"
  cmp -s "$audit_root/objects.before" "$audit_root/objects.after"
}

mode="${VALIDATION_MODE:?set VALIDATION_MODE}"
case "$mode" in
  r1)
    validate_live_mirror "${PREPROVISIONED_MIRROR:?set PREPROVISIONED_MIRROR}" "${APPROVED_URL:?set APPROVED_URL}" "${AUDIT_DIR:?set AUDIT_DIR}"
    ;;
  r4)
    validate_candidate "${CANDIDATE_REPO:?set CANDIDATE_REPO}" "${APPROVED_CANDIDATE_MANIFEST:?set APPROVED_CANDIDATE_MANIFEST}" "${AUDIT_DIR:?set AUDIT_DIR}"
    ;;
  r5)
    validate_live_mirror "${EXTERNAL_GIT_DIR:?set EXTERNAL_GIT_DIR}" "${APPROVED_URL:?set APPROVED_URL}" "${AUDIT_DIR:?set AUDIT_DIR}"
    ;;
  r9-before)
    validate_r9_before "${APPROVED_URL:?set APPROVED_URL}" "${AUDIT_ROOT:?set AUDIT_ROOT}"
    ;;
  r9-after)
    validate_r9_after "${APPROVED_URL:?set APPROVED_URL}" "${AUDIT_ROOT:?set AUDIT_ROOT}"
    ;;
  *)
    fail
    ;;
esac
```

## Constraints and non-goals
- Preserve concurrent dirty edits; use isolated copies for rehearsal. Do not prescribe or run destructive history/remote commands, reprint sensitive values/internal identifiers/PII/keys, or link to leaked content.
- Non-goals: feature work, unrelated attribution removal, collecting real sensitive samples, publishing a denylist, or guaranteeing erasure from uncontrolled copies.

## Open risks and owner decisions
- **Historical scope:** Until R16 is decided, full history remains required; any current-only exception leaves historical exposure explicitly uncleared and cannot silently waive existing gates.
- **Delivery trust:** The fifth head, local-only private runner and absent verified bootstrap/hosted scanners/protection remain unresolved; no feature integration or release is approved by this spec.
- **Private visibility:** Decide whether containment requires private visibility and whether any residual private exposure is acceptable; privacy alone does not sanitize history.
- **Rewrite vs clean replacement:** Choose preserved-lineage rewrite or clean replacement after assessing refs, PRs, forks, provider retention and recoverability; neither is authorized here.
- **Attribution:** Decide which public GitHub/source notices remain; do not conflate them with company traces.
- **Residuals:** Name owners and review/expiry for backups, local clones, caches, forks, provider retention, scanner blind spots and any accepted residual exposure.
