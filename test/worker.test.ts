import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { policySchema, specPolicySchema } from '../src/contracts.ts';
import { buildManifest, checkedSpecInputs, manifestHash } from '../src/build.ts';
import { BudgetExceeded, createLifecycle, executionHash, specBinding, startJob } from '../src/lifecycle.ts';
import { approvePlan, digest, makePlan } from '../src/domain.ts';
import { changeAuthority, describeCapabilities } from '../src/changes.ts';
import { acceptTriage, beginFeedback, collectFindings } from '../src/feedback.ts';
import { beginAmendment, decideAmendment, enterPreflight, routeRecovery } from '../src/recovery.ts';
import { readSpecFiles } from '../src/spec-io.ts';
import { buildManifestPath, constitutionPath, requirementHash, specHash } from '../src/spec.ts';
import { collectChanges, prepareContext, restoreCheckpoint, writeDraft } from '../src/worker.ts';
import { approvedBuild, fixtureBaseline, manifestText, readerRecord, readNote, registerFrozenBuild } from './fixtures/build.ts';

const policy = policySchema.parse(JSON.parse(readFileSync('.github/sdlc/policy.json', 'utf8')));

test('offline worker detects a stale edit, derives only changed files and checks against the published commit', t => {
  const workspace = mkdtempSync(join(tmpdir(), 'sdlc-spec-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const source = join(workspace, 'source');
  const feature = join(source, 'specs/012-read-note');
  const record = join(feature, 'requirements.json');
  const markdown = join(feature, 'spec.md');
  cpSync('test/fixtures/spec/012-read-note', feature, { recursive: true });
  mkdirSync(join(source, '.specify/memory'), { recursive: true });
  writeFileSync(join(source, '.specify/memory/constitution.md'), 'Rules');
  const git = (...args: string[]) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim();
  git('init', '--quiet');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Published');
  const base = git('rev-parse', 'HEAD');
  const before = readFileSync(record, 'utf8');
  const preload = join(workspace, 'offline.mjs');
  writeFileSync(preload, 'globalThis.fetch = () => { throw new Error("Unexpected network request"); };\n');
  const run = (operation: string, ...args: string[]) => {
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href,
      resolve('src/worker.ts'), operation, ...args], { cwd: workspace, encoding: 'utf8' });
    assert.equal(result.error, undefined);
    assert.equal(result.stdout, '');
    return { status: result.status, error: result.stderr };
  };
  const pass = { status: 0, error: '' };
  writeFileSync(markdown, readFileSync(markdown, 'utf8').replace('saved note.', 'changed note.'));
  const snapshot = () => readdirSync(feature).map(name => [name, statSync(join(feature, name), { bigint: true }).mtimeNs]);
  const edited = snapshot();
  assert.deepEqual(run('spec-check'), { status: 1, error: 'stale-requirements specs/012-read-note/requirements.json:1\n' });
  assert.deepEqual(snapshot(), edited);
  assert.equal(readFileSync(record, 'utf8'), before);
  assert.deepEqual(run('spec-derive'), pass);
  const generated = snapshot();
  assert.notEqual(readFileSync(record, 'utf8'), before);
  assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')).retired, JSON.parse(before).retired);
  assert.deepEqual(run('spec-derive'), pass);
  assert.deepEqual(run('spec-check', '--source', source, '--base', base), pass);
  assert.deepEqual(snapshot(), generated);
  assert.equal(git('status', '--porcelain'), 'M specs/012-read-note/requirements.json\n M specs/012-read-note/spec.md');

  const baseline = join(workspace, 'baseline');
  execFileSync('git', ['clone', '--quiet', '--no-local', source, baseline]);
  const modified = JSON.parse(readFileSync(record, 'utf8'));
  writeFileSync(record, JSON.stringify({ ...modified, retired: {} }, null, 2) + '\n');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qam', 'Omit the tombstone');
  assert.deepEqual(run('spec-check', '--baseline', baseline, '--base', base),
    { status: 1, error: 'tombstone specs/012-read-note/requirements.json:1\n' });
  assert.deepEqual(run('spec-check', '--base', 'f'.repeat(40)), { status: 1, error: 'git-read specs/:1\n' });
  assert.deepEqual(run('spec-check', '--level', 'typo'), { status: 1, error: 'arguments specs/:1\n' });
});

