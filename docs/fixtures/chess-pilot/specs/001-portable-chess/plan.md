# Implementation Plan: Portable Chess Practice

## Summary

Build a small static app for local chess and practice against a random legal
opponent. Keep one authoritative game state; separate the browser view and the
computer reply scheduler from move legality. Plan for human browser acceptance
as well as automated acceptance and unchanged baseline tests.

## Technical Context

- Use Node.js 24.8 or later, TypeScript, the existing compiler, and the Node
  test runner. Prepare a compatible target before intake. Confirm that compiled
  application modules can be packaged without changing trusted configuration.
- Use only the approved `chess.js` 1.4.0 ESM, declaration, and BSD-2-Clause
  license files. The pilot runbook links to the source brief's exact archive
  members, lengths, and hashes. Verify those bytes, keep the license and
  provenance, and stop on a mismatch. Do not fetch assets at runtime or add
  a manifest, dependency install, worker, or second rules implementation.
- Inject random values and scheduling into tests. Link one passing annotated
  test or more to each in-scope ID. Keep separate human browser evidence for
  `REQ-001-011`, `REQ-001-012`, `REQ-001-013`, and `REQ-001-015`: Node tests can
  cover the supporting code and documented acceptance procedure, not browser
  usability or actual human execution.

## Constitution Check

Before approval, compare the plan with the target's human-written constitution.
Keep protected files, the existing test baseline, and all current gates intact.
Plan within six coding tasks and the source brief's 30-file and 512,000-byte
proposal limits, or the active policy's tighter limits. Review the vendored
component separately; npm audit does not scan files outside the dependency
manifest. Stop on a blocker and record it without changing a threshold.

## Project Structure

- `src/chess/`: game state, move and result handling, and reply control.
- `apps/chess/`: DOM wiring, styles, original SVG pieces, vendored rules and
  license, and the Node packaging script.
- `test/`: discovered Node tests using the application integration.
- `dist/`: generated static output, not a proposed source change.
