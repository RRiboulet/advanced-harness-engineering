---
id: "benchctl-02"
status: ready
blocked-by: ["benchctl-01"]
---

# benchctl-02: Approved protected storage, expiry and purge for private replay artifacts

**Parent:** [Benchmark evidence and run control after V3](../2027-01-01-benchmark-evidence-and-run-control.md)
**Requirements:** R1 — approved protected storage, retention, expiry and purge (BENCH-01–03)
**Blocked by:** [benchctl-01](2027-01-01-benchmark-evidence-and-run-control-01-exact-private-capture-replay.md) plus external owner approval of the private storage backend, access owner and retention period. Until that approval is recorded, no raw retention is permitted.
**Priority:** P0
**Status:** ready — benchctl-01 complete; storage policy approved, not enabled by default
**External conditions:** Written owner approval must name the approved protected storage backend, access owner and retention period (proposal: seven days maximum, shorter on request). Until approved, the feature stays disabled and no raw source, credentials, environment dumps, agent state or sessions are retained.
**Conflict group:** Protected storage backend integration, private retention/expiry/purge configuration and storage tests are one-owner-at-a-time. This ticket consumes benchctl-01's exact artifacts and owns protected storage publication, opaque references, expiry and purge states; it does not change capture/reconstruction semantics, grader scoring, accounting reconciliation, pause/continuation, skills arm or ledger spend/reservation semantics. Serialize shared runner/publication edits with benchctl-01/10; do not edit historical results.

## Storage decision

On 2027-01-01 the owner replied “go on” to the proposed protected-storage policy in the implementation conversation. Approved scope: opt-in encrypted local storage outside Git, accessible only to the OS account running the benchmark (`0700` directories, `0600` files), automatic deletion within seven days, no credentials, environment dumps, agent state or sessions, sanitized reporting only. Shorter retention and early purge are permitted. This authorizes implementation and disposable offline tests, not provisioning a key, installing host services, collecting past submissions, or spending on live runs. Missing protection or expiry support must leave storage disabled.

## Scope

After benchctl-01 and the external owner approval, implement opt-in owner-only protected storage outside Git, model/grader mounts and published result roots. Use a private directory `0700` and files `0600`, atomic publication, an opaque reference, an integrity digest and expiry. Exclude credentials, environment dumps, agent state and model sessions. If capture is prohibited or a suspected secret cannot safely be retained, mark replay unavailable; never substitute a sanitized patch.

After expiry, purge private bytes and report `expired`, retaining only the sanitized receipt. No raw retention occurs before approval; storage stays disabled and replay unavailable without an approved backend. This ticket must not weaken public redaction or create a second evidence envelope.

## Exclusions

No raw retention or implementation of enabled storage before written owner approval; no invented backend, access owner or retention period; no raw code in Git, published result roots, agent state, sessions, environment dumps or credentials; no public redaction weakening or sanitized-patch replay substitute; no silent expiry or retained private bytes after purge; no writes to the original result or retroactive ledger edits; no live calls, credentials, network or spend authorization; no edits outside storage/expiry/purge ownership, and no tracker or plan edits.

## Shared contracts

- **Cell identity and joins:** A cell is one planned attempt at a specific task, arm, model route and pinned protocol; a task group contains all scheduled arms for one task in frozen order. Bind evidence to authorization ID, existing logical cell key, plan fingerprint, fixture tree, harness revision, actual prompt and instruction digests, grader and test-manifest digests, model route, tool permissions and timeout policy. Reject inconsistent joins; never use the output label alone as identity.
- **Versioned evidence envelope and ownership:** New results use the one shared versioned evidence envelope. Preserve legacy fields and readers, explicitly distinguish absent legacy evidence from an empty successful result, and make unsupported versions ineligible for verification. Readers must not silently pool different protocols. Publish sanitized counts, stable IDs, bounded reason codes and opaque references only; never publish raw diagnostics, prompts, model sessions, sensitive paths, source or arbitrary test labels through new fields. The runner owns capture/publication and capture fields; the isolated grader owns check observations; the accounting reader owns usage reconciliation; the authorization ledger owns spend/reservation/progress; report/summarize readers consume sanctioned fields read-only. This ticket owns only protected-storage opaque references and expiry/purge states in the shared envelope and never a parallel envelope or another owner's mutable state.
- **Separate outcomes and fail-closed stops:** Report execution, grader result, evidence completeness, accounting validity and verified-win eligibility separately. An ordinary failing check is a measured failure, not a retry or reason to invalidate known usage. Missing required evidence, unsafe isolation, route mismatch or unknown usage blocks a verified win and further dispatch under the applicable stop policy. Preserve the original outcome even when later verification is unavailable.
- **No scope creep or new authorization:** No default promotion, blanket live reviewer, host fallback, retroactive ledger edits, new provider, automatic retry, replacement task, model/check deadline change, live call, live-spend/allowlist/storage approval, implementation outside this ticket's ownership, or tracker/plan edit. No acceptance or efficiency claim is made from this specification or from synthetic fixtures.

## Acceptance criteria

- [ ] A recorded owner approval names the approved private storage backend, access owner and retention period; storage is opt-in and enabled only after that approval. Without approval, no raw bytes are retained and replay is reported unavailable.
- [ ] When enabled, private directories are `0700` and files are `0600`, located outside Git, model/grader mounts and published result roots, with sandbox invisibility and no raw paths/source in sanitized reports or new envelope fields. Publication is atomic with an opaque reference and integrity digest.
- [ ] **Failure cases:** interrupted publication leaves no visible usable artifact; permission or ownership mismatch, symlink/path escape, unsupported or unapproved backend, prohibited capture and suspected-secret retention are rejected with bounded reason codes. A sanitized patch is never accepted as a substitute.
- [ ] Expiry purges private bytes and reports `expired`, retaining only the sanitized receipt. Repeated purge is harmless; replay after expiry is unavailable; tampered or incomplete artifacts remain unverifiable.
- [ ] Synthetic sentinel scans of reports, errors, receipts, new envelope fields and purge output find no raw diagnostics, prompts, sessions, credentials, environment dumps, sensitive paths, source or arbitrary labels. No credentials, agent state or model sessions are retained.
- [ ] Storage/expiry/purge writes neither the original result nor the authorization ledger; legacy fields/readers remain compatible, absent legacy evidence is distinct from an empty success, unsupported envelope versions are ineligible and readers do not pool protocols.

## Failure conditions

Any unmet criterion, early raw retention without recorded approval, leaked sentinel/source/credential, non-atomic publication, retained bytes after purge, sanitized-patch replay claim, or scope/live/authorization expansion fails the ticket.

## Validation

```sh
node --test tools/bench/final-review.test.mjs tools/bench/isolated-run.test.mjs
```

**Boundary evidence to record (offline only, after approval and benchctl-01):** reference to the owner approval and named backend/access owner/retention period (no secrets); exact commands, exits and test counts; synthetic permission/sandbox-invisibility inspection showing `0700`/`0600` outside Git, mounts and published roots; interrupted-publication and rejected-permission/tamper fixtures; before/after purge listing or byte-absence proof showing private bytes gone while only the sanitized `expired` receipt remains; sentinel scan of report/error/receipt/envelope output. Manually verify sandbox invisibility and purge with disposable synthetic artifacts, confirm no raw artifacts remain in the repo/published results, and record that no original result or ledger bytes changed. Until owner approval is recorded, report the blocked status and retain no raw bytes.
