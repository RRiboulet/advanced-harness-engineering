# Generic public pull-request secret scan

This directory contains a fail-closed Gitleaks wrapper, its small generic public
rule set, and synthetic-only tests. The companion workflow is
`.github/workflows/secret-scan.yml`. It uses `pull_request` (never
`pull_request_target`), read-only repository permission, no secrets, and a
SHA-pinned checkout with credential persistence disabled.

## Trust boundary and required bootstrap

**The local workflow alone does not enforce pull-request integrity.** A pull
request can modify or remove its own workflow, including the digest constants,
or change the reported check result. The base-SHA extraction below is defense
in depth, not an independent trust anchor.

The workflow therefore treats the pull-request checkout strictly as Git data:

1. It requires full history and validates the exact base and head commit IDs.
2. It uses `git show BASE:tools/secret-scan/ASSET` to copy only `scan.sh`,
   `test.sh`, and `gitleaks.toml` from the exact `github.event.pull_request.base.sha`
   into a fresh mode-0700 directory beneath `RUNNER_TEMP`, outside the PR
   workspace. It never executes those files from the PR checkout.
3. It verifies their pinned SHA-256 digests, installs the digest-pinned Gitleaks
   binary in that directory, and runs tests and the wrapper with the trusted
   directory as cwd. Missing base assets or a digest mismatch fails closed.
4. The base and head commits and repository contents are arguments/data to the
   scan only. Reports stay in the private temporary directory and are deleted
   by the EXIT/signal trap.

Before relying on this check, a repository owner must independently review and
land the initial workflow and scanner assets on each protected base branch via
a trusted, non-PR-controlled rollout. The first PR cannot bootstrap its own
trust: if the assets are absent from its base, the job intentionally fails.
Later asset or pin changes likewise require independent owner review and must
be landed on the base together with the trusted pin manifest.

The owner or organization must also maintain the enforcement workflow in a
trusted location (for example, a protected organization-central repository),
make its check required with a protected-branch ruleset, and protect that
workflow and pin manifest from PR modification. That external workflow must
perform its own trusted checkout/base-asset verification rather than invoking a
PR-controlled workflow. Merely requiring this local PR workflow, or relying on
CODEOWNERS review alone, does not stop a PR from changing its logic. No such
external workflow, ruleset, owner approval, or remote bootstrap is created by
this local implementation.

## Rules and coverage limits

The configuration contains only generic public custom rules; protected
organization-specific match data is deliberately absent. Gitleaks' built-in
default configuration is not enabled: its global and rule-specific path
allowlists can exempt explicit targets, conflicting with this ticket's
no-fixture-exemption requirement. Adding its rules without those path
exemptions would require a separately reviewed generated configuration and
new regression coverage; silently accepting the default path exclusions would
weaken the explicit-target guarantee.

This is a generic scan of commits in `BASE..HEAD`, including earlier commits,
merge results, and text marked binary by Git attributes. It is not a scan of
all retained history, unreachable objects, provider caches/forks, or a live
credential-validity check. A clean result is not historical clearance and must
not be used as the sole sanitization or publication decision. Generic rules can
miss secrets and can produce false positives. Ticket 14's trusted private
regression scanning remains separate.

## Pins

Gitleaks is pinned to version 8.30.1 and the official linux_x64/linux_arm64
release archive SHA-256 values (the latter also enables exact local runner
simulation on ARM64). The workflow pins the three base assets, and `scan.sh`
independently pins `gitleaks.toml`. After an intentional asset change,
recompute and review all affected pins in the trusted rollout:

```bash
sha256sum tools/secret-scan/gitleaks.toml
# Update CONFIG_SHA256 in scan.sh, then recompute all workflow asset pins.
sha256sum tools/secret-scan/scan.sh tools/secret-scan/test.sh tools/secret-scan/gitleaks.toml
```

Verify a Gitleaks archive against the official `gitleaks_8.30.1_checksums.txt`
entry rather than copying an unverified digest. Update the external trusted
workflow/ruleset pin manifest in the same independently reviewed rollout.

## Focused local verification

Use an absolute path to the real pinned binary; all fixtures are assembled only
beneath a temporary test directory and are never printed or uploaded:

```bash
GITLEAKS_BIN=/absolute/path/to/gitleaks bash tools/secret-scan/test.sh
GITLEAKS_BIN=/absolute/path/to/gitleaks bash tools/secret-scan/scan.sh dir /absolute/path/to/explicit-file
GITLEAKS_BIN=/absolute/path/to/gitleaks bash tools/secret-scan/scan.sh git /absolute/path/to/repo BASE_SHA HEAD_SHA
```

The tests cover synthetic positive/negative results, earlier-commit and
merge-only findings, a synthetic `-diff` attribute regression, isolated Python
report parsing, redaction, scanner/configuration/artifact inconsistencies, and
cleanup. They also inject `grep` and `find` errors to prove verification fails
closed. Git scans force `--text --no-textconv --no-ext-diff`; report parsing
uses `python3 -I` so workspace modules cannot affect it.

## Trusted private regressions — external trusted CI only

`private-scan.sh` is a standalone runner for owner-approved protected rules; it
is **not** a public workflow and provides no hosted CI, access control, or
approval by itself. External trusted CI must approve and digest-pin the runner
before executing it, never run a PR-controlled copy, provide an isolated
trusted `PATH`, and supply all of these pins/paths externally:

- `GITLEAKS_BIN`, `PRIVATE_GITLEAKS_VERSION`, and `PRIVATE_GITLEAKS_SHA256`;
- `PRIVATE_CONFIG` and `PRIVATE_CONFIG_SHA256` for the restricted, self-contained
  full-content TOML schema (nonempty active rules; no allowlist/extend aliases,
  path restrictions, nested exemptions, or unknown keys); and
- `PRIVATE_WRAPPER` and `PRIVATE_WRAPPER_SHA256` for an approved copy of the
  reusable `scan.sh` wrapper.

No protected rule, live digest, credential, or CI secret belongs in this
directory. The config and an explicit `dir` target must be mode 0600 beneath an
owner-owned mode-0700 parent; a `git` repository and its parent must be mode
0700. Scanner/wrapper files must be operator- or root-owned and not
group/other-writable. The runner parses decoded TOML with `python3 -I` and
`tomllib`, rejecting escaped exclusion/extension keys, path restrictions,
unknown fields, and empty or inactive rules before scanning. It verifies the digest of the exact
staged wrapper byte buffer before decoding or patching it, re-verifies staged
scanner/config digests, and disables inherited xtrace/verbose mode before
processing inputs. It uses a mode-0700 temporary directory and mode-0600
reports, suppresses scanner/wrapper output, and removes temporary material on
EXIT and signals. Outcomes are only clean (0), redacted alert (10), or
fail-closed error (1).

After external approval and pin provisioning, invoke the approved absolute
runner copy as `private-scan.sh dir /absolute/owner-only-file` or
`private-scan.sh git /absolute/owner-only-repo BASE HEAD`. The synthetic
contract test creates its rules, pins, and inputs only at runtime:

```bash
GITLEAKS_BIN=/absolute/verified/gitleaks bash tools/secret-scan/test-private-contract.sh
```

Its focused regressions cover staged-wrapper substitution, plain and TOML-escaped
global/rule path exemptions, escaped extension keys, empty and inactive rule
sets, malformed TOML, and an external inherited-`xtrace:verbose` probe whose
synthetic sentinel must never appear in captured output. The test harness also disables both tracing modes
before processing fixture data.

Hosted trusted-CI validation and named-owner approval remain separate required
steps. Neither these synthetic tests nor the generic public scan clear real or
historical data.
