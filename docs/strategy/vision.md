# Vision and design principles

> **Build an exceptionally capable engineering harness that makes AI-assisted
> software development dramatically more effective, efficient and effortless
> than the underlying models and agent runtime alone.**

A developer should be able to express an engineering outcome in natural
language and obtain an accepted, verified result with the minimum necessary
human intervention, time, cost and cognitive effort — while preserving quality,
security, transparency and control.

The harness is an opinionated engineering assistant built on the `pi` coding
agent. It preserves Pi's strengths and native experience, and extends it where
that improves the work. The goal is not minimalism: complexity that buys
effectiveness is welcome if it is captured by the harness rather than imposed
on the user. See the agreed [product principles and 51
decisions](product-principles.md).

## Three pillars

| Pillar | What it means |
|---|---|
| **Effectiveness** | Produce correct, reliable, high-quality results and handle increasingly complex engineering work. This is the primary objective. |
| **Efficiency** | Get more useful results per unit of time, money, tokens and tooling; remove unproductive overhead, not valuable capability. |
| **Experience** | Make advanced capabilities intuitive, discoverable, flexible and controllable, with little prerequisite knowledge. |

Optimization is **adaptive**: keep a high effectiveness baseline, then invest
more time, cost or delegation than a straightforward task would justify when
complexity or risk calls for it. Users can also state preferences. Mandatory
safety, permission and verification guarantees do not weaken under a faster or
cheaper workflow.

## Design principles

- **Simple interface, not reduced capability.** Abstract necessary complexity;
  remove unnecessary complexity. A user can request work without knowing skill
  names, roles or orchestration modes, while advanced controls remain available.
- **Model judgment within deterministic safeguards.** Let the model decide how
  to investigate, plan, delegate, parallelize and recover. The harness enforces
  permissions, mandatory verification, safety and authorized resource limits.
- **Outcomes, not prescribed steps.** Work can span tasks, sessions and
  workers, and should survive interruptions. Automation of authorized outcomes
  is an end goal; users retain control.
- **Progressive disclosure.** Installation and a first useful task require no
  advanced configuration. Explain meaningful progress in user language and keep
  internal diagnostics one step away.
- **Native first.** Prefer Pi's existing capabilities; extend them when
  insufficient rather than rebuilding the runtime, model access or tools.
- **Evidence over assumptions.** Measure outcomes against vanilla Pi with the
  same models and repository snapshots. Do not judge improvements by the number
  of skills, agents, launches or lines of orchestration.
- **Subtract before adding, and keep what works.** Audit every rule, extension
  and instruction for demonstrated value. Retire mechanisms that become
  unnecessary as models improve; do not drop effective capabilities merely to
  look simple.

## What we optimize for

- **Accepted outcomes:** completion and first-pass correctness, code quality,
  regression rate, and ability to solve difficult, long-horizon work.
- **Productive resource use:** time, monetary cost, fresh and cached tokens,
  tool calls, worker launches and rework per accepted, verified change. The
  primary efficiency target is lowest total cost and time to an accepted,
  verified outcome, subject to quality and safety.
- **Low decision burden:** human interventions should be reserved for material
  choices that affect scope, outcome, risk, cost or reversal; routine decisions
  are handled by the harness and model.
- **Onboarding and everyday flow:** a newcomer can install, connect a model and
  complete a verified change without assistance; ordinary edits avoid
  coordination designed for large changes.
- **Trust and control:** users can see why consequential actions occurred, pause,
  redirect, cancel, inspect, restore a checkpoint, take over or resume, with
  clear limits around irreversible operations.

## Boundaries and aspirations

Do not rebuild Pi's runtime, model access or tool execution without a
demonstrated need. Do not turn the harness into a general-purpose multi-agent
orchestration platform, a configuration-heavy framework, a replacement for
Pi's interface, or an attempt to support every possible workflow. Do not
maximize autonomy at the expense of user control, and never silently weaken
destination checks, permissions or review requirements.

Persistent outcomes, background continuation, event-driven and end-to-end
automation, automatic model choice, self-improvement and rich cross-session
workspaces are **strategic destinations**, not permission to build large
infrastructure before the everyday experience is better. Follow the phased
[roadmap](../../ROADMAP.md); keep new abstractions behind proven recurring
needs, route to detail instead of injecting large strategy documents into every
session, and preserve historical assessments as immutable snapshots.
