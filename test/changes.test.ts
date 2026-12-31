import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { acceptBudgetStop, assessChanges, changeAuthority, changeLimits, describeCapabilities, isProtectedPath, validateChanges, validateControllerChanges,
  validateSpecCandidate } from '../src/changes.ts';
import { policySchema } from '../src/contracts.ts';
import { approvePlan, makePlan } from '../src/domain.ts';
import { BudgetExceeded, createLifecycle, type LifecycleKind, type Stage } from '../src/lifecycle.ts';
import { stages } from '../src/profiles.ts';
import { registerFrozenBuild } from './fixtures/build.ts';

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

test('a build cannot write specs, the constitution or derived records in any stage, with or without a grant', () => {
  const paths = [`${feature}/spec.md`, `${feature}/plan.md`, `${feature}/research.md`, `${feature}/contracts/api.json`,
    `${feature}/requirements.json`, 'specs/changes/issue-42.md', 'specs/013-new/spec.md', '.specify/memory/constitution.md',
    '.specify/templates/plan.md', manifest];
  const open = { ...context, baselineTests: [...context.baselineTests, ...paths], mutableBaselineTests: [...paths, granted],
    removableBaselineTests: paths };
  for (const stage of stages) {
    for (const path of paths) for (const content of ['text', null]) {
      const verdict = assessChanges([{ path, content }], stage, policy, 'build', open);
      assert.equal(verdict.allowed, false, `${stage} ${path} ${content}`);
    }
    assert.equal(assessChanges([{ path: granted, content: 'text' }], stage, policy, 'build', open).allowed,
      ['code', 'test'].includes(stage), stage);
  }
});

test('a build deletes a baseline test only when every requirement of the file is retired', () => {
  const retired = 'test/retired.test.ts';
  const open = { baselineTests: [oldTest, granted, retired], mutableBaselineTests: [granted, retired], removableBaselineTests: [retired] };
  for (const stage of ['code', 'test'] as const) {
    assert.deepEqual(assessChanges([{ path: retired, content: null }], stage, policy, 'build', open),
      { allowed: true, reason: 'permitted' }, stage);
    assert.match(assessChanges([{ path: granted, content: null }], stage, policy, 'build', open).reason,
      /deleted only when all its requirements are retired/, stage);
    assert.match(assessChanges([{ path: oldTest, content: null }], stage, policy, 'build', open).reason, /immutable/, stage);
    assert.equal(assessChanges([{ path: 'test/new.test.ts', content: null }], stage, policy, 'build', open).allowed, true, stage);
    assert.equal(assessChanges([{ path: granted, content: 'changed' }], stage, policy, 'build', open).allowed, true, stage);
  }
  // Without the removable list, a retired file is only editable. Delivery never gets this authority.
  assert.equal(assessChanges([{ path: retired, content: null }], 'test', policy, 'build',
    { ...open, removableBaselineTests: [] }).allowed, false);
  assert.equal(assessChanges([{ path: retired, content: null }], 'test', policy, 'delivery', open).allowed, false);
  assert.deepEqual(describeCapabilities('test', policy, 'build', open).removableTests, [retired]);
  assert.deepEqual(describeCapabilities('test', policy, 'delivery', open).removableTests, []);
  assert.deepEqual(describeCapabilities('test', policy, 'build', { ...open, removableBaselineTests: ['test/other.test.ts'] }).removableTests, []);
});

