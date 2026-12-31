import assert from 'node:assert/strict';
import test from 'node:test';
import { approvedGrants, assertFrozen, buildDebt, buildManifest, BuildRefusal, checkedSpecInputs, freezeBuild, frozenBuild, staleBuild,
  type BuildBaseline } from '../src/build.ts';
import { assessChanges, changeAuthority, describeCapabilities } from '../src/changes.ts';
import { buildManifestPath, buildManifestSchema, checkSpecSnapshot, constitutionPath, deriveRequirements } from '../src/spec.ts';
import { approvedBuild, buildRequest, enabledPolicy, fixtureBaseline, manifestText, plannedBuild, readerRecord, readNote,
  type FixtureBaseline } from './fixtures/build.ts';

const leaf = (...ids: string[]) => `// ${ids.map(id => `@req ${id}`).join(' ')}\ntest('${ids.join(' ')}', () => {});`;
const matrix = {
  'test/modified.test.ts': leaf('REQ-012-001'),
  'test/retired.test.ts': leaf('REQ-012-002'),
  'test/mixed.test.ts': `${leaf('REQ-012-001')}\n${leaf('REQ-012-003')}`,
  'test/unannotated.test.ts': `${leaf('REQ-012-001')}\ntest('plain', () => {});`,
  'test/orphan.test.ts': `${leaf('REQ-012-001')}\n// @req REQ-012-001\n`,
  'test/regression.test.ts': leaf('REQ-012-003'),
};
// REQ-012-001 changed since the last build and REQ-012-002 is retired.
const changed = { 'REQ-012-001': 'd'.repeat(64), 'REQ-012-002': readerRecord.retired['REQ-012-002']! };

test('partial builds retain unselected debt even after the global hash matches', async () => {
  const baseline = fixtureBaseline({ 'test/old.test.ts': leaf('REQ-012-002') }, changed, 'e'.repeat(64));
  for (const name of ['spec.md', 'plan.md']) {
    baseline.files.set(`specs/013-read-note/${name}`, readNote(name).replaceAll('REQ-012-', 'REQ-013-'));
  }
  const second = deriveRequirements(baseline.files, { '012': readerRecord, '013': {
    ...readerRecord, active: {}, retired: { 'REQ-013-002': readerRecord.retired['REQ-012-002']! },
  } })['013'];
  baseline.files.set('specs/013-read-note/requirements.json', JSON.stringify(second, null, 2) + '\n');
  const previous = buildManifestSchema.parse(JSON.parse(baseline.files.get(buildManifestPath)!));
  previous.built['REQ-013-001'] = 'f'.repeat(64);
  previous.features['013'] = { bodyHash: 'a'.repeat(64), planHash: readerRecord.planHash };
  baseline.files.set(buildManifestPath, JSON.stringify(previous));
  const a = await approvedBuild(baseline, [], ['012']);
  const changes = [{ path: 'test/old.test.ts', content: null }, { path: 'test/a.test.ts', content: leaf('REQ-012-001') }];
  const bytes = buildManifest(a, baseline, baseline, changes);
  assert.equal(bytes, buildManifest(a, baseline, baseline, changes));
  const first = buildManifestSchema.parse(JSON.parse(bytes));
  assert.deepEqual(first.built, { ...readerRecord.active, 'REQ-013-001': previous.built['REQ-013-001'] });
  assert.deepEqual(first.features['013'], previous.features['013']);
  assert.deepEqual(first.trace, { 'REQ-012-001': ['test/a.test.ts'] });
  const partial = { ...baseline, files: new Map(baseline.files).set(buildManifestPath, bytes), tests: new Map([['test/a.test.ts', changes[1]!.content!]]) };
  assert.deepEqual(await buildDebt(partial), { requirements: ['REQ-013-001'], features: ['013'] });
  const b = await approvedBuild(partial, [], ['013']);
  assert.equal(frozenBuild(b).specHash, first.specHash);
  const repaired = buildManifest(b, partial, partial, [{ path: 'test/b.test.ts', content: leaf('REQ-013-001') }]);
  assert.notEqual(repaired, buildManifest(b, partial, partial, []));
  assert.deepEqual(JSON.parse(repaired).trace, { 'REQ-012-001': ['test/a.test.ts'], 'REQ-013-001': ['test/b.test.ts'] });
  assert.deepEqual(await buildDebt({ ...partial, files: new Map(partial.files).set(buildManifestPath, repaired) }),
    { requirements: [], features: [] });
});
function verdict(state: Awaited<ReturnType<typeof plannedBuild>>, input: BuildBaseline, path: string, content: string | null = 'changed') {
  const [kind, context] = changeAuthority(state, [...input.tests.keys()].sort());
  return assessChanges([{ path, content }], 'test', enabledPolicy, kind, context);
}

