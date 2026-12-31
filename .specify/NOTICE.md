# Spec Kit notice

The templates and prompts in this directory are adaptations of
[GitHub Spec Kit v1.5.1](https://github.com/github/spec-kit/tree/76b80b5f439b7413978c2b28c752a09f92918b3e).
Copyright GitHub, Inc. See the [MIT license](LICENSE).

The [lock file](spec-kit.lock.json) lists the source path, SHA-256 of the
complete upstream file, SHA-256 of the local file, and changes for each entry.
Local paths start at `.specify/`. The requirements checklist comes from the
Markdown block in `templates/commands/specify.md`, not the generic checklist
template. Both local adaptations of that command use the same upstream hash.

The [project constitution](memory/constitution.md) is local policy, not an
upstream file. Humans review changes to it separately from template upgrades.
The prompts are reference text for agent roles, not executable commands.

For an upgrade, use one reviewed PR. Resolve the release tag to a commit in
`github/spec-kit`. Compare each source with the previous version. Review the
license and each adaptation. Update the tag, commit, notice, notes and hashes
in the same PR. Hash the exact file bytes, including line endings. Run
`npm run verify`. The tests check the local snapshot without network access.
