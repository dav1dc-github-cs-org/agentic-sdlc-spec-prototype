# Specification Quality Checklist: [FEATURE NAME]

**Purpose**: Review `spec.md` and `plan.md`. Report gaps without writing a
checklist to the feature directory.

## Content Quality

- [ ] No implementation details (languages, frameworks, APIs) in the spec
- [ ] Focused on user value and business needs
- [ ] Written for non-technical stakeholders
- [ ] All mandatory sections completed

## Requirement Completeness

- [ ] No `[NEEDS CLARIFICATION]` markers remain
- [ ] Requirements are testable and unambiguous
- [ ] Success criteria are measurable and technology-agnostic
- [ ] Each `REQ-<feature>-<NNN>` has at least one nested Given, When, Then scenario
- [ ] No acceptance scenario appears only under a user story
- [ ] A fix adds or changes a regression scenario
- [ ] Edge cases are identified
- [ ] Scope is clearly bounded
- [ ] Dependencies and assumptions identified

## Feature Readiness

- [ ] User scenarios cover primary flows
- [ ] The plan addresses the measurable outcomes and cites only existing requirements
- [ ] The plan and spec agree with the project constitution
- [ ] The test strategy uses one requirement ID per new test file, with `@req`
      directly before each leaf `test` or `it` and the same ID in its name
