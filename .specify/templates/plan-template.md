# Implementation Plan: [FEATURE]

**Spec**: [spec.md](./spec.md)

## Summary

[Identify the primary requirement, its ID and the technical approach from research.
Use only IDs from this feature's spec. Replace the example ID below.]

## Technical Context

**Language/Version**: [Product requirements and supported runtime]

**Primary Dependencies**: [Required libraries or services and rationale]

**Storage**: [Data lifetime and storage needs, if applicable]

**Testing**: [Map each requirement and its scenarios to observable checks.]
Use one requirement ID per new test file. Put `// @req REQ-012-001` directly
before each leaf `test` or `it` block, not before `describe`. Include the same
ID in the test name. For a fix, cover the changed regression scenario.

**Target Platform**: [Deployment environment]

**Performance Goals**: [Measurable targets]

**Constraints**: [Scope, scale, validation support and prerequisites]

## Constitution Check

[Check the project constitution before and after design. Describe how the
approach meets each applicable principle. Report conflicts, not waivers.]

## Project Structure

**Documentation (this feature)**

```text
specs/<NNN>-<slug>/
  spec.md             Feature contract
  plan.md             This file
  requirements.json   Derived by the controller
  research.md         Optional decisions and alternatives
  data-model.md       Optional entities and constraints
  quickstart.md       Optional validation guide
  contracts/          Optional .md, .json, .yaml or .yml files only
```

Use only regular UTF-8 text files (mode `100644`). The build derives tasks.
Do not store a task list in the feature directory.

**Source Code (repository root)**

[Identify the affected components, their real paths, data flow and test paths.
Describe future implementation here. Do not change code during a spec change.]

## Complexity Tracking

[If needed, explain each design tradeoff and why the simpler option is insufficient.]
