# Inherit the parent model for all built-in subagent roles

## Objective
A user who has configured one working model should be able to delegate any role without setting up a second provider. Choosing a role should select its task, thinking level and tool access, not silently change which model the user pays for.

## Current behavior
At the branch base (`7e4afe3`), `explore` and `research` selected DeepSeek, `oracle` selected Claude Opus, and `coder` selected Gemini. Only `reviewer` and `security-reviewer` inherited the parent model. Missing credentials for a built-in pin could trigger a warning and fallback. Copying a setup example could turn those defaults into explicit user overrides, which fail validation instead of falling back.

Commit `3212cb7` implements the new defaults. This spec records the contract for verification. Compare the presets and examples with `git diff 7e4afe3..3212cb7 -- .pi/extensions/orchestrator docs/harness/examples`.

## Required behavior
1. **Inherit by default.** With an active parent model and no overrides, every built-in role uses the parent's provider and exact model ID. This applies to single calls and each step of a `tasks[]` plan, including calls routed through codemode. No unrelated provider credentials or fallback warnings are needed.
2. **Preserve role behavior.** Default thinking remains `medium` for `explore` and `security-reviewer`, `low` for `research`, and `high` for `oracle`, `coder` and `reviewer`. Only `coder` gets the full default toolset. The others retain `read`, `grep`, `find`, `ls` and `bash` with existing worker restrictions.
3. **Respect explicit choices.** A role's explicit provider or model remains effective unless inheritance is explicitly enabled. Changing only thinking or tools must not change model selection. A trusted project can clear a global role pin with `inheritModel: true`; an untrusted project cannot. Preserve permitted per-call and environment overrides.
4. **Fail visibly on invalid overrides.** If the registry reports an unknown model or missing credentials for an explicit selection, reject it before launch. A bad later plan step must prevent even the first step from starting. Never substitute the parent to hide a bad override.
5. **Make fresh setup consistent.** Both shipped delegation examples, loaded separately over clean defaults, must leave all six roles inheriting. Setup guidance must explain how to opt into a different model and how to return to inheritance. Any illustrated model tiers must be labeled as examples, not defaults.

## Non-goals
Do not rewrite existing user configuration, change the parent session model, choose cheaper models automatically, guarantee a cross-family second opinion, or change the automatic advisor or review gates.

## Constraints
Keep the current configuration schema, project trust boundary, delegation modes and enforcement rules. In particular, inheritance must not authorize otherwise blocked per-call overrides. Existing explicit pins, including those copied from older examples, remain user choices until removed or overridden.

## Design decisions
Use the existing role inheritance flag and omit provider and model from built-in presets. The orchestrator still supplies role-specific thinking and tools. Leave model selection to the subagent launcher rather than copying the parent's identifiers into each request: copied values would look like explicit overrides and could mask environment settings or trigger unnecessary validation.

When a permitted call supplies either model field, routing does not inject a role pin. Otherwise it supplies any configured non-inheriting role fields. The launcher resolves each missing field from its subagent environment override, then the active parent, preserving existing explicit model-ID parsing. No new configuration switch is needed.

## Test seams
- **Role routing:** `.pi/extensions/subagent/test/orchestrator-delegation.test.ts` and `orchestrator-delegation-runtime.test.ts` exercise configuration loading and the parent `tool_call` hook, including nested codemode calls. Inspect the patched request to distinguish genuine inheritance from a hard-coded model that happens to match the parent.
- **Child launch:** `pure.test.ts` checks the final provider and model. `subagent-model-validation.test.ts` exercises preflight against a test registry and observes whether a launch occurs. Routing alone cannot prove either outcome.

## Acceptance criteria
- [x] **1, 2:** With no role configuration, all six presets inherit. Single and mixed-role plan requests omit both model fields, retain the specified thinking and tool defaults, and emit no model fallback warning.
- [x] **1, 3:** With subagent environment overrides unset, identical unpinned requests against two different active parent models resolve to the respective parent pairs. Setting `PI_SUBAGENT_PROVIDER` and `PI_SUBAGENT_MODEL` overrides inheritance; an allowed explicit pair takes precedence over both.
- [x] **3:** Provider-only and model-only role overrides forward only the configured field on clean defaults. A thinking-only change leaves inheritance intact. The same project reset clears a global pin when trusted and leaves it effective when untrusted.
- [x] **4:** Unknown and unauthenticated explicit selections produce actionable errors with zero child launches, including when only the last plan step is invalid.
- [x] **5:** Both example role sets load without warnings or model pins. The setup guide explains opt-in and reset, and the role descriptions distinguish optional overrides from defaults.

## Verification
Run from the repository root with no personal subagent overrides:

```sh
unset PI_SUBAGENT_MODEL PI_SUBAGENT_PROVIDER PI_ORCHESTRATOR_DELEGATION_CONFIG
node --test .pi/extensions/subagent/test/orchestrator-delegation.test.ts \
  .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts \
  .pi/extensions/subagent/test/pure.test.ts \
  .pi/extensions/subagent/test/subagent-model-validation.test.ts
```

The `resolveModel` tests in `pure.test.ts` switch providers with a slash-containing ID and check call overrides against environment overrides. The plan preflight test covers both an unknown model and missing credentials on the last step. No live model call is required.

Compare the role sections in `.pi/extensions/orchestrator/orchestrator.example.json` and `docs/harness/examples/orchestrator-delegation.example.json` with `docs/harness/subagents.md` and `docs/harness/pi-local-setup.md`. Check only delegation roles; unrelated model settings are outside this contract.

## Open assumptions
The current feature branch is the intended scope. The requester can confirm if a different change was intended. Users who relied on implicit cheaper workers or a different model family may see cost or behavior changes; the harness maintainer should call out explicit role pins in release guidance.