test('a build runs under its own task, job, file and byte budgets and every other kind keeps the global ones', () => {
  const limited = policySchema.parse({ ...legacy, maxFiles: 2, maxChangeBytes: 10, spec: { build: { maxFiles: 4, maxChangeBytes: 30 } } });
  const global = { maxTasks: limited.maxTasks, maxJobs: limited.maxJobs, maxFiles: 2, maxChangeBytes: 10 };
  assert.deepEqual(changeLimits(limited, 'build'), { maxTasks: 12, maxJobs: 80, maxFiles: 4, maxChangeBytes: 30 });
  for (const kind of ['delivery', 'spec_change', undefined] as const) assert.deepEqual(changeLimits(limited, kind), global);
  assert.deepEqual(changeLimits(legacy, 'build'), changeLimits(legacy, 'delivery'));
  const files = (count: number, size = 1) => Array.from({ length: count }, (_, index) => ({ path: `apps/notes/f${index}.js`, content: 'x'.repeat(size) }));
  validateChanges(files(4, 7), 'code', limited, 'build', {});
  validateChanges(files(2, 5), 'code', limited, 'delivery', {});
  for (const [changes, message, budget] of [[files(5), /Changed-file budget/, { limit: 'files', observed: 5 }],
    [files(1, 31), /Change-size budget/, { limit: 'bytes', observed: 31 }]] as const) {
    assert.throws(() => validateChanges([...changes], 'code', limited, 'build', {}), error => error instanceof BudgetExceeded &&
      message.test(error.message) && JSON.stringify(error.budget) === JSON.stringify(budget));
  }
  for (const [changes, message] of [[files(3), /Changed-file budget/], [files(1, 11), /Change-size budget/]] as const) {
    assert.throws(() => validateChanges([...changes], 'code', limited, 'delivery', {}), message);
  }
  // A build may exceed a smaller global limit, because only its own budget applies.
  const generous = policySchema.parse({ ...legacy, maxFiles: 1, maxChangeBytes: 5 });
  assert.throws(() => validateChanges(files(2), 'code', generous, 'delivery', {}), /Changed-file budget/);
  validateChanges(files(2, 3), 'code', { ...generous, spec: policy.spec }, 'build', {});
  assert.deepEqual([describeCapabilities('code', limited, 'build', {}).maxFiles, describeCapabilities('code', limited, 'build', {}).maxChangeBytes], [4, 30]);
  assert.deepEqual([describeCapabilities('code', limited, 'delivery', {}).maxFiles, describeCapabilities('code', limited, 'delivery', {}).maxChangeBytes], [2, 10]);
});

test('a budget stop is accepted only from a build stage that may change files, and only while the policy limit is exceeded', () => {
  const limited = policySchema.parse({ ...legacy, maxFiles: 2, maxChangeBytes: 10, spec: { build: { maxFiles: 4, maxChangeBytes: 30 } } });
  const files = { limit: 'files', observed: 5 } as const;
  const bytes = { limit: 'bytes', observed: 31 } as const;
  for (const stage of ['code', 'test', 'document'] as const) {
    const stop = acceptBudgetStop('build', stage, files, limited);
    assert.ok(stop instanceof BudgetExceeded);
    assert.deepEqual([stop.message, stop.budget], ['Changed-file budget exceeded', files]);
    assert.equal(acceptBudgetStop('build', stage, bytes, limited).message, 'Change-size budget exceeded');
  }
  // The limits of the build apply, not the smaller global ones, and a value at a limit is no breach.
  assert.throws(() => acceptBudgetStop('build', 'code', { limit: 'files', observed: 4 }, limited), /does not match/);
  assert.throws(() => acceptBudgetStop('build', 'code', { limit: 'bytes', observed: 30 }, limited), /does not match/);
  // A stage with no write permission has nothing to breach, and neither does another kind.
  for (const stage of stages.filter(stage => !['code', 'test', 'document'].includes(stage))) {
    assert.throws(() => acceptBudgetStop('build', stage, files, limited), /does not match/, stage);
  }
  for (const kind of ['delivery', 'spec_change', undefined] as const) {
    assert.throws(() => acceptBudgetStop(kind, 'code', files, limited), /does not match/, String(kind));
  }
});

test('build authority lists the frozen automatic files and the approved grants, and records which files can be deleted', () => {
  const state = createLifecycle(7, 'maintainer', 'Build', 'a'.repeat(40), 'main', 'a'.repeat(40), undefined,
    { requestedBy: 'maintainer', grants: [] });
  state.plan = makePlan('Build', 0);
  state.approval = approvePlan({ phase: 'awaiting_approval', plan: state.plan, version: 1, authorized: true, actor: 'maintainer',
    commentId: 1, at: '2026-09-08T12:00:00Z' });
  registerFrozenBuild(state, [granted], { automatic: ['test/auto.test.ts'], removable: ['test/auto.test.ts'] });
  const [kind, authority] = changeAuthority(state, [oldTest]);
  assert.equal(kind, 'build');
  assert.deepEqual([authority.mutableBaselineTests, authority.removableBaselineTests], [['test/auto.test.ts', granted], ['test/auto.test.ts']]);
  // Nothing is editable until the plan is approved and bound to the same frozen build.
  state.approval = undefined;
  assert.deepEqual(changeAuthority(state, [oldTest])[1].mutableBaselineTests, []);
  assert.deepEqual(changeAuthority(state, [oldTest])[1].removableBaselineTests, []);
});

// These calls must remain compile errors even when a stage proposes no changes.
if (false) {
  // @ts-expect-error Missing lifecycle kind and authority.
  validateChanges([], 'code', policy);
  // @ts-expect-error Missing authority.
  assessChanges([], 'code', policy, 'build');
}
