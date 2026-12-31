import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { assessChanges, describeCapabilities, isProtectedPath, validateChanges, validateControllerChanges,
  validateSpecCandidate } from '../src/changes.ts';
import { policySchema } from '../src/contracts.ts';
import type { LifecycleKind, Stage } from '../src/lifecycle.ts';

const legacy = policySchema.parse(JSON.parse(readFileSync('.github/sdlc/policy.json', 'utf8')));
const policy = policySchema.parse({ ...legacy, spec: {} });
const oldTest = 'test/existing.test.ts';
const granted = 'test/granted.test.ts';
const feature = 'specs/012-notes';
const manifest = '.sdlc/build-manifest.json';
const context = { features: ['012'], issueNumber: 42, baselineTests: [oldTest, granted], mutableBaselineTests: [granted] };

// Frozen delivery verdicts, plus the mandatory .specify prefix protection.
const rows: [string, Stage[], Stage[], Stage[], LifecycleKind?][] = [
  // path, delivery, spec_change, build, controller kind
  ['apps/notes/main.js', ['code'], [], ['code']],
  ['vendor/library.js', ['code'], [], ['code']],
  ['test/new.test.ts', ['test', 'code'], [], ['test', 'code']],
  [oldTest, [], [], []],
  [granted, [], [], ['test', 'code']],
  ['docs/setup.md', ['document', 'code'], [], ['document', 'code']],
  ['README.md', ['document', 'code'], [], ['document', 'code']],
  [`${feature}/spec.md`, ['code'], ['code'], []],
  [`${feature}/requirements.json`, ['code'], [], [], 'spec_change'],
  ['specs/changes/issue-42.md', ['code'], [], [], 'spec_change'],
  [manifest, [], [], [], 'build'],
  ['.specify/memory/constitution.md', [], [], []],
  ['.github/sdlc/policy.json', [], [], []],
  ['src/controller.ts', [], [], []],
];

test('every path matrix cell has an explicit stage, kind and verdict, including the separate controller writer', () => {
  for (const [path, delivery, spec_change, build, writer] of rows) {
    const changes = [{ path, content: 'text' }];
    for (const kind of ['delivery', 'spec_change', 'build'] as const) {
      const allowed = { delivery, spec_change, build }[kind];
      for (const stage of ['code', 'test', 'document', 'security', 'research', 'review', 'maintain', 'scan',
        'decompose', 'validate', 'integrate'] as const) {
        const verdict = assessChanges(changes, stage, policy, kind, context);
        assert.equal(verdict.allowed, allowed.includes(stage), `${stage} ${kind} ${path}: ${verdict.reason}`);
        if (kind === 'delivery') assert.deepEqual(assessChanges(changes, stage, legacy, kind, context), verdict);
      }
      const write = () => validateControllerChanges(changes, policy, kind, context);
      if (writer === kind) assert.doesNotThrow(write, path);
      else assert.throws(write, Error, `${kind} controller ${path}`);
    }
  }
});

test('spec artifacts must match the approved feature, strict grammar, text and file mode', () => {
  for (const file of ['spec.md', 'plan.md', 'research.md', 'quickstart.md', 'data-model.md',
    'contracts/api.json', 'contracts/nested/api.yaml', 'contracts/example.yml', 'contracts/README.md']) {
    validateChanges([{ path: `${feature}/${file}`, content: 'text', mode: '100644' }], 'code', policy, 'spec_change', context);
  }
  for (const path of ['Specs/012-notes/spec.md', 'specs/../src/code.js', 'specs/013-notes/spec.md', 'specs/0123-other/spec.md',
    `${feature}/unknown.md`, `${feature}/contracts/script.js`, `${feature}/contracts/../file.md`,
    `${feature}/contracts/link->src/file.md`, 'src/app/main.ts', 'test/new.test.ts', 'docs/guide.md']) {
    assert.throws(() => validateChanges([{ path, content: '' }], 'code', policy, 'spec_change', context), Error, path);
  }
  const path = `${feature}/spec.md`;
  for (const mode of ['100755', '120000', '160000']) {
    assert.throws(() => validateChanges([{ path, mode, content: 'text' }], 'code', policy, 'spec_change', context), /mode/);
  }
  assert.throws(() => validateChanges([{ path, content: '\0' }], 'code', policy, 'spec_change', context), /Binary/);
  assert.throws(() => validateChanges([{ path, content: '' }], 'code', policy, 'spec_change', {}), /approved/);
  for (const path of ['specs/changes/issue-43.md', 'specs/changes/other.ts', 'specs/013-other/requirements.json']) {
    assert.throws(() => validateControllerChanges([{ path, content: '' }], policy, 'spec_change', context), /approved/);
  }
});