test('D7: a build edits a whole baseline test only through the frozen automatic list or a plan grant', async () => {
  const input = fixtureBaseline(matrix, changed);
  const state = await plannedBuild(input);
  const build = frozenBuild(state);
  assert.deepEqual(build.scope, { added: [], modified: ['REQ-012-001'], retired: ['REQ-012-002'], rework: [] });
  assert.deepEqual(build.automatic, ['test/modified.test.ts', 'test/retired.test.ts']);
  assert.deepEqual(build.removable, ['test/retired.test.ts']);
  assert.deepEqual(build.conflicts, ['test/mixed.test.ts', 'test/orphan.test.ts', 'test/unannotated.test.ts']);
  // Without a grant the mixed, orphan and unannotated files stay immutable, and the approval refuses the plan.
  assert.throws(() => approvedGrants(state, input), /Grant each mixed test/);
  for (const [path, allowed] of [['test/modified.test.ts', true], ['test/retired.test.ts', true], ['test/mixed.test.ts', false],
    ['test/unannotated.test.ts', false], ['test/orphan.test.ts', false], ['test/regression.test.ts', false],
    ['test/new.test.ts', true]] as const) {
    assert.equal(verdict(state, input, path).allowed, allowed, path);
  }

  const grants = [...build.conflicts!, 'test/regression.test.ts'].sort();
  const granted = await approvedBuild(input, grants);
  assert.deepEqual(frozenBuild(granted).grants, grants);
  for (const path of Object.keys(matrix)) assert.equal(verdict(granted, input, path).allowed, true, path);
  const [kind, context] = changeAuthority(granted, Object.keys(matrix));
  const capabilities = describeCapabilities('test', enabledPolicy, kind, context);
  assert.deepEqual(capabilities.mutableBaselineTests, Object.keys(matrix).sort());
  assert.deepEqual(capabilities.removableTests, ['test/retired.test.ts']);
  assert.deepEqual(capabilities.immutableTests, []);
});

test('D7: only a file whose every requirement is retired can be deleted, and a grant never adds that right', async () => {
  const input = fixtureBaseline(matrix, changed);
  const granted = await approvedBuild(input, ['test/mixed.test.ts', 'test/orphan.test.ts', 'test/regression.test.ts',
    'test/unannotated.test.ts']);
  assert.equal(verdict(granted, input, 'test/retired.test.ts', null).allowed, true);
  for (const path of ['test/modified.test.ts', 'test/mixed.test.ts', 'test/orphan.test.ts', 'test/regression.test.ts',
    'test/unannotated.test.ts']) {
    const result = verdict(granted, input, path, null);
    assert.equal(result.allowed, false, path);
    assert.match(result.reason, /deleted only when all its requirements are retired/, path);
  }
  assert.equal(verdict(granted, input, 'test/new.test.ts', null).allowed, true);
});

test('D7: a rework-only feature leaves its tests immutable unless the plan grants them', async () => {
  const tests = { 'test/reader.test.ts': leaf('REQ-012-001') };
  const input = fixtureBaseline(tests, { 'REQ-012-001': readerRecord.active['REQ-012-001']! }, 'e'.repeat(64));
  const state = await plannedBuild(input);
  const build = frozenBuild(state);
  assert.deepEqual(build.scope, { added: [], modified: [], retired: [], rework: ['012'] });
  assert.deepEqual([build.automatic, build.removable, build.conflicts], [[], [], []]);
  assert.equal(verdict(state, input, 'test/reader.test.ts').allowed, false);
  const granted = await approvedBuild(input, ['test/reader.test.ts']);
  assert.equal(verdict(granted, input, 'test/reader.test.ts').allowed, true);
  assert.equal(verdict(granted, input, 'test/reader.test.ts', null).allowed, false);
});

test('D7: a file that mentions no changed requirement keeps its regression role, and an unreadable one is not inferred', async () => {
  const unsupported = `${leaf('REQ-012-003')}\nfor (const name of ['REQ-012-001']) test(name, () => {});`;
  const input = fixtureBaseline({ 'test/regression.test.ts': leaf('REQ-012-003'), 'test/dynamic.test.ts': unsupported }, changed);
  const build = await freezeBuild(buildRequest, input);
  assert.deepEqual([build.automatic, build.removable], [[], []]);
  // The dynamic file names a changed ID in text a parser cannot attribute, so it can only be granted.
  assert.deepEqual(build.conflicts, ['test/dynamic.test.ts']);
});

test('approval refuses a baseline whose editable test lists moved since the freeze', async () => {
  const input = fixtureBaseline({ 'test/retired.test.ts': leaf('REQ-012-002') }, changed);
  const state = await plannedBuild(input);
  assert.deepEqual(approvedGrants(state, input), []);
  const moves: [string, (tests: Map<string, string>) => void][] = [
    ['an editable file removed', tests => tests.delete('test/retired.test.ts')],
    ['a new editable file added', tests => tests.set('test/other.test.ts', leaf('REQ-012-001'))],
    ['a removable file that now keeps a live requirement', tests => tests.set('test/retired.test.ts',
      `${leaf('REQ-012-002')}\n${leaf('REQ-012-001')}`)],
  ];
  for (const [name, move] of moves) {
    const later = fixtureBaseline({ 'test/retired.test.ts': leaf('REQ-012-002') }, changed);
    move(later.tests);
    assert.throws(() => approvedGrants(state, later), /baseline tests changed since the freeze/, name);
  }
});

