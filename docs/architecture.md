# Agentic SDLC Architecture

This document describes issue intake, human approval, execution, and PR
publication for `delivery`, `spec_change`, and `build`. The controller makes
lifecycle decisions deterministically; agents propose plans, changes, and
assessments. A spec merge does not start a build.

The scope is one control repository, Node.js/TypeScript, and sequential coding
tasks. The control repository can also serve registered target repositories: it
authenticates their intake receipts, runs workers against their source, and
publishes their PRs (see [Cross-Repository Intake](#cross-repository-intake)).
The committed policy starts delivery only. The diagrams also show the paths
available when spec mode is on. They do not prove a successful live
deployment. See [operations.md](operations.md) for activation, credentials,
branch protection, and the first live pilot.

## Diagram Guide

- [Application Architecture](#application-architecture): services and trust zones.
- [Detailed Process Flow](#detailed-process-flow): delivery and the separate spec change and build flows.
- [PR Feedback Rounds](#pr-feedback-rounds): collection, triage, repair, and thread replies.
- [Approval Conversation](#approval-conversation): requester decisions and revisions.
- [Worker Handoff](#worker-handoff): dispatch, artifacts, and result acceptance.
- [Security and Testing](#security-and-testing): deterministic gate execution.
- [Recovery Flow](#recovery-flow): pauses, repairs, retries, and cancellation.
- [Component Relationships](#component-relationships): implementation ownership.
- [State and Evidence](#state-and-evidence): durable records and publication rules.
- [Cross-Repository Intake](#cross-repository-intake): receipts, source handoff, and publication for registered targets.

Solid arrows show control or data flow. Dotted arrows show credentials or
supporting context. A gate's outgoing edge labels state the decision; agents
cannot choose an unauthorized transition merely by requesting it.

## Application Architecture

Everything runs through GitHub Actions and GitHub APIs. There is no locally
hosted controller, separate webhook receiver, database server, or message broker.

<!-- mermaid-checked: safe quoted labels, unique IDs, closed subgraphs -->
```mermaid
flowchart TD
    subgraph ArchInterface["GitHub interaction"]
        ArchIssue["Issue, intake labels, and human comments"]
        ArchEvents["Issue events, completion events, schedule"]
    end
    subgraph ArchTarget["Registered target repository"]
        ArchTargetIssue["Target issue, intake labels, and human comments"]
        ArchReceipt["Credential-free receipt run and event snapshot"]
        ArchTargetCode[("Target default branch, feature branch, final PR, and check")]
    end
    subgraph ArchControl["Trusted sdlc-controller environment"]
        ArchApp["Scoped GitHub App installation token"]
        ArchTargetToken["Per-target token scoped by repository ID"]
        ArchController["Deterministic controller on Actions"]
    end
    subgraph ArchReaderZone["Trusted sdlc-reader environment"]
        ArchReaderToken["Reader App token for one target, Contents read only"]
        ArchSource["Source job: fetch and bundle without executing"]
    end
    subgraph ArchExecution["Separate hosted worker jobs"]
      ArchBudget["Validate and snapshot repository AI credit limit"]
        ArchAgent["Fresh Copilot role worker in sdlc-agent"]
        ArchChecks["Scanner, spec check, sandboxed test, build traceability and integration jobs without App credentials"]
        ArchInference["Copilot inference service"]
        ArchContext["Repository and allowlisted documentation"]
    end
    subgraph ArchRecords["GitHub records and outputs"]
        ArchState[("Protected lifecycle, locks, recovery, approvals, costs and usage")]
        ArchArtifacts[("Actions result, evidence, and cost artifacts")]
        ArchBranch[("Versioned feature branch")]
        ArchTasks["Native sub-issues and dependencies"]
        ArchPR["Feature PR, reviews, threads, and commit checks"]
        ArchMaintenance["Explicitly authorized draft maintenance PR"]
    end
    ArchIssue -->|"Issue events and new comments, including local build intake"| ArchEvents
    ArchEvents -->|"Reconcile current state"| ArchController
    ArchApp -.->|"Repository-scoped write authority"| ArchController
    ArchTargetIssue -->|"Pinned caller on label or supported build comment"| ArchReceipt
    ArchTargetToken -.->|"Only while a target is enabled"| ArchController
    ArchController -->|"Poll and authenticate receipts"| ArchReceipt
    ArchController -->|"Recheck issue, commands, and progress"| ArchTargetIssue
    ArchController -->|"Target jobs run a source job first"| ArchSource
    ArchReaderToken -.->|"Read-only target access"| ArchSource
    ArchSource -->|"Fetch registered commits"| ArchTargetCode
    ArchSource -->|"Digest-bound bundle restored offline"| ArchAgent
    ArchSource -->|"Digest-bound bundle restored offline"| ArchChecks
    ArchController -->|"Publish accepted target work with the per-target token"| ArchTargetCode
    ArchController -->|"Read and checkpoint"| ArchState
    ArchController -->|"Create and link task issues unless decomposition is synthesized"| ArchTasks
    ArchController -->|"Explicit agent workflow dispatch"| ArchBudget
    ArchBudget -->|"Validated per-inference-job cap"| ArchAgent
    ArchController -->|"Explicit workflow dispatch"| ArchChecks
    ArchAgent -->|"Inference requests"| ArchInference
    ArchContext -.->|"Untrusted input"| ArchAgent
    ArchAgent -->|"Reports and proposed text changes"| ArchArtifacts
    ArchChecks -->|"Check results and supporting evidence"| ArchArtifacts
    ArchArtifacts -->|"Download and validate"| ArchController
    ArchController -->|"Publish accepted changes or approved integration"| ArchBranch
    ArchController -->|"Only publish a ready head after all required gates"| ArchPR
    ArchPR -->|"Verify spec or build merge before credit"| ArchController
    ArchPR -->|"Optional: poll Copilot review and check on the published head"| ArchController
    ArchTargetCode -->|"Same optional feedback from the registered target"| ArchController
    ArchController -->|"Delivery only: exact maintainer patch-hash command"| ArchMaintenance
    ArchController -->|"Plans and progress"| ArchIssue
```

### Technology Stack

| Layer | Technology | Version | Purpose |
| --- | --- | --- | --- |
| Control | Node.js | 24.8+ | Run the controller and validators |
| Source | TypeScript | Pinned | Model state and API contracts |
| Agents | gh-aw and Copilot | gh-aw v0.88.7 | Compile and run role workers |
| API | Octokit | Pinned | Access GitHub REST and GraphQL APIs |
| Contracts | Zod | Pinned | Validate state and worker reports |
| Evidence | Actions artifacts | Managed | Transfer reports between runs |
| Security | CodeQL, npm audit, Gitleaks | Pinned where applicable | Scan code |
| Testing | Node test runner and c8 | Pinned where applicable | Test and cover |

State and source changes are stored in separate Git branches. GitHub Issues
provides the human interface, while Actions artifacts carry worker output.
Copilot inference, the source's npm registry, npm advisories, and allowlisted
documentation are external dependencies; unavailable services do not
automatically waive a gate.

### Key Decisions

- **Separate reasoning from authority.** Workers have read-only repository
  access. Only the controller receives the App token used for publishing.
- **Keep state outside the conversation.** Versioned JSON is authoritative;
  comments are commands, proposed-plan displays, or progress projections.
- **Publish only a gated feature.** Intermediate work lives on a feature branch.
  Optional feedback repairs use the same PR as a draft until the new head passes.
  A separate baseline-maintenance draft requires an explicit maintainer command;
  neither PR is approved or merged by an agent.

The hosted agent runtime uses sandbox containers. Before the sandbox starts, the
agent job installs the source's locked dependencies with lifecycle scripts
disabled, so agents can run the source's checks without an install; see
[Trust Boundaries and Scope](#trust-boundaries-and-scope). Local development and
documentation rendering do not require Docker. Deterministic check jobs are
separate Actions jobs, not additional Copilot agents.

## Detailed Process Flow

This diagram shows `delivery`, the profile that the committed policy starts. Its
baseline preflight follows `policy.preflight`, which the committed policy turns
on. In spec mode, the delivery label starts `spec_change` instead. A spec change always runs
its baseline preflight, even when `policy.preflight` is off or omitted, and that
preflight is the spec check, not the scan (see
[Security and Testing](#security-and-testing)).
The [profile table](spec-driven.md#pipeline-profiles) also defines `build`,
which requires a [build lock and freeze](#spec-and-build-locks) before any job.
After approval, a build runs these stages with its own task, job, file and
byte budgets, read-only specs, and whole-file test authority. Its validation
also requires traceability, and its final review checks convergence. See
[Worker Handoff](#worker-handoff) and the [build rules](spec-driven.md#build).
The registered lifecycle selects the profile. An
omitted kind means `delivery`. Changing the policy cannot change an existing
profile.

The labels `researching`, `awaiting_approval`, and so on are persisted lifecycle
phases. Transitions below assume the worker result has passed the acceptance
checks described in [Worker Handoff](#worker-handoff).

The [Research profile](../.github/agents/research.agent.md) requires a Technology
and Architecture Decision in proposed plans. It separates the application's
baseline from controller tooling, compares product-fit options, recommends
components and data flow, and independently assesses pipeline support and
maintainer prerequisites. Unsupported implementation or validation requires a
structured blocker with actionable diagnostics and remedies rather than an
executable plan with unapproved prerequisites. Optional structured plan policy
binds requirement IDs, task-splitting permission, dependency pins and exact
vendor-patch permissions into the plan hash. These fields constrain authority,
not the truth of model reasoning. Human review and deterministic validation
remain necessary. The pipeline still targets Node.js/TypeScript.

<!-- mermaid-checked: safe quoted labels, unique IDs, closed subgraphs -->
```mermaid
flowchart TD
    ProcIntake["Delivery mode: open issue carrying agentic-SDLC here or in a registered target"]
    ProcAuthorize["Labeled-event or authenticated receipt sender is a human repository writer"]
    ProcIgnore["Ignore unauthorized intake"]
    ProcInitialize["Bind request and default-branch revision. Select the registered delivery profile"]
    ProcBaseline["preflighting: scan baseline and measure its coverage before inference"]
    subgraph ProcPlanning["Research and human approval"]
        ProcResearch["researching: inspect context and propose plan"]
        ProcPlan["Version and hash the accepted plan proposal"]
        ProcDependencies["Preflight declared dependency artifacts when needed"]
        ProcWait["awaiting_approval: end run and wait"]
        ProcRevise["Retire old tasks and clear approval and evidence"]
        ProcReject["Reject stale or invalid approval"]
    end
    subgraph ProcImplementation["Bounded sequential implementation"]
        ProcDecompose["decomposing: propose tasks and dependencies"]
        ProcVendor["Approved dependency-only repair and rescan when needed"]
        ProcGraph["Validate task count, IDs, and acyclic graph"]
        ProcLink["Create or reuse sub-issues and dependency links"]
        ProcSelect["Select ready task or repair-only job"]
        ProcCode["coding: implement within the approved plan"]
        ProcApply["Validate and publish any proposed file changes"]
        ProcProgress["Mark assigned task or execution step implemented"]
    end
    subgraph ProcQuality["Current-commit quality gates"]
        ProcScan["scanning: CodeQL, dependency audit, secrets"]
        ProcSecurity["security: independent agent assessment"]
        ProcPrepared["Test preparation already covers this commit"]
        ProcTest["testing: add or evaluate independent tests"]
        ProcTestChanges["Testing agent proposed file changes"]
        ProcPublishTests["Publish tests and invalidate older evidence"]
        ProcValidate["validating: compare coverage-ignore hints, execute tests in the test sandbox, check measured files, and measure coverage"]
        ProcDocument["documenting: reconcile docs with verified behaviour"]
        ProcDocChanges["Documentation agent proposed file changes"]
        ProcReview["reviewing: assess full feature and evidence"]
    end
    ProcRepair["Verify blocker and choose bounded recovery"]
    ProcContinue["Resume the registered stage within its budget"]
    ProcDecision["Amendment or maintenance proposal: see Recovery Flow"]
    ProcBlocked["blocked: human intervention required"]
    ProcPublish["publishing: enforce final publication conditions"]
    ProcPR["pr_open: feature PR with a gated head and creation-time cost snapshot"]
    ProcSettle["pr_open: wait for enabled feedback sources on this head"]
    ProcTriage["triaging: read-only review of new findings"]
    ProcDraft["Convert the original PR to draft before repair"]
    ProcReady["Mark the same PR ready after the new review and completion check"]
    ProcReply["Report verdicts, reply and optionally resolve fixed Copilot threads"]
    ProcHuman["Normal PR CI, configured rules, human review"]
    ProcMerged["merged: reconcile and close child tasks"]
    ProcCancelled["cancelled: PR closed without merge"]

    ProcIntake --> ProcAuthorize
    ProcAuthorize -->|"No"| ProcIgnore
    ProcAuthorize -->|"Yes"| ProcInitialize
    ProcInitialize --> ProcBaseline -->|"Pass"| ProcResearch --> ProcPlan --> ProcDependencies --> ProcWait
    ProcBaseline -->|"Finding or incomplete check"| ProcRepair
    ProcDependencies -->|"No permitted remedy"| ProcRepair
    ProcWait -->|"Revision command"| ProcRevise --> ProcBaseline
    ProcWait -->|"Invalid approval"| ProcReject --> ProcWait
    ProcWait -->|"Exact version approved by authorized human"| ProcVendor --> ProcDecompose
    ProcDecompose --> ProcGraph --> ProcLink
    ProcLink -->|"Ready tasks remain"| ProcSelect
    ProcLink -->|"All tasks retained complete"| ProcScan
    ProcSelect --> ProcCode --> ProcApply
    ProcApply -->|"Task or execution step"| ProcProgress
    ProcApply -->|"Repair without a task"| ProcScan
    ProcProgress -->|"More ready tasks or steps"| ProcSelect
    ProcProgress -->|"All tasks implemented"| ProcScan
    ProcProgress -->|"Remaining tasks await a decision"| ProcRepair
    ProcScan -->|"Pass"| ProcSecurity
    ProcSecurity -->|"Pass"| ProcPrepared
    ProcPrepared -->|"No"| ProcTest
    ProcPrepared -->|"Yes"| ProcValidate
    ProcTest -->|"Pass"| ProcTestChanges
    ProcTestChanges -->|"Yes"| ProcPublishTests --> ProcScan
    ProcTestChanges -->|"No"| ProcValidate
    ProcValidate -->|"Pass"| ProcDocument
    ProcDocument -->|"Pass"| ProcDocChanges
    ProcDocChanges -->|"Yes"| ProcScan
    ProcDocChanges -->|"No"| ProcReview
    ProcReview -->|"Pass"| ProcPublish
    ProcScan -->|"Non-passing report"| ProcRepair
    ProcSecurity -->|"Non-passing report"| ProcRepair
    ProcTest -->|"Non-passing report"| ProcRepair
    ProcValidate -->|"Non-passing report"| ProcRepair
    ProcDocument -->|"Non-passing report"| ProcRepair
    ProcReview -->|"Non-passing report"| ProcRepair
    ProcCode -->|"Structured incomplete work or conflict"| ProcRepair
    ProcRepair -->|"Permitted coding repair"| ProcSelect
    ProcRepair -->|"Eligible retry or continuation"| ProcContinue
    ProcRepair -->|"Task-local wait with unrelated ready work"| ProcSelect
    ProcRepair -->|"Eligible approval or baseline conflict before PR creation"| ProcDecision
    ProcRepair -->|"No authorized recovery within budget"| ProcBlocked
    ProcPublish -->|"Missing prerequisites"| ProcBlocked
    ProcPublish -->|"First publication after all gates pass"| ProcPR --> ProcHuman
    ProcPR -->|"Once at publication if enabled, or authorized /sdlc address rN"| ProcSettle
    ProcSettle -->|"Sources complete or deadline, no new findings"| ProcPR
    ProcSettle -->|"Sources complete or deadline, new findings"| ProcTriage
    ProcTriage -->|"No fixes"| ProcReply
    ProcTriage -->|"Accepted fixes only"| ProcDraft --> ProcCode
    ProcTriage -->|"Invalid or stale result"| ProcBlocked
    ProcPublish -->|"Feedback repair: all gates pass on the new head"| ProcReady
    ProcReady -->|"Confirmed on the gated head"| ProcReply --> ProcPR
    ProcHuman -->|"Human merges or queues the PR and merge group CI passes"| ProcMerged
    ProcHuman -->|"Closed without merging"| ProcCancelled
```

Important details behind the diagram:

1. A lifecycle is created once per issue. Relabeling or reopening does not
   restart a permanently cancelled lifecycle.
2. Task selection uses the first incomplete, unblocked task whose dependencies
  are all implemented. Approved execution steps preserve its original criteria.
  There is one registered active job per lifecycle, even when multiple tasks
  are independent. After an amendment, retaining every completed task skips
  coding and proceeds directly to scanning; it does not reuse old gate evidence.
3. The controller records a testing-stage result on the commit containing the
   accepted tests. It then reruns scanning and security, preserving that new
   test-preparation evidence so testing does not loop indefinitely.
4. Any subsequent code change clears earlier evidence. Repair feedback also
   clears evidence, even when a repair later produces no file changes.
5. An accepted delegated decision clears gate evidence and retries its
    requesting stage. After each gate result, the controller selects the
    earliest required gate without current-commit evidence. If a Review retry
    precedes missing gates, its evidence is discarded and Review runs again last.
6. Tasks marked implemented in state remain open as GitHub issues until merge.
   The final PR contains `Closes #<epic-number>`; GitHub handles epic closure
   on merge to its default branch, and reconciliation closes child tasks.
7. Invalid output, missing artifacts, pauses, and scope drift follow the
   separate [Recovery Flow](#recovery-flow), not an unconditional success edge.
   `ProcContinue` returns to the registered phase, not necessarily coding:
   incomplete Security resumes Security, Testing resumes Testing, and so on.
   Approved splits resume the next registered coding step. Proposal nodes may
   wait for authority; a task-local wait can leave unrelated ready tasks running.
8. Pending cost reconciliation is independent of these phases. It may continue
   after cancellation or merge but never authorizes a worker result or new work.

### Spec change and build flows

These are separate lifecycles with separate approvals. The diagram shows
the successful paths. See [Approval Conversation](#approval-conversation)
for the checks before approval and [Recovery Flow](#recovery-flow) for
refusals and revisions.

```mermaid
flowchart TD
    SpecIntake["Spec mode: writer applies the intake label"] --> SpecBase["Required baseline spec check"]
    SpecBase --> SpecPreview["Research and controller validation of the proposed delta"]
    SpecPreview --> SpecApproval["Human approves exact plan; controller locks existing features and allocates IDs"]
    SpecApproval --> SpecWrite["One synthesized task: write spec prose and plan; controller derives files"]
    SpecWrite --> SpecGates["Secret scan, spec check, and read-only review on the same head and spec hash"]
    SpecGates --> SpecPR["Publish spec PR and completion check"]
    SpecPR --> SpecMerge["Verified human merge: spec merged, not yet built"]
    SpecMerge -->|"Separate writer request"| BuildIntake
    BuildIntake["Build label, or new build command in the spec-enabled control repository"] --> BuildFreeze["Take build lock and freeze published spec, manifest, constitutions, scope, and test authority"]
    BuildFreeze --> BuildPlan["Code preflight if enabled; research and validate proposed build plan"]
    BuildPlan --> BuildApproval["Writer approves exact plan and test grants; controller checks freeze"]
    BuildApproval --> BuildWork["Decompose and implement; controller writes the manifest"]
    BuildWork --> BuildGates["Run code gates, traceability, and convergence review"]
    BuildGates --> BuildPR["Recheck freeze and lock; publish build PR and completion check"]
    BuildPR --> BuildMerge["Verify human merge and manifest before credit"]
```

## PR Feedback Rounds

Without `prFeedback` in the trusted policy, `pr_open` monitors the PR
and pending costs and permits revision of a spec PR. With the [optional policy](operations.md#pr-feedback-rounds),
the controller can register round 1 in the same state write as initial
publication of a delivery or spec PR if `autoRound` is on. A poll of an
existing PR cannot grant that authority. Other rounds need the requester's or
a writer's exact `/sdlc address rN` on the parent issue. Builds never start a
round automatically and only a writer can start one. The controller checks the next number, the round limit,
the original PR and its head, and that no round or job is active. It does not
read commands from PR comments.

1. **Wait on the published head (H1).** The controller polls selected sources.
   Copilot needs both a bot review of H1 and a completed
   `copilot-pull-request-reviewer` check on H1. The controller requests a
   review if none exists or is pending. While a Copilot review request is
   pending, an earlier review of H1 does not complete the source. Pipeline
   CodeQL uses the accepted scan's advisory receipt for H1, even when the list
   is empty. At the deadline, only complete sources contribute. A source that
   cannot be read at the deadline is incomplete. Status names missing sources.
2. **Collect without inference.** Paginate GraphQL `reviewThreads`. Keep only
   unresolved, current threads whose first comment is by a `Bot` named
   `copilot-pull-request-reviewer` and whose original review commit is H1.
   Ignore overview text. Fingerprint the source, path, line, rule ID if
   present, and whitespace-normalized text. Identical threads share a verdict
   but retain their own reply targets. Count earlier fingerprints by round
   instead of sending them again. No new findings ends the round without a job.
3. **Triage.** Register a taskless `review` job with purpose `pr_feedback`
   and persona `sdlc-review`. The worker supplies the findings as JSON in
   `.sdlc-context.json`. The collector binds the finding hash to the report.
   Require a read-only pass and exactly one verdict per ID, with a rationale
   of 1 to 1,000 characters and 1 to 4 evidence items. A `duplicate` must
   name another non-duplicate ID. A `fix` cannot target a protected path or
   immutable test. Triage never supplies the publication review.
4. **Repair only accepted fixes.** With no `fix`, report the verdicts on the
   issue and proceed to replies without a push. Otherwise clear old evidence,
   convert the original PR to draft and run `code` without a task. Coding
   and the final reviewer receive only the `fix` findings and rationales.
   After a change, select the first missing current-head gate until all gates
   for that profile pass. A spec repair changes only prose or `plan.md`; a
   build repair regenerates the manifest. Publish the verdict summary in the new advisory review. Confirm
   `SDLC / Complete` on the new head (H2) before marking the PR ready.
   Save the PR ID and H2 before the ready request. Recheck the head immediately
   before that mutation. If the mutation reports another head, return the PR
   to draft. A later run can confirm readiness on H2 without repeating the
   request. Clear the pending request before replying, so an outside push
   after successful publication cannot trigger a draft rollback.
5. **Reply once.** Recheck the PR, original bot comment and review commit.
   A repair can make a thread outdated; this does not change its identity.
   A changed PR or head stops replies. Skip and record a thread that was
   deleted or whose first comment changed, then continue with the others.
   Skip resolved threads. Look for a controller-authored
   `<!-- sdlc:feedback:r<N>:<thread-id> -->` marker before posting. Persist
   reply and resolution receipts. If enabled, resolve a fixed Copilot thread
   or a duplicate of a fixed and resolved Copilot finding. If the resolution
   reports another head, save the thread and root comment IDs before
   reopening the thread. Leave `decline`
   and `out_of_scope` open. Record fingerprints and return to idle `pr_open`.
   A new review on H2 cannot trigger a round.

The controller checks disposition during reconciliation. Closure or merge
cancels active work. An outside push stops the round and discards its findings.
If a ready change or thread rollback is pending, first verify the original
open PR and round. Confirm or restore draft status on the changed head, or
check whether the original thread still needs reopening. Retry failed
rollbacks on later runs without publishing again or posting more replies.
If the author, feature marker, branch or base no longer identify the original
controller-owned PR, the controller refuses `/sdlc address` and blocks an
active round. A writer can use `/sdlc retry` after the PR is restored.
An invalid result, changed request, or changed trusted paths block work without
thread replies. Strict branch checks still govern an out-of-date base; the
controller does not rebase, approve, or merge.

## Approval Conversation

Approval is an issue-comment protocol, not a model-generated decision and not
a runner waiting for keyboard input. Each event starts a short controller run.
For a registered target, the comments are on the target issue and are read on
the 10-minute poll instead, because target events do not reach this repository.

<!-- mermaid-checked: quoted participant aliases, closed conditional blocks -->
```mermaid
sequenceDiagram
  participant ApHuman as "Requester or repository writer"
  participant ApIssue as "Epic issue"
  participant ApControl as "Controller runs"
  participant ApState as "State branch"
  participant ApWorker as "Research worker"
  participant ApChecks as "Read-only preflight and integration jobs"

  alt Label intake
    ApHuman->>ApIssue: Describe the request and have a writer apply the label
    ApIssue-)ApControl: Label event or authenticated target receipt
    ApControl->>ApControl: Verify writer, map the labels to one kind, and bind the issue snapshot
  else Comment intake in a spec-enabled repository
    ApHuman->>ApIssue: Writer posts new /sdlc build comment on an open issue
    ApIssue-)ApControl: Local comment event or authenticated target receipt
    ApControl->>ApControl: Verify current writer and unedited comment, require no lifecycle, and bind the issue snapshot
  end
    opt Build only, first lock read does not find another owner
  ApControl->>ApState: Persist intake intent before creating the build lock
  ApControl->>ApState: Persist the validated freeze, scope and baseline test lists or block
    end
  Note over ApControl,ApChecks: A spec change always checks the baseline. Delivery and build run code preflight when policy.preflight is on
    opt Baseline preflight applies
  ApControl->>ApState: Persist the kind, the baseline preflight and its registered job
  ApControl-)ApChecks: Scan and measure coverage for delivery or build, or run the spec check for a spec change
  ApChecks-->>ApControl: Current registered preflight result
    end
  ApControl->>ApState: On success store any baseline coverage and register research
  ApControl-)ApWorker: Dispatch the registered job
  ApWorker-->>ApControl: Artifact and completion event through GitHub
    opt Spec change
  ApControl->>ApControl: Read source records, resolve preview references, compute hashes and validate blocks
      opt Invalid preview
  ApControl-)ApWorker: Request at most one correction within budget
  ApWorker-->>ApControl: Corrected proposal
  ApControl->>ApControl: Check again and stop if invalid
      end
    end
  ApControl->>ApControl: Validate result, bind build references and proposed grants if applicable, version and hash proposed plan
  ApControl->>ApState: Persist proposed plan before any dependency preflight
    opt Newly declared dependency artifacts
  ApControl-)ApChecks: Hash-check and scan declared artifacts with required policy
  ApChecks-->>ApControl: Pass, bounded alternative, or explicit repair decision
    end
  ApControl->>ApState: When eligible persist awaiting_approval
  ApControl->>ApIssue: Display plan, hash, approval command and any spec type, classification and proposal hashes
  Note over ApControl,ApState: Run ends with no runner waiting

    alt Human requests a different approach
    ApHuman->>ApIssue: New /sdlc revise feedback comment
    ApIssue-)ApControl: New comment event
      opt Open spec PR at the owned head
    ApControl->>ApState: Save feedback and supersession intent with the command
    ApControl->>ApIssue: Confirm PR closure and mark it superseded without releasing locks
      end
    ApControl->>ApState: Retain unsettled cost identity and revision feedback, clear approval and active job, snapshot scope
      opt Spec change
    ApControl->>ApState: Drop allocation and retain feature locks
      end
      opt Superseded worker is still running
    ApControl-)ApWorker: Request cancellation without accepting old results
      end
    ApControl->>ApIssue: Retire superseded task issues
    ApControl->>ApControl: Freeze again for a build
    ApControl-)ApChecks: Recheck the revised baseline when applicable
    ApControl-)ApWorker: After preflight dispatch revised research
    ApWorker-->>ApControl: New plan proposal through artifact and event
    ApControl->>ApState: Persist the next plan version
      opt Revised plan declares dependency artifacts
    ApControl-)ApChecks: Preflight declared dependency bytes before approval
    ApChecks-->>ApControl: Pass or route the failed preflight through recovery
      end
    ApControl->>ApIssue: Request approval of the new version
    else Human approves the displayed plan
    ApHuman->>ApIssue: New standalone /sdlc approve vN comment
    ApIssue-)ApControl: New comment event
    ApControl->>ApControl: Check kind, command, role, phase, version, hash and issue text
      opt Eligible spec change
    ApControl->>ApState: Persist lock intent and take existing feature locks
    ApControl->>ApControl: Recheck trusted revision, source constitution and base hashes before allocating IDs
      end
      opt Build only
    ApControl->>ApControl: Require a writer, compare frozen hashes before moving the base, and verify all test grants and the frozen automatic and removable test lists
      end
    ApControl->>ApControl: Require the trusted revision check to pass
        alt Approval is valid
      ApControl->>ApState: Save approval, comment, base and any allocation together
        opt The base moved and a baseline preflight applies
      ApControl-)ApChecks: Recheck the new base before decomposition
      ApChecks-->>ApControl: Pass, or route the failed preflight through recovery
        end
        alt Spec change
      ApControl->>ApControl: Resolve IDs and check exact coverage of update-specs
      ApControl->>ApState: Save one task and register the writer without a decomposition job or sub-issues
        else Delivery or build
      ApControl->>ApState: Register required dependency repair or decomposition
        end
        else Command is stale or invalid
      ApControl->>ApState: Release only locks taken by this attempt
      ApControl->>ApIssue: Reject command without starting implementation
        end
    end
    opt Delivery only: scoped amendment of an approved plan before PR publication
    ApControl->>ApState: Retain source and tasks and snapshot new scope and baseline
    ApControl-)ApWorker: Propose exact amendment from approved plan and revision history without approving it
    ApWorker-->>ApControl: Versioned plan and structured permissions
    ApControl->>ApState: Persist amendment proposal and required approver
      opt Amendment declares dependency artifacts
    ApControl-)ApChecks: Preflight the declared bytes against the nominated baseline
    ApChecks-->>ApControl: Pass or route the failed preflight through recovery
      end
    ApControl->>ApIssue: Request exact approval with requirement diff, retention preview and required approver
    ApHuman->>ApIssue: New approve-amendment or reject-amendment vN command
    ApIssue-)ApControl: New comment event
    ApControl->>ApControl: Verify version, plan integrity and required human authority
      alt Exact approval and source, target, workflow and issue bindings match
    ApControl-)ApChecks: Compute the explicitly approved three-way integration
    ApChecks-->>ApControl: Deterministic tree hash or unresolved conflict
        alt Integration succeeds and controller recomputes the same tree
    ApControl->>ApControl: Publish integration without force to a new feature branch
    ApControl->>ApState: Retain source with fresh task and gate validation
        else Conflict or stale integration
    ApControl->>ApState: Record bounded recovery without applying the integration
        end
      else Authorized rejection
    ApControl->>ApState: Preserve source and block without integration
      else Invalid or stale command
    ApControl->>ApIssue: Reject command without authorizing new work
      end
    end
```

The [authority table](../src/commands.ts) and state checks govern both command
execution and the controls on the issue. An absent rule denies access. Build
commands require current write access, even for `build.requestedBy`. A
non-writer's `/sdlc build` gets no reply or state write. A writer cannot
use it on an existing record, even when paused. See the [command and authority
matrix](spec-driven.md#command-and-authority-matrix) for the phase and kind
restrictions, including the exception for revision of an open spec PR.
The following describes delivery.

Only new, unedited human comments with standalone recognized commands are
processed, once per comment ID. Before publication the requester may approve or revise after
trusted intake, even if they are not a repository writer. Writers may also
approve. Among processed commands, those from other human authors receive an
explicit rejection without authorizing a lifecycle change. Authorized authors
also receive rejection feedback for invalid state, insufficient privileges for
the command, or stale versions. A comment from the requester or a writer that
starts with `/sdlc` but matches no command form is also processed once: it gets
a fixed usage reply that never quotes the comment. From any other author, such a
comment stays an ordinary comment, with no reply and no state write.

Delivery intake needs an authorized human label event or authenticated target
label receipt. A scan of labeled issues alone cannot authorize it. If the issue
changes after intake, the event snapshot remains authoritative and execution blocks before a
worker is dispatched. A revision snapshots the current issue and default branch, invalidates the
active job, clears approval and evidence, retires existing tasks as not planned,
records its feedback in the revision history, and chooses a new versioned
feature branch. Older branches and unsettled cost identities are retained;
accounting uses their original commit and plan bindings.
An edited issue requires a full revision, or a scoped amendment when a plan is
already approved, before execution can continue. The same choices apply to
protected-path default-branch movement. A trusted-baseline amendment needs a
maintainer and retains source rather than restarting it. Before the first plan
approval, use `/sdlc revise` after a baseline repair; `/sdlc amend` is rejected.
Movement outside protected paths is adopted between jobs instead of blocking,
without updating the baseline or rebasing the feature. `/sdlc retry` does not
authorize changed scope. A default-branch rename requires a full revision.
These plan commands are unavailable after PR publication. Use a separate
issue for new scope.

## Worker Handoff

Both agent and deterministic workers use the same durable job protocol. A
completion event is only a reconciliation hint, not sufficient proof that the
result belongs to the lifecycle.

The registered kind and stage select the [write permissions](spec-driven.md#path-matrix).
An absent kind means delivery, even if the policy now enables specs.
`changeAuthority` takes the feature numbers and baseline test permissions
from lifecycle state, not from the report. The worker lists `writablePaths`,
`specPaths`, `derivedPaths`, `mutableBaselineTests`, `removableTests` and
`immutableTests` in `.sdlc-context.json`, with the `maxFiles` and
`maxChangeBytes` limits of the registered kind. The controller checks
proposals again, including drafts, feedback fixes, dependency files and
integration resolutions.

For `spec_change`, the research, code and read-only analyze roles use the trusted Spec Kit
references in `control/.specify/` and read the source inventory in `sourceSpec`.
The writer inserts `requirementBlocks` without editing them. The controller
checks the resulting `spec.md` and `plan.md` for each approved feature at
the job input commit plus the proposed edits. It verifies the exact blocks
and recomputes the delta against `baseSha`, even for a plan-only repair.
It passes generated `requirements.json` files and `specs/changes/issue-<N>.md` separately from the agent
changes. Both sets of bytes count toward the commit budget and replay checks.

The GitHub adapter compares the complete spec change source trees at
`spec.integratedSha` (initially `baseSha`) and `headSha` before it dispatches a candidate `scan`, `validate` or
`review` job and again before PR publication. The comparison checks both sides
of each change, including deletions and mode changes. It repeats the approved
delta and exact block checks, verifies each generated record byte for byte,
and computes the snapshot hash over all feature records. A baseline preflight
checks the default branch and has no candidate, so the adapter skips the
comparison for it. The reduced gates require only approved feature
artifacts and permitted controller records in the diff. The separate
`validateControllerChanges` entry point does not give agents write access
to these records or the build manifest.

For a `build`, the decompose, code and test roles use the trusted overlays in
`control/.github/agents/`. They read `specInputs` in the context: the bounded
in-scope feature files and the constitution at the frozen snapshot, as
untrusted data. Preparation derives the spec and manifest hashes from the
restored checkout. The spec must match the freeze. The manifest must match
the freeze on the baseline or the controller's recorded hash on a candidate.
The frozen `build.automatic` list and the approved grants give
`mutableBaselineTests`. The frozen `build.removable` list gives
`removableTests`, and a grant never adds a deletion. The task, job, file and
byte limits come from `policy.spec.build`. The controller applies these rules
to each result, and `applyChanges` applies them again before it commits.
When `collect` finds a result over the file or byte limit, it replaces the
seeded checkpoint with a stop-only `blocked` result. That result names the
limit and the count or size, and it has no changes and no agent text. The
agent's own report cannot carry it. The controller accepts it as a stop, for a
passing or a failed run, only for the current job of a build stage that can
change files, after the freeze check, and only while the value is above the
limit of the current policy. Any other stop is an ordinary failed or rejected
result.

<!-- mermaid-checked: quoted participant aliases, closed conditional blocks -->
```mermaid
sequenceDiagram
  participant HwControl as "Controller"
  participant HwState as "State branch"
  participant HwActions as "GitHub Actions"
  participant HwWorker as "Registered worker"
  participant HwArtifacts as "Actions artifacts"
  participant HwBranch as "Feature branch"
  participant HwIssue as "Epic issue"

  HwControl->>HwState: Read lifecycle and state-file SHA
  HwState-->>HwControl: Persisted lifecycle
  HwControl->>HwControl: Validate version and migrate legacy data in memory
    opt Legacy record requires an upgrade
    HwControl->>HwState: Persist version 2 using the original file SHA
    HwState-->>HwControl: Updated state-file SHA
    end
    opt Pending accounting from previous jobs
    HwControl->>HwActions: Find retained job using its original identity and bound run ID
    HwControl->>HwArtifacts: Read costs only when the run has completed
    HwControl->>HwState: Settle attributed usage once or retain until the fixed deadline
    Note over HwControl,HwState: Accounting never reads or accepts old worker results
    end
  HwControl->>HwState: Persist job, source, workflow, plan and execution hashes and any spec candidate or build snapshot binding
  HwState-->>HwControl: Updated state-file version
  HwControl->>HwState: Persist dispatch timestamp
    opt Spec change candidate gate
    HwControl->>HwBranch: Verify complete diff, approved delta, generated records and registered snapshot hash
    end
  HwControl->>HwActions: workflow_dispatch on trusted default branch
    opt Agent workflow
    HwActions->>HwActions: Validate and snapshot SDLC_AIC_CREDIT_LIMIT after activation
    end
    opt Registered target job
    HwActions->>HwActions: Reader checks target identity, exposure and any bound spec constitution
    HwActions->>HwArtifacts: Upload a bound manifest and bundle, or emit the integrate tree hash
    end
  HwActions-)HwWorker: Start expected workflow revision
    opt Registered target job with a bundle
    HwWorker->>HwArtifacts: Download the source bundle and manifest
    HwWorker->>HwWorker: Verify job binding and digest, then restore commits offline
    end
    opt Agent workflow
    HwWorker->>HwWorker: Install locked source dependencies with scripts disabled, outside the firewall
    end
  HwWorker->>HwState: Read registered lifecycle using read-only access
  HwState-->>HwWorker: Registered job, proposed or approved plan, tasks and evidence
  HwWorker->>HwWorker: Validate and migrate state in memory only
  HwWorker->>HwWorker: Check registered inputs, check workflow kind, and runnable state
    opt Agent workflow
    HwWorker->>HwWorker: Load trusted stage and kind role or the default stage role
    end
    opt Spec change code job
    HwWorker->>HwWorker: Render approved blocks from the immutable proposal and allocation
    end
    opt Build agent job
    HwWorker->>HwWorker: Verify the frozen spec and the expected baseline or candidate manifest, and add bounded specInputs as untrusted data
    end
  HwWorker->>HwWorker: Derive capabilities: immutable, editable and removable baseline tests, change limits, coverage gate, and any current baseline numbers
    opt PR feedback
    HwWorker->>HwWorker: Supply findings only to triage and accepted fixes only to coding and final review
    end
    opt Matching incomplete draft
    HwWorker->>HwWorker: Restore only matching source, plan, workflow, task, step and execution hash
    end
    opt Security or coding
    HwWorker->>HwWorker: Seed blocked checkpoint and refresh it as review progresses
    end
    opt Coding role guidance
    HwWorker->>HwWorker: Agent packages blocked checkpoint before costly work and refreshes progress
    end
  HwWorker->>HwWorker: Execute assigned role or deterministic checks
    opt Build collection over its file or byte budget
    HwWorker->>HwWorker: Replace the seeded checkpoint with a stop-only blocked result that has the limit, the count or size and no changes, and exit with code 0
    end
  HwWorker-->>HwActions: Execution finishes or fails
    alt Agent workflow post-steps
    HwActions->>HwArtifacts: Attempt sdlc-cost upload with limit, selector, models, and token counts
    HwActions->>HwArtifacts: Attempt last packaged sdlc-result upload
    else Deterministic check workflow
    HwActions->>HwArtifacts: Upload check evidence and sdlc-result when available
    end
  HwActions->>HwActions: Finish remaining jobs and conclude workflow
  HwActions-)HwControl: workflow_run completion event
  HwControl->>HwActions: Discover expected workflow, actor, revision, and run
  HwActions-->>HwControl: Matching first-attempt run metadata
  HwControl->>HwState: Bind run ID to active job
  HwControl->>HwArtifacts: Read job durations and agent cost receipt if applicable
    break Cost retrieval or receipt validation throws
        alt Retryable error within the job timeout
      HwControl->>HwControl: Retain registered job for a later reconciliation
        else Receipt rejected or retrieval deadline exceeded
      HwControl->>HwState: Mark incomplete cost history and consume a bounded failure
      HwControl->>HwIssue: Show cost error, job identity, and run link in status
        end
    end
    opt Failed workflow or unavailable or pre-empted telemetry
        opt Failed Security workflow
      HwControl->>HwArtifacts: Read and validate checkpoint for diagnostics only
        end
    HwControl->>HwIssue: Publish idempotent attempt diagnostics
    end
    alt Complete measured receipt
    HwControl->>HwState: Charge once, append job and persona usage, and finalize cost marker
    else Incomplete telemetry within collection window
    HwControl->>HwState: Retain identity, observed values, and fixed deadline without charging
    else Incomplete telemetry past collection deadline
    HwControl->>HwIssue: Report unavailable telemetry and stop collection
    HwControl->>HwState: Retain attributed usage, charge observed values, and mark incomplete history
    end
  HwControl->>HwControl: For builds, compare the current default branch with the frozen inputs before it reads any result, failure or checkpoint, and block the build on a difference
    alt Workflow permits result acceptance
    HwControl->>HwArtifacts: Download exactly one eligible result artifact
    HwArtifacts-->>HwControl: Untrusted result JSON
    HwControl->>HwControl: Check schema, current job, kind, required job conclusions, plan, source, snapshot hash, policy and any feedback binding
        opt Spec change analyze findings
        HwControl->>HwControl: Reject edits and classify findings by reviewed line and approved IDs
        end
        alt Exact unused decision option is authorized by the current approved plan
        HwControl->>HwState: Persist rationale and evidence with registered job and plan identity
        HwControl->>HwState: Clear old gate evidence and resume the same stage
        HwControl->>HwIssue: Publish the auditable decision and evidence
        else Accepted pass result
          opt Build validation or convergence review
        HwControl->>HwControl: Check the traceability receipt against the approved plan and freeze, or verify the review trace against the head tree
          end
          opt PR feedback triage
        HwControl->>HwState: Record one verdict per finding, not publication evidence
          end
          opt Explicitly approved integration stage
        HwControl->>HwControl: Independently recompute the approved integration tree
        HwControl->>HwBranch: Publish only the matching tree without force
        HwControl->>HwState: Invalidate old proof and revalidate retained tasks
          end
          opt Delivery maintenance proposal stage
        HwControl->>HwState: Retain a separate patch proposal and wait for a writer hash command
        Note over HwControl,HwBranch: Maintenance pass does not publish feature changes or satisfy a gate
          end
            opt Proposed text changes, or a first build coding result that needs only the manifest
              opt Spec change writer
        HwControl->>HwControl: Verify cumulative blocks, operations, IDs and hashes against approval
        HwControl->>HwControl: Validate generated requirements and issue record separately and include both in the commit and replay checks
              end
              opt Build
        HwControl->>HwControl: Generate the static manifest from frozen records and candidate tests, also for a feedback repair, then include it in change limits and replay checks
              end
              opt Feedback repair on an existing PR
        HwControl->>HwState: Persist the job and exact proposed commit before the ref update
        HwControl->>HwControl: Confirm the original open draft and registered input head
              end
        HwControl->>HwBranch: Validate tree and publish without force
        HwBranch-->>HwControl: Accepted commit SHA
        HwControl->>HwControl: Invalidate older evidence
            end
        HwControl->>HwState: Annotate usage with accepted outcome and resulting commit
        HwControl->>HwState: Record stage result and next phase, retaining unresolved costs
        else Spec change analyze findings
        HwControl->>HwState: Block for revision on bound text, otherwise request bounded prose or plan repair
        else Structured non-passing result
        HwControl->>HwState: Validate blocker authority and record bounded recovery, with suggested issue text for a build spec defect
        else Build result over its task, file or byte budget, or a worker stop-only budget result
        HwControl->>HwState: Block with a Build stopped status and accept no change, without truncating the scope
        else Rejected PR feedback result
        HwControl->>HwState: Block without accepting changes or replying to threads
        else Legacy non-passing result or other invalid output
        HwControl->>HwState: Preserve legacy repair or block or count a failure
        end
    else Failed worker workflow
      opt Eligible coding, Security, Testing, Documentation or publication Review stage
    HwControl->>HwArtifacts: Read the optional current-job result and check its binding
      end
        alt Build stop-only budget result for the current job, still above the policy limit
    HwControl->>HwState: Block with a Build stopped status, with no draft, failure count or follow-on job
        else Incomplete checkpoint within path authority and the continuation budget
    HwControl->>HwState: Retain the valid draft
        else Any other failed run
    HwControl->>HwState: Count a failure
        end
    Note over HwControl,HwState: Failed runs never supply accepted results or gate evidence
    end
```

The adapter selects the expected worker file from the registered stage:

- `research`, `decompose`, `code`, `security`, `test`, `document`, `review`, and `maintain`
  use the [compiled agent workflow](../.github/workflows/sdlc-agent.lock.yml).
- `scan`, `validate`, and `integrate` use the
  [deterministic check workflow](../.github/workflows/sdlc-checks.yml).

All eight agent stages select the inference model at workflow runtime from the
repository variable `SDLC_MODEL`, falling back to `auto` when it is unset or
empty. The model choice does not change worker permissions or result acceptance.
The configured selector is distinct from concrete model IDs reported by runtime
token-usage telemetry. Available observations are informational cost metadata;
`auto` is never treated as a resolved identity and need not select the same model
for every stage or inference.

The credential-free `budget` job validates `SDLC_AIC_CREDIT_LIMIT` after
activation, defaulting to `250` when unset or empty. It accepts decimal integers
from 1 to 10,000. Its output is passed to both inference jobs through
`engine.env.GH_AW_MAX_AI_CREDITS` and to the worker's runtime policy. The
primary agent and threat detector enforce the same configured cap separately;
their combined usage is not bounded by a single shared counter. Invalid
configuration prevents either inference job from starting.

Acceptance requires the controller App as the run actor, the registered trusted
workflow commit, the expected job name and workflow, and `run_attempt == 1`.
The report supplies `jobId` and `inputSha`; stage, task, and plan authority come
from the registered job, not arbitrary fields supplied by an agent.

The controller accepts one unexpired `sdlc-result` artifact, with bounded
compressed and result-file sizes. It parses `result.json` as data and never
executes downloaded code. Agent proposals remain untrusted even when their
workflow provenance matches.

The separate `sdlc-cost` artifact is written by a workflow post-step rather than
by the agent, so it records what the run actually consumed rather than what the
agent claims. Deterministic check runs upload no such artifact and are charged
runner time only.

For deterministic checks, the dedicated `SDLC Check Result` job must succeed.
That job can report a failed scanner or test even when the overall workflow
conclusion is `failure`. A failed agent workflow has no equivalent exception.
The prepare job compares the dispatch kind with the registered lifecycle.
The result job checks the verified kind and reports it. The controller checks
it again and accepts a pass only after GitHub reports success for every
selected job, including each scanner and the source job for a target.

The [Coding profile](../.github/agents/code.agent.md) requires acceptance-to-check
mapping, current diagnostic triage, consumer entry-point checks, and explicit
verification limits. It instructs the agent to write and collect provisional
`blocked` progress reports. Trusted preparation seeds coding and Security reports.
Validated structured incomplete-work drafts can seed a bounded successor at the
same exact job context, including split step and execution breakdown. They are
never automatically published or accepted as evidence. A successful successor
must revalidate them. See [Coding and Repair Evidence](operations.md#coding-and-repair-evidence).

## Security and Testing

Security uses ordinary tools in addition to agent reasoning. Coverage is
measured by executing tests, not by accepting a model's estimated percentage.

<!-- mermaid-checked: safe quoted labels, unique IDs, closed subgraphs -->
```mermaid
flowchart TD
    GateSource["Target jobs only: Reader-zone source job binds registered commits"]
    GatePrepare["Validate dispatch and registered lifecycle"]
    GateStage["Select the checks of the registered kind"]
    GateDependencies["Hash-check installed pins or stage declared preflight bytes"]
    subgraph GateScan["scan stage: CodeQL and two security matrix legs for delivery or build; secrets leg only for spec changes"]
        GateCodeQL["CodeQL extended security queries"]
        GateSarif["Validate SARIF findings against policy"]
        GateAudit["npm dependency audit against lockfile"]
        GateSecrets["Checksum-pinned Gitleaks with trusted config"]
    end
    GateMeasure["Optional job: measure probed baseline coverage for agents in the test sandbox"]
    GateSpec["Spec change: check the baseline or verify the candidate snapshot and registered hash. Report bounded rule, path and line diagnostics"]
    subgraph GateTests["Delivery and build validation: required test job"]
        GateInstall["Install dependencies with scripts disabled"]
        GateHints["Compare coverage-ignore hints with baseline and record file digests before any code runs"]
        GateProbe["Before each suite, probe the test sandbox: unprivileged user, read-only checkout, hidden control files, no network"]
        GateBaseline["Typecheck, run baseline tests in the sandbox, report their coverage as the trusted user, and confirm their measured files are unchanged"]
        GateCandidate["Typecheck, run candidate tests in the sandbox, and report their coverage as the trusted user"]
        GateSources["Confirm each measured file keeps the bytes that the hint check read"]
        GateCoverage["Compare measured coverage to fixed policy"]
    end
    GateTrace["Build only: match annotated leaves to passing results and bind the bounded trace to the frozen build and plan"]
    GateResult["Separate result job checks required job conclusions"]
    GateIntegration["This repository: read exact three-way trees and approved conflict resolutions"]
    GatePass["Return pass report"]
    GateFail["Return failed jobs and bounded diagnostics or a structured blocker"]
    GateController["Controller authenticates result and chooses next phase"]

    GateSource -->|"Manifest and bundle, restored offline in each job"| GatePrepare
    GateSource -->|"Target integrate: tree hash or conflict blocker"| GateResult
    GatePrepare --> GateStage
    GateStage -->|"Delivery or build scan, including preflight"| GateDependencies
    GateStage -->|"Spec change candidate scan"| GateSecrets
    GateDependencies --> GateCodeQL --> GateSarif
    GateDependencies --> GateAudit
    GateDependencies --> GateSecrets
    GateDependencies -->|"Integrity or download failure"| GateResult
    GateSarif -->|"Conclusion, failure diagnostics or optional passing advisory receipt"| GateResult
    GateSecrets -->|"Conclusion and any redacted credential locations"| GateResult
    GateAudit -->|"Conclusion and any advisory diagnostics"| GateResult
    GateStage -->|"Delivery or build baseline preflight only"| GateMeasure
    GateMeasure -->|"Numbers kept only when every required scan job passed"| GateResult
    GateStage -->|"Delivery or build validate"| GateInstall --> GateHints --> GateProbe --> GateBaseline
    GateStage -->|"Spec change validate, including its baseline preflight"| GateSpec
    GateSpec -->|"Conclusion and any failed rules"| GateResult
    GateHints -->|"Failure with each new or moved hidden line"| GateResult
    GateProbe -->|"Probe failure with no structured cause"| GateResult
    GateBaseline --> GateCandidate --> GateSources --> GateCoverage
    GateSources -->|"Failure with each changed or missing file"| GateResult
    GateCoverage -->|"Conclusion and any uncovered locations"| GateResult
    GateCoverage -->|"Build tests passed: Node reporter results"| GateTrace
    GateTrace -->|"Required conclusion and trace receipt or ID and path diagnostics"| GateResult
    GateBaseline -->|"Failure with no structured cause"| GateResult
    GateCandidate -->|"Failure and any proven cause"| GateResult
    GateStage -->|"integrate for this repository"| GateIntegration --> GateResult
    GateResult -->|"Required jobs and stage-specific receipt are valid"| GatePass
    GateResult -->|"Required job or stage-specific receipt is not valid"| GateFail
    GatePass --> GateController
    GateFail --> GateController
```

`scan` requires `prepare` and `security`; delivery and build also require
`codeql`. For spec changes the `security` job runs only the secret scanner.
`validate` requires `prepare` and `tests`; build also requires `traceability`.
Delivery's `integrate` stage requires `prepare`, `integration`, and a valid
tree-hash receipt; unrelated jobs are intentionally not required. A delivery or build
baseline preflight also runs the `coverage` job, which is never required. A
spec baseline preflight runs neither the scan jobs nor the `coverage` job.
If preparation fails, the result job cannot produce an accepted report.
For a registered target, every stage also requires `source`. A target's
`integrate` tree hash comes only from `source`, which holds the read access
needed to compare target trees; the `integration` job does not run, and its
output cannot vouch for a target.

A delivery or build code preflight is a registered `scan` with a separate purpose and probe
SHA, not a final candidate gate. The switch `policy.preflight` turns it on. A
spec change preflights with a registered `validate` that has the same purpose
and probe SHA, whatever the switch says. Its `tests` job runs the
`spec-check` command, not the test suite. Baseline checks precede research;
declared dependency bytes are checked before implementation. Alternatives are
bounded and explicit patch
permissions require human approval before any vendor-only repair. The repaired
installed bytes must pass preflight before feature tasks proceed. Ordinary
`CI / CodeQL` applies the same findings policy to PRs, merge groups, and
default-branch pushes. For PRs and merge groups, CI checks the candidate
with the validator from the event's base commit.

`CI / Spec` is a separate PR and merge group check. For changes under
`specs/`, `.specify/`, or `.sdlc/`, it reads the full candidate snapshot
with the base commit's worker and policy. It compares derived records with
the published IDs and hashes from Git. It does not run candidate code,
write files, or produce lifecycle gate evidence. See
[Human spec edits](spec-driven.md#human-spec-edits).

The [target check](../.github/sdlc/templates/sdlc-spec.yml) always checks
the snapshot. It uses the control action at the registered receipt pin and
the target PR or merge group base for published records. It needs only
Contents read. It does not install or run target packages.

The current checks include:

- **CodeQL:** JavaScript/TypeScript, `security-extended` queries, and build mode
  `none`. SARIF is evaluated locally and retained as an artifact, not uploaded
  against the workflow's unrelated default-branch commit.
- **Dependencies:** npm audits the candidate lockfile and blocks high or
  critical vulnerabilities. Failed or malformed audit output cannot pass.
- **Secrets:** Gitleaks v8.30.1 uses a checksum-pinned binary and trusted
  configuration. Findings block the gate; source-controlled ignore files and
  inline allow comments cannot suppress them in this workflow.
- **Tests:** baseline and candidate dependencies are installed without npm
  lifecycle scripts. The trusted runner user runs the TypeScript typecheck. The
  tests run with Node's test runner in the [test sandbox](#test-sandbox), and
  the trusted user then runs `c8 report` over their raw coverage data. Test and
  source patterns come from policy.
- **Coverage:** at least 80% lines and 70% branches, with no permitted drop from
  the baseline. Missing tests or invalid coverage data fail validation. A
  coverage-ignore hint that hides a line that the baseline does not hide, or
  that moves without the code around it, fails validation before any code runs.
  A test cannot change, delete, or add a measured file in the test sandbox,
  and a measured file with other bytes after the tests fails validation.

On SARIF validation failure, the validator emits JSON-encoded diagnostics through
a job output. Blocking findings include at most ten rule IDs, source locations,
and severities, with bounded metadata fields and no source snippets. The result
job carries at most 6000 characters into repair feedback, labeled as untrusted
scanner data, only when CodeQL did not succeed. Missing, malformed, or oversized
diagnostics fall back to the failed job names and run link; they cannot turn a
failed check into a pass. The full SARIF remains in the `sdlc-codeql` artifact.
Registered job, approved plan, trusted revision, and source-commit checks remain
unchanged.

When `pipeline_codeql` is enabled, the validator also collects bounded
non-blocking SARIF results across all files: rule, path, line if known, level,
security severity and message. It still checks all results for blockers,
including those after the collection limit. Only a passing scan can supply
advisories. The controller stores them with the scan job, run, and commit,
not by fetching an expiring artifact during feedback. An absent receipt
is not an empty list. No verdict removes a scan result or waives a gate.

The dependency audit and the secret scan run in separate matrix jobs.
Both write `diagnostics` and `blocker` outputs. Matrix jobs can finish in
either order. The result job reads `sdlc-audit-failure` when present so
that audit diagnostics still take priority if both scans fail.
Neither scanner runs source code. An audit finding becomes a
`candidate_defect` that names the lockfile that npm read, `package-lock.json` or
`npm-shrinkwrap.json`. Its `audit` diagnostics give each high or critical
advisory: the GHSA ID or npm advisory number as the rule, the package, the
vulnerable range, the installed locations, and the available fix. The policy
protects lockfiles, so the controller changes this blocker to a
`baseline_defect` and asks for baseline maintenance. This occurs in a preflight
and in a candidate scan, and the controller does not rerun the same audit
automatically. A secret finding becomes a `capability_gap` with `secrets`
diagnostics. They give the rule, the file, the line, and the configured
description, never the match or the secret. A `capability_gap` waits for a
maintainer, so no coding repair or maintenance proposal receives a secret
finding. In a dependency preflight, a finding only in staged dependency files
selects the next approved alternative instead, as a CodeQL finding does. This
applies only when every `secrets` diagnostic names a staged dependency file.
The validator lists at most 20 diagnostics; when it cannot list a finding or
place it in the scanned directory, that report includes a diagnostic without a
path. Such a report, or one that also names another file, waits for a
maintainer, because the unknown finding can be an application credential. The
secret step still fails when Gitleaks itself fails. An audit that cannot run
gives only text diagnostics and keeps the generic blocker. The result job
accepts a security blocker only when the security job failed, and only in these
two forms. When CodeQL also fails, the security blocker comes first, because a
maintainer must act before a CodeQL repair is useful. Both texts then appear,
labeled as untrusted scanner data, and each keeps at most 5000 characters. The
`sdlc-audit` artifact keeps the audit report. `sdlc-security` keeps the
redacted Gitleaks report.

The test validator writes the same two outputs when the candidate fails. It
classifies only a cause that the candidate run proves: TypeScript errors,
failing tests, or coverage below the policy minimum or below the baseline. It
stops at the first failing step and reports it as one `candidate_defect` with at
most 20 `tests` diagnostics. They give the file and line, the test name and
first error lines, or the baseline and candidate percentages with the uncovered
lines and branches. Coverage gaps that the candidate added come before gaps that
the baseline already had. A diagnostic names a path only when a coding repair
may change that file, so a failing immutable test asks for a source repair and
never for baseline maintenance. A baseline failure, timeout, signal, or unparsed
output has no structured cause. This includes a test timeout and a test file
that a signal stopped, which Node reports as failed tests in a run that the
test runner ends normally. In the sandbox, it also includes a test runner that
a signal, a core dump, an out-of-memory kill, or a time limit stopped.
`systemd-run` returns 1 for some of these results, as for a failing test, so the
validator reads the result of the unit from systemd. The tests job runs
candidate code in the test sandbox. That code cannot write the job's outputs or
send workflow commands, but it writes the TAP report that the diagnostics come
from. The result job therefore accepts its blocker only when the tests job
failed, not when it was cancelled or skipped. The blocker must
also be a repository-wide `candidate_defect` with only `tests` diagnostics and
repairable paths. The result job labels the text as untrusted check data. Other
output keeps the generic failed-job blocker. The `sdlc-coverage` artifact keeps
each suite's `lcov.info` and `tests.tap` reports and the collected raw coverage
data.

The baseline and candidate spec checks report failures from a bounded file.
The `spec` step of the `tests` job writes up to 20 failed
rules, paths, and lines to `SDLC_SPEC_FAILURE`, and the workflow uploads that
file as `sdlc-spec-failure`. The result job reads it only for a failed spec
validator with no other required job failure. It rebuilds the blocker from validated fields and takes no
other text from the file: a rule name, a safe path, and a line. It drops the
rules that describe the check's own input, such as an unreadable base commit,
and it rejects a file of more than 16,000 characters. Only a registered
baseline preflight can report `spec_baseline_defect`. Candidate failures
on spec or plan documents report `candidate_defect`; other candidate rule
failures report `spec_defect`. The result includes one `policy` diagnostic
per failure and a summary that names the first five. A missing or invalid file
keeps the generic failed-check blocker. The recovery comment shows the summary,
so the rule and the path stay visible.

Before the test validator runs any code, it compares coverage-ignore hints. It
reads each file that `policy.sourcePaths` selects in the candidate and in the
baseline, and it parses the hints with the grammar of the pinned
v8-to-istanbul, which c8 uses. These are the `c8`, `v8`, and `node:coverage`
forms of `ignore next` with an optional count, `c8` and `v8` `ignore start` and
`ignore stop`, and `node:coverage disable` and `enable`. A test compares this
parser with the pinned parser, so a c8 upgrade that changes the grammar fails
the suite. A candidate line that a hint hides fails when the baseline does not
hide a line with the same trimmed text. This first check counts copies, so a
copy of a hidden line fails. For a file that passes it, the validator then
aligns the baseline and candidate lines with Myers' line diff of the trimmed
text, which `git diff` also uses. A hidden candidate line passes when it aligns
with a hidden baseline line. A line that does not align passes only in a moved
block: added lines that equal removed baseline lines, that hide the same lines,
and that have at least 20 letters and digits of code on their visible lines,
the minimum of `git diff --color-moved`. Comments do not count: the validator
removes `//` and `/* */` comments before it counts. It does not parse strings,
so a comment marker in a string only removes more text. A moved block has only
removed and added lines, so it cannot use a line that stays in place. Each
removed baseline line can support one added line. When two lines need the same
baseline line, an earlier line can take another match. If no other match
exists, the later line fails.

Thus a hint can stay in place while other lines change, and it can move with its
whole function. A new hint, a hint that moves to hide other text, new code in an
existing ignored range, a hint that moves with its line into other code, and a
copy of a moved block are a `candidate_defect`. A copy fails even when the
change also deletes other hidden lines with the same text. These cases also
fail: a moved `ignore start` range that has no visible lines, a moved hint whose
only context is a comment, a move that also changes the code next to the hint,
and a file that needs more than 2,000 added and removed lines to align or that
has too many equal lines to search. The check compares places, not meaning, so
a hint stays valid when the lines around it change in place. This includes new
lines above a hint that end its function and start a new function around the
hint. The hint aligns with its old place, so it passes. A reviewer must still
check hints. To keep a move that fails, a maintainer merges it to the default
branch in a reviewed PR, and then a `/sdlc amend <feedback>` integrates that
baseline. Its `coverage.ignore` diagnostic names the file and lists every
hidden line that fails. It sets `path` and
`line` to the first one only when a coding repair may change that file. The
validator reads the
files before candidate code runs and keeps the SHA-256 digest of each one. The
tests run in the same checkout, and c8 reads the files after the tests. After
the candidate tests, a file that has different bytes or is missing is a
`candidate_defect` with a `coverage.source` diagnostic, which sets `path` only
when a coding repair may change that file. The baseline suite gets the same
check, because the candidate runs every baseline test: a baseline test that
changes a measured file is a baseline failure, not a candidate defect. In the
workflow, the [test sandbox](#test-sandbox) makes the checkout read-only to the
tests, so this check is a fast first check. Without the sandbox, as in a local
run, this check compares bytes after the run and does not isolate the run. The
selection includes dot directories, the contents of a directory
whose name matches a pattern, and links to files, a superset of the files that
c8 can measure. It skips `node_modules`, which c8 never measures. A file that
no `policy.sourcePaths` pattern selects, such as a test file under `test/`, is
not checked.

A baseline preflight also measures baseline coverage for agents. The
`coverage` job runs only the probed baseline at `scan_sha`, with no credential,
in the test sandbox, under the trusted c8 configuration. It outputs the line
and branch percentages. The result job copies them into the report only when
that job succeeded and every required scan job passed. The controller accepts them only
from a registered baseline preflight and stores them with the probed base SHA
and the job's trusted revision. A worker adds them to `capabilities.coverage`
only while both still match. The controller keeps them when it adopts a
trusted revision that changes no protected path, at approval or between jobs.
A new base, such as after an amendment integration, and the new trusted
revision of `/sdlc amend` remove them. Intake, approval against a moved base,
and `/sdlc revise` run a baseline preflight that measures them again. The
numbers are context, never gate evidence: the `validate` stage
measures both suites again. Baseline code can change its raw coverage data, so
a forged value can only mislead an agent.

The security and final review agents assess the complete integrated diff and
available evidence. They are advisory assessments with limited tool access,
not proof that a feature is free of defects. Native GitHub rules and human
review remain necessary at the PR boundary.

The [Testing profile](../.github/agents/test.agent.md) first derives a risk-based
coverage map from approved behavior and public contracts, with independently
justified expected results. Missing test details may be filled in; undefined
product rules require clarification. Reports distinguish tested behavior,
demonstrated defects, unavailable tooling, and unfinished or approved later human
checks. Production defects return `changes_requested` with a reproduction in
the summary because that path does not apply proposed test changes. Ambiguity
or incomplete required testing returns `blocked`. The existing `pass` path
still leads to independent scans and deterministic validation as shown above.
These are prompt-level completeness rules, not new schema-enforced fields or
browser-validation capabilities. Test-only scope and baseline immutability at
`state.baseSha` are unchanged.

The shared worker instructions give research, coding, and testing the coverage
gate: the trusted c8 configuration over `policy.sourcePaths`, the thresholds,
`maxDrop`, and `capabilities.coverage`. A passing target script, such as
`npm run verify`, does not prove that the gate passes, because the target can
use weaker options. Agents remove a branch that no input can reach or add a
test that reaches it, and they do not add coverage-ignore hints. A test job
that finds a new branch that no test can reach reports a `candidate_defect`
with the file and line, which goes to a coding repair before `validate`.

The Security profile requires explicit coverage, findings, outstanding checks,
and a handoff. It prioritizes high-risk paths without silently dropping other
applicable review areas. Trusted preparation seeds a provisional `blocked`
result after checking the registered job; the agent refreshes it through the
normal collect command as work progresses. The final post-step attempts to
upload the last packaged result even if inference fails. This is best-effort
capture, not continuous remote storage; abrupt runner termination can lose it.
Checkpoints from failed workflows are untrusted continuation inputs, never
Security evidence. A successful workflow returning a structured `incomplete_work`
blocker can continue within budget. Legacy `blocked` reports still stop normally.
Neither path is a schema-level proof of review completeness.

### Test Sandbox

The `tests` job and the optional `coverage` job run each test suite in a test
sandbox. GitHub-hosted runners give the job user passwordless `sudo`. The runner
image also lets every user write `/opt`, which holds the Node.js tool cache,
`/usr/local/bin`, `/usr/local/lib/node_modules`, and `/usr/share`. Thus an
unprivileged user alone is not sufficient: it can replace a program that a
later trusted step runs. A transient systemd unit makes the whole file system
read-only to the tests.

[Validation](../src/validate.ts) and [Sandbox](../src/sandbox.ts) do these
steps:

1. Create the system user `sdlc-test` with `useradd`. It has no password, home
   directory, or login shell. It is in no group other than its own, so it is
   not in the `sudo` or `docker` group.
2. Create the root-owned directory `/srv/sdlc-test` with a root-owned copy of
   the probe. For each suite, create two directories in it that only the test
   user can write: one for raw V8 coverage and one for the TAP report.
3. Run the probe as the test user with `sudo systemd-run`. Use the same
   isolation settings as the tests. The probe fails closed when the unit runs
   as another user, has a capability, can gain privileges, or is in another group.
   It also fails when the unit has a network interface other than loopback, can
   run `sudo`, or can see the control checkout or the reports directory. It
   fails when the unit can write the checkout, the `node` program, its
   directory, `/usr/local/bin`, `/opt`, or the sandbox root. The probe checks
   each file with `access`, because a write `open` of a running program can
   fail with `ETXTBSY` before the kernel checks the read-only mount. A probe
   failure has no structured cause, and no test runs.
4. Run `node --test` as the test user in a new unit with these settings:
   - `ProtectSystem=strict` makes every file system read-only.
   - `ProtectHome=tmpfs` hides `/home`, `/root`, and `/run/user`. A read-only
     bind mount shows only the checkout, at its usual path, so the paths in
     diagnostics do not change.
   - `ReadWritePaths` lets the tests write only the raw coverage and TAP
     directories. `PrivateTmp` gives them a private `/tmp`.
   - `PrivateNetwork` leaves only loopback. `PrivateDevices`, `PrivateIPC`,
     `NoNewPrivileges`, `RestrictSUIDSGID`, `ProtectProc=invisible`, and the
     kernel, clock, and namespace protections remove other access.
   - An empty `CapabilityBoundingSet` removes all capabilities from the unit.
     On systemd 259, a unit that uses namespaces otherwise keeps
     `CAP_SETPCAP` and `CAP_SYS_ADMIN` in its inheritable set, and the probe
     stops the gate.
   - The environment has only `PATH`, `HOME=/tmp`, `TMPDIR=/tmp`, `CI`, and
     `NODE_V8_COVERAGE`. The candidate chooses the test file names, so
     `--expand-environment=no` stops systemd from expanding `${NAME}` in them.
   - The validator stops the unit when `systemd-run` exits. If the validator
     exits before cleanup, systemd still enforces the same time limits with
     `RuntimeMaxSec`: 2 minutes per probe and 10 minutes per suite.
     `KillMode=control-group` includes detached processes. Systemd allows
     10 seconds for shutdown before it forces the remaining processes to exit.
   - The unit has no `--collect`, so a failed unit stays loaded. After a
     non-zero exit, the validator reads `Result`, `ExecMainCode`, and
     `ExecMainStatus` with `systemctl show`. Only an `exit-code` result from a
     normal exit of the test runner can prove a candidate defect. Then
     `systemctl reset-failed` unloads the unit.
5. After the unit ends, the test user runs `chmod -R go+rX` on its two
   directories, because V8 creates each coverage file with mode `0600`.
   `chmod -R` does not follow a symbolic link that it finds. Then the trusted
   runner user copies the raw coverage. It accepts only regular
   `coverage-<pid>-<time>-<sequence>.json` files and never follows a symbolic
   link. Another entry fails closed, and so do more than 50,000 files, more
   than 256 MiB in one file, or more than 2 GiB in total. The validator reads
   the TAP report with the same rules.
6. The trusted user runs `c8 report` over the copy and the read-only checkout.
   c8 and TypeScript never load in a test process.

The Actions runner reads workflow commands, such as `set-output` and
`add-mask`, in the output of a step. The candidate controls the output of the
compiler, the tests, and `c8 report`. Thus the validator prints that output to
standard output only, between `::stop-commands::` and the end marker. Each
output gets a new token that the validator makes after the child exits, so the
child cannot know it. The runner shares one stop state between its standard
output and standard error readers, so one stream is necessary.

Issue #52 named four limits of the earlier gate. The sandbox closes limits 1,
2, and 4. A test cannot change a measured file and restore it before the check.
It cannot add a file that a source pattern selects. It cannot change the control
checkout or its c8 and TypeScript modules. Limit 3 stays in part. A test can no
longer write a link or another unexpected entry in the raw coverage directory.
But V8 writes the coverage data inside the test process, so code in that
process can change the counts for a measured file. Thus a test can raise the
measured coverage without running the code. A test can also raise it when it
calls code and checks no result. Coverage is a minimum signal, and the review
of tests stays necessary. A regression test shows each of the four cases.

The sandbox has other limits. Tests can read files that every user can read
outside the hidden directories, and they can use loopback. They cannot reach
the network, so target tests must not need it. They must write their data to
`os.tmpdir()`, not to the checkout. The dependency install stays outside the
sandbox, because `npm ci --ignore-scripts` reads only protected manifests,
lockfiles, and `.npmrc` files. The typecheck runs as the trusted user, because
the TypeScript compiler runs no candidate code. Only a run on a GitHub-hosted
runner tests the kernel enforcement. The probe checks it before every suite,
and the job log then shows `The test sandbox passed its isolation probe`.
Without `SDLC_TEST_USER`, as in a local run, the validator runs the tests in the
checkout without a sandbox.

## Recovery Flow

The controller records state before dispatching work or invalidating a job.
Only recognized, current results can advance a running lifecycle.

State validation and any required migration must succeed before this phase-based
recovery flow runs. A schema error or failed migration write stops reconciliation
for that issue without changing its lifecycle phase.

<!-- mermaid-checked: safe quoted labels, unique IDs, closed subgraphs -->
```mermaid
flowchart TD
    RecoveryActive["Active lifecycle"]
    RecoveryInvalidate["Retain unsettled cost identity and clear active job atomically"]
    RecoveryPaused["paused"]
    RecoveryCancelled["cancelled: no automatic restart"]
    RecoveryFailure["Increment consecutive infrastructure failures"]
    RecoveryRetry["Register replacement job in the same phase"]
    RecoveryFindings["Classify blocker and fingerprint attempted remedy"]
    RecoveryDelegated["Persist exact plan-granted option with job provenance"]
    RecoveryPrerequisite["waiting_maintainer: capability prerequisite, not baseline repair"]
    RecoveryCode["coding: apply repair feedback"]
    RecoveryReadyTask["coding: run an unrelated dependency-ready task"]
    RecoveryBlocked["blocked: inspect cause and evidence"]
    RecoveryRevise["Retain unsettled costs, snapshot scope and retire tasks"]
    RecoveryResearch["researching: new plan requires approval"]
    RecoveryAccounting["Reconcile pending costs in every phase"]
    RecoverySettled["Retain attributed usage and settle once without accepting old results"]
    RecoveryPartial["Record observed values and warn of incomplete history"]
    RecoveryContinue["Resume the registered stage or approved coding step"]
    RecoveryAmend["amending: retain source and propose exact change"]
    RecoveryDecision["awaiting_amendment: explicit authorized human decision"]
    RecoveryIntegrate["integrating: exact tree merge and fresh validation"]
    RecoveryMaintain["maintaining: propose diagnosed baseline replacements"]
    RecoveryMaintenancePR["Writer hash command publishes a draft repair PR"]
    RecoveryPreflight["preflighting: baseline before research"]

    RecoveryActive -->|"Permitted pause or cancel request outside pr_open"| RecoveryInvalidate
    RecoveryActive -->|"Issue closed, or matching label removed for label intake"| RecoveryInvalidate
    RecoveryActive -->|"PR merged or closed during feedback"| RecoveryInvalidate
    RecoveryActive -->|"Outside push with no pending transition"| RecoveryInvalidate
    RecoveryActive -->|"Outside push during ready change or thread resolution"| RecoveryRollback["Confirm draft or reopen the original thread as needed"]
    RecoveryRollback -->|"Retry after interruption"| RecoveryRollback
    RecoveryRollback -->|"Rollback complete"| RecoveryInvalidate
    RecoveryActive -->|"Feedback policy removed or PR no longer controller-owned"| RecoveryInvalidate
    RecoveryInvalidate -->|"Merged PR, verified for spec changes and builds"| RecoveryMerged["merged: close child tasks and release locks"]
    RecoveryInvalidate -->|"Unverified spec or build merge"| RecoveryCancelled
    RecoveryActive -->|"Unrelated spec movement before publication"| RecoverySpecMerge["Merge snapshots and repeat all spec gates"] --> RecoveryActive
    RecoveryActive -->|"Affected feature moved"| RecoveryBlocked
    RecoveryInvalidate -->|"Outside push: discard findings"| RecoveryPR["pr_open: leave review to humans"]
    RecoveryInvalidate -->|"Pause"| RecoveryPaused
    RecoveryInvalidate -->|"Cancel"| RecoveryCancelled
    RecoveryInvalidate -->|"Replan needed"| RecoveryBlocked
    RecoveryInvalidate -->|"Keep the feedback round"| RecoveryBlocked
    RecoveryInvalidate -.->|"Unsettled job only"| RecoveryAccounting
    RecoveryRevise -.->|"Unsettled job only"| RecoveryAccounting
    RecoveryFailure -.->|"Unsettled job only"| RecoveryAccounting
    RecoveryActive -.->|"Incomplete telemetry"| RecoveryAccounting
    RecoveryAccounting -->|"Complete receipt"| RecoverySettled
    RecoveryAccounting -->|"Deadline or permanent retrieval error"| RecoveryPartial
    RecoveryAccounting -->|"Unavailable within collection window"| RecoveryAccounting
    RecoveryPaused -->|"Writer resumes"| RecoveryRetry
    RecoveryActive -->|"Invalid feedback result"| RecoveryInvalidate
    RecoveryActive -->|"Invalid spec proposal, first correction within budget"| RecoveryRetry
    RecoveryActive -->|"Spec proposal correction failed or out of attempts"| RecoveryBlocked
    RecoveryActive -->|"Analyze: only prose or plan findings, within budget"| RecoveryCode
    RecoveryActive -->|"Analyze: bound text or exhausted repair budget. Spec gate: invalid cumulative diff"| RecoveryBlocked
    RecoveryActive -->|"Other invalid result or failed worker without usable draft"| RecoveryFailure
    RecoveryActive -->|"Bound valid incomplete checkpoint"| RecoveryContinue
    RecoveryActive -->|"Cost receipt rejected or retrieval deadline exceeded"| RecoveryFailure
    RecoveryFailure -->|"Failure budget remains"| RecoveryRetry
    RecoveryFailure -->|"Failure budget exhausted"| RecoveryBlocked
    RecoveryRetry --> RecoveryActive
    RecoveryActive -->|"Structured non-passing result"| RecoveryFindings
    RecoveryFindings -->|"Eligible unused grant and exact option"| RecoveryDelegated
    RecoveryDelegated -->|"Invalidate old gate evidence and resume stage"| RecoveryActive
    RecoveryFindings -->|"Permitted repair and new remedy within budget"| RecoveryCode
    RecoveryFindings -->|"Transient failure within budget"| RecoveryRetry
    RecoveryFindings -->|"Incomplete work within budget, not a repeated check input"| RecoveryContinue
    RecoveryContinue -->|"Revalidate draft and original acceptance"| RecoveryActive
    RecoveryFindings -->|"Task-local wait with unrelated ready work"| RecoveryReadyTask
    RecoveryFindings -->|"Capability prerequisite with unrelated ready work"| RecoveryPrerequisite
    RecoveryPrerequisite --> RecoveryReadyTask
    RecoveryFindings -->|"Repository-wide capability prerequisite"| RecoveryPrerequisite
    RecoveryPrerequisite -->|"No unrelated ready work"| RecoveryBlocked
    RecoveryReadyTask --> RecoveryActive
    RecoveryFindings -->|"Delivery before PR: eligible conflict or ungranted decision after ready work finishes"| RecoveryAmend
    RecoveryFindings -->|"Delivery before PR: eligible immutable baseline defect"| RecoveryMaintain
    RecoveryFindings -->|"Spec change or build: approval conflict, ungranted decision, spec defect or overlap"| RecoveryBlocked
    RecoveryFindings -->|"Spec change or build: baseline defect requires human repair"| RecoveryBlocked
    RecoveryBlocked -->|"Spec baseline preflight only: human repairs default branch, writer retries"| RecoveryPreflight
    RecoveryFindings -->|"Feedback requires new scope or baseline changes"| RecoveryBlocked
    RecoveryFindings -->|"Unsafe output or exhausted budget"| RecoveryBlocked
    RecoveryFindings -->|"Decision needed but no eligible automatic proposal"| RecoveryBlocked
    RecoveryFindings -->|"Spec baseline defect: a human repairs the default branch"| RecoveryBlocked
    RecoveryMaintain -->|"Proposal ready but not applied"| RecoveryBlocked
    RecoveryBlocked -->|"Exact maintainer patch-hash command"| RecoveryMaintenancePR
    RecoveryMaintenancePR -->|"Reviewed and merged, approved plan: request amendment"| RecoveryAmend
    RecoveryMaintenancePR -->|"Reviewed and merged, no approval or restart: revise"| RecoveryRevise
    RecoveryAmend -->|"Proposal and required preflight complete"| RecoveryDecision
    RecoveryDecision -->|"Exact approval with required authority"| RecoveryIntegrate
    RecoveryDecision -->|"Reject"| RecoveryBlocked
    RecoveryIntegrate -->|"Recompute tree and invalidate old proof"| RecoveryActive
    RecoveryIntegrate -->|"Unresolved overlap"| RecoveryBlocked
    RecoveryCode --> RecoveryActive
    RecoveryActive -->|"Legacy blocked report or total job limit"| RecoveryBlocked
    RecoveryActive -->|"Build: a task, job, file or byte budget is exceeded, or a worker stop-only budget result, from a passing or failed run"| RecoveryBlocked
    RecoveryActive -->|"Build: a frozen spec, manifest or constitution input changed, seen on any result"| RecoveryInvalidate
    RecoveryActive -->|"Issue, base branch, or protected paths changed"| RecoveryInvalidate
    RecoveryBlocked -->|"Eligible legacy or infrastructure retry, or feedback retry after the cause is fixed"| RecoveryRetry
    RecoveryBlocked -->|"Writer retries eligible exhausted feedback gate repair"| RecoveryCode
    RecoveryBlocked -->|"Delivery before PR: scoped amendment command with an approved plan"| RecoveryAmend
    RecoveryBlocked -->|"Before PR: authorized revision command"| RecoveryRevise
    RecoveryPaused -->|"Before PR: authorized revision command"| RecoveryRevise
    RecoveryActive -->|"Before PR: authorized revision command"| RecoveryRevise
    RecoveryPR -->|"Authorized spec revision"| RecoverySupersede["Save intent, close owned PR, retain locks"] --> RecoveryRevise
    RecoveryBlocked -->|"Authorized revision of an open spec PR"| RecoverySupersede
    RecoveryRevise -->|"Spec change, or delivery with policy.preflight on"| RecoveryPreflight -->|"Pass"| RecoveryResearch --> RecoveryActive
    RecoveryRevise -->|"Delivery with policy.preflight off"| RecoveryResearch
    RecoveryRevise -->|"Build"| RecoveryFreeze["Validate the complete snapshot and recompute scope and baseline test lists"]
    RecoveryBlocked -->|"Writer retries a repaired build spec baseline"| RecoveryFreeze
    RecoveryFreeze -->|"Invalid or refused"| RecoveryBlocked
    RecoveryFreeze -->|"Pass, code preflight enabled"| RecoveryPreflight
    RecoveryFreeze -->|"Pass, code preflight disabled"| RecoveryResearch
```

### Recovery Rules

- **Duplicate events:** reuse the issue lifecycle and active job. Commands are
  deduplicated by comment ID; repeated side effects reuse controller-owned
  markers or existing linked resources.
- **Lost dispatch:** wait up to 10 minutes for a matching run, then allow one
  additional dispatch of the same job identity. Exhaustion counts as an
  infrastructure failure; a replacement job receives a new identity.
- **Timeout:** after 90 minutes from job creation, reconciliation cancels an
  unfinished run and counts a failure. Agent and check jobs have their own
  shorter Actions time limits.
- **Infrastructure failures:** two consecutive failures block the lifecycle.
  Successful results reset this counter. A missing or malformed scanner report
  is not a clean scan.
- **Artifact retrieval:** transient `404`, `408`, `429`, rate-limited `403`, and
  `5xx` responses, plus an empty result-artifact listing, retain the completed
  registered job for retry until its job timeout. Persistent retrieval failure
  then consumes one infrastructure failure.
- **Active-job cost retrieval:** thrown transient errors retain the current job until the
  same timeout. Malformed receipts, non-retryable download errors, or transient
  errors past that deadline consume one worker failure without reading or
  accepting the result. Known totals are preserved, cost history is marked
  incomplete, and the issue status identifies the error and run. The existing
  consecutive-failure budget bounds replacement attempts before blocking.
- **Deferred costs:** interrupted jobs and incomplete receipts retain a compact
  original job identity outside active-job authority. Discovery and cost reads
  continue in every phase, with cancellation retried for abandoned running
  jobs. A fixed window of `jobTimeoutMinutes` starts at first deferral and is
  never extended by retries or replanning. Complete observations are settled
  once. A permanent retrieval error or still-missing data after the deadline
  records only known values, marks incomplete history, and stops collection.
  These accounting failures do not consume the current worker's failure budget.
- **Legacy repair findings:** accepted unstructured `changes_requested` after decomposition return
  to coding, with two automatic repair rounds. The same outcome from research
  or decomposition counts as a failed stage instead.
- **Structured recovery:** verified categories route separately. Automatic retries,
  repairs, continuations and splits are bounded by fingerprint, stage, task/step,
  global jobs and repairs. Identical deterministic repairs stop without another
  inference, and a deterministic check stage reruns an identical input only
  once. An identical input has the same source, trusted revision, plan,
  execution breakdown, and probed commit, so the next dependency alternative is
  a new input. Task-local blockers permit unrelated ready tasks; repository trust
  failures do not. Retry and continuation resume the original registered stage;
  only coding repairs and approved coding steps route to coding. Invalid recovery
  payloads consume bounded worker failures.
- **Delegated decisions:** Research may propose narrow grants in the structured
  plan policy, but only explicit human approval makes them usable. A later worker
  may select one exact unused option and provide rationale plus observable
  evidence. The controller binds the durable record to the current plan and
  registered job, includes current-plan decisions in successor context and
  execution hashes, and clears old gate evidence before resuming the same stage.
  Requirement-scoped grants apply only when the registered task covers every
  listed requirement. A missing grant or hard-requirement conflict follows the
  amendment path for delivery. Spec changes and builds block for revision.
  Decisions never approve a plan or change permissions.
- **Spec and build recovery:** see the [recovery matrix](operations.md#recovery-matrix).
  Spec defects and conflicts stop all tasks. A build suggests text for a
  separate spec change issue in its recovery comment. The controller creates
  no issue and does not edit the spec. A failed spec baseline check retains
  the preflight record. A human repairs the default branch. A writer can
  repeat the check on the repaired base before approval. This does not
  grant authority to resume candidate work or override another blocker.
- **Build budgets:** a build uses the task, job, file and byte limits of
  `policy.spec.build`. A decomposition over the task limit, a total job count
  at the limit and a result over a file or byte limit block the build with a
  `Build stopped` status. A worker that breaches a file or byte limit returns
  a stop-only result from `collect`: `blocked`, the limit and the value, no
  changes. The controller accepts it from a passing or a failed run when it
  is bound to the current job, the freeze check passed and the value is above
  the current limit, and it counts no failure, keeps no checkpoint and
  dispatches no job. A stop that does not meet these checks follows the
  ordinary failure rules. The controller never truncates the scope, drops a
  requirement or changes how delivery is limited.
  `/sdlc retry` cannot continue the stop. A writer restricts the scope and uses
  `/sdlc revise`. The job count includes earlier plan versions, so a maintainer
  raises `maxJobs` first after a jobs stop.
- **Build removal tasks:** the controller checks decomposition against the
  frozen scope. The task IDs must equal the scope, and a task that names a
  retired ID names retired IDs only. The check is structural, so a title or a
  description cannot satisfy it, and a breakdown that fails it reaches no
  task issue and no code job. It counts as a failed decomposition.
- **Capability prerequisites:** a `capability_gap` remains a maintainer wait,
  not a baseline defect, even when paths are protected. Task-local gaps may let
  unrelated dependency-ready work continue. After supplying the prerequisite,
  the affected work must be amended or revised; while the maintainer
  prerequisite remains unresolved, amendment approval requires a writer. The
  controller does not retry automatically or dispatch maintenance for the gap.
  A secret-scan finding uses this route. In a dependency preflight, a finding
  only in the staged files of one dependency selects its next approved
  alternative, or else needs a new decision. Patch permission never covers it.
- **Delivery amendments:** automatically proposed for eligible approval conflicts, never
  automatically approved. A prior approved plan is required. Automatic proposals
  start only when the lifecycle is blocked, no amendment is pending, and the
  current default-branch head still matches the trusted revision. Human commands
  bind exact source, baseline, request,
  plan and workflow. Stale proposals can be replaced with higher versions.
  Research treats the approved plan and the recorded `/sdlc revise` feedback as
  newer than the issue text, and the approved plan as newer than that feedback.
  The proposal comment shows the requirement diff
  against the approved plan as escaped JSON strings, so whitespace and
  invisible characters show, the other changed policy fields, and a retention
  preview for exact copies; it is display only and the plan hash stays the
  approval binding.
  Three-way integration preserves disjoint work; actual overlapping application
  files need exact maintainer-approved blob-bound resolutions. Protected files
  and baseline tests are outside the resolution path. All final gates rerun.
  Decomposition after integration copies each completed task. The controller
  keeps a completed task only for an exact copy whose own requirements keep
  their text and whose dependencies stay complete. A task that names no
  requirement needs the whole requirement set unchanged. The issue status lists
  the kept tasks and why each other completed task runs again.
- **Delivery baseline maintenance:** a proposal-only role prepares exact diagnosed file
  replacements. The controller persists a writer's explicit patch-hash command
  before creating a separate draft PR. A lost response is retried idempotently.
  Neither feature source nor main is automatically changed by the proposal.
  After normal review and merge, an already approved feature may use a scoped
  amendment. Before approval, or when starting over is intended, use full revision.
  A failed dependency audit uses this route, because the policy protects
  lockfiles.
- **Spec baseline defect:** a failed spec baseline preflight of a `spec_change`
  lifecycle is a `spec_baseline_defect`. Its recovery is rejected, so the
  lifecycle blocks with `resumePhase` set to `preflighting`, and the status
  comment shows the failed rule and path. The controller proposes no
  maintenance and starts no automatic rerun, because a human must repair the
  spec set on the default branch. Then a writer uses `/sdlc retry` to run the
  check again on the repaired default branch before approval; the retry
  adopts that branch as the new base. After approval a changed base needs
  `/sdlc revise`. A full revision always starts again from the same check.
- **Manual controls:** before PR publication a requester or writer may pause, revise, or cancel
  a delivery or spec change. A build requires a writer for all three.
  A writer can revise or cancel a refused build, or retry a failed spec
  baseline check after human repair.
  Only a writer may resume or retry. Scoped amendments additionally support
  source-preserving decisions. Retry clears infrastructure failures, not global
  budgets, and rejects unresolved structured decisions or exhausted recoveries
  except for the specific feedback gate repair below and the spec baseline recheck.
  Pause rejects a blocked or paused lifecycle. A blocked lifecycle has no
  active work, and a pause of it would let resume restart the stored stage
  without the retry checks. The rejection lists the commands that the state
  accepts, from the same rule as the status `Controls:` line.
- **Late output:** interruption retains any unsettled cost identity and clears
  the active job in one state write before requesting worker cancellation.
  Late costs can be collected; late results cannot authorize their own acceptance.
- **Partial publication:** if a commit was written before interruption, recovery
  verifies its parent, proposal digest, and complete expected file tree. A
  matching commit message alone is insufficient. Feedback also requires the
  exact proposed commit SHA and job ID persisted before the branch write.
- **State races:** updates include the prior state-file SHA. Conflicting writes
  fail instead of silently overwriting another checkpoint. A future controller
  run reloads state; GitHub API calls and state writes are not one transaction.
- **Attempt diagnostics:** failed workflows and telemetry warnings produce a
  comment keyed by job and run before their cost is checkpointed. A failed
  Security result is validated for identity and read-only changes before its
  bounded summary is displayed as untrusted progress. Neither that summary nor
  its claimed outcome is used to accept failed work. Comment retries are
  idempotent, and a failed comment write leaves the cost unrecorded for retry.

The schedule reconciles every 10 minutes and can recover established lifecycles
after events are coalesced by Actions concurrency. Initial lifecycle creation
requires an authorized label event, an authenticated target label receipt, or
a fresh build command event in the spec-enabled control repository. A replaced
pending run can lose a build command before intake. The writer must post again
if there is no status or reply. Manual dispatch can reconcile one
issue or all known lifecycles. Turning `SDLC_ENABLED` off prevents new starts and transitions, but
already-running jobs must also be cancelled for an immediate emergency stop.

In `pr_open`, use `/sdlc address rN` for an eligible
[feedback round](#pr-feedback-rounds). For a spec change, this can repair
prose and `plan.md` only. The requester or a writer can instead issue
`/sdlc revise <feedback>` to replace an open spec PR, including during a
round. A round resumes from its stored status
after interruption. The first feedback repair uses a round, not `maxRepairs`.
Further gate repairs use the existing repair budget. If that budget runs out,
the PR stays a draft without a completion check on the new head. A writer can
use `/sdlc retry` to resume the eligible repair at `coding`, without resetting
the budgets. Feedback cannot start an amendment, revision, or baseline repair.
Human review still governs the PR. Pending cost collection and the issue's
cost status can progress even after merge.

## Component Relationships

These are modules within Actions jobs, not separately deployed services.
`Platform` is the controller's boundary for GitHub effects and local test fakes.

The standalone `src/spec.ts` module is not part of the delivery flow below.
It accepts file contents in memory. It does not fetch files or run tests.
Its test scanner uses the TypeScript tokenizer and accepts only static test
registrations. Unsupported syntax cannot make a file fully annotated.
The delivery flow also excludes `src/spec-proposal.ts`, `src/locks.ts` and `src/build.ts`.
Only spec changes and builds use the lock protocol through the controller and its GitHub adapter.
Only builds use `src/build.ts`: the controller for the freeze and the approval, and the worker
for the bounded spec inputs.

<!-- mermaid-checked: safe quoted labels, unique IDs, closed subgraphs -->
```mermaid
flowchart LR
    subgraph ComponentControl["Controller process"]
        ComponentMain["main.ts"]
        ComponentReconcile["reconcile.ts"]
        ComponentController["controller.ts"]
        ComponentGitHub["github.ts"]
    end
    subgraph ComponentIntake["Foreign target intake"]
        ComponentTargets["targets.ts"]
        ComponentReceipts["receipts.ts"]
        ComponentInstallation["installation.ts"]
    end
    subgraph ComponentRules["Domain and validation rules"]
        ComponentDomain["domain.ts"]
        ComponentCommands["commands.ts"]
        ComponentFeedback["feedback.ts"]
        ComponentLifecycle["lifecycle.ts"]
        ComponentProfiles["profiles.ts"]
        ComponentIntakeRules["intake.ts"]
        ComponentContracts["contracts.ts"]
        ComponentChanges["changes.ts"]
        ComponentBuild["build.ts"]
        ComponentRecovery["recovery.ts"]
        ComponentDependencies["dependencies.ts"]
    end
    subgraph ComponentExecution["Worker processes"]
        ComponentWorker["worker.ts"]
        ComponentSource["source.ts"]
        ComponentValidate["validate.ts"]
        ComponentSandbox["sandbox.ts"]
    end
    ComponentMain -->|"Load policy, registry, and credentials"| ComponentReconcile
    ComponentMain -->|"Resolve and validate runtime policy"| ComponentContracts
    ComponentMain -->|"Load the target registry"| ComponentTargets
    ComponentMain -->|"Mint per-target tokens"| ComponentInstallation
    ComponentReconcile -->|"Route control issue events and build comments, or reconcile targets"| ComponentController
    ComponentReconcile -->|"Construct a control or target-bound adapter and verify the target"| ComponentGitHub
    ComponentReconcile -->|"Authenticate new target receipts"| ComponentReceipts
    ComponentReconcile -->|"Report scheduled build debt"| ComponentGitHub
    ComponentReceipts -->|"Start intake through the normal tick"| ComponentController
    ComponentReceipts -->|"Cursor, live target issue and comment, and control revision"| ComponentGitHub
    ComponentGitHub -->|"Target state paths, run titles, and exposure rank"| ComponentTargets
    ComponentController -->|"Parse commands and approve exact plans"| ComponentDomain
    ComponentController -->|"Command authority and controls"| ComponentCommands
    ComponentCommands -->|"Role and stage restrictions"| ComponentProfiles
    ComponentCommands -->|"Feedback eligibility"| ComponentFeedback
    ComponentCommands -->|"Retry exceptions"| ComponentRecovery
    ComponentController -->|"Authorize rounds, collect findings, validate triage and render replies"| ComponentFeedback
    ComponentFeedback -->|"Validate finding data"| ComponentContracts
    ComponentFeedback -->|"Enforce path policy on fix verdicts"| ComponentChanges
    ComponentFeedback -->|"Check approval"| ComponentLifecycle
    ComponentFeedback -->|"Fingerprint findings"| ComponentDomain
    ComponentController -->|"Jobs, cost observations, revision adoption, and publication prerequisites"| ComponentLifecycle
    ComponentController -->|"Phase and stage selection"| ComponentProfiles
    ComponentController -->|"Map the labels of an intake to a kind and render a refusal"| ComponentIntakeRules
    ComponentReceipts -->|"Map a receipt label with the same rules"| ComponentIntakeRules
    ComponentGitHub -->|"Read issue labels and list labeled issues with the same rules"| ComponentIntakeRules
    ComponentContracts -->|"Accept a label event with the same rules"| ComponentIntakeRules
    ComponentLifecycle -->|"Job eligibility and publication gates"| ComponentProfiles
    ComponentContracts -->|"Stage names and usage roles"| ComponentProfiles
    ComponentRecovery -->|"Deterministic retries"| ComponentProfiles
    ComponentGitHub -->|"Dispatch, cost and required job conclusions"| ComponentProfiles
    ComponentWorker -->|"Roles and check selection"| ComponentProfiles
    ComponentController -->|"Platform operations"| ComponentGitHub
    ComponentController -->|"Validate results"| ComponentContracts
    ComponentController -->|"Restrict proposed changes"| ComponentChanges
    ComponentController -->|"Blockers, amendments and bounded recovery"| ComponentRecovery
    ComponentController -->|"Pinned alternatives and patch authority"| ComponentDependencies
    ComponentGitHub -->|"Validate artifacts and migrate stored state"| ComponentContracts
    ComponentGitHub -->|"Validate writes and compare trusted paths"| ComponentChanges
    ComponentGitHub -->|"Generate build manifests and compute debt"| ComponentBuild
    ComponentGitHub -->|"Recheck approved integration authority"| ComponentRecovery
    ComponentGitHub -->|"Enforce dependency pins before publication"| ComponentDependencies
    ComponentGitHub -->|"Render feedback summary for the new head"| ComponentFeedback
    ComponentWorker -->|"Select only accepted fixes"| ComponentFeedback
    ComponentWorker -->|"Read registered lifecycle"| ComponentGitHub
    ComponentWorker -->|"Check build snapshot and manifest binding"| ComponentBuild
    ComponentWorker -->|"Check approval integrity and read current baseline coverage"| ComponentLifecycle
    ComponentWorker -->|"Validate runtime policy, job inputs and reports"| ComponentContracts
    ComponentWorker -->|"Collect bounded text changes"| ComponentChanges
    ComponentWorker -->|"Shared permission, draft-path, and check-blocker path checks"| ComponentChanges
    ComponentWorker -->|"Isolated pinned artifact preflight"| ComponentDependencies
    ComponentWorker -->|"Fetch, bundle, verify, and restore target source"| ComponentSource
    ComponentSource -->|"Resolve the registered target"| ComponentTargets
    ComponentValidate -->|"Read trusted policy"| ComponentContracts
    ComponentValidate -->|"Name only repairable or safe diagnostic paths"| ComponentChanges
    ComponentValidate -->|"Run each test suite as the test user in a probed systemd unit and collect its raw coverage"| ComponentSandbox
```

### Component Inventory

| Component | Layer | Type | Responsibility |
| --- | --- | --- | --- |
| [Entry](../src/main.ts) | Control | CLI | Load policy, registry, and credentials |
| [Reconcile](../src/reconcile.ts) | Control | Router | Select issues and targets, isolate failures, reject stale runs |
| [Targets](../src/targets.ts) | Control | Registry | Validate foreign targets and target-qualified run identity |
| [Receipts](../src/receipts.ts) | Control | Intake | Authenticate target receipts and keep the scan cursor |
| [Installation](../src/installation.ts) | Control | Credentials | Mint per-target tokens with exact permissions |
| [Controller](../src/controller.ts) | Control | Orchestrator | Reconcile stages and pending costs |
| [Locks](../src/locks.ts) | Control | Recovery | Acquire feature and build locks, reconcile intent, and decide release |
| [Build](../src/build.ts) | Control | Rules | Validate the freeze, compute requirement scope, the automatic and removable baseline tests and the test grants before approval. Give a build worker its bounded spec inputs and the text of a budget stop |
| [Domain](../src/domain.ts) | Domain | Rules | Parse commands and hash plans |
| [Commands](../src/commands.ts) | Domain | Rules | Authorize commands and generate controls by registered kind, role, phase and state |
| [Feedback](../src/feedback.ts) | Domain | Rules | Authorize rounds, bound and deduplicate findings, validate verdicts and prepare replies |
| [Lifecycle](../src/lifecycle.ts) | Domain | Ledger | Jobs, tasks, evidence, cost observations |
| [Profiles](../src/profiles.ts) | Domain | Rules | Stage order, worker types and required gates by registered kind |
| [Intake](../src/intake.ts) | Domain | Rules | Map issue labels to a lifecycle kind or a refusal, and decide spec mode from the policy and the repository |
| [Contracts](../src/contracts.ts) | Validation | Schemas | Parse untrusted data |
| [Spec](../src/spec.ts) | Validation | Rules | Derive and check requirement hashes, retired IDs, and the build manifest schema |
| [Spec proposal](../src/spec-proposal.ts) | Domain | Rules | Validate previews, allocate final IDs, compare exact blocks and classify analyze findings |
| [Spec input](../src/spec-io.ts) | Execution | Adapter | Read candidate files and local Git records for the worker |
| [Changes](../src/changes.ts) | Validation | Policy | Restrict paths and sizes |
| [Recovery](../src/recovery.ts) | Domain | Rules | Bound remedies, proposals, amendments and task steps |
| [Dependencies](../src/dependencies.ts) | Validation | Provenance | Stage pinned public npm files and enforce exact patch authority |
| [GitHub](../src/github.ts) | Effects | Adapter | State and repository writes |
| [Worker](../src/worker.ts) | Execution | CLI | Prepare, fetch target source, and package results |
| [Source](../src/source.ts) | Execution | Transport | Bundle target commits without executing them and restore them offline |
| [Validator](../src/validate.ts) | Execution | CLI | Run tests, enforce gates and hint rules, measure baselines, and report proven findings and candidate failures |
| [Sandbox](../src/sandbox.ts) | Execution | Isolation | Run tests as an unprivileged user in a read-only systemd unit, probe it, and collect untrusted test output |

## State and Evidence

### Domain Records

| Record | Meaning and relationship |
| --- | --- |
| Epic | Original request and human discussion; owns one lifecycle |
| Plan | Versioned proposed scope; implementation needs its approval |
| Approval | Human actor and comment bound to an exact plan hash |
| Delegated decision | Exact approved grant option, rationale, evidence, and registered job identity; active only under its plan hash |
| Task | Bounded work item in the approved plan's dependency graph |
| Job | One registered attempt to execute a stage against a commit |
| Recovery | Verified blocker, stage/task/step fingerprint, bounded attempts, optional unaccepted draft or maintainer proposal |
| Amendment | Retained source and tasks, nominated baseline, exact proposed permissions, required human decision |
| Retention | Completed tasks that the decomposition after an integrated amendment kept, and the reasons for each other one; display only |
| Revision history | Feedback, requested plan version, actor, and comment of each accepted full revision; research context, not authority |
| Dependency patch | Original and patched hashes bound to the current approved plan and accepted publication |
| Pending cost | Original job identity, fixed expiry, and optional observed measurements; not execution authority |
| Usage history | Settled job/persona attribution, observed model/token metadata, and any recorded accepted-result commit; not gate evidence |
| Baseline coverage | Line and branch percentages of a measured baseline, bound to its base and trusted revision; agent context, not gate evidence |
| Evidence | Accepted stage summary and run reference for one commit, with optional scan advisories |
| Feature PR | Original controller-owned PR, reused for gated repairs and human review |
| PR feedback | Latest round, authorization, source head, findings, verdicts, job IDs, push, reply and skipped-thread receipts, and prior fingerprints |

State is stored as `issues/<number>.json` on the protected `sdlc-state` branch.
A lifecycle for a registered foreign target is stored as
`targets/<repository-id>/issues/<number>.json` and records its target binding; the
adapter rejects a record loaded from, saved to, or dispatched under another target's
path. That branch is initialized with an isolated root commit, separate from feature
history. Delivery uses `agentic/epic-<number>-v<version>`. A `spec_change`
lifecycle uses `agentic/spec-<number>-v<version>` from intake. A build uses
`agentic/build-<number>-v<version>`, starting at v1 at intake. The controller checks the
kind and issue number even during a revision. A revision can select the next
version before the new plan exists. An amendment keeps the current branch
until approval. The controller creates a branch only when it publishes an
accepted text change or an approved amendment integration.

### Spec and build locks

The controller creates `locks/feature/<feature>.json` for an existing feature
at approval and `locks/build.json` at build intake. A new feature uses its
creating issue number and needs no lock. A target has its own `targets/<id>/`
prefix in the control repository. The owner consists of kind, issue number,
and intake (`label` by default). A new plan version does not change the owner.

The state write records `locks.desired` before the first create. Each success
adds a path to `locks.acquired` with the previous state SHA. During approval,
`locks.retained` records the overlap with the previous set, even when empty.
Under these locks the controller reads the current source commit and checks
its constitution and the published requirement hashes. The final approval
write removes the temporary field and records the command, approval, source
commit and ID allocation together.
After an interruption during spec approval the controller checks both path lists, removes new locks
it owns, and checks the unprocessed command again. A revision keeps the locks
until the next approval recalculates the set. A rejected approval keeps only
the overlap. If the first build lock read finds another owner, there is no
new record to remove. A provisional build that loses a race gets a refusal
comment. For label intake the controller deletes the provisional record with
its recorded SHA. For comment intake it keeps the record and cancels it.

A new build request has a writer, an optional release name, and no grants.
Only label intake reads the feature list. Until the freeze succeeds, the request has no scope, job, plan,
evidence or publication. The controller resumes interrupted lock acquisition
and freeze from the recorded request. A refusal requires a writer decision.
A comment-started record does not need a label, including
during publication recovery. Closing the issue cancels either intake route.

The controller reads Git trees and blobs at immutable commits. It never
executes candidate code. It calls `checkSpecSnapshot` on the entire published
tree and checks manifest ancestry in the source repository. It compares
per-ID hashes and feature plan and body hashes, then scans baseline tests.
It stores references and paths, not spec text. The [build plan](spec-driven.md#build)
shows text from `specSha`. The plan hash binds the snapshot, source and
control constitution hashes, manifest hash, scope and proposed permissions.
`assertFrozen` checks the proposed base before approval and checks the
current base before the controller reads any result, accepted or failed, and
before publication. A mismatch blocks the build without moving the base.
Only a writer can request a new freeze.

The serialized controller counts the feature directory against
`policy.spec.maxFeatures`. It takes paths in sorted order without waiting.
The Contents API create omits `sha`. After HTTP 409 or 422, only a readable
file with a different owner means busy. The same owner can repeat the request.
An unconfirmed conflict or a read failure stops the tick. Deletion requires
a matching owner and the current file SHA. A missing file needs no deletion.
Lock ownership never depends on the issue directory. When a scheduled scan
gets 1,000 entries, it uses the Git Trees API to read the full directory and
rejects a truncated tree.

Before the first PR write the controller saves `publishIntent` with the branch
and gated head SHA. Without a PR number, it checks all PR states for that
branch. Recovery requires a unique match on repository, bot, kind, issue,
plan marker, base, branch, and head. A mismatch stops recovery. An empty
result permits a new attempt. An open PR can still need its review and check.
Cancellation does not release a lock while the PR is open or uncertain.
Each tick releases locks after closure or merge, or for a terminal lifecycle
with no PR. A scheduled scan includes all stored owners, not only labeled
issues. It finishes cleanup before it marks the record quiescent.

For a spec revision, `spec.superseding` records the old PR number with the
accepted command before closure. Recovery verifies the same owned PR and
head, confirms closure and posts one notice keyed by the old plan hash.
It retains the locks, drops the allocation and approval, and starts baseline
preflight for the next branch version. If the PR merged first, the controller
checks the merge instead. It requires the expected repository, bot, marker,
branch, base, PR number, current gate evidence and exact head. It verifies
the reported merge commit in the source repository before it stores
`spec.mergeSha` and reports **Spec merged. Not yet built.** An unverified
merge ends the lifecycle without credit.

For a build, the controller writes the manifest in the same commit as the
accepted edit. The first accepted coding result of a nonempty build can
write only the manifest when the existing code already meets the scope. A
feedback repair on the original draft build PR regenerates it too. The
manifest hash is bound to the candidate head in state. The manifest records
the static test paths and per-ID and per-feature hashes. It carries forward
unselected hashes and removes retired IDs in scope. It contains no gate
evidence. The build PR and `SDLC / Complete` show the current-head trace
summary and links to the full gate evidence.

Before build publication, the controller verifies the lock, rechecks the
freeze and whole-file test authority on the default branch, and verifies
the complete candidate diff budget. To credit a merge, it also compares
the merged manifest bytes with the gated manifest bytes. It saves the
verified merge and optional tag intent before it closes task issues or
creates the tag. Scheduled reconciliation finishes those effects and
reports per-ID and per-feature debt on the configured standing issue.

### Schema Migration

New records and all writes use `schemaVersion: 2`. The shared loader validates
either version 2 or the known version-1 formats, which may have no `spend` object
or an existing cost ledger. `migrateLifecycle` converts version 1 in memory and
does not change phase, plan text or hash, approval, tasks, evidence, job identity,
commit bindings, or existing cost counters. Malformed data and unknown versions
are rejected; current-version writes never apply implicit defaults.

`pendingCosts` is an optional version-2 extension, bounded to 100 entries by
the maximum supported lifecycle job budget. Records without it remain valid
without resets or a migration write. Entries reject unexpected authority fields
and duplicate job IDs, and the field is removed when the queue empties. Older
strict version-2 readers do not support this extension; rollback must preserve it.

Optional `models` arrays extend cost receipts, pending observations, and `spend`.
They hold bounded concrete model IDs, with up to 20 IDs captured per run and
2,000 accumulated across the maximum 100 jobs. Legacy records load without them
and are not backfilled. Older strict readers reject these fields too, so the
controller and compiled workflow must be deployed together after draining old
runs, and rollback must retain model-field support. Model availability is not a
new migration or acceptance condition.

Optional `usageHistory` retains up to 100 unique registered jobs and rejects
duplicate known run IDs or mismatched stage/persona pairs. Retained identities
can also include the task and dispatch-attempt counter. Optional receipt fields
`requestedModel` and `tokenUsage` preserve selector and token observations.
Pending and settled records may include controller-accepted result metadata.
Existing records without these fields load unchanged; no history is inferred
from aggregate totals. Deployment and rollback must retain the upgraded readers.

Recovery extends version 2 with optional blocker/draft history, backoff,
amendments, bounded delegated decisions and a monotonic `planVersion`, preflight state, dependency selections and patches,
maintenance publication intent, task steps, and execution hashes. No permission
is backfilled from legacy plan prose. New phases and stages require the upgraded
controller, profiles and workflows together. Recovery history and draft payloads
are bounded, and state writes over 1 MB are rejected before publication.

Optional `baselineCoverage` keeps the line and branch percentages from the last
baseline preflight that measured them, with the measured `baseSha` and the
trusted `controlSha`. Version-1 records cannot carry it. Records without it load
unchanged, and agents then get no baseline numbers. Older strict readers reject
it, so the controller, the worker, and the checks workflow deploy together.

Optional `retention` records the completed tasks that the last decomposition
after an integrated amendment kept, and why it kept no other one. The status
shows it only for the plan version that it was made for, and `/sdlc revise`
removes it. It grants nothing: task completion stays in `tasks`. Version-1
records cannot carry it, and older strict readers reject it.

Optional `revisions` keeps the newest accepted `/sdlc revise` feedback, at most
20 entries and 24,000 feedback characters, each with its requested plan version,
actor, comment ID, and time. Research reads it so that an amendment keeps
revision decisions; it grants nothing, and approval still binds the plan hash.
A later revision appends to it. Version-1 records cannot carry it, records
without it load unchanged, and older strict readers reject it.

Optional `prFeedback` records the round number, automatic or issue-comment
authorization, start time, and status (`waiting`, `triaging`, `repairing`,
`replying`, or `done`). The optional `pendingReady` and `pendingReopen`
fields preserve interrupted transitions. It retains the latest round's data and at most 300
fingerprints across rounds. Version 1 rejects `prFeedback`. Existing records
without it load unchanged. Migration does not grant a round or reconstruct
scan advisories. Older strict readers do not understand the new field,
`triaging` phase, `pr_feedback` purpose, finding hash, or scan advisory data.
Deploy and roll back with compatible controller and worker readers.

Recovery blockers can use the diagnostic tools `audit` and `secrets`, for a
failed dependency audit and a secret finding. Older strict readers reject a
stored recovery with either value, so rollback must retain them.

The storage adapter returns a transient `needsMigration` flag alongside the
original file SHA. Only the controller saves the upgrade, before any command,
PR processing, or terminal-state early return. This includes `pr_open`, `merged`,
and `cancelled` records. Workers use the same read-only loader and cannot persist
an upgrade. Migration is idempotent: an uncommitted write can be retried, a lost
acknowledgement is resolved by reloading, and stale writers fail the existing
SHA concurrency check. The flag is not stored in the lifecycle JSON.

Optional `quiescent: true` is stored. The controller sets it once a `merged`
lifecycle, or a `cancelled` lifecycle without a feature PR, has no pending costs
and its final status write succeeds. Later reconciliations stop after the state
read and any migration write, so a finished record costs one read and no issue,
comment, or PR request. A `cancelled` lifecycle with a PR stays active except
after confirmed closure or merge of a spec or build PR and lock cleanup.
A build also stays active while its task closures or tag intent are pending.
The stored record still blocks a second lifecycle for the same issue.

The migration does not authorize new work or relax trusted-revision checks.
Deploy only after older controller and worker runs are idle, following
[State Upgrades](operations.md#state-upgrades).

### Revision Bindings

| Binding | Purpose |
| --- | --- |
| `baseSha` | Baseline source and tests for this plan's implementation |
| `spec.integratedSha` | Latest target integrated into the spec head; workers use it for the candidate diff, not the approval binding |
| `spec.pendingIntegration` | Exact target and commit saved before updating the working branch; replay checks parents, message and full tree |
| `controlSha` | Trusted workflow and automation revision |
| `headSha` | Latest controller-accepted feature commit |
| `plan.hash` | Immutable plan content and version fingerprint |
| `plan.policy` | Hashed requirements, dependency pins, bounded repair flexibility and optional exact conflict resolutions |
| `plan.specProposal` | Optional requirement text, scenarios, and controller hashes. The plan hash covers this proposal separately from the 16,000-character permission budget. |
| `plan.changeType`, `plan.fix` | Type and any fix details that the human confirms with the plan hash |
| `approval.specBinding` | Spec change kind, source commit, plan hash, features, type, fix details and allocation digest. The job execution hash also covers these inputs. |
| `spec.specHash` | Hash of all candidate feature records. A new spec head invalidates this hash and prior evidence. |
| `job.specSha`, `job.specHash`, `evidence[].specHash` | Required snapshot references for spec candidate gates and frozen builds. Spec candidate jobs use the current head as `specSha`. |
| `build.conflicts`, `build.automatic`, `build.removable`, `build.grants` | Frozen whole-file baseline test lists: mixed files that need a grant, files a build edits without one, the part of them it may delete, and the approved grants. The plan hash covers the first three. A grant never adds a deletion right. |
| `buildOutput` | Binds the candidate head to the controller-generated manifest hash, independently of the frozen baseline manifest. |
| `buildRelease` | Stores the verified merge SHA and tracks task closure and optional annotated tag creation. |
| `job.inputSha` | Source commit supplied to a particular worker |
| `job.executionHash` and `job.stepId` | Bind the execution breakdown and optional split step; during feedback also bind the round, original head, finding hash, and verdicts |
| `job.findingsHash` | Bind the read-only triage result to the exact collected findings |
| `prFeedback.headSha` and `prFeedback.repairedSha` | Keep the original review commit separate from the new gated commit |
| `prFeedback.pendingPush` | Exact job and commit allowed to recover an interrupted draft branch update |
| `prFeedback.pendingReady` | Original PR node ID and gated repair commit for an unconfirmed ready change |
| `prFeedback.pendingReopen` | Thread and root comment IDs for a resolution that reported a different head |
| `job.probeSha` | Separate immutable baseline used by a registered preflight scan |
| `baselineCoverage` | Agent-context coverage of the probed baseline, bound to that `baseSha` and to the trusted `controlSha`; never gate evidence |
| `job.runId` | Accepted GitHub run for the registered job |
| `spend` | Cumulative recorded runner time and AI credits |
| `spend.models` | Optional distinct concrete model IDs observed in settled primary-agent receipts; informational, not a complete model history |
| `spend.historyComplete` | `false` when historical or finalized cost telemetry is unavailable |
| `pendingCosts` | Unsettled original job identities, fixed collection deadlines, and optional observed values excluded from totals |
| `usageHistory` | Durable per-job stage/persona, model and token observations, original bindings, and any accepted outcome/output commit |

At initialization, approval, and replanning, baseline and controller SHAs are
captured from the default branch. `baseSha` then remains fixed while the
candidate head advances. An approved amendment updates `baseSha` only after its
integration succeeds. Dispatch inputs carry the issue, job, stage, candidate SHA,
and controller SHA.

`controlSha` tracks the default branch rather than pinning one commit for the
whole lifecycle, because `workflow_dispatch` always runs at the head: a pin left
behind by unrelated commits would fail every worker's revision gate and stall the
lifecycle silently. Between registered jobs the controller compares its pinned
revision with the current head and adopts the head when no protected path
differs. Approval adopts the head on the same condition. Each adoption also
moves the trusted revision of `baselineCoverage`, because the harness that
measured it did not change. A protected-path difference means the trusted
harness itself moved, so
the lifecycle stops for a full revision or a maintainer-requested scoped amendment
before PR publication. During feedback, it stops without changing the published plan.
Anything the comparison cannot judge cleanly, such as a revert, a force push, or
a diff at the API's file cap, is treated as a protected-path change.

Intake-only control files are one exception: the target registry
(`.github/sdlc/targets.json`), the receipt workflow
(`.github/workflows/sdlc-intake-receipt.yml`), and the caller templates under
`.github/sdlc/templates/` govern how new requests are received, not how a running
lifecycle executes. A change limited to them does not stop running lifecycles,
except that a registry change which alters a foreign target's own ID, repository,
or enabled flag stops that target's lifecycles.

The control repository protects `.specify` by case-insensitive prefix, even
for hidden files. With spec policy enabled, `specs/` changes and the exact
`.sdlc/build-manifest.json` entry in `policy.spec.derivedPaths` do not change
the trusted workflow. All other `.sdlc/` changes still stop active lifecycles.
Both names of a renamed file count. This exception does not permit agent edits.
For a registered target, `assertSourceConstitution` compares the target's frozen
and current base trees separately. A changed constitution requires a new plan.

For a foreign target, `baseSha`, `headSha`, the base branch, and an amendment's
`targetSha` describe the target repository, while `controlSha` is always a
control-repository revision. Trusted-path comparisons use only control revisions,
and target default-branch movement is handled as baseline drift by approval,
amendment, and maintenance checks. A target job's source manifest binds the
target repository ID and name, issue, job, `controlSha`, the `source`, `base`,
and `scan` commits, the bundle digest, and the baseline test paths. Spec and
build jobs also carry `specPaths`, `constitutionPaths` and `constitutionHash`.
The three fields occur together. Delivery keeps the original manifest. Each consumer
rejects a manifest that differs from its own registered job, so a bundle cannot
be replayed into another job or target.

Trusted-revision detection uses `isProtectedPath`: the protected patterns in
[policy.json](../.github/sdlc/policy.json) plus the hardcoded automation and
agent-instruction exclusions in [changes.ts](../src/changes.ts). This is not the
complete set of agent edit restrictions. Delivery workers cannot change tests
present at `baseSha`, even when their paths are not protected. A build can
exempt only exact baseline test files in `mutableBaselineTests`: the frozen
automatic files and the approved grants. It can delete only the frozen
removable files. A
default-branch change confined to such a test is not itself protected-path drift;
adopting its workflow revision does not update `baseSha` or incorporate that edit
into the feature. A full revision or approved amendment is needed to change the
feature's baseline. The persisted job links these inputs to the plan and task.

### Publication Preconditions

Before publishing either the original PR or a feedback repair, the controller requires:

1. An intact plan whose hash matches the recorded human approval.
2. Phase `publishing`, no active job, and at least one task.
3. Every task marked implemented and a head commit different from the baseline.
4. Accepted evidence on the exact head for all profile gates. Delivery and
   build require `scan`, `security`, `test`, `validate`, `document` and `review`.
   Spec changes require `scan` (secrets only), `validate` (`spec-check`) and
   `review` (analyze), with the same `specHash` and a fresh candidate check.
5. No unresolved recovery, amendment, preflight or dependency-only repair.
6. The working branch still pointing to that reviewed commit.
7. For feedback, the original open draft PR, a bound triage and repair job,
   at least one `fix`, a new head, and no pending push.

Before spec publication, movement in an affected feature or the same issue
record requires revision. A constitution change also requires a new plan.
For unrelated spec movement the controller merges the base, candidate and
target snapshots. It clears the old evidence and `specHash`, then repeats
scan, validation and review. The approved delta still uses `baseSha`.
The spec PR contains the approved plan, ordered delta, cost and evidence
within the 60,000-byte limit.

Publication creates or reuses the feature PR, posts the reviewer's report as an
advisory `COMMENT`, and publishes `SDLC / Complete` on the reviewed SHA. The App
does not approve or merge the PR. Configured branch rules, normal CI, and human
review govern merging. Selecting the App as the required check's expected
source is an installation step, not something these workflows configure.
Feedback publication reuses the PR and its creation-time body. The advisory
review marker and completion check identify the new commit, not the branch.

### Cost Accounting

Complete worker costs are charged exactly once to `spend`. The active job's
`costedRun` marker and the tally are saved together; deferred settlement removes
its pending entry in the same SHA-checked write as the tally update. Reloading
after a failed write or lost acknowledgement cannot double count. This includes
rejected and failed results, cancelled workers, and superseded plans. Unlike
evidence, costs survive a change of head commit or plan.

The same settlement write appends a `usageHistory` entry with a copied original
job identity and its assigned persona, derived by the controller rather than
the receipt. Repeated settlement of the same identity is a no-op; conflicting
identities or duplicated known run IDs are rejected. Missing observations are
omitted, never synthesized from current settings. Jobs that were never
discovered retain identity without a fabricated run ID or charge. The history
survives pending cleanup, replanning, source changes, and artifact expiry.

Normal result acceptance separately annotates its pending or settled usage with
`acceptedResult` (outcome and resulting commit). Rejected or stale results and
failed agent workflows are not annotated. Accounting never reads an abandoned
result to fill this field, and historical accepted results never replace
current-commit gate evidence. No routing or diversity policy consumes the ledger.

Before clearing a dispatched, uncosted job, interruption and replanning retain
its ID, stage, original source and trusted revision, plan hash, creation time,
and any discovered run ID in `pendingCosts`. Incomplete receipts also retain
their observed values there even when the stage advances. Pending observations
are not yet included in totals. Repeated observations preserve known values,
use the largest observed runner duration rather than summing repeated reads,
and retain an observed credit-limit snapshot and concrete model IDs when later
reads omit them. Model IDs are deduplicated and sorted, not counted as new runs.
The first observed requested selector is retained. Token observations use a
single best snapshot, preferring available over partial and then more requests;
retries never add snapshots together or erase a better one with missing data.

Every reconciliation processes abandoned accounting before terminal-state
returns, matching the original workflow, actor, revision, job, and first run
attempt. It never reads a historical result or mutates approval or evidence.
Abandoned running workers receive renewed cancellation requests. Transient
lookup, cancellation, and receipt failures do not block unrelated stage progress.
The fixed collection window is `jobTimeoutMinutes` from first deferral (90
minutes by default), not a deadline refreshed by each poll. If data is still
missing after that window or retrieval fails permanently, an idempotent
accounting diagnostic identifies the job; only observed values are settled and
history is marked incomplete. Nothing is invented for an undiscovered run.

The current active job keeps the existing bounded error path: thrown permanent
or expired retrieval errors consume one worker failure without accepting the
result. Any previously observed pending values are settled once, its entry is
removed, and history is marked incomplete. Deferred-only failures do not fail a
newer job. Missing telemetry itself remains observational, not a new gate.

At PR creation, the publisher includes the controller's configured `SDLC_MODEL`
and resolved `SDLC_AIC_CREDIT_LIMIT` in the Cost section, with defaults of `auto`
and `250`. These are a publication-time configuration snapshot, not per-run
history or a resolved inference-model identity. The cap applies separately to
each inference job, not each turn. Existing PR descriptions are left unchanged
on publication retries, even if repository variables or settled costs have
since changed. Totals are also labeled as a creation-time snapshot, with pending
jobs explicitly excluded and a link to the issue's updating lifecycle status.
Pending accounting does not delay an otherwise eligible publication.

The Cost section also lists **Observed agent models**, independently of the
configuration snapshot. The post-step reads concrete `model` IDs from the
primary agent's structured `token-usage.jsonl`, rather than from agent prose or
the configured selector. Missing/unreadable logs, malformed records, oversized
files, `auto`, and `unknown` cannot invent a concrete model. Logs are opened as
regular non-symlink files, limited to 5 MB, and model IDs are restricted to bounded
display-safe text. No usable IDs means `unavailable`. These runtime observations
are diagnostic metadata, not attestation, acceptance evidence, or billing truth.
They do not alter credit calculations, retry deadlines, or gates. Model history
is not backfilled, and absence does not change `spend.historyComplete`.

The post-step also captures the workflow's configured selector in
`requestedModel` and per-model request/input/output/cache-read/cache-write
counts in `tokenUsage`, without changing AI-credit calculations. Repeated
nonempty request IDs are counted once. Malformed records, missing/invalid
counts, or the 20-model cap make telemetry partial; a missing count is `null`,
not measured zero. No concrete models means unavailable telemetry. Counters
preserve the runtime's cache semantics, which can overlap with input counts;
they are not normalized across labs or translated into per-model billing.
The 10 KB receipt limit remains unchanged. Token availability is not a new
stage gate or a reason to extend collection deadlines.

Model lists cover available settled primary-agent receipts, not all inference:
legacy/missing telemetry and the separate threat detector are not covered.
Several models may appear, including with automatic selection. The PR model
list is also fixed at creation; issue status reflects later settlements. Displays
show at most 20 IDs plus a remaining count, without dropping the accumulated
set from state. This is
not a per-model cost breakdown or a guarantee of model diversity across reviews.

New lifecycles and migrated version-1 cost ledgers have
`spend.historyComplete: true`. A version-1 record without `spend` starts with
zero recorded-run counters and `historyComplete: false`: earlier costs are
unknown, not zero. Issue status and newly created PR descriptions qualify those
totals as partial history. The flag remains false through subsequent charging,
repairs, and replanning; no historical backfill or existing PR rewrite occurs.
Existing `job.costedRun` receipts are preserved to prevent charging a completed
run again after migration. Job identities discarded by older controllers and
unknown receipts already marked costed cannot be safely reconstructed from the
aggregate tally. This update does not certify or backfill that earlier history.

Runner time is the sum of each job's start-to-finish duration. GitHub reports
zero billable time for public repositories, so billable minutes cannot be used.

Credits and the pre-emption flag come from a `sdlc-cost` artifact written by a
workflow post-step, not by the agent, so an agent cannot understate its own cost.
The post-step reads the compiler's `parse-mcp-gateway` outputs, where
`ai_credits_rate_limit_error` records that the firewall proxy refused a further
inference. That distinguishes a run that finished near the cap from one the
limiter actually interrupted, whose result may be incomplete. Because the cap is
applied between inferences rather than mid-request, a pre-empted run can finish
slightly above it. A true pre-emption flag confirms the compiler detected the
limit, but a false flag does not rule out a budget refusal reported instead as an
authentication error. Inspect the archived proxy usage and error records when a
worker returns HTTP 403 after successful inference near the cap; neither that
status code nor the credit total alone establishes the cause.

The runtime policy resolves `maxJobCredits` from `SDLC_AIC_CREDIT_LIMIT`, with
the checked-in policy providing the default of `250`. New cost artifacts also
include the `creditLimit` captured by the workflow's budget job. A run is
classified as near-limit at 80% of its recorded cap, unless it was pre-empted.
If an older artifact lacks this field, the controller falls back to its current
resolved limit. Changing the repository variable does not retroactively change
stored counters, and status separates near-limit counts from the current cap.
The artifact format remains backward-compatible; no lifecycle migration is
required. The custom cost artifact still measures primary-agent inference only.

Cost receipts represent unavailable usage and stop signals with `null` rather
than numeric zero or boolean false. Missing, expired, duplicate, or oversized
agent receipts produce unknown telemetry; malformed receipt content is still
rejected. Deterministic scan, validation and integration jobs have known zero inference
usage. Unknown credits or stop signals remain pending until recovery or expiry.
Unrecoverable telemetry sets `historyComplete` false; later successful settlement
never clears an existing incomplete-history flag. Only measured credits with
`preempted: false` contribute to the near-limit
counter, and only `true` contributes to the pre-emption counter.

For a failed workflow or unknown/pre-empted telemetry, the controller publishes
per-attempt diagnostics with the registered stage, job, commits, plan, run link,
cap, measured duration, and available usage/stop signals. Failed Security
checkpoints are displayed only after normal result-identity and change-policy
validation and are never accepted as evidence. Telemetry remains observational:
a successful run with a valid `pass` is not rejected solely for pre-emption.
A controlled, authorized live signal test is required before introducing such
a gate; being near the cap alone must not invalidate a completed review.

### Retention and Limits

| Control | Current value |
| --- | --- |
| Tasks per plan | 6 for delivery and spec changes; builds use `policy.spec.build.maxTasks` (default 12, maximum 12) |
| Automatic gate repairs | 2 |
| Optional PR feedback | 1 to 10 rounds by policy; at most one automatic round at PR creation |
| Findings per round | 30 entries including separate thread references, within 24,000 serialized characters |
| Feedback source wait | 60 minutes by default, configurable from 1 to 1,440 minutes |
| Dispatch attempts per job | 2 |
| Consecutive infrastructure failures before blocking | 2 |
| Total registered jobs per lifecycle | 40 for delivery and spec changes; builds use `policy.spec.build.maxJobs` (default 80, maximum 100) |
| Approved execution steps per split task | 2 to 12; original acceptance criteria retained |
| Automatic attempts per recovery fingerprint | 2; coding repairs also consume the shared repair budget; a check stage reruns an identical input once |
| Recovery records and amendment decisions | Up to 40 of each |
| Revision history | Newest 20 accepted revisions within 24,000 feedback characters |
| Requirement diff in an amendment comment | 8,000 characters; a note counts the changes not shown |
| Retained draft or maintenance proposal changes | Up to 300,000 serialized bytes each |
| Recovery transition and persisted state size | 900,000-byte transition check; 1,000,000-byte write limit |
| Deferred cost collection window | 90 minutes from first deferral |
| Retained usage history | Up to 100 registered jobs; up to 20 models per receipt |
| Changed files per proposal | 30 for delivery and spec changes; builds use `policy.spec.build.maxFiles` (default 60, maximum 60) |
| Total proposed text bytes | 512,000 for delivery and spec changes; builds use `policy.spec.build.maxChangeBytes` (default 1,000,000, maximum 1,000,000) |
| AI credits per inference job | `SDLC_AIC_CREDIT_LIMIT`, default 250 |
| Agent execution timeout | 30 minutes |
| Agent job timeout | 45 minutes |
| Controller timeout | 15 minutes |
| Agent and threat-detection caps | Configured limit applied separately to each job |
| Worker evidence artifact retention | 14 days requested |
| Registered foreign targets | 100 |
| Target receipt lookback | 24 hours; older receipts are never accepted |
| Target receipts inspected per reconciliation | 50; the rest are deferred |
| Receipt cursor per target | 1,000 label run decisions, 1,000 comment run decisions, and 1,000 refused-author watermarks, each a separate limit |
| Comment receipts inspected per reconciliation | 50, separate from the label budget |
| Receipt artifact retention and size | 3 days requested; 1,000,000 bytes |
| Target source bundle | 256 MiB, with full history of the registered commits |
| Source job timeout and source artifact retention | 10 minutes; 1 day requested |

Limits come from [policy](../.github/sdlc/policy.json), the workflow sources,
[receipts.ts](../src/receipts.ts), [targets.ts](../src/targets.ts), [source.ts](../src/source.ts),
and the validated `SDLC_AIC_CREDIT_LIMIT` repository-variable override.
State history and issue/PR summaries retain evidence links, not perpetual copies
of expired artifacts. The usage ledger retains captured accounting fields, not
raw prompts, responses, or token logs. Actions minutes and aggregate inference usage need
separate billing controls.

## Cross-Repository Intake

A registered target repository holds no controller credentials. Its intake
file is `.github/workflows/sdlc-intake.yml`, rendered from
[the caller template](../.github/sdlc/templates/sdlc-intake.yml). On an
`issues: labeled` event for either configured label, or on a matching new
build comment with a version 2 caller and pin, that caller runs the
[receipt workflow](../.github/workflows/sdlc-intake-receipt.yml) from this
repository, pinned to a full commit SHA. The receipt job has no permissions and
no secrets. It copies an allowlisted event snapshot into a short-lived
`sdlc-intake` artifact. A comment receipt adds the comment ID, author,
creation time, and body digest, not the comment text. Label receipts remain valid at version 1.
The controller reads the comment through a target-scoped token.

The controller does not trust the artifact because it exists. A target writer can
edit the caller, re-run a run, or upload artifacts from another workflow, so a
receipt is accepted only when every check below holds:

- The run belongs to the target's `sdlc-intake.yml`, is an `issues` or
  `issue_comment` event in the
  registered repository ID, is first attempt, completed successfully, and was
  created after the target's `activatedAt` and within the last 24 hours.
- The run's actor equals its triggering actor, and its only referenced workflow is
  the receipt workflow at the registered `receiptRef` from this control repository.
- The caller file at the run's commit is byte-identical, after line-ending
  normalization, to the template rendered with this repository, `receiptRef`, and
  the configured filters. The exact single-label and two-label renderings
  are valid for their label routes only.
- `receiptRef` is an ancestor of, or equal to, the control default branch. A
  commit reachable only through a fork network cannot be registered as the pin.
- Exactly one unexpired `sdlc-intake` artifact exists, within the size limit, and
  its strict snapshot names the target repository and a `User` sender equal
  to the run actor. A label receipt must match a `labeled` event and name an
  intake label. A comment receipt must match a `created` comment event.

An accepted receipt is only an intake request. It passes through the same
`tick` as a local label: the controller rereads the target issue, and starts a
lifecycle only when the issue is open, still carries the event label, has the
same author, and the sender currently has write access to the target. The kind
comes from the same label mapping as a local event. For the intake label, the
`spec` flag of the registry entry (missing means `false`) selects `spec_change`
or `delivery`. A receipt carries one label, so the controller finds a second
label when it rereads the issue. An issue with both labels gets one refusal
comment in the target and no lifecycle. A receipt for the build label from a
target without the flag is ignored.
For a build, the sender becomes the requester. A different live label
cannot convert a receipt into another kind of request.

A comment receipt uses the same comment build path as a local build event.
Before intake, the controller gets the comment and issue from GitHub. It
requires an open issue that is not a PR, a matching issue and comment author,
an unedited comment, a body digest that matches the creation event, and current
write access. It parses only the live comment text. A mismatch starts no
lifecycle and gets no reply. After these checks pass, a target writer gets the
same replies as in the control repository: a malformed build command or a
build command on an existing lifecycle gets one `Command rejected` comment. A
valid start acquires the target build lock and does not require the issue to
have a label.

<!-- mermaid-checked: quoted participant aliases, closed conditional blocks -->
```mermaid
sequenceDiagram
  participant CriWriter as "Target writer"
  participant CriTarget as "Target repository"
  participant CriReceipt as "Receipt run without credentials"
  participant CriControl as "Controller"
  participant CriState as "State branch"

  CriWriter->>CriTarget: Apply an intake label or post a new build comment
  CriTarget-)CriReceipt: Rendered caller invokes the SHA-pinned callee
  CriReceipt->>CriTarget: Upload the allowlisted event snapshot artifact
  CriControl->>CriControl: Mint a token for this target ID only
  CriControl->>CriState: Load the target receipt cursor
  CriControl->>CriTarget: List intake runs in the scan window
    loop Each new run, up to the inspection budget
    CriControl->>CriControl: Screen event, path, repository, attempt, actor, and pinned callee
      opt Screen passed
      CriControl->>CriTarget: Match the exact current or legacy caller at the run commit
      CriControl->>CriTarget: Download and validate the receipt artifact
      end
      opt Receipt authenticated
      CriControl->>CriTarget: Recheck the live issue and writer access
      opt Comment receipt
        CriControl->>CriTarget: Get the comment and check its ID, issue, author, edit status, and digest
        CriControl->>CriControl: Parse the live command and check for a replay
      end
        alt Authorized request with both intake labels present
        CriControl->>CriTarget: Post one refusal comment and create no lifecycle
        else Eligible build request in spec mode
        CriControl->>CriState: Acquire the target build lock or refuse if busy
        CriControl->>CriTarget: Check the source snapshot, manifest ancestry and baseline tests
        CriControl->>CriState: Save the freeze with both constitution hashes or block before any job
        else Eligible delivery or spec change
        CriControl->>CriState: Create the target lifecycle under targets/ID/issues
        end
      end
    end
  alt Pass completes
  CriControl->>CriState: Record decided runs, comment IDs, and refused-author watermarks by compare-and-swap
  else Pass fails after a refusal
  CriControl->>CriState: Save the decisions and watermarks by compare-and-swap without moving the window
  end
```

The cursor at `targets/<repository-id>/intake.json` on the state branch records the
scan window start and the run IDs already decided in it. Label runs and comment
runs have separate capacities and separate inspection budgets, so comment
traffic cannot delay label intake. Comment run decisions, with their comment
IDs for deduplication, stay while their runs are in the scan window. A final
comment refusal also sets a watermark for its author: the creation time of the
refused comment, kept for the lookback. A comment from that author created at
or before the watermark is refused without a new permission check, so a later
permission change cannot revive it. The cursor keeps one watermark per author,
not one entry per refused comment. A pass writes the cursor at most once. If
the pass fails after a refusal, the controller saves the decisions and
watermarks of that pass in one compare-and-swap write that does not move the
window, then fails the pass. A pass that completes writes the cursor once at the
end. Residual risk: if the runner stops abruptly during a pass, for example when
it is killed, or if that one cursor write fails, the refusals of that pass are
lost. If the author gets write
access before the next pass, those commands are checked again and can be
accepted.
Comment receipts from one author are decided
in run order: when one is deferred, later ones from that author wait. If the
comment capacity or the watermark capacity is full, only new comment receipts
wait; label receipts continue. A lifecycle is created
before its run is recorded, so an interruption repeats an idempotent tick instead
of losing intake. Rejected runs are recorded and never revisited. Incomplete runs,
receipts whose artifact is not visible yet, inspection-budget overflow, and failed
ticks hold the window open for the next reconciliation. A run that never yields
an artifact is rejected 15 minutes after it last updated.

Receipts are polled whenever the controller reconciles without a selected issue:
the 10-minute schedule and manual runs that leave the issue empty. Target events
do not reach this repository, so comment commands on target issues are read on
the same cadence. A controller outage longer than the 24-hour lookback
drops unscanned receipts. Reapply the label or post a new command after
recovery. Each event listing returns at most 1,000 runs per window. A burst
larger than that, including skipped runs, can cause missed receipts.

For each enabled target, the controller signs an App JWT with the private key,
finds the App installation on that repository, and requests an installation token
restricted to the target's repository ID with Actions read and Checks, Contents,
Issues, and Pull requests write. The token is refused unless GitHub returns
exactly that repository and those permissions, plus Metadata. Administration is
never requested. One target's failure is logged and does not stop the others.

### Target Execution

A target lifecycle uses the same stages, workers, and acceptance rules as a local
one. Only source handoff and publication scope differ. The controller dispatches
the agent and check workflows here with the target's repository ID, owner, and
name. Each first calls the [source workflow](../.github/workflows/sdlc-source.yml)
and passes it the Reader App key by name, which GitHub requires even for an
environment secret. That workflow's single job runs in the `sdlc-reader`
environment with `contents: read` on this repository. It runs only from the
default branch, as the controller App, at the dispatched control revision, and
only for target jobs. Its pinned token action mints a Reader App token for that
one target with Contents read.

<!-- mermaid-checked: quoted participant aliases, closed conditional blocks -->
```mermaid
sequenceDiagram
  participant TeControl as "Controller"
  participant TeSource as "Source job in sdlc-reader"
  participant TeTarget as "Target repository"
  participant TeArtifacts as "Actions artifacts"
  participant TeWorker as "Agent, check, or result job without App credentials"

  TeControl-)TeSource: Dispatch the worker workflow with the target ID, owner, and name
  TeSource->>TeSource: Mint a Contents-read Reader token for this target only
  TeSource->>TeTarget: Recheck repository ID, name, and visibility
    alt Identity drifted or target less visible than this repository
    TeSource->>TeSource: Fail the job before reading any content
    else Target verified
      opt Spec change or build
      TeSource->>TeTarget: Read registered source and base trees and recheck the approved constitution against the current base
      TeSource->>TeSource: Bind sorted paths and constitution hash or stop on drift
      end
      alt Integrate stage
      TeSource->>TeTarget: Read the approved three-way trees through the API
      TeSource-->>TeWorker: Tree hash or conflict blocker for the result job
      else Other stages
      TeSource->>TeTarget: Fetch the registered commits into a bare repository
      TeSource->>TeArtifacts: Upload the bundle and its bound manifest
      TeWorker->>TeArtifacts: Download the bundle and manifest
      TeWorker->>TeWorker: Verify binding and digest, restore offline, run the stage
      end
    TeWorker->>TeArtifacts: Upload the result and evidence
    end
  TeControl->>TeArtifacts: Authenticate the run and check any build freeze before it reads a result or a failure
    opt Spec change publication
    TeControl->>TeTarget: Check base movement, require revision on overlap or trusted drift, integrate unrelated specs and repeat gates
    TeControl->>TeTarget: Recheck the complete candidate and the snapshot hash against the gated head
    end
    opt Build publication
    TeControl->>TeTarget: Recheck the freeze, test authority and candidate manifest before opening the gated PR
    end
  TeControl->>TeTarget: Publish accepted commits, final PR, and check with the per-target token
    opt Human merged a build PR
    TeControl->>TeTarget: Verify PR identity, gated head, merge commit and identical manifest before build credit
    end
    opt Authorized target feedback round
    TeControl->>TeTarget: Read the target PR and any selected review threads
    TeControl->>TeControl: Use registered workers here for triage and any repair and gates
    TeControl->>TeTarget: Use the same PR for draft changes, gated publication, and thread replies
    end
```

The source job installs this repository's dependencies with lifecycle scripts
disabled and runs only the worker's `source` operation. Git runs with no global
or system configuration, hooks, submodules, LFS smudging, or credential helper;
the token travels as a per-URL header in the environment, never in arguments.
Objects are checked during the fetch, and nothing is checked out. A repository
over the 256 MiB limit fails instead of falling back to a shallow history.

The Reader lists files at the registered source commit. It computes
`constitutionHash` from target Git paths, types, modes and object IDs,
including hidden `.specify/` entries and configured constitution paths.
It compares source and base, then rechecks the target branch after approval
or build freeze. A build request without a frozen snapshot cannot run a
worker or read a source tree. The Reader compares the frozen constitution
hash with the hash it computes from the source tree. The worker compares
the frozen value with `constitutionHash` in the source manifest.
A different constitution stops the job and requires `/sdlc revise`.
A missing constitution at baseline preflight reaches the
spec check so it can report `missing-constitution`. Preparation exposes
verified metadata as `sourceSpec` in the worker context, not as write grants.
For a build agent job, preparation also derives the spec and manifest hashes
from the restored tree. It supplies `specInputs` only when the spec matches
the freeze and the manifest matches the state binding for that head.

Consumers verify the manifest against their own registered job and the bundle
against its size and SHA-256 digest, then restore the commit they need into
`source/` or `baseline/`. The restored repository's `origin` is the local bundle.
gh-aw always checks out `source/` for the agent job, so a target agent run checks
out the control revision first and the restore replaces it before preparation.
Between the restore and preparation, the agent job installs the target's locked
dependencies; see [Trust Boundaries and Scope](#trust-boundaries-and-scope).
gh-aw's credential setup then re-points `origin` at this repository, so a
pre-agent step restores the bundle URL before the agent starts.

Accepted results are published exactly as for a local issue, but through the
per-target installation token: feature commits, the final PR, the advisory
review, and `SDLC / Complete` land in the target, while state stays here under
`targets/<repository-id>/`. A failed or refused source job fails its workflow,
which counts under the normal [Recovery Flow](#recovery-flow). Reconciliation
also skips a target that fails the identity or exposure check, before reading
its receipts, issues, or state.

## Trust Boundaries and Scope

The controller's App key belongs only to the `sdlc-controller` environment.
While any registered target is enabled, the controller's Node step also receives
the key to mint per-target installation tokens; otherwise only the pinned token
action reads it. No receipt, source, target, or worker workflow receives it.
The Reader App key belongs only to `sdlc-reader`, where only the source job's
pinned token action reads it. The agent and check workflows name the key when
they call the source workflow, but none of their own jobs declares that
environment, so none receives its value. The source job never checks out or
executes target code, and target source reaches candidate jobs only as a
digest-bound bundle artifact.
Agent inference credentials belong to `sdlc-agent`; they do not grant the
controller's repository publishing authority. The CodeQL job has scoped
`security-events: write`, but no App token and no candidate build.
Candidate tests run in separate jobs without either App credential.
GitHub-hosted runners give the job user passwordless `sudo` and Docker, so the
tests run in the [test sandbox](#test-sandbox) as a user that has neither.
Candidate code there cannot change the files or tools of its job or write its
outputs directly. It writes only the test report and the raw coverage data that
the job reads. The result job reads the job's outputs only as untrusted check
data. The optional `coverage` job also has neither credential, runs only
baseline code, and uses the same sandbox.

PR feedback adds no App permissions. The controller uses the existing Pull
requests and Checks access in the PR repository. Neither review text nor SARIF
messages are instructions. The worker excludes the round and scan advisories
from general context. Only the registered triage job gets the finding set.
Its verdicts grant no path access, scope changes, or scanner exceptions.
The controller never dismisses alerts or processes human review threads.
Automatic resolution can satisfy a thread-resolution rule without a human;
keep human approval after the last push as a separate requirement.

Before the agent starts, the agent job installs the dependencies of `source/`
with `npm ci --ignore-scripts`. The step runs on the runner, outside the agent
firewall, with no secret, token, or expression input. It runs before any
checkpoint is restored, so npm reads only the registered commit's manifests,
lockfile, and `.npmrc`, which are all protected paths. No package code runs.
The step also lists `/node_modules/` in the source repository's local Git
exclude file, so the files that this step installs never enter a worker result,
even when the source does not ignore them. Inside the firewall, the agent runs
the source's checks with those packages.

The agent firewall admits GitHub hosts, gh-aw's default hosts for certificates
and Ubuntu packages, and one npm registry, `registry.npmjs.org`, where research
reads the archives of a proposed dependency. So the agent can download a
package or other code and run it in the sandbox. It cannot change the packages
that the checks install: manifests, lockfiles, and `.npmrc` are protected
paths, and the check jobs install only the committed lockfile. The local
exclude keeps only the root `node_modules/` out of a result. Package code that
the agent copies or installs at another path, such as a nested `node_modules/`
or a file under `src/`, is part of the result like other code. The dependency
audit reads only the lockfile, so it does not see such code. The gates and the
reviewers must check it as code of the change.

Code that the agent downloads runs with the agent's access, so the container
must hold no credential. With gh-aw v0.88.7 and its firewall v0.28.14, the
container receives the environment of the runner and the agent step except
`COPILOT_GITHUB_TOKEN`, `GITHUB_MCP_SERVER_TOKEN`,
`ACTIONS_ID_TOKEN_REQUEST_TOKEN`, `ACTIONS_ID_TOKEN_REQUEST_URL`,
`GH_AW_MAX_AI_CREDITS`, and `MCP_GATEWAY_AGENT_ID`. Inference goes through the
firewall's API proxy with a placeholder key, and GitHub tools go through the MCP
gateway, so both tokens stay outside the container. The other variables are
configuration values, such as paths, URLs, model names, limits, and the Git
identity, with one exception. gh-aw adds its telemetry settings to every job.
Two of them, `OTEL_EXPORTER_OTLP_HEADERS` and `GH_AW_OTLP_ENDPOINTS`, contain
the secret `GH_AW_DEFAULT_OTLP_HEADERS`, and they also reach the
threat-detection container. Without that secret, both hold no credential. When
an organization, a repository, or an environment sets it, code in the containers
can read the telemetry headers, so [sdlc-agent](operations.md#sdlc-agent) tells
operators not to set it. A test lists the variables that contain a secret and
reach a firewall container, so a compiler change that adds one fails the suite.
A generated step writes the workflow token, which can read this repository and
make Copilot requests, into the `origin` URL of `source/`. In target mode, a
later step replaces that URL with the bundle path. In both modes, the generated
`Clean credentials` step removes credentials from every `.git/config` under the
workspace and `/tmp` before the agent starts, but gh-aw lets the job continue
when that step fails. The firewall documents that it hides common credential
files in the home directory and the Docker socket. This record comes from the
compiled workflow and the pinned scripts, not from a live run. The firewall
limits where data can go, not whether data leaves: GitHub and the registry
accept writes with a credential that untrusted content supplies.

Anyone who can read this repository can read target content mirrored here,
including issue text, plans, collected feedback, logs, bundles, and other artifacts. The controller
refuses a target whose identity drifted or that is less visible than this
repository, and GitHub lets a target call the receipt workflow only when the
target is no more visible, so the two visibilities must match. Visibility does
not prove that the two audiences match, so each target needs an access review
per trust domain; see
[Exposure and Trust Domains](operations.md#exposure-and-trust-domains). Target
CI can run controller-published branches with the target's own credentials; see
[Target CI](operations.md#target-ci).

File policy is enforced outside the model: only coding, testing, and documentation
may return feature edits in `report.changes`. Testing is limited to
`policy.testPaths`; documentation is limited to `policy.docsPaths`. Protected automation paths,
immutable baseline tests, unsafe paths, case-colliding path segments, symlinks, binary
data, oversized changes, and conflicting branch history are rejected. Protected
paths include every `package.json`, `package-lock.json`, `npm-shrinkwrap.json`,
and `.npmrc`, because install steps outside the agent sandbox and the test
sandbox read them. For example, a project `.npmrc` can name the program that npm
runs as `git`, and npm runs it for a Git dependency even with
`--ignore-scripts`. Maintenance
uses the separate `maintenanceChanges` proposal field, not feature-edit authority;
its draft PR requires an explicit writer command. Worker role instructions provide
behavioral guidance; merely reading a role profile does not create a separate
operating-system permission boundary between roles.

Compiler-generated agent post-processing has no issue, content, pull-request,
check, deployment, package, or security-event write permission. Its isolated
`actions: write` grant is used only by pinned framework code for the daily
AI-credit cache; agent-selected safe outputs cannot use it for repository
mutation. Plan and evidence Markdown is treated as untrusted and issue-closing
keywords are neutralized before the controller builds the final PR.

### Spec and build threat model

The [spec and build control table](spec-driven.md#spec-and-build-threat-model)
links each threat to its control and regression evidence. Spec text, candidate
files, and test reports cannot grant authority. The controller checks registered
inputs before it accepts a result. The state branch and a human-reviewed
default branch are separate trust boundaries. Branch rules must restrict state
writes to the controller, and humans must review spec text, manifest changes,
and tests before merge. Local tests do not attest to deployed rules or to
candidate-generated test results.

The current prototype does not implement parallel coding integration, automatic
rebasing, deployment, automatic merging, or a Projects dashboard. Targets share
this repository's policy and Node.js/npm check stack. Receipt artifacts are
readable by anyone who can read the target's Actions runs, and the receipt
workflow must be accessible to each target. Cross-repository execution, the
public-preview agent runtime, and all live permissions still need a bounded pilot. Local fixtures and tests validate controller behavior;
they cannot guarantee model correctness or prove service-side configuration.
