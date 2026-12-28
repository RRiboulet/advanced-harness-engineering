# Vision and design principles

> **Build a coding harness that makes everyday software development effortless,
> complex engineering reliable, and advanced capabilities available without
> imposing their complexity on the user.**

The harness is an engineering layer on top of the `pi` coding agent. It should
help developers produce accepted, verified changes with less effort and fewer
unnecessary tool calls, tokens, worker launches, and manual configuration steps.
It should preserve strong verification, security, and reproducibility guarantees
without making every task carry the full process.

## Design principles

1. **Simple by default, powerful when necessary.** A user should be able to ask
   for a small change without knowing skill names, worker roles, or orchestration
   modes. Advanced mechanisms remain available for complex work.
2. **Progressive disclosure over mandatory configuration.** Install, connect a
   model, complete a useful first task, and discover customization later.
   Advanced settings stay documented and accessible without becoming prerequisites.
3. **Adaptive execution over systematic orchestration.** Task complexity and risk
   determine whether to work directly, plan, delegate, parallelize, or require
   independent review. Safety policies do not become weaker when a faster
   workflow is selected.
4. **Evidence over assumptions.** Measure elapsed time, tokens, cost, launches,
   verification outcomes, and human interventions per accepted, verified change.
   Do not judge a harness improvement by its number of skills, agents, or
   extensions.
5. **Reliability without unnecessary friction.** Preserve checkpoints, isolated
   worktrees, explicit verification, review gates, and clear permission
   boundaries, but make them mostly invisible during ordinary coding.

## What we optimize for

- **North star:** lower cost and elapsed time per accepted, verified change.
- **Onboarding:** a newcomer can install the harness and complete a verified
  code change without assistance.
- **Everyday coding:** direct, focused edits and checks are fast; ordinary edits
  do not pay the coordination cost designed for large changes.
- **Complex engineering:** specifications, parallel worktrees, specialist
  workers, independent review, and strong verification remain available and
  trustworthy.
- **Security:** autonomy preferences may change speed or delegation, but never
  silently weaken destination checks, permissions, or review requirements.

## Boundaries

Do not rebuild `pi`'s runtime, model access, or tool execution unnecessarily.
Do not add an abstraction without a demonstrated recurring need or measurable
benefit. Do not inject large strategy documents into every session; keep
routing lightweight and link to details. Keep historical assessments immutable
and record new evidence in dated documents.