function withSecondFeature(input: FixtureBaseline) {
  for (const name of ['spec.md', 'plan.md']) input.files.set(`specs/013-other/${name}`, readNote(name).replaceAll('REQ-012-', 'REQ-013-'));
  const derived = checkSpecSnapshot(input.files, enabledPolicy.spec!, { base: input.files, derive: true });
  assert.deepEqual(derived.issues, []);
  for (const [path, value] of derived.derived) input.files.set(path, value);
  return input;
}

test('the agent context holds only the frozen in-scope spec files and the constitution, as untrusted data', async () => {
  const input = withSecondFeature(fixtureBaseline());
  input.files.set('specs/012-read-note/contracts/api.json', '{}');
  const derived = checkSpecSnapshot(input.files, enabledPolicy.spec!, { base: input.files, derive: true });
  for (const [path, value] of derived.derived) input.files.set(path, value);
  const state = await plannedBuild(input, [], ['012']);
  const build = frozenBuild(state);
  const inputs = checkedSpecInputs(build, input.files, enabledPolicy.spec!);
  assert.deepEqual(inputs, { trust: 'untrusted-data', specSha: build.specSha, specHash: build.specHash, features: ['012'],
    files: ['specs/012-read-note/contracts/api.json', 'specs/012-read-note/plan.md', 'specs/012-read-note/spec.md']
      .map(path => ({ path, content: input.files.get(path) })),
    constitution: { path: constitutionPath, content: 'Constitution' } });
  // The same files with file modes, as a worker reads them from disk.
  const withModes = new Map([...input.files].map(([path, content]) => [path, { content, mode: '100644' }] as const));
  assert.deepEqual(checkedSpecInputs(build, withModes, enabledPolicy.spec!), inputs);
  // A rework feature adds its files even when no requirement of it changed, and a new feature adds its own.
  const later = () => withSecondFeature(fixtureBaseline({}, { 'REQ-012-001': readerRecord.active['REQ-012-001']! }, 'e'.repeat(64)));
  const rework = await freezeBuild(buildRequest, later());
  assert.deepEqual([rework.scope.rework, rework.scope.added], [['012'], ['REQ-013-001']]);
  assert.deepEqual(checkedSpecInputs(rework, later().files, enabledPolicy.spec!).features, ['012', '013']);
});

test('a worker refuses spec inputs that differ from the freeze and never cuts an oversized set', async () => {
  const input = fixtureBaseline();
  const build = await freezeBuild(buildRequest, input);
  const check = (files: Map<string, string>) => () => checkedSpecInputs(build, files, enabledPolicy.spec!);
  assert.equal(check(input.files)().specSha, input.sha);

  const redesigned = new Map(input.files);
  const plan = 'specs/012-read-note/plan.md';
  redesigned.set(plan, `${redesigned.get(plan)}\nNew design.\n`);
  const result = checkSpecSnapshot(redesigned, enabledPolicy.spec!, { base: redesigned, derive: true });
  for (const [path, value] of result.derived) redesigned.set(path, value);
  assert.throws(check(redesigned), (error: unknown) => error instanceof BuildRefusal && error.message === staleBuild);

  const manifest = new Map(input.files).set(buildManifestPath, manifestText({}));
  assert.throws(check(manifest), (error: unknown) => error instanceof BuildRefusal && error.message === staleBuild);

  // A checkout that fails the spec rules or lacks the constitution has left the snapshot in the same way.
  const invalid = new Map(input.files).set('specs/012-read-note/spec.md', 'Changed without new records');
  for (const files of [invalid, new Map([...input.files].filter(([path]) => path !== constitutionPath))]) {
    assert.throws(check(files), (error: unknown) => error instanceof BuildRefusal && error.message === staleBuild);
  }

  const large = fixtureBaseline();
  large.files.set(constitutionPath, 'x'.repeat(enabledPolicy.spec!.maxSpecBytes));
  await assert.rejects(freezeBuild(buildRequest, large), /constitution exceed the spec byte limit/);
  assert.throws(() => checkedSpecInputs(build, large.files, enabledPolicy.spec!), /constitution exceed the spec byte limit/);
});

test('freeze refuses a scope that would make too many baseline test files editable', async () => {
  const many = Object.fromEntries(Array.from({ length: 201 }, (_, n) => [`test/many-${n}.test.ts`, leaf('REQ-012-001')]));
  await assert.rejects(freezeBuild(buildRequest, fixtureBaseline(many, changed)), /too many baseline test files/);
});

test('a build frozen before the test lists existed is unfrozen and needs a new freeze', async () => {
  const input = fixtureBaseline({ 'test/retired.test.ts': leaf('REQ-012-002') }, changed);
  const state = await plannedBuild(input);
  for (const field of ['automatic', 'removable'] as const) {
    const legacy = structuredClone(state);
    delete (legacy.build as { automatic?: string[]; removable?: string[] })[field];
    assert.throws(() => frozenBuild(legacy), error => error instanceof BuildRefusal && error.message === staleBuild, field);
    await assert.rejects(assertFrozen(legacy, input), error => error instanceof BuildRefusal && error.message === staleBuild, field);
  }
});
