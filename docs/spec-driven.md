# Spec-driven development

This is the design for the [Spec Kit variant](https://github.com/dav1dc-github-cs-org/agentic-sdlc-spec-prototype/issues/1),
not an installation guide. A change request produces a spec PR. A separate
BUILD produces a code PR from a fixed spec snapshot. Humans approve the plans
and merge the PRs. A spec merge does not start a build.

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
There is no `tasks.md` and no global index. Changes to different features
write different files.

- Use the creating issue number as the feature number. Use decimal digits
  with leading zeros to a minimum width of three. Never truncate: `12` becomes
  `012`, and `1234` stays `1234`. Use a lowercase, hyphen-separated slug,
  for example `012-read-note`. One issue can create at most one new feature.
  Reject a prefix that already exists, even with a different slug.
  [Spec Kit feature creation](https://github.com/github/spec-kit/blob/main/scripts/python/create_new_feature.py)
  accepts numeric prefixes of at least three digits. Gaps are valid.
- `REQ-<feature>-<NNN>` uses the exact feature prefix and a positive,
  three-digit number within that feature, starting at `001`. For example,
  `REQ-012-001` belongs to `012-read-note`. Never wrap or reuse a published
  number. `NEW-<n>` is a proposal placeholder, not a published ID.
- An optional partial-build list has 1 to 50 positive decimal feature numbers
  separated by commas. Trim spaces around each number. For example, `12, 15`
  selects `012` and `015`. Empty elements, ranges, and slugs are invalid.
  Omit the list to consider all features.
- An optional release tag is `build/<name>`. The entire name must match
  `^[A-Za-z0-9._-]{1,40}$`. The same name rule applies to `/sdlc build [name]`.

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

The [upstream spec template](https://github.com/github/spec-kit/blob/main/templates/spec-template.md)
puts acceptance scenarios under user stories. It does not link them to
individual requirements. This adaptation replaces each functional requirement
bullet with a level-four heading and puts the scenarios under that heading.
The [plan template](https://github.com/github/spec-kit/blob/main/templates/plan-template.md)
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
Follow it with the approved rationale and a delta table in ID order.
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
    "node": "24.8.0",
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
unless the writer grants the file in the approved build plan.
