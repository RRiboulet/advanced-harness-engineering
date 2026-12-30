# Coding Skills Provenance and Overrides

## Provenance

- **Adapted coding-loop skills:** maintained here with pi rules and invocation syntax. Their third-party MIT sources, pinned commits, and per-skill changes are recorded in [`NOTICE.md`](../../NOTICE.md) and [`licenses/NOTICE.md`](../../licenses/NOTICE.md).
- **Direct ports:** `grilling` and `writing-for-agents` come from `mattpocock/skills` and are recorded separately in `licenses/NOTICE.md`.
  - `grilling` is model-invoked (and `/skill:grilling` works) for multi-round design-tree interviews when `in-your-own-words`'s playback cannot hold all assumptions.
  - `writing-for-agents` is user-invoked and user-only locked (the user starts it with `/skill:writing-for-agents`; agents must not read its locked files) and governs skill bodies/descriptions, `AGENTS.md` bullets, and `references/` pointers (`references/skill-mechanics.md` covers frontmatter, invocation class, and router skills).
- **`arena` (ours)**: user-invoked (`/arena`, pi: `/skill:arena`) parallel runner that launches competing implementations in isolated worktrees and synthesizes or races to a verified winner.
- **`prevent-recurrence` (ours)**: adapts the correction-to-check loop, ordered ladder (`architecture` -> `type` -> `lint` -> `test` -> `prose`), rule table, ratchet, and diagnostic rules from `pstack`'s `/correct`, plus the judgment boundary from `principle-encode-lessons-in-structure`, paired with `scripts/rule-table.mjs` and lint-locality checks. User-invoked and user-only locked (the user starts it with `/skill:prevent-recurrence`; agents must not read its locked files); Python recipes live in `references/python.md` and JS/TS recipes in `references/js-ts.md`. It stops at the check, proof, and `AGENTS.md` row without starting a review or committing.

The repository has 31 canonical skills: 15 user-invoked (user-only locked) and 16 model-invoked. The 14 adapted `pstack` skills are reused by name: nine model-invoked (`architect`, `blast-radius`, `diagnosing-bugs`, `in-your-own-words`, `idempotent-operations`, `interrogate`, `prove-it-works`, `review-change`, `tdd`) and five user-only locked (`benchmark-checklist`, `prevent-recurrence`, `recall`, `show-me-your-work`, `verify-app`).

## User-only skill workflow activation

User-invoked skills keep their existing `/<name>` and `/skill:<name>` entry points. Explicit interactive or RPC user invocation activates only the named skill for one current workflow; agent/extension-sourced invocation is handled and denied. Agents must not read locked user-only skill files; guidance points to the user's explicit `/skill:<name>` fallback instead. Ordinary turns and compaction retain that workflow, while another explicit skill invocation changes the current workflow scope without granting the previous skill access to the new one.

The activation message names the exact `workflow:` ID. Use `/skill-workflow status` to inspect current and historical state, `/skill-workflow resume <skill> <workflow:ID>` for explicit resumption, and `/skill-workflow complete <skill> <workflow:ID>` or `/skill-workflow abandon <skill> <workflow:ID>` for terminal transitions. Completion and abandonment relock the skill. A later explicit `/skill:<name>` starts a fresh workflow; terminal workflow IDs cannot be resumed.

Restart and branch reconstruction preserve audit history but grant no current activation; historical unlock entries are evidence only and require explicit user reactivation. Skill activation never grants a capability, tool, integration, repository, or worker authority. The normative Q23 state machine and authority ceilings are in the [unified capability execution and context architecture spec](../specs/2026-12-22-unified-capability-execution-and-context-architecture.md).

## Repository overrides over adapted skill bodies

Four repository rules override generic skill defaults (each skill notes this in place):

1. **Commits** follow `skills/commit/SKILL.md` (branch and base checks), not `implement`'s looser "commit on the current branch".
2. **Worktrees** live under `.worktrees/` at the repository root per `skills/worktree/SKILL.md`.
3. **Reviews** follow the single-review-on-request policy (`docs/harness/reviews.md`). Both `prove-it-works` and `implement` end at proof and never start a review.
4. **Delegation** follows Pragmatic Orchestrator parent guardrails (`docs/harness/extensions.md`). When delegation is active in `enforce` mode, parent write/edit caps override generic inline-editing wording in adapted coding and ops skills: route multi-file or non-trivial edits through `subagent({ role: "coder", ... })` (direct parent `bash` is allowed with working-tree mutation tracking while commit/push/PR commands remain gated), or use direct bypass for one turn: `/delegation direct` in Pi interactive (leading `!` runs bash there), or prefix the prompt with `!direct` where the host passes it through (SDK/RPC/scripted).
