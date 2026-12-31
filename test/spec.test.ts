import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { reportSchema, specPolicySchema, type Report } from '../src/contracts.ts';
import { allocate, assertProposalBlocks, prepareSpecPlan, renderProposal, verifySpecWrite } from '../src/spec-proposal.ts';
import { buildScope } from '../src/build.ts';
import { buildManifestPath, changeRecordSchema, checkSpecSnapshot, computeDelta, constitutionPath, deriveRequirements,
  isSpecArtifact, parseSpec, requirementHash, requirementsSchema, scanAnnotations, specHash, validateSpecSet,
  type SpecFiles } from '../src/spec.ts';

const fixture = (name: string) => readFileSync(`test/fixtures/spec/012-read-note/${name}`, 'utf8');
const spec = fixture('spec.md');
const plan = fixture('plan.md');
const published = requirementsSchema.parse(JSON.parse(fixture('requirements.json')));
const prefix = 'specs/012-read-note/';
const id = 'REQ-012-001';
const policy = specPolicySchema.parse({});
function files(markdown = spec, design = plan) {
  return new Map([[prefix + 'spec.md', markdown], [prefix + 'plan.md', design]]);
}
const base = { '012': published };
const text = 'The reader must show the saved note.';
const empty = { added: {}, modified: {}, retired: {}, touchedFeatures: [], planChanged: [], bodyChanged: [] };
const block = spec.slice(spec.indexOf('#### REQ-'), spec.indexOf('## Success Criteria'));
const recordPath = prefix + 'requirements.json';
const predecessor = new Map([[recordPath, fixture('requirements.json')]]);
const source = { requirements: base, specs: { '012': spec }, featureCount: 1 };
const original = { feature: '012', id, text, scenarios: parseSpec(spec).requirements[0]!.scenarios };
const addition = { ...original, op: 'add' as const, id: 'NEW-1' };
function preview(specDelta: Report['specDelta'], overrides: Partial<Report> = {}, limits = policy, issue = 42) {
  const report = reportSchema.parse({ jobId: '42-1', inputSha: 'a'.repeat(40), summary: 'Notes', outcome: 'pass',
    changeType: 'feature', plan: 'Update notes.', specDelta, ...overrides });
  return prepareSpecPlan(report, source, issue, 0, limits).plan.specProposal!;
}

test('preview resolves forward references before hashing, without allocating or rewriting the approved entries', () => {
  const scenarios = [{ given: 'NEW-1', when: 'I read NEW-10', then: 'I see NEW-1' }];
  const first = { ...addition, text: 'Use NEW-10 for NEW-1.', scenarios };
  const entries = [first, { ...addition, feature: '042', id: 'NEW-10' }, { ...addition, id: 'NEW-2', text: 'x'.repeat(1500) }];
  const proposal = preview(entries);
  assert.deepEqual(proposal[0], { ...first, baseHash: null, contentHash: requirementHash('Use REQ-042-001 for REQ-012-003.',
    [{ given: 'REQ-012-003', when: 'I read REQ-042-001', then: 'I see REQ-012-003' }]) });
  const saved = JSON.stringify(proposal);
  const allocation = allocate(base, proposal);
  assert.deepEqual(allocation, { 'NEW-1': 'REQ-012-003', 'NEW-10': 'REQ-042-001', 'NEW-2': 'REQ-012-004' });
  assert.deepEqual(allocate(base, proposal), allocation);
  assert.equal(allocate(base, preview([addition]))['NEW-1'], 'REQ-012-003');
  const moved = { '012': { ...published, retired: { ...published.retired, 'REQ-012-003': published.planHash } } };
  assert.equal(allocate(moved, preview([addition]))['NEW-1'], 'REQ-012-004');
  assert.throws(() => allocate(moved, proposal), /spec changed/);
  assert.equal(JSON.stringify(proposal), saved);
});

test('exact blocks include whitespace, scenarios and the final blank line, but not stories or fenced copies', () => {
  const proposal = preview([{ ...original, op: 'modify', text: 'Read the note.' }]);
  assert.equal(proposal[0]!.baseHash, published.active[id]);
  const blocks = renderProposal(proposal, allocate(base, proposal));
  const expected = block.replace(text, 'Read the note.');
  assert.equal(blocks[0]!.block, expected);
  const candidate = spec.replace(block, expected);
  assertProposalBlocks(candidate.replace('I want', 'Someone wants'), '012', blocks);
  for (const drift of ['Read  the note.', 'Read the note!', 'Read the note. ']) {
    assert.throws(() => assertProposalBlocks(candidate.replace('Read the note.', drift), '012', blocks), /differs/);
  }
  for (const changed of [expected.trimEnd() + '\n', expected.replaceAll('\n', '\r\n'), expected.replace('an empty', 'a blank'),
    '```md\n' + expected + '```\n', '']) {
    assert.throws(() => assertProposalBlocks(spec.replace(block, changed), '012', blocks));
  }
  const retired = preview([{ ...original, op: 'retire' }]);
  assert.equal(retired[0]!.contentHash, null);
  const removed = renderProposal(retired, allocate(base, retired));
  assertProposalBlocks(spec.replace(block, ''), '012', removed);
  assert.throws(() => assertProposalBlocks(spec, '012', removed), /differs/);
  assert.throws(() => assertProposalBlocks(candidate, '012', [...blocks, ...renderProposal(preview([addition]),
    { 'NEW-1': 'REQ-012-003' })]), /differs from approval: REQ-012-003/);
  assert.throws(() => allocate({ '012': { ...published, active: {} } }, retired), /spec changed/);
});

