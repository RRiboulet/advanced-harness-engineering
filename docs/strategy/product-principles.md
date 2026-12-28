# Product principles and decisions

This document records the 51 decisions agreed in the 2026-12-28 strategy
interview. They refine the [vision](vision.md) and govern priorities in the
[roadmap](../../ROADMAP.md). The labels below say **when a decision guides
work**, not whether a capability already exists:

- **Commitment** — an agreed default or constraint, including work to do now.
- **Next** — an incremental direction, after prerequisites and proven need.
- **Destination** — a long-term aspiration that should not be built prematurely
  and should not be designed out.

## Identity and audience (1–7)

1. **Primary audience — commitment.** Design primarily for developers familiar
   with AI coding agents; make the path usable by newcomers and progressively
   unlock depth for advanced users.
2. **Product identity — commitment.** Be an opinionated engineering assistant
   built on Pi, preserving Pi's strengths and native experience.
3. **Orchestration visibility — commitment.** Show meaningful high-level
   progress with expandable technical detail; understanding worker policy is
   never a prerequisite.
4. **Defaults and flexibility — commitment.** Provide simple defaults and
   optional advanced controls; do not silently personalize behavior from usage
   without evidence that it helps.
5. **Existing functionality — commitment.** Consolidate, deprecate or remove
   capabilities whose friction exceeds their value. Preserve important
   guarantees and data, not every implementation for its own sake.
6. **Priority — commitment.** Improve everyday coding while completing the
   existing onboarding work.
7. **Non-goals and automation — commitment.** Do not rebuild Pi's runtime,
   replace Pi's interface unnecessarily, become a general-purpose multi-agent
   platform, maximize autonomy at the expense of user control, support every
   possible workflow or become a configuration-heavy framework. Automation is
   an end goal, not a non-goal.

## Autonomy and adaptive execution (8–15)

8. **Autonomy destination.** Default to local implementation with verification;
   progressively authorize CI, pull-request, merge and deployment outcomes
   under explicit policy.
9. **Execution judgment — commitment.** The model decides how to accomplish a
   task, including whether to investigate, plan, delegate or work directly.
10. **Adaptive workflow — commitment.** Assess the task upfront and revise the
    approach as evidence arrives; complexity can decrease as well as increase.
11. **Interruptions — commitment.** Ask only when a decision materially affects
    outcome, risk, cost or reversibility; follow conventions for routine
    choices and ask before incompatible public APIs, paid dependencies or
    irreversible data changes.
12. **Recovery — commitment.** Use bounded, intelligent recovery: diagnose
    failures, change strategy when justified, and escalate when the problem is
    environmental, pre-existing, fundamental or needs human judgment. Blind
    retries are not autonomy.
13. **User control — commitment.** Combine sensible defaults, optional named
    profiles, natural-language instructions and advanced configuration, without
    weakening safety safeguards.
14. **Optimization goal — commitment.** Aim for the lowest total cost and time
    to an accepted, verified outcome, subject to quality and safety; the model
    or extra workers can be worth their cost when they prevent rework.
15. **Automation beyond one request — destination.** Start with explicitly
    initiated workflows; later support event-driven work such as assigned
    tickets, CI repair and review follow-up under explicit authorization.

## Intelligence, capabilities and context (16–23)

16. **Model judgment and guarantees — commitment.** Let the model choose
    execution strategy and default verification or review approaches; the
    harness deterministically enforces mandatory policies, permissions,
    spending limits and safety.
17. **Orchestration rules — commitment.** Reassess every existing restriction
    from first principles; retain only rules justified by measurable benefit,
    correctness or safety.
18. **Skills — commitment.** Select applicable skills automatically while
    keeping explicit invocation as a shortcut for expert users, not a
    prerequisite for effective work.
19. **Model awareness — destination.** Adapt behavior to model capabilities and
    observed performance, starting with explicit capability metadata rather
    than a complicated adaptation engine; avoid constraining capable models for
    weaker ones.
20. **Specialists — next.** Keep reusable specialist defaults but allow the
    parent model to define specialist responsibilities dynamically instead of
    requiring a fixed catalog of every profession.
21. **Models and authentication — commitment plus destination.** One
    authenticated model unlocks the complete core experience; extra provider
    models are optional. Later, automatically select authorized models using
    cost and capability when justified.
22. **Context — commitment plus next.** Use a minimal baseline with on-demand
    discovery; add dynamic, task-specific assembly only where measurement shows
    a benefit. Do not charge every conversation for rarely used capability.
23. **Evolution with models — destination.** Retire orchestration mechanisms
    that better models make unnecessary; enduring value comes from capability
    access, context, reliability, verification, recovery, isolation, continuity
    and experience.

## The everyday experience (24–32)

24. **Communication — commitment.** Give progress proportional to complexity:
    short tasks get brief results; substantial work gets meaningful status and
    evidence, with details available on request.
25. **Status — commitment.** Extend native Pi only with minimal contextual
    status when useful; do not add a persistent dashboard by default.
26. **Terminology — commitment.** Translate internal machinery into natural
    user-facing language and keep technical detail in diagnostics.
27. **Configuration — commitment.** Support natural language, interactive
    settings and files through one consistent, inspectable and reversible
    configuration system.
28. **Preference learning — commitment.** Ask before remembering recurring
    preferences; do not change behavior silently.
