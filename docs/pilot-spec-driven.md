# Registered target spec pilot

**Status: not run.** This runbook does not authorize live work. Use one
disposable, registered, organization-owned target. Use the label route for
every build. Do not use `/sdlc build` comments. A human writer approves plans
and merges PRs. Do not bypass a gate or enable auto-merge for the pilot.

## Application and pilot limits

Use [Portable Chess Practice](chess-game-feature.md) with Node.js 24.8 or later,
TypeScript, and the Node test runner. Prepare a compatible target with a trusted,
passing baseline. Confirm that the target compiles `src/chess/`, discovers
`test/**/*.test.ts`, and can package the static app with Node only. Review the
source brief for the chess.js 1.4.0 archive members, hashes, license, and browser
steps. Do not install the library as a new npm dependency or weaken gates.

The [offline spec fixture](fixtures/chess-pilot/specs/001-portable-chess/spec.md)
includes all 15 requirements, their scenarios, an
[implementation plan](fixtures/chess-pilot/specs/001-portable-chess/plan.md),
and derived `requirements.json`. The fixture ID `001` is an example. Do not
copy the derived JSON or fixture constitution to the target. Use the fixture
as request input, and let the controller allocate the live IDs and derive the
records. Record the mapping to the assigned IDs.

| Fixture ID | Normalized text characters | Expected at 1,000 / 2,000 |
| --- | ---: | --- |
| `REQ-001-008` | 1,098 | Refused / accepted |
| `REQ-001-011` | 1,090 | Refused / accepted |
| `REQ-001-013` | 1,238 | Refused / accepted |

Count only the requirement paragraph as the parser reads it. Use
`policy.spec.maxRequirementChars: 2000` for the pilot, and make sure the
pinned target checker uses the same limit. This check does not authorize
changing live policy. Validate the fixture offline from this checkout:

```sh
npm run spec:derive -- --source docs/fixtures/chess-pilot
npm run spec:check -- --source docs/fixtures/chess-pilot
```

## Live-enable checklist

Get and record **explicit approval** for each row before anyone acts. Record
the approver, date, target, exact change, and evidence link. Do not interpret
approval of this runbook as approval of a live action. Keep the target disabled
until all required rows pass.