test('spec inputs reject invalid UTF-8, symlinks, executable files and oversized reads before derivation', t => {
  const root = mkdtempSync(join(tmpdir(), 'sdlc-spec-input-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const read = () => readSpecFiles(root, specPolicySchema.parse({ maxSpecBytes: 8 }));
  mkdirSync(join(root, 'specs'));
  const path = join(root, 'specs', 'bad\nname');
  writeFileSync(path, Buffer.from([0xff]));
  assert.throws(read, { issue: { rule: 'invalid-utf8', path: 'specs/bad?name', line: 1 } });
  writeFileSync(path, '123456789');
  assert.throws(read, /spec-bytes/);
  rmSync(path);
  writeFileSync(path, 'run', { mode: 0o755 });
  assert.throws(read, /file-mode/);
  rmSync(path);
  symlinkSync(root, path);
  assert.throws(read, /file-mode/);
  rmSync(path);
  mkdirSync(join(root, '.specify'));
  symlinkSync(root, join(root, '.specify/memory'));
  assert.throws(read, /file-mode/);
});

test('first derivation needs no prior commit and never creates a partial record on invalid input', t => {
  const root = mkdtempSync(join(tmpdir(), 'sdlc-first-spec-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const feature = join(root, 'specs/012-read-note');
  cpSync('test/fixtures/spec/012-read-note', feature, { recursive: true });
  const record = join(feature, 'requirements.json');
  rmSync(record);
  execFileSync('git', ['init', '--quiet', root]);
  const derive = () => spawnSync(process.execPath, ['src/worker.ts', 'spec-derive', '--source', root], { encoding: 'utf8' });
  const missing = derive();
  assert.equal(missing.status, 1);
  assert.equal(missing.stderr, 'missing-constitution .specify/memory/constitution.md:1\n');
  assert.throws(() => readFileSync(record), /ENOENT/);
  mkdirSync(join(root, '.specify/memory'), { recursive: true });
  writeFileSync(join(root, '.specify/memory/constitution.md'), 'Rules');
  assert.equal(derive().status, 0);
  assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')).retired, {});
  execFileSync(process.execPath, ['src/worker.ts', 'spec-check', '--source', root]);
});

test('the spec check lists its failed rules for the checks workflow and leaves nothing for a valid snapshot', t => {
  const root = mkdtempSync(join(tmpdir(), 'sdlc-spec-failure-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync('test/fixtures/spec/012-read-note', join(root, 'specs/012-read-note'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args]);
  git('init', '--quiet');
  git('add', '.');
  git('commit', '-qm', 'Published');
  const failure = join(root, 'spec-failure.json');
  const check = (record: string, ...args: string[]) => spawnSync(process.execPath, ['src/worker.ts', 'spec-check', '--source', root, ...args],
    { encoding: 'utf8', env: { ...process.env, SDLC_SPEC_FAILURE: record } });
  const invalid = check(failure);
  assert.deepEqual([invalid.status, invalid.stderr], [1, 'missing-constitution .specify/memory/constitution.md:1\n']);
  assert.deepEqual(JSON.parse(readFileSync(failure, 'utf8')), [{ rule: 'missing-constitution', path: '.specify/memory/constitution.md', line: 1 }]);
  rmSync(failure);
  // Without the variable, a failure still leaves only its stderr line and its exit code.
  assert.deepEqual([check('').status, readdirSync(root).includes('spec-failure.json')], [1, false]);
  mkdirSync(join(root, '.specify/memory'), { recursive: true });
  writeFileSync(join(root, '.specify/memory/constitution.md'), 'Rules');
  const valid = check(failure);
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(readdirSync(root).includes('spec-failure.json'), false);
  const hash = specHash({ '012': JSON.parse(readFileSync(join(root, 'specs/012-read-note/requirements.json'), 'utf8')) });
  const candidate = (expected: string) => spawnSync(process.execPath, ['src/worker.ts', 'spec-check', '--source', root],
    { encoding: 'utf8', env: { ...process.env, SDLC_SPEC_HASH: expected } });
  assert.equal(candidate(hash).status, 0);
  const mismatch = candidate(digest('different snapshot'));
  assert.deepEqual([mismatch.status, mismatch.stderr], [1, 'candidate-hash specs/:1\n']);
  // An unreadable input is listed too; the check result decides that it says nothing about the checked branch.
  assert.equal(check(failure, '--level', 'typo').status, 1);
  assert.deepEqual(JSON.parse(readFileSync(failure, 'utf8')), [{ rule: 'arguments', path: 'specs/', line: 1 }]);
});

test('workers accept only registered jobs at the exact trusted and source revisions', () => {
  const state = createLifecycle(123, 'requester', 'Feature', 'a'.repeat(40));
  const job = startJob(state, 'research', '2026-09-08T12:00:00Z');
  const input = { issue: 123, job: job.id, sourceSha: job.inputSha, controlSha: job.controlSha, stage: job.stage };
  assert.doesNotThrow(() => prepareContext(state, input));
  assert.throws(() => prepareContext(state, { ...input, controlSha: 'b'.repeat(40) }), /registered/);
  assert.throws(() => prepareContext(state, { ...input, issue: 124 }), /registered/);
  state.phase = 'paused';
  assert.throws(() => prepareContext(state, input), /registered/);
});

test('registered check dispatch rejects the wrong kind and stale inputs locally and in a target', () => {
  for (const target of [undefined, { id: 42, repository: 'octo/app' }]) {
    for (const kind of [undefined, 'spec_change', 'build'] as const) {
      const state = createLifecycle(123, 'requester', 'Feature', 'a'.repeat(40), 'main', 'b'.repeat(40), target,
        kind === 'spec_change' ? kind : 'delivery');
      state.kind = kind;
      enterPreflight(state, 'baseline', 'researching');
      if (kind === 'build') {
        assert.throws(() => startJob(state, 'scan', '2026-09-08T12:00:00Z'), /missing frozen build/);
        assert.equal(state.job, undefined);
        assert.equal(state.sequence, 0);
        registerFrozenBuild(state);
      }
      const job = startJob(state, kind === 'spec_change' ? 'validate' : 'scan', '2026-09-08T12:00:00Z');
      const input = { issue: 123, job: job.id, sourceSha: job.inputSha, controlSha: job.controlSha, stage: job.stage, kind: kind ?? 'delivery' };
      if (kind === 'build') {
        const frozen = state.build;
        delete state.build;
        assert.throws(() => prepareContext(state, input), /require a frozen snapshot/);
        state.build = { requestedBy: 'requester', grants: [] };
        assert.throws(() => prepareContext(state, input), /require a frozen snapshot/);
        state.build = frozen;
      }
      prepareContext(state, input);
      for (const stale of [{ job: '123-2' }, { sourceSha: job.controlSha }, { controlSha: job.inputSha },
        { kind: kind === 'spec_change' ? 'delivery' : 'spec_change' }]) {
        assert.throws(() => prepareContext(state, { ...input, ...stale }), /registered/);
      }
    }
  }
});

test('prepare entry point rejects untrusted workflow identity before creating context', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-prepare-'));
  const script = resolve('src/worker.ts');
  const preload = join(directory, 'deny-fetch.mjs');
  writeFileSync(preload, 'globalThis.fetch = async () => { throw new Error("Unexpected network request"); };\n');
  const trustedSha = 'a'.repeat(40);
  const environment = {
    ...process.env, GITHUB_WORKSPACE: directory, GITHUB_REPOSITORY: 'owner/repo', GH_TOKEN: 'unused',
    SDLC_BOT_LOGIN: 'sdlc[bot]', SDLC_ISSUE: '123', SDLC_JOB: '123-1', SDLC_SOURCE_SHA: trustedSha,
    SDLC_CONTROL_SHA: trustedSha, SDLC_STAGE: 'research', GITHUB_SHA: trustedSha, GITHUB_ACTOR: 'sdlc[bot]',
  };
  try {
    for (const override of [{ GITHUB_SHA: 'b'.repeat(40) }, { GITHUB_ACTOR: 'intruder' }]) {
      const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, script, 'prepare'], {
        cwd: directory, env: { ...environment, ...override }, encoding: 'utf8',
      });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /trusted workflow revision under the controller App identity/);
      // Matched on the scheme, not the API host: a hostname literal here reads as an incomplete
      // URL check to CodeQL, and ESM stack frames legitimately carry file:// paths.
      assert.doesNotMatch(result.stderr, /https:\/\//);
      assert.equal(result.error, undefined);
    }
    assert.throws(() => readFileSync(join(directory, '.sdlc-context.json')), /ENOENT/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('prepare entry point loads and validates the registered job before writing context', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-prepare-valid-'));
  const script = resolve('src/worker.ts');
  const preload = join(directory, 'mock-fetch.mjs');
  const sourceSha = 'a'.repeat(40);
  const state = createLifecycle(123, 'requester', 'Feature', sourceSha);
  state.plan = makePlan('Approved plan', 0, { allowTaskSplits: false, vendorSecurityPatches: [], dependencies: [],
    decisionGrants: [{ id: 'DEC-001', question: 'Select an adapter',
      options: [{ id: 'adapter-a', description: 'Existing adapter' }, { id: 'adapter-b', description: 'Fallback adapter' }],
      selectionCriteria: ['Prefer existing use'] }] });
  state.approval = approvePlan({ phase: 'awaiting_approval', plan: state.plan, version: 1,
    authorized: true, actor: 'requester', commentId: 1, at: '2026-09-08T12:00:00Z' });
  state.phase = 'coding';
  state.feedback = 'Repair';
  const job = startJob(state, 'code', '2026-09-08T12:00:00Z');
  state.decisionHistory = [{ grantId: 'DEC-001', optionId: 'adapter-a', rationale: 'Adjacent code uses this adapter',
    evidence: ['src/client.ts imports adapter-a'],
    job: { id: '123-0', stage: 'code', inputSha: sourceSha, controlSha: sourceSha, planHash: state.plan!.hash,
      createdAt: '2026-09-08T11:00:00Z', runId: 12 }, decidedAt: '2026-09-08T11:05:00Z' }];
  job.executionHash = executionHash(state);
  const decisions = structuredClone(state.decisionHistory);
  writeFileSync(preload, `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const read = fs.readFileSync;
fs.readFileSync = (path, ...args) => {
  const result = read(path, ...args);
  return String(path).endsWith('/.github/sdlc/policy.json') && JSON.parse(process.env.MOCK_STATE).kind === 'spec_change'
    ? JSON.stringify({ ...JSON.parse(result), spec: {} }) : result;
};
syncBuiltinESMExports();
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  const method = input instanceof Request ? input.method : init?.method || 'GET';
  if (method !== 'GET') throw new Error('Unexpected method: ' + method);
  const path = decodeURIComponent(url.pathname);
  if (path.endsWith('/git/ref/heads/main')) return Response.json({ object: { sha: '${sourceSha}' } });
  if (path.includes('/git/commits/')) return Response.json({ tree: { sha: '${'c'.repeat(40)}' } });
  if (path.includes('/git/trees/')) return Response.json({ truncated: false, tree: [
    { path: '.specify/memory/constitution.md', mode: '100644', type: 'blob', sha: '${'e'.repeat(40)}' },
    { path: 'specs/012-read-note/spec.md', mode: '100644', type: 'blob', sha: '${'f'.repeat(40)}' },
    { path: 'test/existing.test.ts', mode: '100644', type: 'blob', sha: '${'d'.repeat(40)}' }
  ] });
  if (!decodeURIComponent(url.pathname).endsWith('/repos/owner/repo/contents/issues/123.json')) throw new Error('Unexpected request: ' + url);
  if (url.searchParams.get('ref') !== 'sdlc-state') throw new Error('Missing trusted state ref: ' + url);
  const state = JSON.parse(process.env.MOCK_STATE);
  const raw = JSON.stringify(state);
  return new Response(JSON.stringify({ type: 'file', sha: '${'c'.repeat(40)}', size: Buffer.byteLength(raw),
    content: Buffer.from(raw).toString('base64') }), { status: 200, headers: { 'content-type': 'application/json' } });
};
`);
  const execute = (name: string, stored: unknown, overrides: Record<string, string> = {}) => {
    const workspace = join(directory, name);
    mkdirSync(workspace);
    const output = join(workspace, 'github-output.txt');
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, script, 'prepare'], {
      cwd: workspace, encoding: 'utf8', env: {
        ...process.env, MOCK_STATE: JSON.stringify(stored), GITHUB_WORKSPACE: workspace,
        GITHUB_OUTPUT: output, GITHUB_REPOSITORY: 'owner/repo', GH_TOKEN: 'unused',
        SDLC_BOT_LOGIN: 'sdlc[bot]', SDLC_ISSUE: '123', SDLC_JOB: job.id,
        SDLC_SOURCE_SHA: job.inputSha, SDLC_CONTROL_SHA: job.controlSha, SDLC_STAGE: job.stage,
        GITHUB_SHA: job.controlSha, GITHUB_ACTOR: 'sdlc[bot]', SDLC_AIC_CREDIT_LIMIT: '', ...overrides,
      },
    });
    return { result, workspace, output };
  };
  try {
    const valid = execute('valid', state);
    assert.equal(valid.result.status, 0, valid.result.stderr);
    const capabilities = describeCapabilities('code', policy, 'delivery', { baselineTests: ['test/existing.test.ts'] });
    assert.deepEqual(JSON.parse(readFileSync(join(valid.workspace, '.sdlc-context.json'), 'utf8')),
      { state, policy, capabilities, decisions });
    assert.equal(readFileSync(valid.output, 'utf8'), `base_sha=${state.baseSha}\nscan_sha=${state.headSha}\nmeasure_baseline=false\n`);
    assert.equal(JSON.parse(readFileSync(join(valid.workspace, '.sdlc-output/result.json'), 'utf8')).outcome, 'blocked');
    for (const [path, allowed] of [['test/feature/new.test.ts', true], ['test/existing.test.ts', false], ['src/controller.ts', false]] as const) {
      const checked = spawnSync(process.execPath, [script, 'check', path], {
        cwd: valid.workspace, env: { GITHUB_WORKSPACE: valid.workspace }, encoding: 'utf8',
      });
      assert.equal(checked.status, allowed ? 0 : 1, checked.stderr);
      assert.equal(JSON.parse(checked.stdout).allowed, allowed);
    }

    const securityState = structuredClone(state);
    securityState.phase = 'security';
    securityState.job!.stage = 'security';
    const security = execute('security', securityState, { SDLC_STAGE: 'security' });
    assert.equal(security.result.status, 0, security.result.stderr);
    const checkpoint = JSON.parse(readFileSync(join(security.workspace, '.sdlc-output/report.json'), 'utf8'));
    assert.equal(checkpoint.outcome, 'blocked');
    assert.match(checkpoint.summary, /Security review incomplete\. Review has not started/);
    assert.match(checkpoint.summary, /Outstanding work: all applicable security review areas/);
    assert.deepEqual(JSON.parse(readFileSync(join(security.workspace, '.sdlc-output/result.json'), 'utf8')),
      { ...checkpoint, jobId: job.id, inputSha: job.inputSha, changes: [] });

    const configured = execute('configured', state, { SDLC_AIC_CREDIT_LIMIT: '500' });
    assert.equal(configured.result.status, 0, configured.result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(configured.workspace, '.sdlc-context.json'), 'utf8')),
      { state, policy: { ...policy, maxJobCredits: 500 }, capabilities, decisions });

    // Agents get baseline numbers only while they describe the current base under the job's trusted revision.
    const gate = { sourcePaths: policy.sourcePaths, minimum: { lines: policy.coverage.lines, branches: policy.coverage.branches },
      maxDrop: policy.coverage.maxDrop };
    assert.deepEqual(capabilities.coverage, gate);
    const measuredState = { ...state, baselineCoverage: { lines: 97.5, branches: 90, baseSha: state.baseSha, controlSha: job.controlSha } };
    const measured = execute('measured', measuredState);
    assert.equal(measured.result.status, 0, measured.result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(measured.workspace, '.sdlc-context.json'), 'utf8')).capabilities.coverage,
      { ...gate, baseline: { lines: 97.5, branches: 90, sha: state.baseSha } });
    for (const [name, binding] of [['moved-base', { baseSha: 'e'.repeat(40) }], ['other-harness', { controlSha: 'f'.repeat(40) }]] as const) {
      const stale = execute(name, { ...measuredState, baselineCoverage: { ...measuredState.baselineCoverage, ...binding } });
      assert.equal(stale.result.status, 0, stale.result.stderr);
      assert.deepEqual(JSON.parse(readFileSync(join(stale.workspace, '.sdlc-context.json'), 'utf8')).capabilities, capabilities);
    }
    // Only a baseline preflight asks the checks workflow to measure, and only the commit that it probes.
    const preflightState = createLifecycle(123, 'requester', 'Feature', sourceSha);
    enterPreflight(preflightState, 'baseline', 'researching');
    const probe = startJob(preflightState, 'scan', '2026-09-08T12:00:00Z');
    const preflight = execute('preflight', preflightState, { SDLC_JOB: probe.id, SDLC_STAGE: 'scan' });
    assert.equal(preflight.result.status, 0, preflight.result.stderr);
    assert.equal(readFileSync(preflight.output, 'utf8'), `base_sha=${sourceSha}\nscan_sha=${probe.probeSha}\nmeasure_baseline=true\n`);
    const scanInput = { SDLC_JOB: probe.id, SDLC_STAGE: 'scan', SDLC_KIND: 'delivery' };
    const registered = execute('registered', preflightState, scanInput);
    assert.equal(registered.result.status, 0, registered.result.stderr);
    assert.match(readFileSync(registered.output, 'utf8'), /kind=delivery\nscanners=\["audit","secrets"\]\ncodeql=true\nvalidation=tests\n/);
    // A spec change preflights with its own check stage, so it measures no coverage and marks the run for its result job.
    const specState = createLifecycle(123, 'requester', 'Feature', sourceSha, 'main', sourceSha, undefined, 'spec_change');
    enterPreflight(specState, 'baseline', 'researching');
    const specProbe = startJob(specState, 'validate', '2026-09-08T12:00:00Z');
    const specPreflight = execute('spec-preflight', specState,
      { SDLC_JOB: specProbe.id, SDLC_STAGE: 'validate', SDLC_KIND: 'spec_change' });
    assert.equal(specPreflight.result.status, 0, specPreflight.result.stderr);
    assert.equal(readFileSync(specPreflight.output, 'utf8'),
      `base_sha=${sourceSha}\nscan_sha=${specProbe.probeSha}\nmeasure_baseline=false\n` +
      'kind=spec_change\nscanners=["secrets"]\ncodeql=false\nvalidation=spec-check\nbaseline_preflight=true\n');
    const writer = createLifecycle(123, 'requester', 'Feature', sourceSha, 'main', sourceSha, undefined, 'spec_change');
    const scenarios = [{ given: 'a note', when: 'I open it', then: 'I see it' }];
    writer.spec = { changeType: 'feature', features: ['123'], allocation: { 'NEW-1': 'REQ-123-001' } };
    writer.plan = makePlan('Write a note', 0, undefined, [{ feature: '123', op: 'add', id: 'NEW-1', text: 'See NEW-1.',
      scenarios, contentHash: requirementHash('See REQ-123-001.', scenarios), baseHash: null }], writer.spec);
    writer.approval = { ...approvePlan({ phase: 'awaiting_approval', plan: writer.plan, version: 1,
      authorized: true, actor: 'requester', commentId: 1, at: job.createdAt }), specBinding: specBinding(writer) };
    writer.phase = 'coding';
    writer.tasks = [{ id: 'update-specs', title: 'Write', description: 'Notes', requirementIds: ['REQ-123-001'],
      acceptance: ['Updated'], completed: false, dependsOn: [] }];
    startJob(writer, 'code', job.createdAt);
    const write = execute('spec-write', writer);
    assert.equal(write.result.status, 0, write.result.stderr);
    const specContext = JSON.parse(readFileSync(join(write.workspace, '.sdlc-context.json'), 'utf8'));
    assert.deepEqual(specContext.sourceSpec.specPaths, ['specs/012-read-note/spec.md']);
    assert.deepEqual(specContext.sourceSpec.constitutionPaths, ['.specify/memory/constitution.md']);
    assert.match(specContext.sourceSpec.constitutionHash, /^[a-f0-9]{64}$/);
    assert.deepEqual(specContext.requirementBlocks,
      [{ feature: '123', id: 'REQ-123-001', op: 'add',
        block: '#### REQ-123-001\n\nSee REQ-123-001.\n\n- Given a note, When I open it, Then I see it\n\n' }]);
    writer.job = undefined;
    writer.phase = 'scanning';
    writer.spec.integratedSha = 'd'.repeat(40);
    writer.spec.specHash = digest('spec candidate');
    const specGate = startJob(writer, 'scan', job.createdAt);
    const specScan = execute('spec-scan', writer, { SDLC_JOB: specGate.id, SDLC_STAGE: 'scan', SDLC_KIND: 'spec_change' });
    assert.equal(specScan.result.status, 0, specScan.result.stderr);
    assert.equal(readFileSync(specScan.output, 'utf8'), `base_sha=${writer.spec.integratedSha}\nscan_sha=${sourceSha}\nmeasure_baseline=false\n` +
      `kind=spec_change\nscanners=["secrets"]\ncodeql=false\nvalidation=spec-check\nbaseline_preflight=false\nspec_hash=${specGate.specHash}\n`);
    const plain = execute('plain-kind', state, { SDLC_KIND: 'delivery' });
    assert.equal(plain.result.status, 0, plain.result.stderr);
    assert.match(readFileSync(plain.output, 'utf8'), /validation=tests\nbaseline_preflight=false\n$/);
    const wrong = execute('wrong-kind', preflightState, { ...scanInput, SDLC_KIND: 'spec_change' });
    assert.notEqual(wrong.result.status, 0);
    assert.match(wrong.result.stderr, /registered/);
    const invalidLimit = execute('invalid-limit', state, { SDLC_AIC_CREDIT_LIMIT: '0' });
    assert.notEqual(invalidLimit.result.status, 0);
    assert.match(invalidLimit.result.stderr, /SDLC_AIC_CREDIT_LIMIT/);
    assert.throws(() => readFileSync(join(invalidLimit.workspace, '.sdlc-context.json')), /ENOENT/);

    const legacyState = structuredClone(state);
    delete legacyState.decisionHistory;
    legacyState.job!.executionHash = executionHash(legacyState);
    const legacy = execute('legacy', { ...legacyState, schemaVersion: 1 as const, spend: undefined });
    assert.equal(legacy.result.status, 0, legacy.result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(legacy.workspace, '.sdlc-context.json'), 'utf8')), {
      state: { ...legacyState, schemaVersion: 2, spend: { ...state.spend, historyComplete: false } },
      policy, capabilities, decisions: [],
    });

    const feedback = structuredClone(state);
    feedback.phase = 'pr_open';
    feedback.job = undefined;
    feedback.prNumber = 126;
    const advisory = { ruleId: 'rule', path: 'apps/ui.ts', line: 1, level: 'warning', securitySeverity: 4, message: 'Declined text' };
    const scan = { stage: 'scan' as const, sha: sourceSha, jobId: '123-1', runId: 1, summary: 'Passed',
      advisories: { diagnostics: [advisory], omitted: 0 } };
    feedback.evidence = [scan];
    beginFeedback(feedback, { ...policy, prFeedback: { autoRound: true, sources: ['pipeline_codeql', 'copilot_review'],
      maxRounds: 3, settleMinutes: 60, resolveFixedBotThreads: true } }, 1, 'auto', job.createdAt);
    await collectFindings(feedback.prFeedback!, (async function* () {
      yield { thread: { id: 'T1', commentId: 1 }, text: 'Repair text', path: 'apps/ui.ts', line: 4 };
    })(), scan);
    feedback.phase = 'triaging';
    const triage = startJob(feedback, 'review', job.createdAt);
    const triaging = execute('triage', feedback, { SDLC_JOB: triage.id, SDLC_STAGE: 'review' });
    assert.equal(triaging.result.status, 0, triaging.result.stderr);
    const context = JSON.parse(readFileSync(join(triaging.workspace, '.sdlc-context.json'), 'utf8'));
    assert.deepEqual(context.findings, feedback.prFeedback!.findings);
    assert.equal(context.state.prFeedback, undefined);
    assert.equal(context.state.evidence[0].advisories, undefined);
    assert.equal(context.capabilities.canProposeChanges, false);
    assert.equal(context.state.job.findingsHash, digest(context.findings));
    feedback.job = undefined;
    acceptTriage(feedback, [{ id: 'F1', verdict: 'fix', rationale: 'Needed', evidence: ['line 4'] },
      { id: 'F2', verdict: 'decline', rationale: 'Declined rationale', evidence: ['line 1'] }]);
    const repair = startJob(feedback, 'code', job.createdAt);
    const repairing = execute('repair', feedback, { SDLC_JOB: repair.id });
    assert.equal(repairing.result.status, 0, repairing.result.stderr);
    const repairText = readFileSync(join(repairing.workspace, '.sdlc-context.json'), 'utf8');
    assert.doesNotMatch(repairText, /Declined text|Declined rationale/);
    assert.deepEqual(JSON.parse(repairText).repairs, [{ id: 'F1', source: 'copilot_review', path: 'apps/ui.ts', line: 4,
      untrustedText: 'Repair text', rationale: 'Needed' }]);

    const mismatches: [string, unknown, Record<string, string>][] = [
      ['source', state, { SDLC_SOURCE_SHA: 'b'.repeat(40) }],
      ['stage', state, { SDLC_STAGE: 'security' }],
      ['approval', { ...state, approval: { ...state.approval!, planHash: 'd'.repeat(64) } }, {}],
      ['legacy-approval', { ...legacyState, schemaVersion: 1 as const, spend: undefined,
        approval: { ...state.approval!, planHash: 'd'.repeat(64) } }, {}],
      ['security-approval', { ...securityState,
        approval: { ...securityState.approval!, planHash: 'd'.repeat(64) } }, { SDLC_STAGE: 'security' }],
    ];
    for (const [name, stored, overrides] of mismatches) {
      const rejected = execute(name, stored, overrides);
      assert.notEqual(rejected.result.status, 0);
      assert.match(rejected.result.stderr, /registered job|approved plan/, name);
      assert.throws(() => readFileSync(join(rejected.workspace, '.sdlc-context.json')), /ENOENT/);
      assert.throws(() => readFileSync(join(rejected.workspace, '.sdlc-output/result.json')), /ENOENT/);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('collect entry point derives authority and changes from registered state', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-collect-'));
  const source = join(directory, 'source');
  const output = join(directory, '.sdlc-output');
  const script = resolve('src/worker.ts');
  try {
    mkdirSync(source);
    mkdirSync(output);
    const git = (...args: string[]) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim();
    git('init', '--quiet');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    writeFileSync(join(source, 'existing.txt'), 'before');
    git('add', '.');
    git('commit', '--quiet', '-m', 'fixture');
    const sha = git('rev-parse', 'HEAD');
    const state = createLifecycle(123, 'requester', 'Feature', sha);
    state.plan = makePlan('Approved plan', 0);
    state.approval = approvePlan({ phase: 'awaiting_approval', plan: state.plan, version: 1,
      authorized: true, actor: 'requester', commentId: 1, at: '2026-09-08T12:00:00Z' });
    state.phase = 'coding';
    state.feedback = 'Repair';
    const job = startJob(state, 'code', '2026-09-08T12:00:00Z');
    writeFileSync(join(directory, '.sdlc-context.json'), JSON.stringify({ state, policy }));
    writeFileSync(join(source, 'feature.txt'), 'actual change');

    writeFileSync(join(output, 'report.json'), JSON.stringify({
      outcome: 'pass', summary: 'Done', jobId: '999-999', inputSha: 'b'.repeat(40),
      changes: [{ path: 'forged.txt', content: 'forged' }],
    }));
    const rejected = spawnSync(process.execPath, [script, 'collect'], {
      cwd: directory, env: { ...process.env, GITHUB_WORKSPACE: directory }, encoding: 'utf8',
    });
    assert.notEqual(rejected.status, 0);
    assert.throws(() => readFileSync(join(output, 'result.json')), /ENOENT/);

    writeFileSync(join(output, 'report.json'), JSON.stringify({ outcome: 'pass', summary: 'Done' }));
    const accepted = spawnSync(process.execPath, [script, 'collect'], {
      cwd: directory, env: { ...process.env, GITHUB_WORKSPACE: directory }, encoding: 'utf8',
    });
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(output, 'result.json'), 'utf8')), {
      jobId: job.id, inputSha: job.inputSha, outcome: 'pass', summary: 'Done',
      changes: [{ path: 'feature.txt', content: 'actual change' }],
    });
    rmSync(join(source, 'feature.txt'));
    state.phase = 'security';
    job.stage = 'security';
    writeFileSync(join(directory, '.sdlc-context.json'), JSON.stringify({ state, policy }));
    for (const summary of ['Security review incomplete. All checks pending.',
      'Security review incomplete. Injection reviewed; authorization pending.']) {
      writeFileSync(join(output, 'report.json'), JSON.stringify({ outcome: 'blocked', summary }));
      const checkpoint = spawnSync(process.execPath, [script, 'collect'], {
        cwd: directory, env: { ...process.env, GITHUB_WORKSPACE: directory }, encoding: 'utf8',
      });
      assert.equal(checkpoint.status, 0, checkpoint.stderr);
      assert.deepEqual(JSON.parse(readFileSync(join(output, 'result.json'), 'utf8')),
        { jobId: job.id, inputSha: job.inputSha, outcome: 'blocked', summary, changes: [] });
    }
    state.phase = 'triaging';
    job.stage = 'review';
    job.purpose = 'pr_feedback';
    job.findingsHash = 'a'.repeat(64);
    writeFileSync(join(directory, '.sdlc-context.json'), JSON.stringify({ state, policy }));
    const triage = { outcome: 'pass', summary: 'Reviewed',
      verdicts: [{ id: 'F1', verdict: 'decline', rationale: 'Not applicable', evidence: ['Existing test'] }] };
    writeFileSync(join(output, 'report.json'), JSON.stringify(triage));
    execFileSync(process.execPath, [script, 'collect'], { cwd: directory, env: { ...process.env, GITHUB_WORKSPACE: directory } });
    assert.deepEqual(JSON.parse(readFileSync(join(output, 'result.json'), 'utf8')), {
      ...triage, jobId: job.id, inputSha: sha, findingsHash: job.findingsHash, changes: [],
    });
    state.kind = 'spec_change';
    job.purpose = undefined;
    job.specHash = digest('registered snapshot');
    writeFileSync(join(directory, '.sdlc-context.json'), JSON.stringify({ state, policy }));
    const analyze = { outcome: 'changes_requested', summary: 'Clarify the design',
      findings: [{ path: 'specs/012-read-note/plan.md', line: 5, requirementIds: [], target: 'plan', text: 'Missing design.' }] };
    writeFileSync(join(output, 'report.json'), JSON.stringify(analyze));
    execFileSync(process.execPath, [script, 'collect'], { cwd: directory, env: { ...process.env, GITHUB_WORKSPACE: directory } });
    assert.deepEqual(JSON.parse(readFileSync(join(output, 'result.json'), 'utf8')), {
      ...analyze, jobId: job.id, inputSha: sha, kind: state.kind, specHash: job.specHash, changes: [],
    });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('worker check and collection apply registered spec features and reject executable artifacts', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-kind-'));
  try {
    const source = join(directory, 'source');
    const path = 'specs/012-notes/spec.md';
    mkdirSync(join(source, 'specs/012-notes'), { recursive: true });
    const git = (...args: string[]) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim();
    git('init', '--quiet');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '--quiet', '--allow-empty', '-m', 'fixture');
    const sha = git('rev-parse', 'HEAD');
    const enabled = policySchema.parse({ ...policy, spec: {} });
    const context = { features: ['012'] };
    writeFileSync(join(source, path), 'text');
    assert.deepEqual(collectChanges(source, sha, 'code', enabled, 'spec_change', context), [{ path, content: 'text' }]);
    assert.throws(() => collectChanges(source, sha, 'code', enabled, 'build', context), /Build cannot/);
    chmodSync(join(source, path), 0o755);
    assert.throws(() => collectChanges(source, sha, 'code', enabled, 'spec_change', context), /mode/);
    const plan = makePlan('Approved spec', 0, undefined, [{ feature: '012', op: 'modify', id: 'REQ-012-001',
      text: 'Read a note', scenarios: [{ given: 'a note', when: 'opened', then: 'show the note' }],
      baseHash: digest('original'), contentHash: digest('changed') }]);
    for (const [kind, file, allowed] of [['spec_change', path, true], ['spec_change', 'specs/013-notes/spec.md', false],
      ['build', path, false], ['build', 'apps/service.js', true]] as const) {
      const state = { kind, spec: { features: ['012', '013'] }, job: { stage: 'code' }, plan, approval: { planHash: plan.hash } };
      writeFileSync(join(directory, '.sdlc-context.json'), JSON.stringify({ state, policy: enabled,
        capabilities: describeCapabilities('code', enabled, kind, context) }));
      const result = spawnSync(process.execPath, [resolve('src/worker.ts'), 'check', file], {
        cwd: directory, env: { GITHUB_WORKSPACE: directory }, encoding: 'utf8',
      });
      assert.equal(result.status, allowed ? 0 : 1, result.stderr);
      assert.equal(JSON.parse(result.stdout).allowed, allowed);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('collector includes edits, additions, and deletions without following symlinks', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-collector-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
    git('init', '--quiet');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    writeFileSync(join(directory, 'existing.txt'), 'before');
    writeFileSync(join(directory, 'removed.txt'), 'delete');
    git('add', '.');
    git('commit', '--quiet', '-m', 'fixture');
    const sha = git('rev-parse', 'HEAD');
    writeFileSync(join(directory, 'existing.txt'), 'after');
    writeFileSync(join(directory, 'added.txt'), 'added');
    rmSync(join(directory, 'removed.txt'));
    assert.deepEqual(collectChanges(directory, sha, 'code', policy, 'delivery', {}), [
      { path: 'added.txt', content: 'added' }, { path: 'existing.txt', content: 'after' },
      { path: 'removed.txt', content: null },
    ]);
    assert.throws(() => collectChanges(directory, sha, 'code', { ...policy, maxChangeBytes: 1 }, 'delivery', {}),
      /regular text files/);
    symlinkSync('/etc/hosts', join(directory, 'linked.txt'));
    assert.throws(() => collectChanges(directory, sha, 'code', policy, 'delivery', {}), /regular text files/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('a build collects under its own budgets and deletes a baseline test only when all its requirements are retired', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-build-collector-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
    git('init', '--quiet');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    mkdirSync(join(directory, 'test'));
    const baseline = ['test/editable.test.ts', 'test/immutable.test.ts', 'test/removable.test.ts'];
    for (const path of baseline) writeFileSync(join(directory, path), 'before');
    git('add', '.');
    git('commit', '--quiet', '-m', 'fixture');
    const sha = git('rev-parse', 'HEAD');
    const enabled = policySchema.parse({ ...policy, spec: { build: { maxFiles: 2, maxChangeBytes: 12 } } });
    const context = { baselineTests: baseline, mutableBaselineTests: ['test/editable.test.ts', 'test/removable.test.ts'],
      removableBaselineTests: ['test/removable.test.ts'] };
    const collect = (kind: 'build' | 'delivery') => collectChanges(directory, sha, 'test', enabled, kind, context);
    const reset = () => { git('checkout', '--quiet', '--', '.'); git('clean', '--quiet', '-fd'); };

    rmSync(join(directory, 'test/removable.test.ts'));
    assert.deepEqual(collect('build'), [{ path: 'test/removable.test.ts', content: null }]);
    reset();
    writeFileSync(join(directory, 'test/editable.test.ts'), 'after');
    assert.deepEqual(collect('build'), [{ path: 'test/editable.test.ts', content: 'after' }]);
    reset();
    rmSync(join(directory, 'test/editable.test.ts'));
    assert.throws(() => collect('build'), /deleted only when all its requirements are retired/);
    reset();
    writeFileSync(join(directory, 'test/immutable.test.ts'), 'after');
    assert.throws(() => collect('build'), /baseline tests are immutable/);
    reset();
    // A build reads its own budgets. The same policy leaves a delivery on the global limits. A file or byte breach names the
    // limit and the first value over it, so the collector can report it and the controller can check it.
    const failure = (run: () => unknown): unknown => { try { run(); } catch (error) { return error; } return undefined; };
    const budgets: [Record<string, string>, RegExp, { limit: string; observed: number }][] = [
      [{ 'test/a.test.ts': 'x', 'test/b.test.ts': 'x', 'test/c.test.ts': 'x' }, /Changed-file budget exceeded/, { limit: 'files', observed: 3 }],
      [{ 'test/large.test.ts': 'x'.repeat(13) }, /Change-size budget exceeded/, { limit: 'bytes', observed: 13 }],
      [{ 'test/a.test.ts': 'x'.repeat(7), 'test/b.test.ts': 'y'.repeat(7) }, /Change-size budget exceeded/, { limit: 'bytes', observed: 14 }],
    ];
    for (const [files, message, budget] of budgets) {
      for (const [path, content] of Object.entries(files)) writeFileSync(join(directory, path), content);
      const thrown = failure(() => collect('build'));
      assert.ok(thrown instanceof BudgetExceeded, message.source);
      assert.match(thrown.message, message);
      assert.deepEqual(thrown.budget, budget);
      assert.equal(collect('delivery').length, Object.keys(files).length);
      reset();
    }
    // The limits are inclusive: a result exactly at a limit is collected whole.
    for (const files of [{ 'test/a.test.ts': 'x', 'test/b.test.ts': 'x' }, { 'test/a.test.ts': 'x'.repeat(12) },
      { 'test/a.test.ts': 'x'.repeat(6), 'test/b.test.ts': 'y'.repeat(6) }]) {
      for (const [path, content] of Object.entries(files)) writeFileSync(join(directory, path), content);
      assert.deepEqual(collect('build').map(change => change.path), Object.keys(files).sort());
      reset();
    }
    // An oversize file is reported after the whole scan, so a path error wins whether it sorts before or after the file.
    for (const other of ['README.md', 'zz.md']) {
      writeFileSync(join(directory, 'test/large.test.ts'), 'x'.repeat(13));
      writeFileSync(join(directory, other), 'x');
      const thrown = failure(() => collect('build'));
      assert.ok(thrown instanceof Error && !(thrown instanceof BudgetExceeded), other);
      assert.match(thrown.message, /Testing agent may only change tests/, other);
      reset();
    }
    // Only a build treats the size of a single file as a budget. A delivery and every other failure keep their plain errors.
    writeFileSync(join(directory, 'test/large.test.ts'), 'x'.repeat(13));
    const oversize = failure(() => collectChanges(directory, sha, 'test', { ...enabled, maxChangeBytes: 12 }, 'delivery', context));
    assert.ok(oversize instanceof Error && !(oversize instanceof BudgetExceeded));
    assert.match(oversize.message, /regular text files/);
    reset();
    symlinkSync('/etc/hosts', join(directory, 'test/linked.test.ts'));
    const linked = failure(() => collect('build'));
    assert.ok(linked instanceof Error && !(linked instanceof BudgetExceeded));
    assert.match(linked.message, /regular text files/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('a build job collects and checks the same editable baseline tests that its capabilities list', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-build-entry-'));
  const source = join(directory, 'source');
  const output = join(directory, '.sdlc-output');
  const script = resolve('src/worker.ts');
  try {
    mkdirSync(join(source, 'test'), { recursive: true });
    mkdirSync(output);
    const git = (...args: string[]) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim();
    git('init', '--quiet');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    const baseline = ['test/automatic.test.ts', 'test/granted.test.ts', 'test/immutable.test.ts', 'test/retired.test.ts'];
    for (const path of baseline) writeFileSync(join(source, path), 'before');
    git('add', '.');
    git('commit', '--quiet', '-m', 'fixture');
    const sha = git('rev-parse', 'HEAD');
    const enabled = policySchema.parse({ ...policy, spec: {} });
    const state = createLifecycle(123, 'maintainer', 'Build', sha, 'main', sha, undefined, { requestedBy: 'maintainer', grants: [] });
    state.plan = makePlan('Approved plan', 0);
    state.approval = approvePlan({ phase: 'awaiting_approval', plan: state.plan, version: 1, authorized: true, actor: 'maintainer',
      commentId: 1, at: '2026-09-08T12:00:00Z' });
    registerFrozenBuild(state, ['test/granted.test.ts'],
      { automatic: ['test/automatic.test.ts', 'test/retired.test.ts'], removable: ['test/retired.test.ts'] });
    state.phase = 'coding';
    state.tasks = [{ id: 'implement', title: 'Implement', description: 'Implement the requirement', requirementIds: ['REQ-012-001'],
      acceptance: ['Works'], completed: false, dependsOn: [] }];
    startJob(state, 'code', '2026-09-08T12:00:00Z');
    const capabilities = describeCapabilities('code', enabled, ...changeAuthority(state, baseline));
    assert.deepEqual([capabilities.mutableBaselineTests, capabilities.removableTests, capabilities.immutableTests],
      [['test/automatic.test.ts', 'test/granted.test.ts', 'test/retired.test.ts'], ['test/retired.test.ts'], ['test/immutable.test.ts']]);
    writeFileSync(join(directory, '.sdlc-context.json'), JSON.stringify({ state, policy: enabled, capabilities }));
    writeFileSync(join(output, 'report.json'), JSON.stringify({ outcome: 'pass', summary: 'Done' }));
    const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], {
      cwd: directory, env: { ...process.env, GITHUB_WORKSPACE: directory }, encoding: 'utf8' });
    const reset = () => {
      git('checkout', '--quiet', '--', '.');
      rmSync(join(output, 'result.json'), { force: true });
    };
    // The check and the collection read the same lists, so an agent sees the verdict that the controller applies.
    for (const path of baseline) assert.equal(run('check', path).status === 0, capabilities.mutableBaselineTests.includes(path), path);
    const deletion = /deleted only when all its requirements are retired/;
    const cases: [string, 'edit' | 'delete', RegExp | undefined][] = [
      ['test/automatic.test.ts', 'edit', undefined], ['test/granted.test.ts', 'edit', undefined],
      ['test/retired.test.ts', 'edit', undefined], ['test/retired.test.ts', 'delete', undefined],
      ['test/automatic.test.ts', 'delete', deletion], ['test/granted.test.ts', 'delete', deletion],
      ['test/immutable.test.ts', 'edit', /baseline tests are immutable/], ['test/immutable.test.ts', 'delete', /baseline tests are immutable/],
    ];
    for (const [path, action, refusal] of cases) {
      if (action === 'delete') rmSync(join(source, path)); else writeFileSync(join(source, path), 'after');
      const result = run('collect');
      if (refusal) {
        assert.notEqual(result.status, 0, `${action} ${path}`);
        assert.match(result.stderr, refusal, `${action} ${path}`);
        assert.throws(() => readFileSync(join(output, 'result.json')), /ENOENT/);
      } else {
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(readFileSync(join(output, 'result.json'), 'utf8')).changes,
          [{ path, content: action === 'delete' ? null : 'after' }], `${action} ${path}`);
      }
      reset();
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('prepare gives a build agent job its frozen spec inputs and refuses a checkout that left the snapshot', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-prepare-build-'));
  const script = resolve('src/worker.ts');
  const preload = join(directory, 'mock-fetch.mjs');
  const annotated = (id: string) => `// @req ${id}\ntest('${id}', () => {});`;
  const tests = { 'test/modified.test.ts': annotated('REQ-012-001'), 'test/retired.test.ts': annotated('REQ-012-002'),
    'test/regression.test.ts': annotated('REQ-012-003') };
  const built = { 'REQ-012-001': 'd'.repeat(64), 'REQ-012-002': readerRecord.retired['REQ-012-002']! };
  const baseline = fixtureBaseline(tests, built);
  const enabled = policySchema.parse({ ...policy, spec: {} });
  const state = await approvedBuild(baseline, []);
  state.tasks = [{ id: 'implement', title: 'Implement', description: 'Implement the requirement', requirementIds: ['REQ-012-001'],
    acceptance: ['Works'], completed: false, dependsOn: [] }];
  const job = startJob(state, 'code', '2026-09-08T12:00:00Z');
  const scanState = structuredClone(state);
  scanState.job = undefined;
  scanState.phase = 'scanning';
  const scan = startJob(scanState, 'scan', '2026-09-08T12:00:00Z');
  const tree = [constitutionPath, 'specs/012-read-note/spec.md', ...Object.keys(tests)].map((path, index) =>
    ({ path, mode: '100644', type: 'blob', sha: String(index).repeat(40) }));
  writeFileSync(preload, `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const read = fs.readFileSync;
fs.readFileSync = (path, ...args) => {
  const result = read(path, ...args);
  return String(path).endsWith('/.github/sdlc/policy.json') ? JSON.stringify({ ...JSON.parse(result), spec: {} }) : result;
};
syncBuiltinESMExports();
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if ((input instanceof Request ? input.method : init?.method || 'GET') !== 'GET') throw new Error('Unexpected method');
  const path = decodeURIComponent(url.pathname);
  if (path.endsWith('/git/ref/heads/main')) return Response.json({ object: { sha: '${state.baseSha}' } });
  if (path.includes('/git/commits/')) return Response.json({ tree: { sha: '${'c'.repeat(40)}' } });
  if (path.includes('/git/trees/')) return Response.json({ truncated: false, tree: ${JSON.stringify(tree)} });
  if (!path.endsWith('/repos/owner/repo/contents/issues/7.json') || url.searchParams.get('ref') !== 'sdlc-state') {
    throw new Error('Unexpected request: ' + url);
  }
  const raw = process.env.MOCK_STATE;
  return new Response(JSON.stringify({ type: 'file', sha: '${'c'.repeat(40)}', size: Buffer.byteLength(raw),
    content: Buffer.from(raw).toString('base64') }), { status: 200, headers: { 'content-type': 'application/json' } });
};
`);
  const execute = (name: string, current: typeof state, stage: string, id: string, source?: Map<string, string>) => {
    const workspace = join(directory, name);
    mkdirSync(workspace);
    for (const [path, text] of source ?? []) {
      mkdirSync(join(workspace, 'source', path, '..'), { recursive: true });
      writeFileSync(join(workspace, 'source', path), text);
    }
    const output = join(workspace, 'github-output.txt');
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, script, 'prepare'], {
      cwd: workspace, encoding: 'utf8', env: {
        ...process.env, MOCK_STATE: JSON.stringify(current), GITHUB_WORKSPACE: workspace, GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: 'owner/repo', GH_TOKEN: 'unused', SDLC_BOT_LOGIN: 'sdlc[bot]', SDLC_ISSUE: '7', SDLC_JOB: id,
        SDLC_SOURCE_SHA: current.job!.inputSha, SDLC_CONTROL_SHA: current.job!.controlSha, SDLC_STAGE: stage,
        GITHUB_SHA: current.job!.controlSha, GITHUB_ACTOR: 'sdlc[bot]', SDLC_AIC_CREDIT_LIMIT: '', SDLC_KIND: 'build',
      },
    });
    return { result, workspace, output };
  };
  try {
    const checkout = new Map(baseline.files);
    const valid = execute('valid', state, 'code', job.id, checkout);
    assert.equal(valid.result.status, 0, valid.result.stderr);
    const context = JSON.parse(readFileSync(join(valid.workspace, '.sdlc-context.json'), 'utf8'));
    const frozen = state.build as Extract<NonNullable<typeof state.build>, { scope: unknown }>;
    assert.deepEqual(context.specInputs, { trust: 'untrusted-data', specSha: frozen.specSha, specHash: frozen.specHash, features: ['012'],
      files: ['plan.md', 'spec.md'].map(name => ({ path: `specs/012-read-note/${name}`, content: readNote(name) })),
      constitution: { path: constitutionPath, content: 'Constitution' } });
    assert.deepEqual(context.specInputs, checkedSpecInputs(frozen as never, readSpecFiles(join(valid.workspace, 'source'), enabled.spec!), enabled.spec!));
    // The context lists the same editable, deletable and immutable tests that the collection applies.
    const { mutableBaselineTests, removableTests, immutableTests } = context.capabilities;
    assert.deepEqual([mutableBaselineTests, removableTests, immutableTests],
      [['test/modified.test.ts', 'test/retired.test.ts'], ['test/retired.test.ts'], ['test/regression.test.ts']]);
    assert.equal(readFileSync(join(valid.workspace, '.sdlc-persona.md'), 'utf8'), readFileSync('.github/agents/code.build.agent.md', 'utf8'));
    assert.match(readFileSync(valid.output, 'utf8'), /kind=build\nscanners=\["audit","secrets"\]\ncodeql=true\nvalidation=tests\n/);

    const bytes = buildManifest(state, baseline, baseline, []);
    const candidate = structuredClone(state);
    candidate.job = undefined;
    candidate.headSha = 'b'.repeat(40);
    candidate.buildOutput = { headSha: candidate.headSha, manifestHash: manifestHash(bytes)! };
    const candidateJob = startJob(candidate, 'code', '2026-09-08T12:01:00Z');
    const generated = new Map(checkout).set(buildManifestPath, bytes);
    const prepared = execute('candidate', candidate, 'code', candidateJob.id, generated);
    assert.equal(prepared.result.status, 0, prepared.result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(prepared.workspace, '.sdlc-context.json'), 'utf8')).specInputs, context.specInputs);
    const forged = execute('forged-candidate-manifest', candidate, 'code', candidateJob.id,
      new Map(generated).set(buildManifestPath, `${bytes}\n`));
    assert.notEqual(forged.result.status, 0);
    assert.match(forged.result.stderr, /the spec changed since the freeze/);

    // A check stage reads no spec checkout and gets no spec inputs.
    const scanning = execute('scan', scanState, 'scan', scan.id);
    assert.equal(scanning.result.status, 0, scanning.result.stderr);
    assert.equal(JSON.parse(readFileSync(join(scanning.workspace, '.sdlc-context.json'), 'utf8')).specInputs, undefined);

    // A checkout whose manifest or spec differs from the freeze stops before any context or persona exists.
    const moved = new Map(checkout).set(buildManifestPath, manifestText({ ...built, 'REQ-012-001': 'e'.repeat(64) }));
    const edited = new Map(checkout).set('specs/012-read-note/spec.md', `${readNote('spec.md')}\nAnother paragraph.\n`);
    for (const [name, source] of [['moved-manifest', moved], ['edited-spec', edited], ['missing-spec', new Map<string, string>()]] as const) {
      const stale = execute(name, state, 'code', job.id, source);
      assert.notEqual(stale.result.status, 0, name);
      assert.match(stale.result.stderr, /the spec changed since the freeze; use \/sdlc revise/, name);
      assert.throws(() => readFileSync(join(stale.workspace, '.sdlc-context.json')), /ENOENT/, name);
      assert.throws(() => readFileSync(join(stale.workspace, '.sdlc-persona.md')), /ENOENT/, name);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('checkpoint drafts resume only for the same source, plan, workflow, stage, and task', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-checkpoint-'));
  try {
    const state = createLifecycle(123, 'requester', 'Feature', 'a'.repeat(40));
    state.plan = makePlan('Approved plan', 0);
    state.approval = approvePlan({ phase: 'awaiting_approval', plan: state.plan, version: 1,
      authorized: true, actor: 'requester', commentId: 1, at: '2026-09-08T12:00:00Z' });
    state.phase = 'coding';
    state.feedback = 'Repair';
    const job = startJob(state, 'code', '2026-09-08T12:00:00Z');
    routeRecovery(state, job, { jobId: job.id, inputSha: job.inputSha, outcome: 'blocked', summary: 'Partial implementation',
      changes: [{ path: 'feature/draft.txt', content: 'draft' }], blocker: { category: 'incomplete_work', scope: 'task', paths: [],
        constraint: 'More checks needed', diagnostics: [], remedies: ['Continue'] } }, policy, [], '2026-09-08T12:01:00Z');
    const successor = startJob(state, 'code', '2026-09-08T12:02:00Z');
    for (const change of [{ inputSha: 'b'.repeat(40) }, { controlSha: 'b'.repeat(40) },
      { planHash: 'b'.repeat(64) }, { taskId: 'other' }, { stage: 'test' as const }]) {
      state.job = { ...successor, ...change };
      assert.equal(restoreCheckpoint(state, directory, policy, []), false);
    }
    state.job = successor;
    assert.equal(restoreCheckpoint(state, directory, policy, []), true);
    assert.equal(readFileSync(join(directory, 'feature/draft.txt'), 'utf8'), 'draft');
    assert.equal(state.headSha, 'a'.repeat(40));
    assert.deepEqual(state.evidence, []);
    writeDraft(directory, [{ path: 'feature/draft.txt', content: null }]);
    assert.throws(() => readFileSync(join(directory, 'feature/draft.txt')), /ENOENT/);
    assert.throws(() => writeDraft(directory, [{ path: '../escape', content: 'unsafe' }]), /Unsafe draft/);
    symlinkSync(tmpdir(), join(directory, 'escape'));
    assert.throws(() => writeDraft(directory, [{ path: 'escape/outside.txt', content: 'unsafe' }]), /symlink/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('integration worker emits a deterministic receipt or a bounded blocker without live writes', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-integration-cli-'));
  try {
    const state = createLifecycle(123, 'requester', 'Feature', 'a'.repeat(40));
    state.plan = makePlan('Original plan', 0);
    state.approval = approvePlan({ phase: 'awaiting_approval', plan: state.plan, version: 1,
      authorized: true, actor: 'requester', commentId: 1, at: '2026-09-17T12:00:00Z' });
    beginAmendment(state, { branch: 'main', sha: 'c'.repeat(40) }, state.request, 'Retain source with repaired baseline', true, true);
    state.amendment!.plan = makePlan('Amended plan', 1);
    state.amendment!.status = 'awaiting_approval';
    state.phase = 'awaiting_amendment';
    decideAmendment(state, 2, 'maintainer', 2, '2026-09-17T12:01:00Z', true,
      { branch: 'main', sha: 'c'.repeat(40) }, state.request, true);
    startJob(state, 'integrate', '2026-09-17T12:02:00Z');
    writeFileSync(join(directory, '.sdlc-context.json'), JSON.stringify({ state, policy }));
    const preload = join(directory, 'mock-read-only.mjs');
    writeFileSync(preload, `
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  const method = input instanceof Request ? input.method : init?.method || 'GET';
  if (method !== 'GET') throw new Error('Integration attempted a live write');
  const path = decodeURIComponent(url.pathname);
  if (path === '/repos/owner/repo') return Response.json({ default_branch: 'main' });
  if (path.includes('/git/ref/')) return Response.json({ object: { sha: process.env.MOCK_BASELINE } });
  if (path.includes('/git/commits/')) return Response.json({ tree: { sha: 'd'.repeat(40) } });
  if (path.includes('/git/trees/')) return Response.json({ truncated: false, tree: [] });
  throw new Error('Unexpected request');
};
`);
    const output = join(directory, 'output.txt');
    for (const moved of [false, true]) {
      writeFileSync(output, '');
      const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, resolve('src/worker.ts'), 'integrate'], {
        cwd: directory, encoding: 'utf8', env: { GH_TOKEN: 'fixture', GITHUB_WORKSPACE: directory, GITHUB_REPOSITORY: 'owner/repo',
          SDLC_BOT_LOGIN: 'sdlc[bot]', GITHUB_OUTPUT: output, MOCK_BASELINE: (moved ? 'b' : 'c').repeat(40),
          ...(process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {}),
        },
      });
      if (!moved) {
        assert.equal(result.status, 0, result.stderr);
        assert.equal(readFileSync(output, 'utf8'), `integration_hash=${digest([])}\n`);
      } else {
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /baseline moved/);
        const blocker = JSON.parse(readFileSync(output, 'utf8').slice('blocker='.length));
        assert.equal(blocker.category, 'approval_conflict');
        assert.equal(blocker.scope, 'repository');
      }
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('check results use the verified kind, not the dispatch kind or the last scanner to finish', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-kind-'));
  const audit = join(directory, 'audit-outputs.json');
  const ok = { result: 'success' };
  const execute = (kind: string, stage: string, results: object, target = '') => {
    const result = spawnSync(process.execPath, [resolve('src/worker.ts'), 'checks'], { cwd: directory, encoding: 'utf8', env: {
      ...process.env, SDLC_JOB: '123-1', SDLC_SOURCE_SHA: 'a'.repeat(40), SDLC_STAGE: stage, SDLC_KIND: kind,
      SDLC_TARGET_ID: target, SDLC_CHECK_RESULTS: JSON.stringify(results), SDLC_AUDIT_OUTPUTS: audit,
    } });
    if (result.status !== 0) throw new Error(result.stderr);
    return JSON.parse(readFileSync(join(directory, '.sdlc-output/result.json'), 'utf8'));
  };
  try {
    for (const target of ['', '42']) {
      const prepare = { ...ok, outputs: { kind: 'spec_change', spec_hash: digest('snapshot') } };
      const inputs = { prepare, ...(target ? { source: ok } : {}) };
      const report = execute('spec_change', 'scan', { ...inputs, security: ok }, target);
      assert.equal(report.outcome, 'pass');
      assert.equal(report.kind, 'spec_change');
      assert.equal(report.specHash, digest('snapshot'));
      assert.throws(() => execute('spec_change', 'scan', { prepare: { ...ok, outputs: { kind: 'spec_change' } }, security: ok }, target),
        /Missing registered spec candidate hash/);
      assert.equal(execute('spec_change', 'scan', { ...inputs, security: { result: 'skipped' } }, target).outcome, 'changes_requested');
      assert.equal(execute('spec_change', 'validate', inputs, target).outcome, 'changes_requested');
      assert.equal(execute('spec_change', 'validate', { ...inputs, tests: ok }, target).summary, 'Spec check passed.');
      assert.throws(() => execute('delivery', 'scan', { ...inputs, security: ok }, target), /kind does not match/);
      assert.throws(() => execute('spec_change', 'scan', { prepare: ok, security: ok }, target), /kind does not match/);
      const build = { ...inputs, prepare: { ...ok, outputs: { kind: 'build' } }, tests: ok };
      assert.match(execute('build', 'validate', build, target).summary, /traceability/);
      assert.match(execute('build', 'validate', { ...build, traceability: ok }, target).summary, /traceability_receipt/);
      const evidence = { buildHash: digest('freeze'), planHash: digest('plan'), tests: {} };
      const outputs = { traceability: JSON.stringify(evidence) };
      assert.deepEqual(execute('build', 'validate', { ...build, traceability: { ...ok, outputs } }, target).traceability, evidence);
      assert.equal(execute('build', 'validate', { ...build, traceability: { result: 'skipped', outputs } }, target).traceability, undefined);
      const failure = execute('build', 'validate', { ...build, traceability: { result: 'failure',
        outputs: { diagnostics: JSON.stringify('Unknown requirement: REQ-012-001: test/reader.test.ts') } } }, target);
      assert.equal(failure.outcome, 'changes_requested');
      assert.equal(failure.blocker, undefined);
      assert.match(failure.summary, /Unknown requirement: REQ-012-001/);
    }
    writeFileSync(audit, JSON.stringify({ diagnostics: JSON.stringify('Audit failed first') }));
    const security = { result: 'failure', outputs: { diagnostics: JSON.stringify('Secret scan failed') } };
    const report = execute('delivery', 'scan', { prepare: { ...ok, outputs: { kind: 'delivery' } }, codeql: ok, security });
    assert.equal(report.outcome, 'changes_requested');
    assert.match(report.summary, /Audit failed first/);
    assert.doesNotMatch(report.summary, /Secret scan failed/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('check-result entry point treats skipped, missing, and failed checks as failures', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-check-result-'));
  const script = resolve('src/worker.ts');
  try {
    const execute = (stage: string, results: Record<string, { result: string; outputs?: {
      diagnostics?: string; integration_hash?: string; blocker?: string; coverage?: string; advisories?: string;
    } }>) => {
      execFileSync(process.execPath, [script, 'checks'], { cwd: directory, env: {
        ...process.env, SDLC_JOB: '123-1', SDLC_SOURCE_SHA: 'a'.repeat(40), SDLC_STAGE: stage,
        SDLC_CHECK_RESULTS: JSON.stringify(results), GITHUB_REPOSITORY: 'owner/repo', GITHUB_RUN_ID: '1',
      } });
      return JSON.parse(readFileSync(join(directory, '.sdlc-output/result.json'), 'utf8'));
    };
    const good = { prepare: { result: 'success' }, codeql: { result: 'success' }, security: { result: 'success' } };
    assert.equal(execute('scan', good).outcome, 'pass');
    const advisories = { diagnostics: [{ ruleId: 'rule', path: 'apps/ui.ts', line: 5, level: 'warning',
      securitySeverity: 3.1, message: 'Untrusted advisory' }], omitted: 2 };
    const codeql = { result: 'success', outputs: { advisories: JSON.stringify(advisories) } };
    assert.deepEqual(execute('scan', { ...good, codeql }).advisories, advisories);
    assert.equal(execute('scan', { ...good, codeql, security: { result: 'failure' } }).advisories, undefined);
    assert.equal(execute('validate', { ...good, codeql, tests: { result: 'success' } }).advisories, undefined);
    for (const result of ['skipped', 'failure', 'cancelled']) {
      assert.equal(execute('scan', { ...good, security: { result } }).outcome, 'changes_requested');
    }
    const diagnostics = 'CodeQL found 1 blocking or unclassified findings\n' +
      'js/regex/missing-regexp-anchor at test/turtle-graphics/ui.test.ts:93 (security severity 7.8)';
    const rejected = execute('scan', { ...good, codeql: {
      result: 'failure', outputs: { diagnostics: JSON.stringify(diagnostics) },
    } });
    assert.equal(rejected.outcome, 'changes_requested');
    assert.ok(rejected.summary.includes(diagnostics));
    assert.match(rejected.summary, /actions\/runs\/1/);
    const withoutDiagnostics = execute('scan', { ...good, codeql: { result: 'failure' } });
    for (const encoded of ['{', JSON.stringify({}), JSON.stringify('x'.repeat(6001)), 'x'.repeat(32_001)]) {
      assert.deepEqual(execute('scan', { ...good, codeql: {
        result: 'failure', outputs: { diagnostics: encoded },
      } }), withoutDiagnostics);
    }
    assert.deepEqual(execute('scan', { ...good, codeql: {
      result: 'success', outputs: { diagnostics: JSON.stringify(diagnostics) },
    } }), execute('scan', good));
    assert.equal(execute('validate', { prepare: { result: 'success' }, tests: { result: 'success' } }).outcome, 'pass');
    assert.equal(execute('validate', {}).outcome, 'changes_requested');
    // Baseline numbers come only from a successful coverage job in a passing scan, and they never decide the result.
    const numbers = { lines: 97.5, branches: 90 };
    const measured = { result: 'success', outputs: { coverage: JSON.stringify(numbers) } };
    assert.deepEqual(execute('scan', { ...good, coverage: measured }), { ...execute('scan', good), baselineCoverage: numbers });
    assert.deepEqual(execute('scan', { ...good, coverage: { result: 'failure' } }), execute('scan', good));
    for (const results of [{ ...good, coverage: { ...measured, result: 'failure' } }, { ...good, security: { result: 'failure' }, coverage: measured },
      { ...good, coverage: { result: 'success', outputs: { coverage: JSON.stringify({ ...numbers, lines: 101 }) } } },
      { ...good, coverage: { result: 'success', outputs: { coverage: JSON.stringify({ ...numbers, extra: 1 }) } } },
      { ...good, coverage: { result: 'success', outputs: { coverage: '{' } } },
      { ...good, coverage: { result: 'success', outputs: { coverage: JSON.stringify(numbers).padEnd(201) } } }]) {
      assert.equal(execute('scan', results).baselineCoverage, undefined);
    }
    assert.equal(execute('validate', { prepare: { result: 'success' }, tests: { result: 'success' }, coverage: measured })
      .baselineCoverage, undefined);
    const integrated = { prepare: { result: 'success' }, integration: { result: 'success', outputs: { integration_hash: 'a'.repeat(64) } } };
    assert.equal(execute('integrate', integrated).outcome, 'pass');
    assert.equal(execute('integrate', { ...integrated, integration: { result: 'success' } }).outcome, 'changes_requested');
    const blocked = { category: 'approval_conflict', scope: 'repository', paths: [], constraint: 'Conflict',
      diagnostics: [{ tool: 'policy', message: 'Overlapping file changes' }], remedies: ['Propose a resolution'] };
    assert.deepEqual(execute('integrate', { ...integrated, integration: {
      result: 'failure', outputs: { blocker: JSON.stringify(blocked) },
    } }).blocker, blocked);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('a failed test check can request only a coding repair through its untrusted outputs', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-test-result-'));
  const script = resolve('src/worker.ts');
  try {
    const execute = (tests: { result: string; outputs?: { diagnostics?: string; blocker?: string } }) => {
      execFileSync(process.execPath, [script, 'checks'], { cwd: directory, env: {
        ...process.env, SDLC_JOB: '123-1', SDLC_SOURCE_SHA: 'a'.repeat(40), SDLC_STAGE: 'validate',
        SDLC_CHECK_RESULTS: JSON.stringify({ prepare: { result: 'success' }, tests }), GITHUB_REPOSITORY: 'owner/repo', GITHUB_RUN_ID: '1',
      } });
      return JSON.parse(readFileSync(join(directory, '.sdlc-output/result.json'), 'utf8'));
    };
    const diagnostic = { tool: 'tests', ruleId: 'coverage.branches', path: 'src/text/cut.ts', line: 5,
      message: 'branches coverage regressed from 100% to 87.5% (maximum drop 0 points)' };
    const blocker = { category: 'candidate_defect', scope: 'repository', paths: ['src/text/cut.ts'],
      constraint: 'Coverage policy', diagnostics: [diagnostic], remedies: ['Add tests for the uncovered branch'] };
    const outputs = { diagnostics: JSON.stringify(`Candidate coverage failed\n${diagnostic.message}`), blocker: JSON.stringify(blocker) };
    const accepted = execute({ result: 'failure', outputs });
    assert.equal(accepted.outcome, 'changes_requested');
    assert.deepEqual(accepted.blocker, blocker);
    assert.ok(accepted.summary.endsWith(`Test diagnostics (untrusted check data):\nCandidate coverage failed\n${diagnostic.message}`));
    const generic = execute({ result: 'failure' }).blocker;
    assert.equal(generic.category, 'incomplete_work');
    assert.deepEqual(generic.diagnostics, [{ tool: 'platform', message: 'tests: failure' }]);
    for (const forged of [
      { ...blocker, category: 'baseline_defect' }, { ...blocker, scope: 'task' }, { ...blocker, diagnostics: [] },
      { ...blocker, diagnostics: [{ ...diagnostic, tool: 'codeql' }] },
      { ...blocker, paths: ['test/existing.test.ts'] }, { ...blocker, paths: ['src/controller.ts'] },
      { ...blocker, diagnostics: [{ ...diagnostic, path: '.github/workflows/ci.yml' }] },
      { ...blocker, diagnostics: [{ ...diagnostic, path: '../outside.ts' }] },
    ]) {
      assert.deepEqual(execute({ result: 'failure', outputs: { ...outputs, blocker: JSON.stringify(forged) } }).blocker, generic);
    }
    assert.deepEqual(execute({ result: 'failure', outputs: { ...outputs, blocker: '{' } }).blocker, generic);
    const cancelled = execute({ result: 'cancelled', outputs });
    assert.deepEqual(cancelled.blocker.diagnostics, [{ tool: 'platform', message: 'tests: cancelled' }]);
    assert.doesNotMatch(cancelled.summary, /Test diagnostics/);
    assert.equal(execute({ result: 'success', outputs }).outcome, 'pass');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('a failed baseline spec check names its rules and paths only from a validated artifact', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-spec-defect-'));
  const script = resolve('src/worker.ts');
  const artifact = join(directory, 'spec-failure.json');
  try {
    const execute = (options: { baseline?: string; kind?: string; tests?: string } = {}) => {
      const { baseline = 'true', kind = 'spec_change', tests = 'failure' } = options;
      execFileSync(process.execPath, [script, 'checks'], { cwd: directory, env: {
        ...process.env, SDLC_JOB: '123-1', SDLC_SOURCE_SHA: 'a'.repeat(40), SDLC_STAGE: 'validate', SDLC_KIND: kind,
        SDLC_CHECK_RESULTS: JSON.stringify({ prepare: { result: 'success', outputs: { kind, baseline_preflight: baseline,
          spec_hash: baseline === 'false' ? digest('candidate') : undefined } },
          tests: { result: tests } }),
        SDLC_SPEC_FAILURE: artifact, GITHUB_REPOSITORY: 'owner/repo', GITHUB_RUN_ID: '1',
      } });
      return JSON.parse(readFileSync(join(directory, '.sdlc-output/result.json'), 'utf8'));
    };
    const constitution = '.specify/memory/constitution.md';
    const requirements = 'specs/012-read-note/requirements.json';
    const issues = [{ rule: 'missing-constitution', path: constitution, line: 1 }, { rule: 'stale-requirements', path: requirements, line: 3 }];
    writeFileSync(artifact, JSON.stringify(issues));
    const report = execute();
    assert.deepEqual([report.outcome, report.kind], ['changes_requested', 'spec_change']);
    assert.equal(report.summary, `The spec baseline check failed on the default branch: missing-constitution ${constitution}:1; ` +
      `stale-requirements ${requirements}:3. Inspect https://github.com/owner/repo/actions/runs/1.`);
    assert.deepEqual(report.blocker, {
      category: 'spec_baseline_defect', scope: 'repository', paths: [constitution, requirements],
      constraint: 'The default branch must pass the spec check before a spec change can start',
      diagnostics: [
        { tool: 'policy', ruleId: 'missing-constitution', line: 1, message: `missing-constitution ${constitution}:1`, path: constitution },
        { tool: 'policy', ruleId: 'stale-requirements', line: 3, message: `stale-requirements ${requirements}:3`, path: requirements },
      ],
      remedies: ['Repair the named rule and file on the default branch', 'Repeat the baseline preflight after the repair'],
    });

    writeFileSync(artifact, JSON.stringify(Array.from({ length: 7 }, (_, index) => ({ rule: 'tombstone', path: `specs/${index}/x.md`, line: index + 1 }))));
    const many = execute();
    assert.match(many.summary, /tombstone specs\/4\/x\.md:5; 2 more\. Inspect /);
    assert.equal(many.blocker.diagnostics.length, 7);

    // Text outside the safe path alphabet is neutralized, and an unsafe path is named in text but never listed as a path.
    writeFileSync(artifact, JSON.stringify([{ rule: 'tombstone', path: '../outside.md', line: 2 },
      { rule: 'tombstone', path: 'specs/a b.md', line: 2 }, issues[0]]));
    const unsafe = execute();
    assert.deepEqual(unsafe.blocker.paths, [constitution]);
    assert.deepEqual(unsafe.blocker.diagnostics.map((item: { path?: string }) => item.path), [undefined, undefined, constitution]);
    assert.match(unsafe.summary, /tombstone specs\/a\?b\.md:2/);

    // Anything else leaves the generic incomplete-work blocker, so an artifact can only add a named defect.
    const generic = (result: { blocker: { category: string; diagnostics: unknown[] }; summary: string }) => {
      assert.equal(result.blocker.category, 'incomplete_work');
      assert.deepEqual(result.blocker.diagnostics, [{ tool: 'platform', message: 'tests: failure' }]);
      assert.match(result.summary, /^Required checks failed or did not run: tests\./);
    };
    const valid = JSON.stringify(issues);
    for (const content of ['{', '[]', JSON.stringify([{ ...issues[0], extra: 1 }]), JSON.stringify([{ ...issues[0], rule: 'Missing Constitution' }]),
      JSON.stringify([{ ...issues[0], line: 0 }]), JSON.stringify([{ ...issues[0], path: 'x'.repeat(241) }]),
      JSON.stringify(Array.from({ length: 21 }, () => issues[0])), valid.padEnd(16_001),
      JSON.stringify([{ rule: 'read-error', path: 'specs/', line: 1 }, { rule: 'git-read', path: 'specs/', line: 1 }])]) {
      writeFileSync(artifact, content);
      generic(execute());
    }
    rmSync(artifact);
    generic(execute());
    writeFileSync(artifact, valid);
    const rejected = execute({ baseline: 'false' });
    assert.equal(rejected.blocker.category, 'spec_defect');
    assert.equal(rejected.specHash, digest('candidate'));
    assert.match(rejected.summary, /^The candidate spec check failed: missing-constitution/);
    writeFileSync(artifact, JSON.stringify([{ rule: 'clarification', path: 'specs/012-read-note/plan.md', line: 12 }]));
    const repair = execute({ baseline: 'false' });
    assert.equal(repair.blocker.category, 'candidate_defect');
    assert.equal(repair.blocker.diagnostics[0].message, 'clarification specs/012-read-note/plan.md:12');
    generic(execute({ kind: 'delivery' }));
    assert.equal(execute({ tests: 'success' }).outcome, 'pass');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('a failed security check requests only lockfile maintenance or a maintainer credential fix', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-security-result-'));
  const script = resolve('src/worker.ts');
  type Check = { result: string; outputs?: { diagnostics?: string; blocker?: string } };
  try {
    const execute = (security: Check, codeql: Check = { result: 'success' }) => {
      execFileSync(process.execPath, [script, 'checks'], { cwd: directory, env: {
        ...process.env, SDLC_JOB: '123-1', SDLC_SOURCE_SHA: 'a'.repeat(40), SDLC_STAGE: 'scan', GITHUB_REPOSITORY: 'owner/repo',
        SDLC_CHECK_RESULTS: JSON.stringify({ prepare: { result: 'success' }, codeql, security }), GITHUB_RUN_ID: '1',
      } });
      return JSON.parse(readFileSync(join(directory, '.sdlc-output/result.json'), 'utf8'));
    };
    const report = (blocker: object, text: string) => ({ result: 'failure',
      outputs: { diagnostics: JSON.stringify(text), blocker: JSON.stringify(blocker) } });
    const advisory = { tool: 'audit', ruleId: 'GHSA-ghv9-86vm-4v8m', path: 'package-lock.json',
      message: 'critical GHSA-ghv9-86vm-4v8m in cross-spawn >=7.0.0 <7.1.0 at node_modules/cross-spawn: Command injection' };
    const audit = { category: 'candidate_defect', scope: 'repository', paths: ['package-lock.json'],
      constraint: 'The dependency audit must find no high or critical vulnerabilities', diagnostics: [advisory],
      remedies: ['Update the vulnerable packages in the lockfile to fixed versions'] };
    const credential = { tool: 'secrets', ruleId: 'github-pat', path: 'src/config.ts', line: 3,
      message: 'Potential github-pat credential at src/config.ts:3' };
    const secret = { category: 'capability_gap', scope: 'repository', paths: ['src/config.ts'],
      constraint: 'Secret scanning must find no credentials in the scanned source', diagnostics: [credential],
      remedies: ['Revoke or rotate each exposed credential'] };

    const audited = execute(report(audit, `Dependency audit found 1 package\n${advisory.message}`));
    assert.deepEqual(audited.blocker, audit);
    assert.ok(audited.summary.endsWith(`Security scan diagnostics (untrusted scanner data):\nDependency audit found 1 package\n${advisory.message}`));
    const shrinkwrap = { ...audit, paths: ['npm-shrinkwrap.json'], diagnostics: [{ ...advisory, path: 'npm-shrinkwrap.json' }] };
    assert.deepEqual(execute(report(shrinkwrap, 'Audit')).blocker, shrinkwrap);
    assert.deepEqual(execute(report(secret, credential.message)).blocker, secret);

    // When both scanners fail, the finding that needs a maintainer comes first and both reports share the summary limit.
    const codeqlBlocker = { category: 'candidate_defect', scope: 'repository', paths: ['src/feature.ts'], constraint: 'CodeQL policy',
      diagnostics: [{ tool: 'codeql', path: 'src/feature.ts', message: 'js/sql-injection at src/feature.ts:4' }], remedies: ['Repair'] };
    const codeql = report(codeqlBlocker, 'CodeQL found 1 blocking or unclassified findings');
    const both = execute(report(secret, 'x'.repeat(6000)), codeql);
    assert.deepEqual(both.blocker, secret);
    assert.match(both.summary, /Security scan diagnostics \(untrusted scanner data\):\nx{5000}\n\nCodeQL diagnostics \(untrusted scanner data\):\nCodeQL found/);

    const generic = execute({ result: 'failure' }).blocker;
    assert.deepEqual(generic.diagnostics, [{ tool: 'platform', message: 'security: failure' }]);
    for (const forged of [
      { ...audit, category: 'baseline_defect' }, { ...audit, scope: 'task' }, { ...audit, diagnostics: [] },
      { ...audit, paths: ['src/controller.ts'] }, { ...audit, paths: [], diagnostics: [{ ...advisory, path: undefined }] },
      { ...audit, diagnostics: [{ ...advisory, tool: 'codeql' }] }, { ...secret, category: 'candidate_defect' },
      { ...secret, category: 'baseline_defect' }, { ...secret, paths: ['../outside.ts'] },
      { ...secret, diagnostics: [{ ...credential, tool: 'audit' }] },
    ]) {
      assert.deepEqual(execute(report(forged, 'Forged')).blocker, generic);
    }
    assert.deepEqual(execute(report({ ...secret, category: 'candidate_defect' }, 'Forged'), codeql).blocker, codeqlBlocker);
    assert.deepEqual(execute({ result: 'failure', outputs: { blocker: JSON.stringify(audit).padEnd(32_001) } }).blocker, generic);
    const cancelled = execute({ ...report(audit, 'Audit'), result: 'cancelled' });
    assert.deepEqual(cancelled.blocker.diagnostics, [{ tool: 'platform', message: 'security: cancelled' }]);
    assert.doesNotMatch(cancelled.summary, /Security scan diagnostics/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});