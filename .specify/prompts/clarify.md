# Clarify: research reference

Review the request and current spec against the project constitution.
Classify each applicable category as clear, partial or missing.

## Ambiguity and coverage scan

- **Functional scope and behavior**: Core goals, roles, success criteria and exclusions.
- **Domain and data model**: Entities, relationships, identity, state transitions and scale.
- **Interaction**: Critical journeys, error and empty states, accessibility and localization.
- **Quality**: Performance targets, availability, recovery, privacy, security and compliance.
- **Integration**: External services, data formats, protocol versions and failure modes.
- **Edge cases**: Negative scenarios, rate limits and conflicting changes.
- **Constraints and tradeoffs**: Technical constraints and rejected alternatives.
- **Consistency**: Terminology, conflicting rules and duplicate requirements.
- **Completion**: Testable outcomes, missing scenarios, vague terms and placeholders.

## Questions

Prioritize gaps that change scope, risk or acceptance tests. Do not ask about
preferences that cannot affect the outcome. State each question in the plan.
Identify the affected requirement, explain the consequences and present
distinct options where useful. Do not assume a decision on behalf of a human.

A human supplies feedback with `/sdlc revise`. Reflect the answer consistently
in the proposed requirement, its nested scenarios, stories and plan. Report
unresolved decisions. Do not insert `[NEEDS CLARIFICATION]` markers into the
spec or edit an approved requirement.