test('matching block bytes cannot turn a modification into an addition or authorize a stale base hash', () => {
  const proposal = preview([{ ...original, op: 'modify', text: 'Read the note.' }]);
  const documents = files(spec.replace(text, 'Read the note.'));
  const wrongOp = preview([{ ...addition, text: 'Read the note.' }]);
  const allocation = { 'NEW-1': id };
  assertProposalBlocks(documents.get(prefix + 'spec.md')!, '012', renderProposal(wrongOp, allocation));
  assert.throws(() => verifySpecWrite(source, documents, wrongOp, allocation, policy), /delta differs/);
  const stale = [{ ...proposal[0]!, baseHash: '0'.repeat(64) }];
  assert.throws(() => verifySpecWrite(source, documents, stale, {}, policy), /delta differs/);
  const maxSpecBytes = Buffer.byteLength([...documents.values()].join(''));
  assert.throws(() => verifySpecWrite(source, documents, proposal, {}, { ...policy, maxSpecBytes }), /spec-bytes/);
});

test('the preview rejects malformed, ambiguous, oversized and conflicting proposals before approval', () => {
  for (const bad of ['# Heading', 'Given a note, When opened, Then read', 'line\nbreak', '\0', 'a\u200bb', 'b\u202ec',
    '[NEEDS CLARIFICATION]', '[NEEDS CLARIFICATION: who?]', 'See NEW-2.']) {
    assert.throws(() => preview([{ ...addition, text: bad }]), Error, bad);
  }
  assert.throws(() => preview([{ ...addition, scenarios: [{ given: 'a, When b', when: 'c', then: 'd' }] }]), /ambiguous/);
  assert.throws(() => preview([{ ...addition, scenarios: [] }]));
  assert.throws(() => preview([addition, addition]), /duplicate-id/);
  assert.throws(() => preview([{ ...original, id: 'REQ-012-002', op: 'modify' }]), /inactive-id/);
  assert.throws(() => preview([{ ...addition, feature: '043' }]), /new-feature-number/);
  assert.throws(() => preview([{ ...addition, feature: '042' }, { ...addition, feature: '043', id: 'NEW-2' }]), /new-feature-number/);
  assert.throws(() => preview([addition], {}, policy, 12), /duplicate-feature/);
  assert.throws(() => preview([{ ...addition, feature: '042' }], {}, { ...policy, maxFeatures: 1 }), /feature-count/);
  assert.throws(() => preview([addition], {}, { ...policy, maxRequirementChars: 10 }), /requirement-length/);
  assert.throws(() => preview([addition], {}, { ...policy, maxProposalChars: JSON.stringify([addition]).length }), /proposal-budget/);
  const full = { '012': { ...published, retired: { 'REQ-012-999': published.planHash } } };
  assert.throws(() => allocate(full, preview([addition])), /exhausted/);
});

test('a fix must add or change a scenario on an affected requirement, not reorder, normalize or delete scenarios', () => {
  const fix = { changeType: 'fix' as const, fix: { symptom: 'Blank note', classification: 'implementation_defect' as const,
    requirementIds: [id] } };
  const modified = { ...original, op: 'modify' as const, text: 'New wording' };
  for (const scenarios of [original.scenarios, [...original.scenarios].reverse(), original.scenarios.slice(1),
    original.scenarios.map(item => ({ ...item, then: '  ' + item.then }))]) {
    assert.throws(() => preview([{ ...modified, scenarios }], fix), /missing-regression-scenario/);
  }
  assert.throws(() => preview([], fix), /missing-request-or-delta/);
  assert.throws(() => preview([addition], fix), /invalid-reference/);
  assert.throws(() => preview([{ ...original, op: 'retire' }], fix), /missing-regression-scenario/);
  const changed = preview([{ ...original, op: 'modify', scenarios: [{ ...original.scenarios[0]!, then: 'Read me' }] }], fix);
  assert.notEqual(changed[0]!.contentHash, published.active[id]);
});

