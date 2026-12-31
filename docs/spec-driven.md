# Spec-driven development

This is the design for the [Spec Kit variant](https://github.com/dav1dc-github-cs-org/agentic-sdlc-spec-prototype/issues/1),
not an installation guide. A change request produces a spec PR. A separate
BUILD produces a code PR from a fixed spec snapshot. Humans approve the plans
and merge the PRs. A spec merge does not start a build.

See the [decisions](#decision-record), [formats](#formats), [policy](#policy),
[lifecycles](#lifecycles), and [authority](#authority). The
[current architecture](architecture.md) describes delivery.

## Vocabulary

| Term | Meaning |
| --- | --- |
| Spec set | The human-owned constitution, the feature specifications and plans under `specs/`, and the derived files. One repository has one spec set. |
| Spec snapshot | The set at one commit. `specSha` identifies the commit. `specHash` identifies the per-feature content. |
| Spec mode | `policy.spec` exists and the repository is the control repository or a registered target with `spec: true`. |
| Change lifecycle | `kind: spec_change`. A feature or fix request changes the spec set, not the application. |
| Build lifecycle | `kind: build`. A writer requests a BUILD. It changes application code, tests, and documentation, not the spec. |
| Delivery lifecycle | `kind` absent. The existing issue-to-code workflow applies. |
| Delta | The differences between a proposed spec and its baseline, including requirement operations and feature changes. |
| Build debt | Differences between the current spec and the last built state of each requirement and feature. |

## Decision record

All decisions are **confirmed**. D7 includes the revised retirement rule.
The alternatives in the third column are not part of this release.

| ID | Confirmed decision | Alternative | Consequence |
| --- | --- | --- | --- |
| D1 | **Confirmed:** maintain a living `spec.md`, retain `plan.md`, and record each change. | Keep a separate spec and `tasks.md` for each request. | The current contract is in one place. Plans and change records preserve the reasons for changes. Builds derive fresh tasks. |
| D2 | **Confirmed:** a writer starts a Build issue by label first, or by `/sdlc build [name]` on a new open issue when supported. | Build automatically on each merge. | The writer chooses the release point. Targets need a version 2 receipt pin and matching caller for comments. |
| D3 | **Confirmed:** keep a pinned copy of protected Spec Kit templates and prompts. Adapt them for agent roles. | Run the `specify` CLI in jobs. | Upstream updates need a reviewed PR. The controller keeps control of branches and IDs. |
| D4 | **Confirmed:** run the pilot by label in a registered target. | Run it in the controller repository. | The pilot tests target isolation without making the controller build itself. |
| D5 | **Confirmed:** build incrementally per requirement, with an optional feature list. Include retirements and feature rework. | Rebuild everything or compare only one snapshot hash. | A partial build leaves other work visible. No `full` rebuild in this release. |
| D6 | **Confirmed:** allow one active build per repository or target and one active change per feature. Use create-only locks. | Scan all active issues or serialize all changes. | Unrelated changes can proceed together. Two builds cannot update one manifest concurrently. |
| D7 | **Confirmed:** apply the whole-file test rule, explicit writer grants, and one ID per new test file. Check retirement at freeze. | Make every baseline test immutable or allow edits to any file with one changed ID. | A build can retire tests without silently changing unrelated tests. Refuse an impossible retirement before jobs start. |
| D8 | **Confirmed:** use the creating issue number and allocate `REQ-<feature>-<NNN>` at approval. | Use a global counter or let agents choose IDs. | One new feature per issue. Allocation under the feature lock prevents collisions. Published IDs never return. |
| D9 | **Confirmed:** commit `.sdlc/build-manifest.json` with pre-gate data only. | Add evidence after validation or keep build history only in state. | Git records what was built. The evidence still refers to the exact commit that passed. |
| D10 | **Confirmed:** release tags are optional and off by default. Require explicit approval and policy enablement. | Tag every build. | Only verified merges can receive an approved tag. |
| D11 | **Confirmed:** select `delivery`, `spec_change`, or `build` from registered state. Absence means delivery. | Replace the existing lifecycle. | Existing records keep their original behavior. |
| D12 | **Confirmed:** `policy.spec` enables spec mode for the control repository. | Enable it unconditionally. | An absent field preserves delivery. |
| D13 | **Confirmed:** the controller alone writes derived files in automation. Human changes use `spec:derive`, `CI / Spec`, and a base-aware tombstone check. | Accept agent-generated hashes or require a trusted chain of predecessors. | Direct human changes remain possible. A stale file or a reused ID fails the check. |
| D14 | **Confirmed:** validate before approval. Block later findings on approved text and require `/sdlc revise`, including on an open spec PR. | Repair bound text automatically or amend the plan. | A new approval is necessary. Revision supersedes the previous spec PR. Neither new kind supports amendments. |
| D15 | **Confirmed:** the controller computes all hashes and renders approved requirement blocks. | Ask an agent to supply hashes or reproduce the blocks. | The writer supplies prose and `plan.md`. The controller can compare the blocks byte for byte. |
| D16 | **Confirmed:** a human approves the request type and, for a fix, its classification. | Let the model decide. | The approval binds the classification. A fix needs a regression scenario. |
| D17 | **Confirmed:** a registered target also needs `spec: true` in `targets.json`. Default: `false`. | Apply the shared policy to all targets at once. | One target can opt in without changing intake for other targets. |

## Spec Kit mapping

The layout is compatible with [GitHub Spec Kit](https://github.com/github/spec-kit).
The controller does not run the `specify` CLI or the upstream branch and
numbering scripts. It uses the protected templates and prompts as references.

| Spec Kit command or artifact | Controller equivalent |
| --- | --- |
| `/speckit.constitution` | Humans own `.specify/memory/constitution.md`. Agents read it. The analyze review checks compliance. |
| `/speckit.specify` | `research` proposes requirements. The controller renders them. `code` supplies the rest of `spec.md`. |
| `/speckit.clarify` | The plan lists open questions. A human uses `/sdlc revise` to answer them. |
| `/speckit.plan` | The feature's `plan.md` records the technology and architecture decision. |
| `/speckit.tasks` | Build `decompose` derives tasks. State, sub-issues, and the build PR show them. |
| `/speckit.analyze` | Independent read-only spec `review`, with a deterministic spec check. |
| `/speckit.checklist` | The analyze review checks testability and the Given, When, Then scenarios. |
| `/speckit.implement` | Build `code` implements the approved tasks. |
| `/speckit.converge` | Build `review` checks consistency. A deterministic traceability gate checks test links. Gaps start bounded repair. |
| Bug-fix extension | A fix needs a classification and a new or changed regression scenario. |

Upstream `/speckit.analyze` and `/speckit.converge` also read `tasks.md`.
Here the analyze review covers the spec and plan only, against the constitution.
Build `decompose` and build review check consistency between spec, tasks,
and code. The [living spec](https://github.github.io/spec-kit/how-to/persisting-specs.html)
can lose rationale during rewriting. Keep the plan and change records for that reason.

### Templates and prompts

The [spec template](../.specify/templates/spec-template.md) puts each
[acceptance scenario under its requirement](#requirement-block). The
[plan template](../.specify/templates/plan-template.md) records the design
and explains the [test annotations](#test-annotations). Replace the example
ID in both files with the same controller-assigned ID.

Use the [requirements checklist](../.specify/templates/requirements-checklist.md)
for review only. It comes from the upstream `specify` prompt. Do not add a
checklist file to a feature. The [five prompts](../.specify/prompts/) are
reference text for research, planning and review, not commands to execute.

The [constitution template](../.specify/templates/constitution-template.md)
is part of the snapshot. The [project constitution](../.specify/memory/constitution.md)
requires separate human review. A template upgrade must not replace it.

The [lock file](../.specify/spec-kit.lock.json) pins Spec Kit v1.5.1 and its
source commit. It records the upstream and adapted SHA-256 hashes and the
changes to each file. These hashes cover exact bytes, not normalized spec
text. The [offline test](../test/spec-kit.test.ts) checks the local files.
For upgrades, follow the [notice](../.specify/NOTICE.md) and retain the
[MIT license](../.specify/LICENSE).

## Formats

The examples describe one repository. Issue 12 created the feature. Issue 42
changed the behavior for blank notes. Issue 50 requests the build. The paths,
headings, field names, and hash inputs below are the common interface for the
validator, templates, and contracts.

### Layout and names

```text
.specify/
  memory/constitution.md
  templates/
  prompts/
  spec-kit.lock.json
specs/
  <NNN>-<slug>/
    spec.md
    plan.md
    requirements.json
    research.md
    data-model.md
    quickstart.md
    contracts/
  changes/issue-<N>.md
.sdlc/
  build-manifest.json
```

Within a feature, `spec.md`, `plan.md`, and the derived `requirements.json`
are required. Only `research.md`, `data-model.md`, `quickstart.md`, and
`contracts/**` are optional. Only `.md`, `.json`, `.yaml`, and `.yml` text
files are permitted under `contracts/`. No other files, executable modes,
or symbolic links are permitted. Use regular UTF-8 text files (mode `100644`).
For [target setup](target-setup.md#prepare-a-target-for-spec-mode), Git keeps
the empty directories with `specs/.gitkeep` and `.sdlc/.gitkeep`. The
`specs/.gitkeep` file must be empty. It is not a feature artifact.
There is no `tasks.md` and no global index. Changes to different features
write different files.

- Use the creating issue number as the feature number. Use decimal digits
  with leading zeros to a minimum width of three. Never truncate: `12` becomes
  `012`, and `1234` stays `1234`. Use a lowercase, hyphen-separated slug,
  for example `012-read-note`. One issue can create at most one new feature.
  Reject a prefix that already exists, even with a different slug.
  [Spec Kit feature creation](https://github.com/github/spec-kit/blob/v1.5.1/scripts/python/create_new_feature.py)
  accepts numeric prefixes of at least three digits. Gaps are valid.
- `REQ-<feature>-<NNN>` uses the exact feature prefix and a positive,
  three-digit number within that feature, starting at `001`. For example,
  `REQ-012-001` belongs to `012-read-note`. Never wrap or reuse a published
  number. `NEW-<n>` is a proposal placeholder, not a published ID.
- An optional partial-build list has 1 to 50 positive decimal feature numbers
  separated by commas. Trim spaces around each number. For example, `12, 15`
  selects `012` and `015`. Empty elements, ranges, and slugs are invalid.
  Omit the list to consider all features.
- An optional release tag is `build/<name>`. The name after `build/` must
  match `^[A-Za-z0-9._-]{1,40}$`. It must not contain `..`, start or end
  with `.`, or end with `.lock`. The form field, `/sdlc build [name]` and
  the tag step use this one rule, so intake refuses a name that cannot be
  tagged, before the lock. A revision keeps the name of a comment build.

### Spec and plan sections

Use the following headings in order, with the exact case, level, and spacing
shown. Start headings in column one. Replace angle brackets and their contents.
Do not include template instructions such as `*(mandatory)*` in the headings.
Each required section occurs once, except that user stories can repeat.

| `spec.md` heading | Presence |
| --- | --- |
| `# Feature Specification: <title>` | Required |
| `## User Scenarios & Testing` | Required |
| `### User Story <n> - <title> (Priority: P<n>)` | One or more; story number and priority are independent positive integers |
| `### Edge Cases` | Required |
| `## Requirements` | Required |
| `### Functional Requirements` | Required; contains the requirement blocks |
| `### Key Entities` | Optional |
| `## Success Criteria` | Required |
| `### Measurable Outcomes` | Required |
| `## Assumptions` | Optional |

| `plan.md` heading | Presence |
| --- | --- |
| `# Implementation Plan: <title>` | Required |
| `## Summary` | Required |
| `## Technical Context` | Required |
| `## Constitution Check` | Required |
| `## Project Structure` | Required |
| `## Complexity Tracking` | Optional |

The [upstream spec template](https://github.com/github/spec-kit/blob/v1.5.1/templates/spec-template.md)
puts acceptance scenarios under user stories. It does not link them to
individual requirements. This adaptation replaces each functional requirement
bullet with a level-four heading and puts the scenarios under that heading.
The [plan template](https://github.com/github/spec-kit/blob/v1.5.1/templates/plan-template.md)
keeps the technical decisions separate from the behavior. Each requirement ID
in `plan.md` must exist in that feature's `spec.md`.

### Requirement block

Under `### Functional Requirements`, use this form. There is no indentation.
Each separator in the scenario is literal, including the comma and space.

```text
#### REQ-<feature>-<NNN>

<requirement text>

- Given <given>, When <when>, Then <then>
```

The ID is the entire heading text. The requirement is one nonempty paragraph.
Join wrapped text lines with a space. The controller renders the paragraph on
one line. Each scenario is a separate, unwrapped list item. Split at the first
`, When ` and the following `, Then `. All three fields must be nonempty.
Keep one or more scenarios in source order. Each belongs only to the current
requirement. A block ends before the next heading of level four or higher
(levels 1 to 4), or at end of file. Include trailing blank lines in the block.

Reject duplicate IDs, IDs from another feature, retired IDs, missing text,
missing or malformed scenarios, and scenarios outside a block. A scenario
under a user story alone is invalid. Reject NUL, bidirectional controls, and
zero-width characters. Report clarification markers during parsing. No
`[NEEDS CLARIFICATION]` marker may remain at approval or publication.

**`specs/012-read-note/spec.md`**

```markdown
# Feature Specification: Read a note

## User Scenarios & Testing

### User Story 1 - Read a saved note (Priority: P1)

I want to read a note after I save it.

### Edge Cases

A note can be empty.

## Requirements

### Functional Requirements

#### REQ-012-001

The reader must show the saved note.

- Given a saved note, When I open it, Then the reader shows its text
- Given a blank note, When I open it, Then the reader shows an empty page

## Success Criteria

### Measurable Outcomes

The reader shows the exact saved text for all ten sample notes.
```

**`specs/012-read-note/plan.md`**

```markdown
# Implementation Plan: Read a note

## Summary

Render the saved text for REQ-012-001.

## Technical Context

Use the existing TypeScript reader.

## Constitution Check

Keep the test and coverage gates.

## Project Structure

Use src/reader.ts and test/reader.test.ts.
```

### Canonical bytes and hashes

The controller uses SHA-256 over UTF-8 bytes without a byte order mark.
Encode each digest as 64 lowercase hexadecimal digits. Use these two forms:

1. **Document text:** normalize Unicode to NFC. Convert CRLF and lone CR to
   LF. Remove trailing spaces and tabs from each line. Remove trailing empty
   lines and finish with one LF. Keep internal blank lines and indentation.
2. **Canonical JSON:** sort object keys recursively in ascending ordinal
   order, not locale or numeric order. Keep array order. Use compact JSON
   with `JSON.stringify` string escaping, no extra spaces, and no final LF.
   Sort keys even when they look like numbers. For stored JSON files, use
   the same key order, two-space indentation, and one final LF instead.

| Value | Exact hash input |
| --- | --- |
| `contentHash` | Canonical JSON of `{"scenarios":[{"given":"...","then":"...","when":"..."}],"text":"..."}`. In each field, normalize to NFC, trim, and replace each run of whitespace with one ASCII space. Exclude the ID and Markdown delimiters. Preserve scenario order. |
| `bodyHash` | Remove all requirement blocks from `spec.md`, from each `#### REQ-` heading through its trailing blank lines. Keep `### Functional Requirements` and the blank line before the first block. Hash the remaining document text. |
| Feature `planHash` | Document text of the complete `plan.md`. This is not the approved lifecycle plan hash. |
| `specHash` | Canonical JSON of the map from each padded feature number to its complete `requirements.json` object. Include active and retired hashes, `bodyHash`, and `planHash`. Compute on demand. Bind the constitution and manifest separately. |

For the example above, the exact `contentHash` input is this single line,
without the code fence or newline:

```json
{"scenarios":[{"given":"a saved note","then":"the reader shows its text","when":"I open it"},{"given":"a blank note","then":"the reader shows an empty page","when":"I open it"}],"text":"The reader must show the saved note."}
```

### Derived requirements

**`specs/012-read-note/requirements.json`**

```json
{
  "active": {
    "REQ-012-001": "4263ed6e3f5dc90d1ec7dd163d01ac31984b36dc768f54f484afd5c1b7897644"
  },
  "bodyHash": "127e8d815088abdf6fd729c74d506e58f0a228ec27ff6463b89d587fcc08eb56",
  "planHash": "7fbcf6ac84bad08e97b2e7df2fbad374fe69a7151731a1759569607b0f9f2a01",
  "retired": {
    "REQ-012-002": "c84cbfaec7d717995ef810d0723265ccddbd7704fc5a60e28749ec0cb2d27c53"
  }
}
```

These four keys are required. `active` and `retired` are disjoint ID-to-hash
maps. Use `{}` for an empty map. A tombstone retains the last active hash
without the text. Here the retired text was `The reader must show a placeholder.`
with one scenario: `- Given a blank note, When I open it, Then the reader shows a placeholder`.
For this single feature the snapshot hash is
`95761c90f1464345bbdc7cdad2b8dcf7caadee0ba25283f8363b85d1c3f4a847`.

Compare the active maps to find additions, modifications, and retirements.
Retain every base tombstone. Move each removed active ID to `retired`. Reject
a missing tombstone or a return to active status. Compare `bodyHash` and
`planHash` separately to detect feature rework. A change to a scenario alone
changes `contentHash`, not `bodyHash`. A story edit does the opposite.

### Change record

Use `specs/changes/issue-<N>.md`, with the unpadded change issue number.
One issue is unique in its repository or target. No counter is necessary.
Use YAML front matter with the issue URL, `changeType` (`feature` or `fix`),
the approved plan hash, the approver login, and, for a fix only, the `fix`
classification (`spec_gap`, `spec_defect`, or `implementation_defect`).
Follow it with the first 2,000 Unicode code points of the trimmed approved
plan and a delta table in final ID order.
Use `add`, `modify`, or `retire`. Use `-` for the absent side of a change.
The two plan approval hashes and the commit ID in these examples are sample
external inputs, not digests of the feature files.

**`specs/changes/issue-42.md`**

```markdown
---
issue: "https://github.com/example/notes/issues/42"
changeType: fix
planHash: "b45e16ed585847dbad27eaee3f77d9ab94a39c4dafc3c23f006e64c87ca33709"
approver: reviewer
fix: spec_defect
---

# Change 42: Read blank notes

## Rationale

Show an empty page for a blank note. Remove the conflicting placeholder rule.

## Delta

| ID | Operation | Base hash | Content hash |
| --- | --- | --- | --- |
| REQ-012-001 | modify | b884c4a3a96d4789ee1916eb4d70a7f3e54bac905cbf1d67fac413b00cc13cb7 | 4263ed6e3f5dc90d1ec7dd163d01ac31984b36dc768f54f484afd5c1b7897644 |
| REQ-012-002 | retire | c84cbfaec7d717995ef810d0723265ccddbd7704fc5a60e28749ec0cb2d27c53 | - |
```

### Locks and allocation

On `sdlc-state` use `locks/feature/<feature>.json` and `locks/build.json`.
Prefix both with `targets/<id>/` for a registered target. Each file holds
one owner. Use the registered lifecycle kind, issue number, and intake
identity. There is one lifecycle per issue in this namespace. Do not include
the plan version, plan hash, or a mutable branch name.

**`locks/feature/012.json`**

```json
{
  "owner": {
    "intake": "label",
    "issueNumber": 42,
    "kind": "spec_change"
  }
}
```

**`locks/build.json`**

```json
{
  "owner": {
    "intake": "comment",
    "issueNumber": 50,
    "kind": "build"
  }
}
```

Create only, with no file `sha` in the Contents API request. If the file
exists, read and compare the owner. The same owner succeeds on replay.
Another owner means busy. Never overwrite an existing lock.

**`spec.allocation` in lifecycle state** for a subsequent change to `012`:

```json
{
  "NEW-1": "REQ-012-003",
  "NEW-2": "REQ-012-004"
}
```

This is a map from proposal placeholders to final IDs. Use `{}` if there
are no additions. Allocate in proposal order, starting above the highest
active or retired number for each feature. The tombstone for `002` prevents
its reuse. The controller saves the mapping with the approval, not in the
feature directory.

### Build manifest

**`.sdlc/build-manifest.json`** for a build after issue 42, when both
requirements had previously been built and the feature plan and body did
not change:

```json
{
  "built": {
    "REQ-012-001": "4263ed6e3f5dc90d1ec7dd163d01ac31984b36dc768f54f484afd5c1b7897644"
  },
  "features": {
    "012": {
      "bodyHash": "127e8d815088abdf6fd729c74d506e58f0a228ec27ff6463b89d587fcc08eb56",
      "planHash": "7fbcf6ac84bad08e97b2e7df2fbad374fe69a7151731a1759569607b0f9f2a01"
    }
  },
  "name": "notes-1",
  "planHash": "d65386410eb2296c297a0e252321f1aa615e24a3cc9035ee4c10dececa9d40df",
  "scope": {
    "added": [],
    "modified": [
      "REQ-012-001"
    ],
    "retired": [
      "REQ-012-002"
    ],
    "rework": []
  },
  "specHash": "95761c90f1464345bbdc7cdad2b8dcf7caadee0ba25283f8363b85d1c3f4a847",
  "specSha": "0123456789abcdef0123456789abcdef01234567",
  "toolVersions": {
    "typescript": "7.0.2"
  },
  "trace": {
    "REQ-012-001": [
      "test/reader.test.ts"
    ]
  }
}
```

`specSha` and `specHash` identify the requested snapshot. The top-level
`planHash` identifies the approved build plan. Omit `name` for an unnamed
build. `scope` lists requirement IDs by operation and feature prefixes for
`rework`. Use sorted, unique lists. `built` maps IDs to last built content
hashes. Remove retired entries in scope. Update `features` only for features
in scope. Carry other build results forward. `toolVersions` maps tool names
to version strings. `trace` maps IDs to sorted, unique annotated test paths
in the candidate tree. It is static, not a test result. Only include data
available before the gates run. Never include a timestamp or evidence digest.

### Test annotations

Put `@req REQ-<feature>-<NNN>` in a comment directly before a leaf `test`
or `it` block. Repeat the ID in the test name. Do not insert a blank line
or another statement between the comment and the test.

```ts
// @req REQ-012-001
test('REQ-012-001 shows an empty page for a blank note', () => {
  assert.equal(readNote(''), '');
});
```

A `describe` annotation does not cover its children. A new test file names
exactly one requirement ID, even if it contains several tests. A mixed
file has an unannotated leaf or includes an ID outside the modified and
retired sets. An orphan file has no linked requirement. Both stay immutable
unless the writer grants the file in the approved build plan. So does the
test file of a feature that only needs rework. A file with an annotation on
every leaf and only modified or retired IDs is editable without a grant. A
build can delete it only when all its IDs are retired.

## Policy

`policy.spec` is an optional object. Its absence does not create a default
object. The table gives the defaults within the object. `build` is a nested
object with the defaults shown for `build.*`. Path lists are nonempty arrays
of nonempty strings. Limits are positive integers.

| Field in `policy.spec` | Type | Default |
| --- | --- | --- |
| `specPaths` | String array | `["specs/**"]` |
| `derivedPaths` | String array | `["specs/*/requirements.json", "specs/changes/**", ".sdlc/build-manifest.json"]` |
| `constitutionPaths` | String array | `[".specify/**"]` |
| `maxFeatures` | Integer | `50` |
| `maxRequirements` | Integer | `400` |
| `maxSpecBytes` | Integer | `400000` |
| `maxRequirementChars` | Integer | `2000` |
| `maxProposalChars` | Integer | `48000` |
| `build.label` | String | `"agentic-SDLC-build"` |
| `build.maxScopeRequirements` | Integer | `100` |
| `build.maxTasks` | Integer | `12` |
| `build.maxJobs` | Integer | `80` |
| `build.maxFiles` | Integer | `60` |
| `build.maxChangeBytes` | Integer | `1000000` |
| `build.tag` | Boolean | `false` |
| `build.statusIssue` | Optional positive integer or `null` | `null` |

Keep `policy.label` equal to `agentic-SDLC`. Reject an equal `build.label`.
Build limits must fit the global schema maxima. Do not replace the delivery
limits: a build lifecycle applies `build.maxTasks`, `build.maxJobs`,
`build.maxFiles` and `build.maxChangeBytes` to itself, and delivery and spec
changes keep the global limits. Each target has a separate optional Boolean
`spec`, default `false`.

`maxSpecBytes` counts all UTF-8 content bytes under `specs/**`.
`maxRequirements` counts active requirements across the set.
`maxRequirementChars` limits one requirement paragraph. `maxProposalChars`
limits the proposal, not an individual file.

Keep the 16000-character serialized `planPolicy` permission limit separate
from `maxProposalChars` for `specProposal`. A build uses only `{ id, hash }`
references in `planPolicy.requirements`. Read the text at `specSha`. The
controller sets those references. Do not accept an agent's replacement list.
Keep IDs and hashes in state, not file contents, except for the bounded
proposal. Keep the 1000000-byte state limit. Use optional version-2 records
and [drain old runs before deployment](operations.md#state-upgrades).

## Lifecycles

Use the same label mapping for local events, discovery, and authenticated
target receipts. One function holds it: [`src/intake.ts`](../src/intake.ts).
Only a human writer can start a lifecycle by label.
For an open issue without state, use this table:

| Label | Spec mode off | Spec mode on |
| --- | --- | --- |
| `agentic-SDLC` alone | `delivery` | `spec_change` |
| Configured build label alone | Ignore | `build` |
| Both | Refuse once, no state | Refuse once, no state |

Spec mode applies to one repository. The control repository is in spec mode
when `policy.spec` exists. A registered target is in spec mode when
`policy.spec` exists and its registry entry has `spec: true`. A missing flag
means `false`. Without `policy.spec`, the policy defines no build label, so a
label of that name is an ordinary label and the intake label starts `delivery`.
The `build` row starts the [freeze and approval process](#build). A writer can
also post `/sdlc build [name]` on a new open issue in the spec-enabled control
repository or a spec-enabled target with [comment receipts](target-setup.md#upgrading-the-intake-caller).
This route needs no label. It uses the same lock and freeze.

Register the kind at intake. A later policy change or a worker input cannot
change it. Delivery keeps its original record format without `kind` or
`intake`. An absent `intake` means `label`. Closing the issue cancels either intake route. Removing the
matching label cancels only a label-started run. The plan comment and the
status comment name the kind of a spec change. A build status names its kind.

A refusal is one controller comment that names both labels. The controller
posts it only for an authorized intake: an open issue, a matching issue
author and event label, and an actor with write access, taken from a live label event or an
authenticated receipt. A refusal writes no state, and a second event posts no
second comment. After one label is removed, a repository writer applies the
label of the wanted lifecycle again. A receipt carries one label, so the
controller finds the other label when it reads the live issue. A receipt for
the build label from a target without `spec: true` is ignored.

Discovery lists open issues that have the intake label or, when `policy.spec`
exists, the build label. This keeps lifecycles moving, but it cannot start one,
because only a live event or an authenticated receipt shows who applied the
label. After a missed label event, remove the label and apply it again.
Discovery does not scan comments for `/sdlc build`. The controller concurrency
group keeps only one pending run. A later event can replace a pending comment
run without a reply. If no status or reply appears, the writer posts the
command again in a new comment. In the spec-enabled control repository, the
controller reads the comment event. A registered target with the version 2
caller sends an authenticated comment receipt, and reconciliation can recover
recent label or comment receipts from it. Older target callers keep the label
route.

### Spec change

```mermaid
flowchart TD
  Start["Feature or fix issue: agentic-SDLC"] --> Base{"Valid spec baseline?"}
  Base -->|No| Invalid["Blocked: human repairs the default branch"]
  Base -->|Yes| Propose["Research proposes requirements and plan"]
  Propose --> Preview["Controller computes hashes and renders a preview"]
  Preview --> Valid{"Proposal valid?"}
  Valid -->|One repair| Propose
  Valid -->|Repair exhausted| Stop["Blocked: use /sdlc revise"]
  Valid -->|Yes| Approval{"Requester or writer reviews the exact plan"}
  Approval -->|Revise| Base
  Approval -->|Approve vN| Lock["Take feature locks and check base hashes"]
  Lock -->|Busy or stale| Reject["Release new locks and reject approval"]
  Lock -->|Current| Allocate["Allocate IDs and save approval"]
  Allocate --> Task["Controller creates update-specs with all final IDs"]
  Task --> Write["Write prose and plan.md with controller-rendered blocks"]
  Write --> Check["Check blocks and delta; commit derived files with changes"]
  Check --> Gates["Secret scan and deterministic spec check"]
  Gates --> Review["Independent analyze review"]
  Check -->|Rejected| Repair{"Repair permitted?"}
  Gates -->|Failure| Repair
  Review -->|Prose or plan finding| Repair
  Review -->|Approved text finding| Stop
  Repair -->|Yes, within budget| Write
  Repair -->|No| Stop
  Review -->|Pass| Movement{"Default branch change?"}
  Movement -->|Affected feature or constitution| Stop
  Movement -->|Other specs| Integrate["Merge snapshots and discard all earlier evidence"] --> Gates
  Movement -->|No spec or trusted change| Publish["Controller publishes the spec PR"]
  Publish -->|Revise while open| Revise["Close superseded PR and retain locks"]
  Revise --> Base
  Publish -->|Human review and merge| Merge["Verify merge and release locks; not yet built"]
```

**Baseline.** Every `spec_change` runs a baseline preflight before research,
even when `policy.preflight` is off or omitted. Intake registers a `validate`
job with the purpose `baseline_preflight`. The job runs the deterministic
`spec-check` on the default branch head. It runs no agent, no code scan, and no
coverage measurement. A pass starts `research`. A failure blocks the lifecycle
with a `spec_baseline_defect` and keeps `resumePhase` at `preflighting`. The
recovery comment names the first five failed rules and paths, for example
`missing-constitution .specify/memory/constitution.md:1`. The artifact
`sdlc-spec-failure` lists up to 20. A failure with no named rule, such as an
unreadable base commit, keeps the generic failed-check blocker. A human repairs
the default branch in a reviewed change. Then a writer uses `/sdlc retry` to
check the repaired branch before approval. After approval, a changed base needs
`/sdlc revise`. A full revision and an approval against a moved base run the
same check again. The switch still decides the delivery preflight and the
dependency preflight. A spec change declares no dependencies.

**Proposal.** `research` supplies the feature, `op` (`add`, `modify`, or
`retire`), ID or placeholder, text, and ordered scenarios. Reject agent-supplied
hashes. The controller reads `baseHash` from `requirements.json`, computes
`contentHash`, and validates a preview before it posts the plan. Check
structure, characters, unresolved markers, sizes, the new feature rule, and
the fix rule. Return bounded diagnostics for one repair. Never offer an
invalid proposal for approval.

Use `plan` for the summary, open questions and design changes. Send the
requirement changes in `specDelta`, in allocation order. For example:

```json
{
  "outcome": "pass",
  "summary": "Cover archived notes.",
  "plan": "Show the archive date when a note is archived.",
  "changeType": "feature",
  "specDelta": [{
    "feature": "012",
    "op": "add",
    "id": "NEW-1",
    "text": "The reader must show the archive date.",
    "scenarios": [{"given": "an archived note", "when": "I open it", "then": "I see its archive date"}]
  }]
}
```

Use `NEW-<n>` only for additions. Use the published ID for a modification
or retirement. For retirement, supply the current text and scenarios. Their
normalized hash must match the published hash. The controller sets the
absent side of a change to `null`: `baseHash` for an addition, `contentHash`
for a retirement. If present, `planPolicy.requirements` must list the delta
IDs once each. Use the same IDs for decision grants and `fix.requirementIds`.

**Fix rule.** Show `changeType` (`feature` or `fix`) in the plan. For a fix,
show the symptom, affected IDs, and classification: missing behavior
(`spec_gap`), incorrect specification (`spec_defect`), or failure to implement
the specification (`implementation_defect`). Even an implementation defect
must add or change a scenario on an affected ID. Reordering, deleting or
changing only whitespace in existing scenarios does not qualify. Reject an empty fix. The next build must
implement the changed behavior and test it.

**Approval.** The plan hash covers the proposal, request type, and fix
classification. Under the locks, compare every base hash. On mismatch,
reject with "the spec changed since the plan; use /sdlc revise". Resolve
placeholders, including references in text, before hashing the final blocks.
Reject duplicate or unmapped placeholders. Keep the approved proposal
unchanged. Save approval and allocation together. Show the mapping in the
confirmation. Bind execution to the mapping hash, feature, snapshot, and kind.
Resolve grants and tasks with that mapping.

The preview uses the research commit to predict IDs without reserving them.
It substitutes references in the paragraph and all three scenario fields.
Approval reads the source default branch again under the locks. A changed
source constitution, a new directory with the issue prefix, a different
base hash, or a substitution that changes a proposed hash requires revision.
Keep the original `plan.specProposal`, `plan.changeType`, and `plan.fix`.
The controller saves `spec.allocation` and `approval.specBinding` with the
approval. The code job receives `requirementBlocks` in `.sdlc-context.json`.
Each entry has `feature`, final `id`, `op` and `block`. `block` includes the
final blank line. It is `null` for a retirement. The controller compares
the actual block bytes, not normalized text or a copy in another section.

**Write.** After approval and any required baseline recheck, the controller
resolves every delta ID and validates coverage of one `update-specs` task.
It saves that task before dispatching `code`. No decomposition job runs and
`createTaskIssues` returns `false`. A restart uses the saved task.

The [research role](../.github/agents/research.spec_change.agent.md) and
[writer](../.github/agents/code.spec_change.agent.md) treat the issue and
spec as data. Both receive `sourceSpec` from the registered source tree or
verified target manifest. The writer supplies prose and `plan.md` only.
It inserts the rendered strings without editing them. It must preserve
every published block outside the approved delta, including whitespace.

For each passing write, the controller overlays the reported files on the
affected features at the registered input commit. It checks the result
against the approved baseline, not the previous repair. It checks exact
block bytes and compares all additions, modifications, retirements and
their hashes. It derives `requirements.json` with the new `bodyHash`,
`planHash` and retained tombstones. It also generates one issue-specific
[change record](#change-record), not a global index. Only the controller can supply these
files to `applyChanges`. The commit, replay digest and expected tree include
their exact bytes. The complete diff must qualify for the reduced gates.

**Candidate gates.** Before each dispatch and again before publication,
the controller compares the complete base and head trees, including file
modes. It checks the blocks, operations and content hashes against approval
and compares the generated record bytes. It registers `spec.specHash` over
the records of **all** candidate features, not only the affected ones.
The secret scan, deterministic `spec-check` and independent review must
pass in that order. Each result must match the registered kind, job, head
and snapshot hash. `spec-check` also computes the hash from the checked
files. Baseline preflight supplies no candidate evidence.

**Review and publication.** The [analyze role](../.github/agents/review.spec_change.agent.md)
checks consistency with the constitution, ambiguity, testability, conflicting
features and instructions addressed to agents. It cannot change files.
For `changes_requested`, return 1 to 30 findings in at most 24,000 JSON
characters. Each finding gives the affected `path`, one-based `line`,
`requirementIds`, `target` and `text`. The controller checks the location
in the reviewed commit. A requirement block, a reference to a bound ID or
an explicit `bound_text` finding stops the entire round for `/sdlc revise`.
Otherwise the controller classifies the location as `prose` or `plan`.
A bounded repair keeps the approval and allocation, invalidates the old
evidence and repeats all three gates on the new head.

The human reviews the new prose and design in the PR. Publication also
requires the [change record](#change-record). `/sdlc address rN` cannot change
bound text. `/sdlc revise` drops the allocation, not the locks. In `pr_open`
it closes and marks the old spec PR as superseded. The new plan needs approval
on the next version of `agentic/spec-<N>-v<K>`.

Before publication, changes on the default branch in the same feature require
revision. For changes in other features, integrate with a three-way merge
and repeat **all** selected gates on the new head. A change to `.specify/**`
requires a new plan. After a verified merge, report "Spec merged. Not yet built."

### Build

**Current implementation.** In spec mode, a human writer can apply
`policy.spec.build.label` to an open issue. The [build form](../.github/ISSUE_TEMPLATE/agentic-build.yml)
uses the default label. A plain issue can omit the release name and feature
list. The controller reads the [form fields](#layout-and-names) from the
label event or authenticated receipt, not from a later edit. An invalid
field results in a refusal before lock acquisition. Notes do not set scope.

The controller records `intake: label` or `intake: comment`, `kind: build`,
the writer as `build.requestedBy`, and branch name `agentic/build-<N>-v1`.
Comment intake ignores the form's feature list and uses the default scope.
If the first lock read finds another owner, there is no state. The writer
can post again on the same issue when the lock is free. Otherwise, the
controller saves the intake and comment ID before it tries to create the lock.
If it loses that race, it cancels the saved lifecycle. The writer must use a
new issue. The controller acquires the
build lock before reading the spec. It checks the entire published tree
even if `policy.preflight` is off. That switch controls only the code scan,
coverage measurement and dependency preflight. Only a writer can approve,
revise or cancel. A successful approval hands off to decomposition. The
controller then runs the execution stages, as the paragraphs below describe.
Build validation, convergence review, and manifest publication are
implemented. Comment intake is available in the spec-enabled control
repository. A comment build stays active without a label; closing the issue
cancels it.

```mermaid
flowchart TD
  Start["Writer starts a build by label or /sdlc build"] --> Lock{"Build lock available?"}
  Lock -->|No| Busy["Refuse and identify the owner"]
  Lock -->|Yes| Freeze["Freeze spec, manifest, constitutions and base"]
  Freeze -->|Invalid baseline| Invalid["Blocked: human repairs the default branch"]
  Freeze --> Scope["Compute scope and the baseline test lists"]
  Scope -->|Empty, too large or impossible retirement| Refuse["Refuse before build jobs and explain why"]
  Scope -->|Code preflight enabled| Preflight["Baseline code scan and coverage"]
  Scope -->|Code preflight disabled| Plan
  Preflight --> Plan["Propose build plan, dependency pins and test grants"]
  Plan --> Approve{"Writer approves the exact plan and grants?"}
  Approve -->|Revise| Freeze
  Approve -->|Approve vN| Frozen{"Frozen inputs unchanged?"}
  Frozen -->|No| Stale["Blocked: use /sdlc revise to freeze again"]
  Frozen -->|Yes| Tasks["Decompose with exact scope coverage and a removal task for each retired ID"]
  Tasks -->|Recheck frozen inputs for each job and result| Code["Implement code and tests; specs are read-only"]
  Tasks -->|Over the task limit| Budget["Blocked: build limit reached. Restrict the scope and use /sdlc revise"]
  Code -->|Frozen input changed| Stale
  Code -->|Over a job, file or byte limit| Budget
  Code -->|Spec defect| Defect["Block and suggest text for a spec change issue"]
  Code --> Commit["Commit the current manifest with edits, or alone when the first task needs no edit"]
  Commit --> Gates["Scan, security, tests, coverage and traceability"]
  Gates -->|Pass| Docs["Update documentation"]
  Docs -->|New changes| Commit
  Docs -->|No changes| Review["Review and check convergence"]
  Gates -->|Failure| Repair{"Repair within budget?"}
  Review -->|Gaps| Repair
  Repair -->|Yes| Code
  Repair -->|No| Block["Blocked for human action"]
  Review -->|Pass| Publish["Recheck frozen inputs and publish the build PR"]
  Publish -->|Human review and merge| Record["Verify merge and manifest; record the build"]
```

**Freeze.** At intake, bind `baseSha`, `specSha` (the default branch head),
`specHash`, `manifestHash`, and the constitution hashes. Validate the entire
spec set. Validate any manifest and require its `specSha` to be an ancestor
of `baseSha`. Before moving the base at approval, whenever the default branch or
the trusted revision moves, on every result of a job, at integration, and
before publication, call `assertFrozen` against the proposed baseline.
Recompute the spec, manifest, and constitution hashes. A code-only change can
move the base. A different frozen input blocks the build: "the spec changed
since the freeze; use /sdlc revise". The check runs before the controller
reads a result. It applies to a passing result, a failed run and an
interrupted checkpoint alike. The controller accepts none of them after a
change and blocks the build.

The controller stores the source `constitutionHash` and a separate
`controlConstitutionHash`. The plan hash includes `buildHash`, a digest of
the frozen inputs, scope, references, conflicts and request. The writer
approves this hash through the exact plan version. The controller copies
`planPolicy.mutableTests` into `build.grants` only at approval. It rechecks
the baseline files and conflicts before it moves the base. A retirement
has no text at `specSha`; the plan shows the retired ID and tombstone hash.

**Scope.** With no manifest, select every active requirement. Otherwise,
compare each current content hash with `built[ID]`. A missing entry means
added. A different hash means modified. A built ID now retired needs
retirement. A different feature `planHash` or `bodyHash` requires rework.
Include all active requirements of each reworked feature in traceability.
Apply the feature list to this scope. Refuse an empty scope. Never truncate.
If the scope or plan exceeds its limit, say "restrict the scope by feature".
If one feature is too large, say "split the feature". Enforce task, job,
file, and byte limits at decomposition and during execution, as the
[budgets](#build) paragraph below describes.

**Baseline tests.** Parse the base tree at freeze. Decision D7 gives edit
authority by whole file. A file is *automatic* when it has an annotation on
**every** leaf and all its IDs are in the modified or retired sets. It is
*removable* when all its IDs are retired. The freeze stores both lists as
`build.automatic` and `build.removable`, and the plan hash covers them. A
mixed file (an unannotated leaf or an ID outside those sets), an orphan file
and the test file of a rework-only feature stay immutable. To permit edits
to one of them, a writer must grant it in `mutableTests`, bound by the build
plan hash. Each grant must name an existing baseline test file. List
conflicts in the plan. Require a grant or a separate file split before
approval. Refuse a retirement that no grant can satisfy before any build job
runs. A grant makes the whole file editable but never allows deletion. Allow
deletion only for a removable file, because then all its requirements are
retired. Approval derives the lists again from the current baseline and
refuses a difference. Every job and the publication use the frozen lists. A
baseline test that changed after the freeze needs `/sdlc revise`. New test
files are not baseline tests. They stay free, with one requirement ID for
each file.

**Execution.** After approval, the build runs the profile stages `decompose`,
`code`, `scan`, `security`, `test`, `validate`, `document` and `review`. The
`validate` stage requires the tests job and the build-only traceability job.
Build-specific agent roles use a trusted overlay and `specInputs` in
`.sdlc-context.json`. That object holds the bounded in-scope feature files
and the constitution at the frozen snapshot, marked as untrusted data. The
worker derives the spec and manifest hashes from its own checkout before it
shows any text to an agent. If they differ from the frozen values, or the
constitution is absent, it refuses to start. The controller checks the
snapshot again whenever the default branch moves and on every result.
`specs/**`, `.specify/**` and the manifest are read-only in every stage,
and the shared path checker enforces this for every proposal. Decomposition
must cover the added, modified and retired IDs exactly. A retired ID needs a
removal task, which is a task whose `requirementIds` name retired IDs only.
The controller derives this from the frozen `scope.retired` before it links a
task issue or starts a job, never from a title or a description. A task that
names a retired ID together with another ID is rejected, even when the IDs of
all tasks are exact. Several live IDs can share a task, and so can several
retired IDs. Each job binds the registered plan, the frozen `specSha` and
`specHash`, the workflow revision and the source commit, so new code makes
older evidence stale. A pause or an interruption invalidates the job. The
controller accepts no later result of that job.

**Budgets.** `policy.spec.build.maxTasks`, `maxJobs`, `maxFiles` and
`maxChangeBytes` replace the delivery limits for a build only. Delivery and
spec changes keep the global limits. The controller checks tasks at
decomposition, jobs before each dispatch (the count includes every plan
version), and files and bytes for each result and at publication. The worker
applies the file and byte limits when it collects changes. A breach makes
`collect` replace the seeded checkpoint with a stop-only result and exit with
code 0: `blocked`, the limit, the count or size, no changes and no agent text.
The agent's own report cannot carry that field. The controller accepts the
stop, from a passing or a failed run, only for the current job of a build
stage that can change files, after the freeze check, and only while the value
is above the limit of the current policy. It records no failure, keeps no
checkpoint and starts no job. A stop that fails these checks follows the
ordinary failure rules. The controller never truncates, merges or defers a
requirement to fit. A build that exceeds a limit stops as `blocked`, with a
status that starts `Build stopped` and names the limit. `/sdlc retry` cannot
continue it. Restrict the scope by feature and use `/sdlc revise <feedback>`.
The job count does not reset, so a maintainer must first raise
`policy.spec.build.maxJobs` after a jobs stop. The schema maximum is 100
jobs. After that, cancel the build and start a new one with a smaller
feature list.

**Spec defects.** An agent that finds a contradictory or infeasible
requirement returns `blocked` with the `spec_defect` category. The
controller blocks the build and adds suggested text for a new spec change
issue to the recovery comment. It does not create the issue, edit a spec or
amend the build. After a human merges the spec change, a writer uses
`/sdlc revise <feedback>` to freeze the new snapshot.

**Traceability.** Treat dynamic test names, loops, test-producing helpers,
imported tests, unsupported constructs, and duplicate qualified names as
incomplete annotation coverage. Match each leaf by path and qualified name
(enclosing `describe` names plus the test name) to exactly one passing Node
reporter result. Reject missing or ambiguous results, skipped or `todo` tests,
unattached annotations, unknown IDs, and new unannotated tests. Check against
the effective post-build set, including unchanged work outside a partial
build. A retirement outside the partial build remains debt if the ID is
still in the manifest. Each active in-scope ID, including rework, needs a
passing test. No retired ID in that build may retain an annotated test in
the candidate test tree.

The gate proves a link, not that the test checks the right behavior. Test
results are not independent of the test process. Human review of tests remains
necessary. The validation evidence stores `traceability.tests` (ID to path
and qualified name) with the job, run, head, spec hash, plan hash, and build
hash. The entire traceability receipt has a 24,000-byte limit. Review evidence
stores the accepted advisory `trace`. The controller checks that every trace
path exists in the candidate commit and that each gap names an in-scope ID.
Each active ID must have both code and test paths. A retired ID still needs
a trace entry, but its path lists can be empty if the removal leaves no paths.
Gaps use the existing `maxRepairs` bound. Traceability does not replace coverage.

**Publication.** Regenerate the manifest in `applyChanges` for each accepted
change set, including repairs. Include its bytes in the replay digest and
expected tree. The first accepted coding result of a nonempty approved build
commits the manifest alone when the agent proposes no changes. This applies
to rework, retirement-only and modified-only scopes. Later empty results do
not write. Run the gates on that commit. Publish
`agentic/build-<N>-v<K>` with the snapshot link, scope, trace summary, change
records, evidence, and cost. The records cover the whole spec snapshot since
the previous manifest, not just the selected features. If A and B have new
records and A merges before B builds from the same spec, A lists both records
and B lists none. This does not change per-requirement debt. Record
`Built from spec <specSha>` only after
verification. Close the task issues and reconcile pending effects. The
worker compares a candidate's manifest with the hash recorded for that head.
Baseline validation still compares against the frozen manifest, so the new
manifest cannot hide unbuilt work or change baseline test authority.

**Feedback on a build PR.** With `prFeedback` configured, a writer can post
`/sdlc address rN` on the build issue while its PR is open. `autoRound` does
not apply. A repair uses the
original owned draft PR only. It must change files on the verified gated
head. The controller regenerates the manifest in the same commit, records
the pending push before it moves the branch, and repeats all six gates on
the new head. Publication checks the freeze, the exclusive lock, D7 test
authority and the draft at that head. It then adds a new review and a new
`SDLC / Complete` check before the PR is ready again. It never opens a second
PR. Triage sees the findings, a repair sees the accepted fixes, and the
traceability job rechecks the round binding. Other contexts omit the round.

**Debt and tags.** Scheduled reconciliation computes debt from the default
branch with the same per-requirement and per-feature comparisons. After a
partial build the global hash can match while other work remains. Update
one comment on `policy.spec.build.statusIssue` if configured. Otherwise
post nothing. Never start a build. For an explicitly approved, enabled
release tag, save the intent first. Create an annotated tag at the verified
merge commit. Reuse the same tag on retry. Stop if it points elsewhere. An
unnamed build uses `issue-<N>-v<K>` as its tag name.

### Pipeline profiles

[Pipeline profiles](../src/profiles.ts) define the stage order, worker types,
preflight, synthesized work and publication gates. Intake starts `delivery`,
and it starts `spec_change` in spec mode. The `build` column describes the
stages. The controller runs each stage from `decompose` through `review`
before it publishes an eligible build.

| Step | `delivery` | `spec_change` | `build` |
| --- | --- | --- | --- |
| Preflight | Code scan and coverage when `policy.preflight` is on | Always: deterministic spec baseline check, stage `validate` | Always: snapshot, scope and baseline test lists. Code scan and coverage when `policy.preflight` is on |
| `research` | Delivery plan | Requirements and plan | Approach, dependencies and grants |
| Approval | Requester or writer | Requester or writer | Writer |
| `decompose` | Agent | One controller task, no sub-issue | Agent, exact scope coverage and a removal task for each retired ID |
| `code` | Implementation | Prose and `plan.md` | Code and tests |
| `scan` | CodeQL, audit and secrets | Secrets only | Same as delivery |
| `security` | Agent | Not selected | Agent |
| `test` | Agent | Not selected | Agent |
| `validate` | Tests and coverage | Deterministic spec check | Tests, coverage and traceability |
| `document` | Agent | Not selected | Agent |
| `review` | Review | Analyze | Review and convergence |
| Publication | Feature PR | Spec PR | Build PR |

Use the existing stages. Each selected gate requires an authenticated
success for the registered job, kind, approved plan, trusted workflow
revision, source commit, and applicable snapshot. A skipped, missing, stale,
or wrong-kind result does not pass. A new head or snapshot invalidates prior
evidence. Keep gate evidence in the PR, the `SDLC / Complete` check, and state.

The worker resolves a role from the trusted control checkout. It reads
`control/.github/agents/<stage>.<kind>.agent.md` first. If the file is absent,
it reads `control/.github/agents/<stage>.agent.md`. It writes the selected
instructions to `.sdlc-persona.md` in the workspace. A missing kind means
`delivery`. Analyze and convergence use `review`, not new stages. A spec
change uses `validate` for the `spec-check` command, not the test suite. Its
baseline preflight is also a `validate` job, with the purpose
`baseline_preflight`. It never starts the `scan` jobs or the `coverage` job.

The checks workflow verifies its `kind` input against registered state before
selecting jobs. For `scan`, the worker selects individual audit and secret
scan jobs. For `validate`, it selects the validator. The result job checks
the required job conclusions and returns the verified kind. The controller
checks the kind again and requires a successful job for each selected check,
including each scanner in the matrix. A target also needs the Reader job.
The build profile requires successful tests, coverage, and traceability.

## Authority

### Path matrix

Entries name the stages that can propose changes, not publication rights.
Only the controller publishes accepted changes. The delivery column records
the original verdicts before the new `.specify` protection.

| Path | `delivery` agents | `spec_change` agents | `build` agents | Controller-derived writes |
| --- | --- | --- | --- | --- |
| Unprotected application and vendor paths | `code` | No | `code` | No |
| New tests | `code`, `test` | No | `code`, `test`, one ID per file | No |
| Baseline tests | Immutable | No | Whole files that the freeze lists as automatic, and files that the approved plan grants. Deletion only of a removable file | No |
| `docs/**`, `README.md` | `code`, `document` | No | `code`, `document` | No |
| `specs/<feature>/**` except derived files | `code` if unprotected | `code`, approved features and closed list only | No | No |
| `specs/*/requirements.json`, `specs/changes/**` | `code` if unprotected | No | No | Spec changes only |
| `.sdlc/build-manifest.json` | Protected | No | No | Build PR only |
| `.specify/**` | Not protected in the original policy | No | No | No, human only |
| `.github/**`, policy and controller source | No | No | No | No, human only |

Protect `.specify` by case-insensitive prefix, including nested dot paths.
The control repository treats movement there as trusted-path movement.
`specs/**` and exactly the derived `.sdlc/build-manifest.json` are not trusted
workflow changes. Other `.sdlc/**` paths remain trusted. Validate the manifest
separately at freeze. For a target, check its own constitution as well as
the control repository's `.specify` revision used by the job.

### Command and authority matrix

Use the [command table](../src/commands.ts) for authorization and the status comment's controls. Check
kind, role, and phase before any effect. Reject a missing entry. "Writer"
means a repository writer. Each command needs a new, unedited human comment.

| Command | `delivery` | `spec_change` | `build` |
| --- | --- | --- | --- |
| `/sdlc approve vN` | Requester or writer | Requester or writer | Writer |
| `/sdlc revise <feedback>` | Requester or writer | Requester or writer, also in `pr_open` | Writer |
| `/sdlc amend <feedback>` | Requester or writer, writer for trusted baseline or maintainer prerequisites | Use `revise` | Use `revise` |
| `/sdlc approve-amendment vN`, `/sdlc reject-amendment vN` | Requester or writer, writer when required | Unsupported | Unsupported |
| `/sdlc pause`, `/sdlc cancel` | Requester or writer | Requester or writer | Writer |
| `/sdlc resume`, `/sdlc retry` | Writer | Writer | Writer |
| `/sdlc address rN` | Requester or writer | Requester or writer | Writer |
| `/sdlc propose-maintenance RECOVERY-ID HASH` | Writer | Unsupported | Unsupported |
| `/sdlc build [name]` | Reject | Reject | Writer at intake only, never on an existing lifecycle |

The build requester is the writer who started the build, not necessarily
the issue author. A non-writer's build command gets no reply or state change.
Bind a valid start to the open issue's title and body at that time. Reject
`build` on an existing lifecycle, even when paused. Never interpret it as
`resume` or `retry`. On a registered target, the controller ignores mismatched
comment receipts without a reply. A target writer's refused build command gets
the same `Command rejected` reply as in the control repository.

The table covers existing records. A writer can revise or cancel a refused
build. For `spec_baseline_defect`, a writer can also retry the freeze after
a human repairs the default branch. Only a spec change allows revision
in `pr_open`. The controller records the feedback and PR number before
closure. It checks the bot, marker, repository, branch, base and exact head
again on recovery. It resumes the same revision after a confirmed closure
without releasing locks. A merge takes precedence over supersession.

### Lock recovery and publication

1. Save the desired lock paths in `locks.desired` by compare-and-swap before
   acquisition. Take the build lock at intake and existing feature locks at
   approval. A new feature needs no lock. Check that its prefix is unused.
   Limit feature locks to `maxFeatures` for each repository or target.
2. Acquire in sorted order. Record `locks.acquired` after each success.
   Only a confirmed existing file can indicate contention. Check create
   conflicts such as HTTP 409 or 422 against the actual file. On contention,
   name the holder, release newly taken locks, and reject without waiting.
   Release newly taken locks on any rejected approval. Rethrow transient
   errors without consuming approval. Never assume ownership on a read error.
3. Reconcile desired paths, acquired paths, and files on each tick. Complete
   or undo interrupted work. Recompute the set at the next approval after
   revision. Release dropped paths. An unpublished allocation returns to
   the pool only if it never reached the default branch.
4. Before creating a PR, save `publishIntent` with `branch` and `headSha`.
   Include the kind in the PR ownership marker. An intent without `prNumber`
   means `uncertain`. Look up the exact branch, marker, base, and head before
   retrying or releasing. Do not duplicate a PR, review, or check.
5. `shouldRelease(phase, publicationState)` keeps locks for an active owner
   and for `open` or `uncertain` publication, even after cancellation. Release
   on `merged` or `closed`, or for a terminal owner with `none`. A superseded
   PR does not end a revised lifecycle. The scheduled reconciler checks the
   owner before deleting with the file SHA. A missing file is already released.
6. Credit a merge only after verifying the owned PR, expected base branch,
   gated head against the merged head, and merge SHA. For a build, also
   compare the merged manifest with the gated manifest. An outside push
   does not qualify. Record the verified merge SHA.

### Recovery and trust boundaries

| Category | Meaning | Action |
| --- | --- | --- |
| `spec_defect` | The spec is contradictory or not feasible. | Block the build. Suggest text for a new spec change issue. The controller creates no issue. Do not edit the spec in the build. |
| `spec_conflict` | Two spec changes overlap. | Identify the affected feature. Reject stale approval or block publication and require revision. |
| `spec_baseline_defect` | The spec set on the default branch is invalid. | Block and identify the rule and path. A human repairs the branch. A writer uses `/sdlc retry` to check again. |

The [recovery matrix](operations.md#recovery-matrix)
defines routing and attempt limits. For either new kind, an approval conflict
or an ungranted decision blocks with `/sdlc revise` rather than an automatic
amendment. Maintenance cannot repair the constitution, specs, or derived files.

### Spec and build threat model

The tests below check the controller and tool boundaries with local fixtures or
mocked GitHub responses. They do not prove that the model ignores all embedded
instructions or that a repository has installed the required rules.

| Threat | Control and limit | Regression evidence |
| --- | --- | --- |
| Spec text gives instructions to a later build agent | Mark frozen inputs as untrusted data. Reject hidden control characters. The analyze role and human review check the text. Path rules and the approved plan, not the text, grant write authority. | [Build](../test/build.test.ts): “the agent context holds only the frozen in-scope spec files and the constitution, as untrusted data”; [Spec](../test/spec.test.ts): “parse every clarification and reject markers at publication, but reject hidden controls at any level.” |
| An agent or human substitutes derived files or hashes | The controller alone writes derived files in a lifecycle. For human edits, `spec:derive` regenerates them; `spec:check` and `CI / Spec` compare exact bytes and preserve published tombstones against the base. | [Worker](../test/worker.test.ts): “offline worker detects a stale edit, derives only changed files and checks against the published commit”; [Spec](../test/spec.test.ts): “snapshot checks the complete set, exact stored bytes, and publication level”; [Workflows](../test/workflows.test.ts): “the target CI / Spec action uses the pinned checker and rejects a missing constitution.” |
| A hand-edited manifest claims a spec hash or `built` entries that did not pass gates | Validate the manifest schema and `specSha` ancestry. The controller writes the manifest, verifies replay bytes, and compares the merged manifest to the gated manifest before release credit. **Accepted residual risk:** Freeze does not attest to the writer of a schema-valid manifest on the default branch. [CODEOWNERS](../.github/CODEOWNERS) lists `/.sdlc/`. A repository ruleset that requires code-owner review must enforce it. An administrator must enable that ruleset before enabling spec mode; this is a live-enable prerequisite for [#19](https://github.com/dav1dc-github-cs-org/agentic-sdlc-spec-prototype/issues/19). | [Controller](../test/controller.test.ts): “invalid provenance, no debt, and impossible or oversized test grants stop before dispatch”; [GitHub](../test/github.test.ts): “a manifest-only build commit replays the generated bytes and rejects a substituted tree” and “a maximum-scope build reuses an interrupted publication and credits only the same gated manifest.” |
| A substituted snapshot, a spec merge during a build, or an old plan makes a result stale (R18) | Bind jobs and plans to the freeze. `assertFrozen` checks spec, manifest, and source and control constitution inputs before approval, result acceptance, integration, and publication. Gates bind evidence to the candidate head. **Open gap ([#53](https://github.com/dav1dc-github-cs-org/agentic-sdlc-spec-prototype/issues/53)):** `assertFrozen` does not run in `pr_open` or at merge recognition. If a spec merges after a build PR opens, merge reconciliation still credits the build. Its manifest records the old `specSha`, and the new spec changes show as build debt. | [Build](../test/build.test.ts): “a worker refuses spec inputs that differ from the freeze and never cuts an oversized set”; [Controller](../test/controller.test.ts): “spec and constitution changes reject a completed build result before any write,” “a moved manifest rejects every build result: accepted, interrupted checkpoint, budget stop and failed run,” and “build validation binds traceability to the job, candidate, freeze, and approved plan.” These checks do not cover freshness at merge. |
| A lock stays after interruption, releases while a PR can merge, or has an invalid or different owner | Save lock and publication intents before side effects. Check the real owner and file SHA. Reconcile interrupted attempts and retain locks while publication is open or uncertain. By design (epic §5.9), cancellation leaves an open PR mergeable; a human must close or merge it before release. Optional automatic closure is tracked in [#54](https://github.com/dav1dc-github-cs-org/agentic-sdlc-spec-prototype/issues/54). | [Locks](../test/locks.test.ts): “publication disposition controls release in every phase”; [GitHub](../test/github.test.ts): “target lock creation omits sha, checks conflicts and deletes only the observed control file”; [Controller](../test/controller.test.ts): “a replaced build lock stops result acceptance and is not deleted by the old owner,” “publication intent survives interruption before PR creation and cancellation keeps the lock until closure,” and “a merge interrupted before lock deletion finishes cleanup before it becomes quiescent.” |
| Two plans allocate IDs for one feature, or cancellation leaves ID gaps | Allocate under the feature lock after checking the base again. An unpublished allocation does not reserve an ID on the default branch. Published IDs and tombstones are never reused; gaps do not permit reuse of published IDs. | [Controller](../test/controller.test.ts): “a competing owner prevents allocation and a feature created after preview cannot be claimed” and “a rejected revision keeps the original lock but not the previous allocation or the newly acquired lock”; [Spec](../test/spec.test.ts): “retired IDs cannot return even if the candidate drops its tombstone.” |
| Repeated build starts or repairs consume compute | Require writer intake and one build lock per repository. Apply job, change, and repair budgets. A successful spec change without repairs uses three agent jobs: research, write, and analyze review. This is a cost baseline, not a daily quota. | [Locks](../test/locks.test.ts): “concurrent label and comment build starts have one holder, independent of issue count and feature locks”; [Controller](../test/controller.test.ts): “an exhausted build budget stops the lifecycle without truncating the scope, and a revision under a raised limit continues”; [Profiles](../test/profiles.test.ts): “registered profiles select the ordered work, synthesized steps, and exact publication gates.” |
| A non-writer applies a label or uses a command; an issue author claims build authority | Check writer permission for label and build comment intake. Bind the comment-started build to its verified writer, not the issue author. Check role, kind, and phase before processing a command. | [Controller](../test/controller.test.ts): “only a matching, authorized build event can acquire the lock in spec mode,” “comment intake ignores non-writers, edited or deleted comments, closed issues and disabled spec mode,” and “a stored build saves a command rejection before returning in disabled spec mode”; [Commands](../test/commands.test.ts): “command authority and displayed controls cover all registered kinds, roles and phases.” |
| A worker forges or widens a `mutableTests` grant | The writer approves exact paths in the hashed plan. Check the grant against the frozen baseline. A grant does not permit a deletion that the retirement rules forbid. | [Controller](../test/controller.test.ts): “a build rejects agent replacement references, unregistered grants, and changes after the plan was hashed”; [Build](../test/build.test.ts): “D7: only a file whose every requirement is retired can be deleted, and a grant never adds that right.” |
| A tag has an unsafe name, conflicts with an existing tag, or repeats after a partial write | Tagging defaults off. Check the Git name rule at intake. After a verified merge, persist the release intent and reuse only the exact existing annotated tag. Do not overwrite another tag. | [Controller](../test/controller.test.ts): “comment and label intake refuse release names that are not valid Git tags before the lock” and “manifest-only rework passes current-head gates and reconciles verified release effects”; [GitHub](../test/github.test.ts): “a build tag is annotated, refuses conflicts and reuses a tag after a lost ref response.” |
| Someone edits or substitutes records on `sdlc-state` | Require the [state branch rules](operations.md#3-protect-branches). State readers check identity, schema, and size; writes use the observed content SHA. Compare-and-swap prevents lost updates, not changes by an actor who can bypass the rules. | [GitHub](../test/github.test.ts): “state reads validate identity and reject corrupt or oversized data” and “state writes carry the prior content SHA for compare-and-swap”; [Targets](../test/targets.test.ts): “foreign state lives under the target in the control repository and cannot be swapped across targets.” |
| A target constitution moves or a target enters spec mode without consent | Require both the control spec policy and the target's `spec: true`. Recheck the target's source constitution independently of the control revision. | [Reconcile](../test/reconcile.test.ts): “intake starts the kind that the policy and the target entry select”; [Targets](../test/targets.test.ts): “a registered target must replan after its own frozen constitution moves, independent of control drift.” |
| The control repository `.specify` used by a target build changes | Record and recheck a separate control constitution hash. Target constitution checks alone do not cover the control assets. | [Controller](../test/controller.test.ts): “approval compares all frozen inputs before adopting the base, and a revision freezes again” and “spec and constitution changes reject a completed build result before any write.” |
| Candidate code supplies false per-test results | Require one-to-one trace records for passing leaves and reject missing, duplicate, skipped, and todo results. **Accepted residual risk (R15):** candidate code can influence the report. Human review of tests remains necessary. | [Traceability](../test/traceability.test.ts): “rejects missing, duplicate, skipped, todo, truncated and wrong-path runtime records” and “the Node reporter matches qualified names across files and excludes output from tests.” These tests do not attest to a report from hostile candidate code. |

### Human spec edits

1. Start from the published branch. Edit the feature files, not the
   derived JSON. Keep `.specify/memory/constitution.md` in the repository.
2. Run `npm run spec:derive`. This writes only changed `requirements.json`
   files. A removed requirement keeps its last published hash in `retired`.
   Keep the feature directory, spec, and plan even after the last retirement.
3. Run `npm run spec:check`. Correct each `rule path:line` diagnostic.
   Commit the edited files and regenerated files together.

Both commands use local files and Git objects. The default base is `HEAD`
before the edit. An initial tree without a commit has no published IDs.
For a branch with unpublished commits, use the same published base for
both commands. For example, with an up-to-date local `origin/main`:

```sh
base=$(git rev-parse origin/main)
npm run spec:derive -- --base "$base"
npm run spec:check -- --base "$base"
```

For a target, run these commands in the trusted control checkout. Add
`--source ../target` after `--` and get the base with
`git -C ../target rev-parse origin/main`. Use the target's default branch
if it is not `main`. The tools use the control policy's `spec` limits
or the schema defaults if that section is absent. This does not enable
spec mode.

`spec:check` reads the entire snapshot and writes nothing. It compares
the exact derived bytes, including all published tombstones. It checks
the manifest schema if the manifest exists. Build freeze checks provenance
separately. The default level is `publication` for checks and `draft` for
derivation. `npm run spec:check -- --level draft` permits clarification
markers during editing. Publication rejects them.

In the control repository, `CI / Spec` uses the event base commit's tools and policy for changes to
`specs/**`, `.specify/**`, or `.sdlc/**`. It checks the proposed PR merge
or merge group against that base. This catches conflicts between otherwise
valid changes. A missing base commit fails the job. Check the whole
snapshot again before each new spec change or build. See
[branch protection](operations.md#3-protect-branches).

In an opted-in target, `CI / Spec` checks every PR and merge group. It uses
the pinned control action and the target event base for published records.
See [target spec files](operations.md#target-spec-files).

Jobs with separate checkouts use the same read-only check:

```sh
node control/src/worker.ts spec-check --source source --baseline baseline --base "$BASE_SHA"
```

Pass the full 40-character commit SHA. Omit `--baseline baseline` if
`source` contains that commit. The worker reads the committed records,
not uncommitted edits in `baseline`.

Treat issues and spec text as untrusted data, never as permissions. Only
policy and approved grants authorize work. Workers have no publishing
credentials. Only the controller holds the publishing App token. Never run
candidate code with it. Human review remains mandatory for specs, code,
and tests. The build gates support Node.js and TypeScript. No threshold
changes, automatic approvals, automatic builds, or automatic merges apply.

## Pilot and open questions

Use **three agent jobs** as the cost baseline for a successful spec change
without repairs: research, write, and analyze review. Count retries separately.
The pilot compares this baseline with a possible single-pass proposal.

| Epic question | Disposition |
| --- | --- |
| 1. First constitution | A human writes or approves it in the target before enablement. No automatic adoption. |
| 2. Spec amendments | Deferred. Use revision in this release. |
| 3. Single-pass proposal | Deferred until the pilot measures the three-job baseline. |
| 4. Full rebuild | Deferred pending pilot data. Use incremental builds. |
| 5. Generated release notes | Deferred. Keep change records as the source. |
| 6. Different models by role | Deferred. Record observed models and keep independent deterministic checks. |
| 7. Multiple applications | Use one spec set per repository. Defer multiple sets. |
| 8. Dependency pins | Put exact pins in the approved build plan. Keep design rationale in `plan.md`. |
| 9. Hub issue for builds | Rejected for this release. Use a Build issue directly. |

Defer requirement-level merging. Keep features small and measure lock
contention and stale builds during the pilot. No live pilot or repository
setting change is part of this design record.
