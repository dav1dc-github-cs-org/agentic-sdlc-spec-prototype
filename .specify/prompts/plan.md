# Plan: feature design reference

Use the [plan template](../templates/plan-template.md), the feature spec and
the [constitution](../memory/constitution.md). Keep `plan.md` with the feature.

## Phase 0: Outline and research

1. Extract unknowns from the technical context. Identify dependency and
   integration risks. Separate product needs from controller capabilities.
2. Compare feasible approaches. Record the decision, rationale and alternatives
   considered. Use `research.md` if the details warrant a separate record.
3. Report unresolved questions or unsupported prerequisites. Do not bypass
   the constitution or assume that the controller can validate a new stack.

## Phase 1: Design and contracts

1. Describe components, data flow and affected paths. Cite requirements by
   their IDs in `spec.md`. Check the design against the constitution again.
2. If needed, describe entities, fields, relationships, validation rules and
   state transitions in `data-model.md`.
3. For exposed interfaces, document contracts under `contracts/` using only
   `.md`, `.json`, `.yaml` or `.yml` text. Use no executable files.
4. If useful, describe prerequisites, validation scenarios and expected
   outcomes in `quickstart.md`. Reference the contracts instead of copying
   them. Map scenarios to tests. Each new test file uses one requirement ID.
   Each leaf test needs the adjacent `@req` comment and the ID in its name.

Propose only the approved feature artifacts. Leave derived files to the
controller and task decomposition to the build.