function snapshot(markdown = spec, design = plan) {
  return files(markdown, design).set(constitutionPath, 'Project rules').set(recordPath, fixture('requirements.json'));
}

test('incremental scope uses content and scenario hashes, tombstones, and all active IDs of reworked features', () => {
  const { active, bodyHash, planHash, retired } = published;
  const manifest = { built: active, features: { '012': { bodyHash, planHash } }, planHash,
    scope: { added: [id], modified: [], retired: [], rework: [] }, specHash: specHash(base),
    specSha: 'a'.repeat(40), toolVersions: {}, trace: {} };
  const first = buildScope(base, undefined, undefined, 100);
  assert.deepEqual(first.scope, manifest.scope);
  assert.deepEqual(first.requirements, [{ id, hash: active[id] }]);
  assert.throws(() => buildScope(base, manifest, undefined, 100), /scope is empty/);
  for (const content of [spec.replace(text, 'Show the whole note.'), spec.replace('an empty page', 'a placeholder')]) {
    const records = deriveRequirements(files(content), base);
    const changed = buildScope(records, manifest, undefined, 100);
    assert.deepEqual(changed.scope, { added: [], modified: [id], retired: [], rework: [] });
    assert.deepEqual(changed.requirements, [{ id, hash: records['012']!.active[id] }]);
  }
  const removal = buildScope(base, { ...manifest, built: { ...active, ...retired } }, undefined, 100);
  assert.deepEqual(removal.scope.retired, ['REQ-012-002']);
  assert.deepEqual(removal.requirements, [{ id: 'REQ-012-002', hash: retired['REQ-012-002'] }]);
  for (const planOnly of [false, true]) {
    const records = deriveRequirements(planOnly ? files(spec, plan + '\nChange the design.') :
      files(spec.replace('A note can be empty.', 'A note may be blank.')), base);
    const result = buildScope(records, manifest, undefined, 100);
    assert.deepEqual(result.scope, { added: [], modified: [], retired: [], rework: ['012'] });
    assert.deepEqual(result.planChanges, planOnly ? ['012'] : []);
    assert.deepEqual(result.requirements, first.requirements);
  }
});

test('scope is deterministic, does not truncate, and leaves unselected features in debt', () => {
  const { bodyHash, planHash } = published;
  const feature = (prefix: string, count: number) => ({ bodyHash, planHash, retired: {},
    active: Object.fromEntries(Array.from({ length: count }, (_, i) =>
      [`REQ-${prefix}-${String(count - i).padStart(3, '0')}`, bodyHash])) });
  const records = { '013': feature('013', 1), '012': feature('012', 100) };
  assert.throws(() => buildScope(records, undefined, undefined, 100), /restrict the scope by feature/);
  assert.throws(() => buildScope({ '012': feature('012', 101) }, undefined, undefined, 100), /split the feature/);
  const first = buildScope(records, undefined, ['012'], 100);
  assert.equal(first.requirements.length, 100);
  const partial = { built: records['012'].active, features: { '012': { planHash, bodyHash } }, planHash,
    scope: first.scope, specHash: specHash(records), specSha: 'a'.repeat(40), toolVersions: {}, trace: {} };
  const debt = buildScope(records, partial, undefined, 100);
  assert.deepEqual(debt.scope.added, ['REQ-013-001']);
  const reversed = { '012': { ...records['012'], active: Object.fromEntries(Object.entries(records['012'].active).reverse()) },
    '013': records['013'] };
  assert.deepEqual(buildScope(reversed, undefined, ['012'], 100), first);
  assert.deepEqual(buildScope(reversed, partial, undefined, 100), debt);
});

test('snapshot checks the complete set, exact stored bytes, and publication level', () => {
  const check = (input: SpecFiles) => checkSpecSnapshot(input, policy, { base: predecessor }).issues;
  assert.deepEqual(check(snapshot()), []);
  assert.deepEqual(check(files()), [{ rule: 'missing-constitution', path: constitutionPath, line: 1 }]);
  const missing = snapshot();
  missing.delete(recordPath);
  assert.deepEqual(check(missing), [{ rule: 'missing-requirements', path: recordPath, line: 1 }]);
  const other = snapshot().set('specs/013-other/spec.md', spec.replace(id, 'REQ-013-001'));
  assert.deepEqual(check(other), [{ rule: 'missing-plan', path: 'specs/013-other/plan.md', line: 1 }]);
  other.set('specs/013-other/plan.md', plan.replace(id, 'REQ-013-001')).set('specs/013-other/requirements.json', '{}');
  assert.deepEqual(check(other), [{ rule: 'stale-requirements', path: 'specs/013-other/requirements.json', line: 1 }]);
  for (const [input, rule, path, line] of [
    [snapshot().set(recordPath, JSON.stringify(published)), 'stale-requirements', recordPath, 1],
    [snapshot().set(prefix + 'tasks.md', ''), 'artifact', prefix + 'tasks.md', 1],
    [snapshot(spec.replace(id, 'REQ-013-001')), 'wrong-feature', prefix + 'spec.md', 17],
    [snapshot(spec.replace(text, '\u200b' + text)), 'forbidden-character', prefix + 'spec.md', 19],
  ] as const) assert.deepEqual(check(input)[0], { rule, path, line });
  const draft = snapshot().set(prefix + 'research.md', 'Pending\n[NEEDS CLARIFICATION]');
  assert.deepEqual(checkSpecSnapshot(draft, policy, { base: predecessor, level: 'draft' }).issues, []);
  assert.deepEqual(check(draft), [{ rule: 'clarification', path: prefix + 'research.md', line: 2 }]);
});