| Live action | Approval |
| --- | --- |
| Create the disposable target, set its visibility and Node/TypeScript baseline, install the Controller and Reader Apps with the required access, and register the target with `enabled: false`. Review and merge both setup PRs as applicable. Follow [target setup](target-setup.md). | Needs explicit approval |
| Select a reviewed immutable caller/receipt pin that supports both intake labels. Upgrade the target caller, permit the pinned control action, and verify the receipt and `CI / Spec` pins and the target default branch. Follow [Intake Caller](target-setup.md#upgrading-the-intake-caller) and [Receipt Pin](target-setup.md#upgrading-the-receipt-pin). | Needs explicit approval |
| Have a human write the target constitution. Review and merge the spec bootstrap PR, including the constitution, templates and prompts, spec check workflow, and effective CODEOWNERS entries. Use the [spec setup preview](target-setup.md#prepare-a-target-for-spec-mode) before applying changes. | Needs explicit approval |
| Set the repository variables and environment access for the registered target and control workflow. Verify Actions, Copilot billing, scanner access, and App permissions. Keep publication credentials out of the candidate runner. Follow [Operations](operations.md). | Needs explicit approval |
| Have an administrator apply rulesets for the control state branch, target default branch, and `agentic/spec-*` and `agentic/build-*` work branches. Require the observed `CI / Spec` check on the default branch and preserve other required checks. Require **code-owner review**: `/.sdlc/` (including the build manifest), `/specs/`, and `/.specify/` must have valid, effective owners in the target. Inspect overrides and bypass actors. CODEOWNERS entries alone do not enforce review. | Needs explicit approval |
| Create the configured intake and build labels (`agentic-SDLC` and `agentic-SDLC-build` by default), and check the caller matches both names. Do not apply either label during setup. | Needs explicit approval |
| Set `spec: true` only for the pilot target. Enable the shared `policy.spec` section with reviewed limits. Review the effect on the control repository and other targets. Verify the disabled target against the reviewed registry and policy before enabling intake. | Needs explicit approval |
| Optional: create a standing status issue and set `policy.spec.build.statusIssue`. Confirm that the same configured number is safe in every repository where the shared policy would post it; do not set it if this cannot be isolated. Otherwise record debt offline from the spec and manifest. | Needs explicit approval |
| Optional: enable `policy.spec.build.tag` only after reviewing its scope and approving the tag side effect. Leave it off for the initial run and stale-build exercise. | Needs explicit approval |
| Repeat target verification, then enable intake with `enabled: true` and a fresh `activatedAt`. Approve the specific pilot issues, intake labels, PR merges or closures, and cleanup before performing those actions. | Needs explicit approval |

## Scenario runbook

First run only bootstrap, one feature, one fix, and two builds: **1, 2, 4, 5,
6**. For this first run, merge the fix after BUILD 1 and before BUILD 2. In the
expanded run, add the second feature and an additional change before BUILD 2
or repeat the incremental comparison after BUILD 2. Keep other spec PRs closed
during normal builds. Use separate approved trial issues for fault cases.

| # | Action | Expected result and evidence |
| --- | --- | --- |
| 1 | Follow the approved setup for the registered target. Have a human write its constitution. | Receipt and target verification identify the correct target. `CI / Spec` passes on the bootstrap head and runs on PRs and merge groups. Confirm the rulesets separately. No lifecycle starts during setup. |
| 2 | Use the configured intake label for the chess feature request. A writer checks the feature type, exact proposal, and a scenario for each requirement, then approves. A human reviews and merges the spec PR. | The spec PR writes only approved spec artifacts and controller-derived files. The three long paragraphs pass at 2,000. Save the approved plan, spec PR head and merge SHA, assigned IDs, and `Spec merged. Not yet built` status. |
| 3 | Request a separate, small feature, such as an always-visible keyboard help legend with no stored preferences. Approve and merge its spec PR. | It gets separate feature and requirement IDs. The chess blocks retain their hashes. Record the new feature and its unbuilt debt for scenario 10. Schedule this after BUILD 1 if preserving the initial chess-only baseline. |
| 4 | Confirm a fix classification and add or change a regression scenario. For example, if a cancelled reply changes the board despite the approved rule, classify it as `implementation_defect` and add the exact failing sequence. | A writer approves the classification, affected IDs, and regression scenario. The spec PR changes the affected requirement hash without building code. If the rule was missing or wrong, use `spec_gap` or `spec_defect`, not `implementation_defect`. |
| 5 | After scenario 2 and before any application manifest exists, open a Build issue with no feature filter and have a writer apply the build label. Approve the frozen plan, inspect the final head, and perform the human browser checks before merge. | The first build covers all active requirements (15 in the small run). The manifest on the gated head records its freeze and built hashes. Save the traceability receipt, baseline evidence, PR head, human acceptance notes, and credited merge SHA. |
| 6 | Merge the approved fix from scenario 4. In the expanded run also merge a separate change. Start BUILD 2 on a new labelled Build issue. | The scope contains only added, modified, retired, or reworked entries. Unchanged requirement tests retain their blobs and pass. Record scope, exact test grants, and debt before and after merge. |
| 7 | Hold an existing feature lock with an approved spec PR. Try to approve another change to that feature. | The second approval is refused without waiting or publishing. The original keeps its lock. After human closure or merge and reconciliation, a fresh approval or revision can proceed. Record the refusal and delay. |
| 8 | Run two separate bounded Build trials: one with an approved contradictory spec and one with a controlled candidate failure that persists through the allowed repair rounds. | `spec_defect` blocks; the controller suggests a spec issue but does not create it or change frozen text. A human opens and merges the fix, then a writer uses `/sdlc revise` to freeze again. The second trial stops at repair exhaustion with no PR or weakened gate. Save the recovery record; correct the cause and use the supported revision or cancel and start a fresh labelled build. |
| 9 | Hold a spec PR open during a build. Before build publication, merge the spec PR at an agreed checkpoint. In a separate trial, merge the spec PR only **after** the build PR opens. Try a second build intake while the first holds the build lock. | The second build is refused while the lock is held; the spec PR has an independent lock. Before publication, `assertFrozen` blocks at the next approval, result acceptance, integration, or publication check with a request to use `/sdlc revise`. After the build PR opens, no idle PR or merge-credit freshness recheck runs. If the original gated head otherwise qualifies and a human merges it, the controller credits it with the **old** `specSha`; changed requirements remain debt ([#53](https://github.com/dav1dc-github-cs-org/agentic-sdlc-spec-prototype/issues/53)). Do not merge that stale PR in the normal run. Measure the open-PR gap separately; exercise merge credit only with specific approval on the disposable target and without a gate bypass. |
| 10 | Leave two features with debt. In the Build form, enter only one feature number, then use the build label and merge the gated head after review. | The selected feature's built hashes advance. The other feature stays in debt. Save before/after manifests and the standing issue comment or offline debt calculation. Reconcile does not start a build by itself. |
| 11 | Use `/sdlc cancel` on a spec change with an open PR. Try to approve a competing change to the same feature, then have a human close the cancelled PR. | Cancellation does **not** close the PR or make it unmergeable. The lock stays while the PR is open, until a human closes or merges it. Reconcile releases it after closure. Record PR state, lock ownership, and release time. Use closure to avoid an unintended merge; optional automatic closure is [#54](https://github.com/dav1dc-github-cs-org/agentic-sdlc-spec-prototype/issues/54). |
| 12 | Edit a spec in a human PR. From the trusted control checkout, run `npm run spec:derive` and `npm run spec:check` with `--source` set to the target and the same published `--base`. | A stale derived file fails the checker. After derivation, the edited and derived files pass together on the PR's `CI / Spec` head. Record the rule, both check results, and code-owner review. Do not merge a failing head. |
| 13 | Find a defect in bound text after approval. Exercise the review finding before publication and repeat with an open spec PR if approved. A writer uses `/sdlc revise`. | Neither repair nor `/sdlc address` changes the bound requirement. Revision needs new approval; with an open PR, the old PR is closed and marked superseded. Check the new versioned branch, new plan hash, and fresh gates. |

If any normal build goes stale, record the checkpoint and discarded work.
Close a stale open build PR rather than treating old approval as current.
For a blocked pre-publication build, a writer uses `/sdlc revise` to freeze
again. For scenario 9's post-publication trial, do not start a PR feedback
round. A round returns to publication and can detect the stale freeze.
Record results from at least one reconcile after the spec merge, and mark
merge credit as not run if no stale merge was approved.

For R1, also run an offline intake check with a fixture scope above the
configured requirement limit. Expect refusal before any dispatch, with no
truncation. Keep this result separate from the observed live build budgets.

If authority, a required check, accounting, or target isolation is in
doubt, stop new intake and record the reason. Resolve open PRs and locks as
described in [Recovery](operations.md#recovery) before an approved target
disablement or removal.

## Evidence and measurements

For every spec change and build, including refused, cancelled, and blocked
trials, save the target ID, issue and PR links, UTC times, disposition, plan
hash, control SHA, and relevant head, merge and spec SHAs. Read the lifecycle
record at `targets/<id>/issues/<number>.json` on the control `sdlc-state` branch.
Link receipts and run IDs rather than copying private output. Record missing
data as unknown, not zero.

| Metric | Source and calculation |
| --- | --- |
| AI credits and runner minutes | `spend.credits` and `spend.runnerMs / 60000`; reconcile with `usageHistory[].observed` and report `spend.historyComplete` and unresolved `pendingCosts`. These are measured run costs, not PR elapsed time. |
| Jobs and repair rounds | Count distinct registered job IDs and run IDs in `usageHistory`, `evidence`, and available run receipts. Check costed run count against `spend.runs`. Break out the three normal spec agent jobs (research, write, analyze), deterministic checks, retries, and any missing receipts. Use the `repairs` counter and job receipts for repair rounds; record `recoveries[].attempts` separately. |
| Traceability | Count active in-scope IDs covered by `evidence[].traceability.tests` on the gated head over all active in-scope IDs in the frozen scope, including rework. Separately record retired IDs with no remaining tests. Check the receipt's plan/build hashes and evidence SHA. A spec PR has no build trace; record approved requirements with scenarios over approved requirements instead. |
| Human spec PR review time | The reviewer records active review minutes. Link the PR open time and human approval review `submittedAt` on the reviewed head; report their elapsed interval separately. Record superseded heads, revisions, and missing approvals. |
| Requirements per build and bounds | Use `build.scope` and `build.requirements`, not PR change-record counts. Report added, modified, retired and rework separately; count unique active IDs and name any refused limit. Compare jobs, tasks, file count, and changed bytes with the policy and approved plan. |
| Unchanged behavior | Compare unchanged requirement hashes and baseline test blobs between the build baseline and final head. Link passing baseline non-regression evidence for that head. List any changed test with its grant and review result; do not infer browser behavior from Node tests. |
| Mutable test grants | Count distinct paths in approved `plan.policy.mutableTests` and compare with `build.grants` for the approved plan hash. Do not count automatically mutable paths as writer grants. |
| Drift and contention | Record spec merge SHA/time, `build.specSha`, phase, refusal or status receipt, lock owner, and any `buildRelease.mergeSha`. Compare the final manifest with the spec and the debt report. Count builds exposed to a spec merge, builds blocked before publication, open PRs no longer fresh, and stale merges credited. Report among all builds and among exposed builds. Mark forced trials separately from natural incidents. |
| Observed models (R3) | Use `usageHistory[].observed.models`, `spend.models`, or the linked run receipt. Group by stage and distinguish observed identifiers from requested `SDLC_MODEL` or `auto`. Do not assume independent review models. |

Use the [threat model](spec-driven.md#spec-and-build-threat-model) when reading
the results. A valid manifest is not proof of its author; enforce code-owner
review and compare it with the gated head. Traceability links a test to an ID
but cannot prove test quality or rule out candidate influence on the test
report. A spec is untrusted input, not agent authority. Local fixture checks
do not prove live access, rulesets, credential isolation, or model behavior.

Enter results in [Experiment Observations](experiment-observations.md#spec-variant-pilot).
Compare the cost of three agent jobs with useful findings and avoided rework;
do not claim a single-pass comparison without comparable data. Check if
incremental builds left unexplained work before recommending a `full` mode.
Separate deliberate lock tests from real delays (R6). Record the highest
budget use and every stop (R1). Report the observed frequency and cost of
staleness (R18), including the known post-publication gap.
