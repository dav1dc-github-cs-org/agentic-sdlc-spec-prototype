# Agentic SDLC Constitution

## Core Principles

### I. Deterministic control

The controller decides each transition from stored state, policy and verified
inputs. Check the previous state file SHA before each write. A retry must not
duplicate a published change or a recorded decision.

### II. Agents propose, the controller decides

Agents propose plans, changes and reports. They cannot approve plans, grant
permissions or publish branches. The controller checks each result against
its registered job, applicable plan, trusted workflow revision and source
commit. Keep publishing credentials in the controller environment. Never run
candidate code with those credentials.

### III. Independent gates

Require the applicable scans, checks and independent reviews for the exact
commit before publication. A source change invalidates earlier evidence.
An agent report cannot waive a finding or lower a threshold.

### IV. Test discipline

Use local fixtures or mocked GitHub responses, never live writes. Test retries,
interruptions, stale results and authorization when transitions change. Keep
coverage at or above 80% of lines and 70% of branches, with no decrease from
the baseline. Review assertions as well as coverage.

### V. Human approval and merge

An authorized human approves the exact plan version. A human reviews and
merges the PR. The controller does not approve or automatically merge a PR.

### VI. Simplicity

Keep work within the approved scope and policy limits for tasks, jobs, files,
bytes and repairs. Split work without dropping acceptance criteria. Stop for
a human decision when no permitted recovery remains.

## Governance

Humans review changes to this constitution. It summarizes the
[repository instructions](../../.github/copilot-instructions.md) and
[bounds and limitations](../../README.md#bounds-and-limitations). It does not
grant permissions or replace the controller's checks.