test('prefixes protect hidden and case-folded paths even with overlapping policy globs', () => {
  const overlap = { ...policy, protectedPaths: [], testPaths: ['**'], docsPaths: ['**'] };
  for (const path of ['.Specify', '.specify/.hidden', '.SpEcIfY/templates/.hidden/note.md']) {
    assert.equal(isProtectedPath(path, overlap), true);
  }
  for (const path of ['Specs/012-notes/spec.md', 'specs/.hidden', '.specify/.hidden', '.sdlc/.hidden', manifest]) {
    for (const stage of ['code', 'test', 'document'] as const) {
      assert.equal(assessChanges([{ path, content: '' }], stage, overlap, 'build', context).allowed, false, path);
    }
  }
});

test('capabilities restrict feature artifacts and subtract only exact mutable baseline test files for builds', () => {
  const capabilities = describeCapabilities('code', policy, 'spec_change', context);
  assert.ok(capabilities.writablePaths.includes('specs/012-*/plan.md'));
  assert.ok(capabilities.writablePaths.every(path => path.startsWith('specs/012-*/') && !path.includes('requirements.json')));
  assert.deepEqual(capabilities.specPaths, policy.spec!.specPaths);
  assert.deepEqual(capabilities.derivedPaths, policy.spec!.derivedPaths);
  assert.deepEqual(describeCapabilities('document', policy, 'spec_change', context).writablePaths, []);
  const build = describeCapabilities('test', policy, 'build', { ...context, mutableBaselineTests: [granted, 'test/*', 'other.ts'] });
  assert.deepEqual(build.writablePaths, policy.testPaths);
  assert.deepEqual(build.mutableBaselineTests, [granted]);
  assert.deepEqual(build.immutableTests, [oldTest]);
  assert.deepEqual(describeCapabilities('code', policy, 'delivery', context).immutableTests, [oldTest, granted]);
  assert.throws(() => validateChanges([{ path: oldTest, content: '' }], 'code', policy, 'build',
    { ...context, mutableBaselineTests: ['test/*'] }), /immutable/);
});

test('complete candidate includes prior edits, deletions, controller records and mode-only changes', () => {
  const regular = { type: 'blob', mode: '100644', sha: 'a'.repeat(40) };
  const base = new Map([['app.js', regular], [`${feature}/spec.md`, regular]]);
  const head = new Map(base);
  head.set(`${feature}/plan.md`, regular);
  head.set(`${feature}/requirements.json`, regular);
  head.set('specs/changes/issue-42.md', regular);
  validateSpecCandidate(base, head, policy, context);
  head.delete('app.js');
  assert.throws(() => validateSpecCandidate(base, head, policy, context), /app\.js/);
  head.set('app.js', regular);
  head.set(`${feature}/spec.md`, { ...regular, mode: '100755' });
  assert.throws(() => validateSpecCandidate(base, head, policy, context), /mode/);
});

// These calls must remain compile errors even when a stage proposes no changes.
if (false) {
  // @ts-expect-error Missing lifecycle kind and authority.
  validateChanges([], 'code', policy);
  // @ts-expect-error Missing authority.
  assessChanges([], 'code', policy, 'build');
}