29. **Project knowledge — commitment, next and destination.** Automatically
    discover conventions, build commands and existing instructions; offer to
    persist verified findings initially, and eventually maintain them with
    provenance, freshness checks and user control. Opening a repository should
    not require an initialization ceremony.
30. **Concurrent work — destination.** Allow independent persistent tasks with
    automatic isolation and reconciliation; an intermediate step is continuing
    another task while handling a new request, without manual session, branch
    or worktree management.
31. **Returning to work — destination.** Aim for a persistent engineering
    workspace with active outcomes, decisions, progress and pending
    interventions; start with lightweight automatic restoration, without adding
    a separate project-management system.
32. **Visible identity — commitment.** Be recognizable as a lightweight
    experience within Pi; differentiate through quality rather than replacing
    Pi's interface.

## Trust, continuity and control (33–40)

33. **Unit of work — destination.** Treat a persistent outcome—not a
    conversation or session—as the unit of work. It can contain multiple tasks
    and workers and survive compaction, restarts and model changes; a typo
    should not expose a task hierarchy.
34. **Leaving the terminal — destination.** Offer configurable safe suspension
    and resumption or authorized background continuation, acknowledging the
    architectural cost of reliable background state.
35. **Budgets — destination.** Adapt execution within authorized default
    budgets for cost, tokens, elapsed time, concurrency and retries, escalating
    when needed rather than requiring every user to configure limits.
36. **Competing work — destination.** Automatically isolate and coordinate
    tasks, reconciling compatible changes; deterministic protection prevents
    lost or conflicting writes, while only genuine product or architectural
    decisions reach the user.
37. **Out-of-scope findings — commitment plus next.** Mention relevant bugs,
    documentation gaps and improvement opportunities and offer follow-ups;
    optionally act automatically only when an explicit policy authorizes it.
    Do not expand scope on the model's initiative alone.
38. **Self-improvement — next and destination.** Learn from recurring failures,
    propose verified improvements to instructions, tooling and workflows, and
    later implement authorized changes with evidence of benefit. Never expand
    its own permissions or weaken safeguards.
39. **Explainability — commitment.** Keep structured records of actions,
    evidence and decision summaries so users can ask why delegation, cost,
    model choice, waiting or changes occurred, without exposing every event by
    default.
40. **Regaining control — destination.** Support pausing or cancelling work,
    redirecting or revising requirements without a restart, inspecting
    intermediates, restoring checkpoints, taking over and resuming later, while
    safely handling in-flight operations and irreversible external actions.

## Delivery and priorities (41–51)

41. **First milestone — commitment.** Make the next coding session noticeably
    better with the existing harness; do not lead with new task infrastructure.
42. **Subtraction audit — commitment.** Audit every injected instruction,
    mandatory workflow, execution restriction, extension, skill and user-facing
    command. Classify each as essential, contextual, advanced, redundant or
    unjustified, and act on the findings.
43. **Backward compatibility — commitment.** Accept breaking changes that
    meaningfully simplify or improve the product; migrate where practical and
    preserve user data and important guarantees rather than preserving
    incidental complexity.
44. **Baseline — commitment.** Establish a lightweight, reproducible vanilla Pi
    comparison with the same model and repository snapshot, then improve
    continuously; do not build an enormous benchmarking platform first.
45. **Expected overhead — commitment.** Treat these as benchmark expectations,
    not rigid runtime rules: a greeting uses no workers or discovery; a simple
    question avoids unnecessary tools; a known-file typo is a direct edit and
    proportional check; a small bug gets focused investigation; a complex
    feature adapts planning and delegation; a high-risk change gets
    appropriate independent verification.
46. **Delivery — commitment.** Ship incremental, end-to-end improvements to
    user journeys, not a big-bang rewrite or a parallel next-generation
    implementation; each step should leave a usable, improved product.
47. **Native first — commitment.** Investigate and prefer Pi session, context,
    extension, model-selection, UI, discovery, background and configuration
    primitives; extend them only where insufficient.
48. **Defer infrastructure — commitment.** Keep persistent background
    execution, autonomous backlog processing, self-improvement loops,
    intelligent routing, multi-task dashboards, cross-session coordination and
    advanced repository intelligence out of early implementation while
    preserving them as destinations and avoiding lock-in.
49. **Roadmap — commitment.** Evolve the roadmap around the strategic phases
    (reality and consolidation, simplification, empowerment, experience,
    persistence, automation and continuous improvement) while retaining
    unfinished commitments and their exit evidence.
50. **Success — commitment.** Success is an outcome the developer can express
    in natural language and obtain with minimum necessary interventions, time,
    cost and cognitive effort while preserving quality, security, transparency
    and control. A novice can use it without understanding it; an expert can
    control it without fighting it.
51. **Conflict resolution — commitment.** Optimize effectiveness first, then
    efficiency and experience adaptively by task complexity, risk and stated
    preferences. Effectiveness is not a licence for unnecessary expense;
    simplicity is not a licence to reduce capability.

## Applying these decisions

Mandatory safety and authorization boundaries take precedence over speed,
simplicity and autonomy. Within those boundaries, measure all three pillars:
effectiveness (completion, correctness, quality, reliability), efficiency
(accepted outcome per cost and time) and experience (decision burden,
interventions and control). When a destination is not being built yet, keep
the door open for it without pre-building its infrastructure. Change these
decisions only with evidence and an explicit update to this document and the
roadmap.