test('published active and retired IDs survive edits, deletion, and candidate record replacement', () => {
  const check = (input: SpecFiles) => checkSpecSnapshot(input, policy, { base: predecessor }).issues;
  const dropped = snapshot().set(recordPath, JSON.stringify({ ...published, retired: {} }, null, 2) + '\n');
  assert.deepEqual(check(dropped), [{ rule: 'tombstone', path: recordPath, line: 1 }]);
  assert.deepEqual(checkSpecSnapshot(dropped, policy).issues, []);
  assert.equal(check(new Map([[constitutionPath, 'Rules']]))[0]?.rule, 'missing-published-feature');
  const reused = snapshot(spec.replace(id, 'REQ-012-002'), plan.replace(id, 'REQ-012-002')).set(recordPath, '{}');
  assert.deepEqual(check(reused), [{ rule: 'retired-id', path: prefix + 'spec.md', line: 17 }]);
  const removed = snapshot(spec.replace(block, ''), plan.replace(id, 'the old requirement'));
  removed.set(recordPath, JSON.stringify({ ...published, active: {} }));
  assert.deepEqual(check(removed), [{ rule: 'tombstone', path: recordPath, line: 1 }]);
  const result = checkSpecSnapshot(removed, policy, { base: predecessor, derive: true });
  assert.deepEqual(result.issues, []);
  const bytes = result.derived.get(recordPath)!;
  assert.deepEqual(JSON.parse(bytes).retired, { ...published.active, ...published.retired });
  assert.deepEqual(check(removed.set(recordPath, bytes)), []);
  for (const bad of ['{', '{}', JSON.stringify({ ...published, active: { 'REQ-013-001': published.planHash }, retired: {} })]) {
    assert.equal(checkSpecSnapshot(dropped, policy, { base: new Map([[recordPath, bad]]) }).issues[0]?.rule, 'base-requirements');
  }
});

test('derivation counts new records but not the constitution against the spec byte budget', () => {
  const input = files().set(constitutionPath, 'x'.repeat(20_000));
  const limit = Buffer.byteLength(spec + plan + fixture('requirements.json'));
  const derive = (maxSpecBytes: number) => checkSpecSnapshot(input, { ...policy, maxSpecBytes },
    { base: predecessor, derive: true });
  assert.deepEqual(derive(limit).issues, []);
  assert.deepEqual(derive(limit - 1).issues, [{ rule: 'spec-bytes', path: 'specs/', line: 1 }]);
});

test('optional build manifest is strict about hashes, scope, static trace, and pre-gate fields', () => {
  const { active, bodyHash, planHash } = published;
  const scope = { added: [], modified: [id], retired: ['REQ-012-002'], rework: [] };
  const manifest = { built: active, features: { '012': { bodyHash, planHash } }, planHash, scope,
    specHash: specHash(base), specSha: 'a'.repeat(40), toolVersions: { node: '24.8.0' }, trace: { [id]: ['test/reader.test.ts'] } };
  const check = (value: string) => checkSpecSnapshot(snapshot().set(buildManifestPath, value), policy, { base: predecessor });
  assert.deepEqual(check(JSON.stringify(manifest)).issues, []);
  assert.deepEqual(check(JSON.stringify({ ...manifest, name: 'notes-1' })).issues, []);
  for (const bad of [{ timestamp: 1 }, { evidenceDigest: bodyHash }, { specSha: 'bad' }, { built: { [id]: 'bad' } },
    { trace: { [id]: ['b.ts', 'a.ts'] } }, { trace: { [id]: ['../a.ts'] } }, { scope: { ...scope, added: [id, id] } },
    { features: { '12': { bodyHash, planHash } } }, { toolVersions: null }]) {
    assert.deepEqual(check(JSON.stringify({ ...manifest, ...bad })).issues,
      [{ rule: 'manifest-schema', path: buildManifestPath, line: 1 }]);
  }
  assert.equal(check('{').issues[0]?.rule, 'manifest-schema');
});

test('the worked spec, plan, retirement and snapshot reproduce the design record bytes', () => {
  const parsed = parseSpec(spec);
  assert.equal(parsed.title, 'Read a note');
  assert.deepEqual(parsed.stories, [{ number: 1, title: 'Read a saved note', priority: 1,
    text: 'I want to read a note after I save it.' }]);
  assert.equal(parsed.successCriteria, 'The reader shows the exact saved text for all ten sample notes.');
  assert.deepEqual(parsed.requirements[0]?.scenarios[1],
    { given: 'a blank note', when: 'I open it', then: 'the reader shows an empty page' });
  const old = requirementHash('The reader must show a placeholder.',
    [{ given: 'a blank note', when: 'I open it', then: 'the reader shows a placeholder' }]);
  const previous = { '012': { ...published, active: { ...published.active, 'REQ-012-002': old }, retired: {} } };
  const result = deriveRequirements(files(), previous);
  assert.equal(JSON.stringify(result['012'], null, 2) + '\n', fixture('requirements.json'));
  assert.equal(specHash(result), '95761c90f1464345bbdc7cdad2b8dcf7caadee0ba25283f8363b85d1c3f4a847');
  assert.deepEqual(computeDelta(previous, files()), { ...empty, retired: published.retired, touchedFeatures: ['012'] });
  assert.deepEqual(deriveRequirements(files(), result), result);
  assert.deepEqual(previous['012'].retired, {});
});

test('strict derived schemas reject bad IDs, cross-feature maps, overlapping tombstones and invalid fix records', () => {
  for (const bad of [{ ...published, retired: published.active }, { ...published, bodyHash: 'not a digest' },
    { ...published, active: { 'REQ-123-002': published.planHash } }, { ...published, active: { 'REQ-012-000': published.planHash } },
    { ...published, timestamp: 1 }]) assert.equal(requirementsSchema.safeParse(bad).success, false);
  const record = { issue: 'https://github.com/example/notes/issues/42', changeType: 'fix', approver: 'reviewer',
    planHash: 'b45e16ed585847dbad27eaee3f77d9ab94a39c4dafc3c23f006e64c87ca33709', fix: 'spec_defect' };
  assert.deepEqual(changeRecordSchema.parse(record), record);
  const { fix, ...feature } = { ...record, changeType: 'feature' };
  assert.deepEqual(changeRecordSchema.parse(feature), feature);
  for (const bad of [{ ...feature, fix }, { ...feature, changeType: 'fix' }, { ...record, fix: 'unknown' },
    { ...feature, issue: 'not an issue' }, { ...record, extra: true }]) {
    assert.equal(changeRecordSchema.safeParse(bad).success, false);
  }
});

test('only allowed text artifacts and regular file modes pass, with one directory per feature number', () => {
  const input = files();
  for (const file of ['research.md', 'data-model.md', 'quickstart.md', 'contracts/a/b.md',
    'contracts/api.json', 'contracts/api.yml', 'contracts/api.yaml']) {
    assert.equal(isSpecArtifact(prefix + file), true);
    input.set(prefix + file, 'text');
  }
  input.set(prefix + 'requirements.json', fixture('requirements.json'));
  input.set('specs/changes/issue-42.md', 'record');
  assert.deepEqual(validateSpecSet(input, policy), []);
  for (const file of ['tasks.md', 'docs/spec.md', 'contracts/setup.sh', 'contracts/../ok.md', 'contracts/.git/test.md',
    'contracts//a.json', 'contracts/empty', 'other.json']) {
    assert.equal(isSpecArtifact(prefix + file), false);
    assert.equal(validateSpecSet(files().set(prefix + file, ''), policy)[0]?.rule, 'artifact');
  }
  for (const mode of ['100644', '100755', '120000', '160000']) {
    const withMode = new Map<string, string | { content: string; mode: string }>(files());
    withMode.set(prefix + 'plan.md', { content: plan, mode });
    assert.deepEqual(validateSpecSet(withMode, policy).map(i => i.rule), mode === '100644' ? [] : ['file-mode']);
  }
  for (const path of ['specs/12-note/spec.md', 'specs/0012-note/spec.md', 'specs/000-note/spec.md',
    'specs/012-Read/spec.md', 'specs/012--note/spec.md', 'specs/index.json', 'specs/changes/issue-042.md']) {
    assert.equal(validateSpecSet(files().set(path, ''), policy)[0]?.rule, 'layout');
  }
  assert.equal(validateSpecSet(files().set('specs/012-write/spec.md', spec), policy)[0]?.rule, 'duplicate-feature');
  for (const name of ['plan', 'spec']) {
    const missing = files();
    missing.delete(`${prefix}${name}.md`);
    assert.equal(validateSpecSet(missing, policy)[0]?.rule, `missing-${name}`);
  }
});

test('section order, case, heading levels and required headings apply to both documents', () => {
  const extended = spec.replace('### Edge Cases', '### User Story 2 - Edit it (Priority: P1)\n\n### Edge Cases')
    .replace('## Success Criteria', '### Key Entities\n\n## Success Criteria') + '\n## Assumptions\n';
  assert.deepEqual(validateSpecSet(files(extended, plan + '\n## Complexity Tracking\n'), policy), []);
  for (const [path, source] of files()) {
    for (const heading of source.split('\n').filter(line => /^#{1,3} /.test(line))) {
      const input = files().set(path, source.replace(heading, ''));
      assert.ok(validateSpecSet(input, policy).some(i => i.path === path && i.rule.includes('section')), heading);
    }
  }
  for (const replacement of ['### Edge cases', '## Edge Cases', '### Edge Cases\n### Edge Cases',
    '```md\n### Edge Cases\n```', ' ### Edge Cases']) {
    assert.ok(validateSpecSet(files(spec.replace('### Edge Cases', replacement)), policy).length);
  }
});

test('requirement IDs, local plan references, and nested Given/When/Then scenarios are mandatory', () => {
  assert.deepEqual(validateSpecSet(files(), policy), []);
  for (const [rule, markdown] of [
    ...['REQ-012-000', 'REQ-012-01', 'REQ-012-1000', 'REQ-12-001', 'NEW-1'].map(bad => ['invalid-id', spec.replace(id, bad)] as const),
    ['wrong-feature', spec.replace(id, 'REQ-013-001')],
    ['duplicate-id', spec.replace(block, block + block)],
    ['missing-text', spec.replace(text, '')],
    ['missing-scenario', spec.replace(/^- Given.*$/gm, '')],
    ['invalid-scenario', spec.replace(', When I open it', ', When ')],
    ['invalid-scenario', spec.replace(', Then', ', then')],
    ['invalid-scenario', spec.replace(text, text + '\n\nAnother paragraph.')],
    ['invalid-paragraph', spec.replace(text, '  ' + text)],
    ['invalid-id', spec.replace('#### REQ', ' #### REQ')],
    ['unlinked-requirement', spec.replace(block, '- REQ-012-001: Unstructured requirement.\n\n')],
    ['unlinked-scenario', spec.replace(/^- Given.*$/gm, '').replace('### Edge Cases', '- Given a, When b, Then c\n### Edge Cases')],
    ['unlinked-requirement', spec.replace(block, '').replace('### Edge Cases', block + '### Edge Cases')],
  ] as const) {
    assert.ok(validateSpecSet(files(markdown), policy).some(issue => issue.rule === rule), rule);
  }
  for (const ref of ['REQ-012-002', 'REQ-013-001', 'REQ-001']) {
    assert.equal(validateSpecSet(files(spec, plan.replace(id, ref)), policy)[0]?.rule, 'unknown-reference');
  }
});

test('retired IDs cannot return even if the candidate drops its tombstone', () => {
  const candidate = files(spec.replace(id, 'REQ-012-002'), plan.replace(id, 'REQ-012-002'))
    .set(prefix + 'requirements.json', '{}');
  const options = { retiredIds: new Set(Object.keys(published.retired)) };
  assert.deepEqual(validateSpecSet(files(), policy, options), []);
  assert.equal(validateSpecSet(candidate, policy, options)[0]?.rule, 'retired-id');
  assert.throws(() => deriveRequirements(candidate, base), /Retired/);
  assert.throws(() => computeDelta(base, candidate), /Retired/);
  assert.throws(() => deriveRequirements(new Map(), base), /Missing published feature/);
});

test('parse every clarification and reject markers at publication, but reject hidden controls at any level', () => {
  const markers = '[NEEDS CLARIFICATION] [NEEDS CLARIFICATION: what?]';
  assert.deepEqual(parseSpec(markers).clarifications, [{ line: 1, column: 1 }, { line: 1, column: 23 }]);
  const input = files(spec + markers, plan + markers).set(prefix + 'research.md', markers);
  assert.deepEqual(validateSpecSet(input, policy), []);
  assert.equal(validateSpecSet(input, policy, { level: 'publication' }).length, 3);
  assert.equal(validateSpecSet(files(spec + '\ud800'), policy)[0]?.rule, 'invalid-utf8');
  for (const control of ['\0', '\u061c', '\u202e', '\u2066', '\u200b', '\u200c', '\u200d', '\u2060', '\ufeff']) {
    assert.deepEqual(validateSpecSet(files().set(prefix + 'research.md', 'ok\n' + control), policy),
      [{ path: prefix + 'research.md', rule: 'forbidden-character', line: 2 }]);
  }
});

test('enforce exact byte, requirement, feature, and paragraph bounds with bounded diagnostics', () => {
  const size = Buffer.byteLength(spec + plan + 'é');
  const input = files().set(prefix + 'research.md', 'é');
  const exact = { ...policy, maxSpecBytes: size, maxRequirements: 1, maxFeatures: 1, maxRequirementChars: text.length };
  assert.deepEqual(validateSpecSet(input, exact), []);
  for (const [key, rule] of [['maxSpecBytes', 'spec-bytes'], ['maxRequirements', 'requirement-count'],
    ['maxFeatures', 'feature-count'], ['maxRequirementChars', 'requirement-length']] as const) {
    assert.equal(validateSpecSet(input, { ...exact, [key]: exact[key] - 1 })[0]?.rule, rule);
  }
  const many = new Map(Array.from({ length: 10001 }, (_, i) => [`${prefix}contracts/${i}.md`, '']));
  for (const [large, rule] of [[files('x'.repeat(2_000_000)), 'spec-bytes'], [many, 'file-count']] as const) {
    const errors = validateSpecSet(large, policy);
    assert.equal(errors[0]?.rule, rule);
    assert.ok(JSON.stringify(errors).length < 128);
  }
});

test('whitespace, line endings, and canonical Unicode equivalents do not change requirement hashes', () => {
  const spaced = spec.replace(text, 'The  reader must\nshow the\t saved note.').replace('a blank', 'a    blank')
    .replaceAll('\n', ' \t\r\n') + '\r';
  assert.deepEqual(computeDelta(base, files(spaced, plan.replaceAll('\n', ' \r'))), empty);
  const unicode = files(spec.replace('saved note.', 'café.').replace('empty page', 'café'), plan + 'café');
  const decomposed = new Map([...unicode].map(([path, value]) => [path, value.normalize('NFD')]));
  assert.deepEqual(deriveRequirements(unicode), deriveRequirements(decomposed));
});

test('delta distinguishes scenario edits, story changes, plan edits, and new IDs', () => {
  const scenario = files(spec.replace('empty page', 'blank screen'));
  const nextHash = deriveRequirements(scenario)['012']!.active[id]!;
  assert.notEqual(nextHash, published.active[id]);
  assert.deepEqual(computeDelta(base, scenario), { ...empty, modified: { [id]: nextHash }, touchedFeatures: ['012'] });
  const reordered = spec.replace(/(- Given .*)\n(- Given .*)/, '$2\n$1');
  assert.notEqual(parseSpec(reordered).requirements[0]?.contentHash, published.active[id]);
  assert.deepEqual(computeDelta(base, files(spec.replace('I want', 'I need'))),
    { ...empty, bodyChanged: ['012'], touchedFeatures: ['012'] });
  assert.deepEqual(computeDelta(base, files(spec, plan + 'More design.')),
    { ...empty, planChanged: ['012'], touchedFeatures: ['012'] });
  const extra = files(spec.replace(block, block.replace(id, 'REQ-012-003') + block));
  assert.deepEqual(computeDelta(base, extra), { ...empty, added: { 'REQ-012-003': published.active[id] }, touchedFeatures: ['012'] });
  assert.deepEqual(Object.keys(deriveRequirements(extra)['012']!.active), [id, 'REQ-012-003']);
  const retired = deriveRequirements(files(spec.replace(block, ''), plan.replace(id, 'retired functionality')), base);
  assert.deepEqual(retired['012']?.active, {});
  assert.deepEqual(retired['012']?.retired, { ...published.retired, ...published.active });
});

test('derivation, validation, deltas and snapshots do not depend on file order; self-deltas are empty', () => {
  const input = files();
  for (let i = 0; i < 25; i++) {
    const feature = String(100 + i * 100);
    const dir = `specs/${feature}-note/`;
    input.set(dir + 'spec.md', spec.replaceAll('012', feature).replace('open it', `open note ${i}`));
    input.set(dir + 'plan.md', plan.replaceAll('012', feature));
    const shuffled: SpecFiles = new Map([...input].reverse());
    const result = deriveRequirements(input);
    assert.deepEqual(computeDelta(result, shuffled), empty);
    assert.equal(JSON.stringify(deriveRequirements(shuffled)), JSON.stringify(result));
    assert.deepEqual(validateSpecSet(input, policy), []);
    assert.deepEqual(validateSpecSet(shuffled, policy), validateSpecSet(input, policy));
    assert.deepEqual(computeDelta({}, shuffled), computeDelta({}, input));
    assert.equal(specHash(result), specHash(Object.fromEntries(Object.entries(result).reverse())));
  }
  const two = deriveRequirements(new Map([...input].slice(0, 4)));
  const expected = `{"012":${JSON.stringify(two['012'])},"100":${JSON.stringify(two['100'])}}`;
  assert.equal(specHash(two), createHash('sha256').update(expected).digest('hex'));
});

const scan = (source: string) => scanAnnotations(new Map([['test.ts', source]])).get('test.ts')!;
const annotated = `// @req REQ-012-001
test('REQ-012-001 saves', () => {});`;

test('scan leaf tests with their suite names, direct comments and static skip or todo status', () => {
  const result = scan(`import { describe, it, test } from 'node:test';
    import assert from 'node:assert/strict';
    const n = 4;
    function expected() { return n; }
    describe('editor', () => {
      describe('draft', () => {
        /* @req REQ-012-002 */
        it('REQ-012-002 edits', async () => assert.equal(n, expected()));
        ${annotated}
      });
      // @req REQ-012-003
      test.skip('REQ-012-003 skipped', () => {});
      // @req REQ-012-004
      it.todo('REQ-012-004 planned');
      // @req REQ-012-005 @req REQ-012-006
      test('REQ-012-005 REQ-012-006', { skip: true, todo: 'later' }, function () {});
    });`);
  assert.equal(result.fullyAnnotated, true);
  assert.deepEqual(result.tests, [
    { qualifiedName: ['editor', 'draft', 'REQ-012-002 edits'], ids: ['REQ-012-002'], skipped: false, todo: false },
    { qualifiedName: ['editor', 'draft', 'REQ-012-001 saves'], ids: ['REQ-012-001'], skipped: false, todo: false },
    { qualifiedName: ['editor', 'REQ-012-003 skipped'], ids: ['REQ-012-003'], skipped: true, todo: false },
    { qualifiedName: ['editor', 'REQ-012-004 planned'], ids: ['REQ-012-004'], skipped: false, todo: true },
    { qualifiedName: ['editor', 'REQ-012-005 REQ-012-006'], ids: ['REQ-012-005', 'REQ-012-006'], skipped: true, todo: true },
  ]);
  assert.equal(scan(`describe.skip('group', () => {\n${annotated}\n})`).tests[0]?.skipped, true);
  const suite = scan(`// @req REQ-012-009
    describe('outer', () => {
      // @req REQ-012-007
      test('REQ-012-007 ran', t => t.assert.ok(true));
    });`);
  assert.equal(suite.fullyAnnotated, true);
  assert.deepEqual(suite.tests[0]?.ids, ['REQ-012-007']);
});

test('a suite comment, blank line, intervening declaration or string does not annotate a leaf', () => {
  for (const prefix of ['// @req REQ-012-001\n\n', '// @req REQ-012-001\nconst n = 3;\n',
    '// @req REQ-012-001\n// unrelated\n', 'const s = "// @req REQ-012-001";\n', '// @req REQ-012-001x\n']) {
    const result = scan(`${prefix}it("unmarked", () => {});`);
    assert.equal(result.fullyAnnotated, false);
    assert.deepEqual(result.tests[0]?.ids, []);
  }
  const nested = scan(`// @req REQ-012-001
    describe('suite', () => {
      ${annotated}
      describe('nested', () => { it('unmarked', () => {}); });
    });`);
  assert.equal(nested.fullyAnnotated, false);
  assert.deepEqual(nested.tests[1]?.ids, []);
  assert.equal(scan(`${annotated}\n// @req REQ-012-003`).orphanAnnotations, 1);
});

test('ambiguous qualified names and unsupported test registration fail closed even beside a valid test', () => {
  for (const source of [
    `for (const name of names) test(name, () => {});`,
    `function register() { test('hidden', () => {}); }`,
    `const register = () => test('hidden', () => {});`,
    `import './more.test.ts';`,
    `import { extra } from './more.test.ts';`,
    `import { test as other } from 'node:test';`,
    `test(name, () => {});`,
    `test.only('focus', () => {});`,
    'test(`case ${name}`, () => {});',
    `it('dynamic', options, () => {});`,
    `test('outer', () => { test('inner', () => {}); });`,
    `test('incomplete', () => {`,
    `/* unterminated`,
  ]) assert.equal(scan(`${annotated}\n${source}`).fullyAnnotated, false, source);
  const duplicate = scan(`${annotated}\n${annotated}`);
  assert.equal(duplicate.ambiguous, true);
  assert.equal(duplicate.fullyAnnotated, false);
  assert.equal(scan('import test from "node:test";').fullyAnnotated, false);
  const files = new Map([['z.ts', annotated], ['a.ts', `describe('a', () => {\n${annotated}\n});\n${annotated}`]]);
  assert.equal(scanAnnotations(files).get('a.ts')?.fullyAnnotated, true);
  assert.deepEqual([...scanAnnotations(files)], [...scanAnnotations(new Map([...files].reverse()))]);
});
