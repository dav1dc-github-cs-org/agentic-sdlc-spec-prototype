import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { buildTraceIds, readTraceTests, traceReporter, traceTests } from '../src/traceability.ts';
import { approvedBuild, enabledPolicy, fixtureBaseline, plannedBuild, readNote, readerRecord } from './fixtures/build.ts';
import { checkSpecSnapshot } from '../src/spec.ts';
import { frozenBuild } from '../src/build.ts';
import { maxStateBytes } from '../src/contracts.ts';
import { startJob } from '../src/lifecycle.ts';

const id = 'REQ-012-001';
const debt = 'REQ-013-001';
const path = 'example.test.mjs';
const name = `${id} reads a note`;
const example = `// @req ${id}\ntest('${name}', () => {});`;
const files = (text: string) => new Map([[path, text]]);
const effective = new Set([id, debt]);
const rows = (items: unknown[]) => items.map(item => JSON.stringify(item)).join('\n') + '\n';
const start = ['test:start', 0, path, name, null, false, false];
const pass = ['test:pass', 0, path, name, 'test', false, false];
const end = ['summary', true, 1];
const report = rows([start, pass, end]);
const check = (text: string, result = report, base = new Map<string, string>()) =>
  traceTests(files(text), base, result, [id], effective, new Set());

test('links passing leaves to in-scope IDs but does not require tests for outstanding debt', () => {
  assert.deepEqual(check(example), { [id]: [{ path, name: [name] }] });
  const legacy = `// @req ${debt}\ntest('${debt} old behavior', () => {});`;
  const head = files(legacy);
  head.set('new.test.mjs', example);
  const runtime = rows([
    ['test:start', 0, path, `${debt} old behavior`, null, false, false],
    ['test:pass', 0, path, `${debt} old behavior`, 'test', false, false],
    ['test:start', 0, 'new.test.mjs', name, null, false, false],
    ['test:pass', 0, 'new.test.mjs', name, 'test', false, false], ['summary', true, 2],
  ]);
  assert.deepEqual(traceTests(head, files(legacy), runtime, [id], effective, new Set()),
    { [id]: [{ path: 'new.test.mjs', name: [name] }] });
  assert.throws(() => traceTests(head, files(legacy), runtime, [id], effective, new Set([debt])), /Retired requirement: REQ-013-001/);
  assert.throws(() => traceTests(files(example), new Map(), report, [id, debt], effective, new Set()), /No passing test.*REQ-013-001/);
});

test('rejects invalid source annotations and new unlinked tests with only IDs and paths', () => {
  for (const [source, error] of [
    [example.replace(/^.*\n/, ''), /New test has no annotation: example.test.mjs/],
    [example.replace('012-001', '012-002'), /Unknown requirement: REQ-012-002/],
    [example.replace('012-001', '012-ABC'), /Unattached annotation/],
    [`${example}\n// @req ${id}`, /Unattached annotation/],
    [`${example}\ntest('orphan', () => {});`, /New test has no annotation/],
    [`${example}\n// @req ${debt}\ntest('${debt} example', () => {});`, /New test file must name one/],
    [example.replace(name, 'secret test label'), /Test name lacks requirement: REQ-012-001/],
    [example.replace('test(', 'test.skip('), /Skipped or todo test/],
    [example.replace('test(', 'test.todo('), /Skipped or todo test/],
    [`${example}\n${example}`, /Unsupported or ambiguous tests/],
    [`// @req ${id}\ndescribe('suite', () => { test('${name}', () => {}); });`, /Unattached annotation/],
    [`for (const value of [1]) { ${example} }`, /Unsupported or ambiguous tests/],
  ] as const) {
    assert.throws(() => check(source), (thrown: Error) => error.test(thrown.message) && !thrown.message.includes('secret test label'));
  }
  assert.throws(() => check(`${example}\ntest('new orphan', () => {});`, report, files(example)), /New test has no annotation/);
});

test('a partial build requires a passing test for each active rework requirement but not for debt outside the selection', async () => {
  const baseline = fixtureBaseline({}, readerRecord.active, '1'.repeat(64));
  for (const file of ['spec.md', 'plan.md']) baseline.files.set(`specs/013-other/${file}`, readNote(file).replaceAll('REQ-012-', 'REQ-013-'));
  const derived = checkSpecSnapshot(baseline.files, enabledPolicy.spec!, { base: baseline.files, derive: true });
  assert.deepEqual(derived.issues, []);
  for (const [path, text] of derived.derived) baseline.files.set(path, text);
  const build = frozenBuild(await plannedBuild(baseline, [], ['012']));
  assert.deepEqual(build.scope, { added: [], modified: [], retired: [], rework: ['012'] });
  const { active, retired } = buildTraceIds(build);
  assert.deepEqual(active, [id]);
  assert.deepEqual(traceTests(files(example), new Map(), report, active, effective, retired),
    { [id]: [{ path, name: [name] }] });
  const legacy = `test('old behavior', () => {});`;
  const legacyReport = report.replaceAll(name, 'old behavior');
  assert.throws(() => traceTests(files(legacy), files(legacy), legacyReport, active, effective, retired), /No passing test.*REQ-012-001/);
});

test('reads only contained regular UTF-8 test files within file and aggregate limits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sdlc-trace-read-'));
  try {
    const testDir = join(dir, 'test');
    const candidate = join(testDir, 'notes.test.ts');
    const outside = join(dir, 'outside');
    mkdirSync(testDir);
    mkdirSync(outside);
    writeFileSync(join(outside, 'notes.test.ts'), example);
    writeFileSync(candidate, example);
    assert.deepEqual([...readTraceTests(dir, enabledPolicy)], [['test/notes.test.ts', example]]);
    writeFileSync(candidate, Buffer.from([0xff]));
    assert.throws(() => readTraceTests(dir, enabledPolicy), /Unsupported test file: test\/notes.test.ts/);
    truncateSync(candidate, maxStateBytes + 1);
    assert.throws(() => readTraceTests(dir, enabledPolicy), /Unsupported test file: test\/notes.test.ts/);
    rmSync(candidate);
    symlinkSync(join(outside, 'notes.test.ts'), candidate);
    assert.throws(() => readTraceTests(dir, enabledPolicy), /Unsupported test file: test\/notes.test.ts/);
    rmSync(candidate);
    symlinkSync(outside, join(testDir, 'alias'), 'dir');
    assert.throws(() => readTraceTests(dir, { ...enabledPolicy, testPaths: ['test/alias/notes.test.ts'] }), /Unsupported test directory/);
    for (let i = 0; i <= 20; i++) {
      const path = join(testDir, `limit${String(i).padStart(2, '0')}.test.ts`);
      writeFileSync(path, '');
      truncateSync(path, maxStateBytes);
    }
    assert.throws(() => readTraceTests(dir, enabledPolicy), /Unsupported test file: test\/limit20.test.ts/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('rejects missing, duplicate, skipped, todo, truncated and wrong-path runtime records', () => {
  for (const runtime of [
    '', rows([start, pass]), rows([start, pass, start, pass, end]), rows([end]),
    rows([start, [...pass.slice(0, -2), true, false], end]),
    rows([start, [...pass.slice(0, -2), false, true], end]),
    rows([start, ['test:pass', 0, 'other.test.mjs', name, 'test', false, false], end]),
  ]) assert.throws(() => check(example, runtime), /Incomplete test results|No unique passing test result/);
});

test('the Node reporter matches qualified names across files and excludes output from tests', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sdlc-trace-'));
  try {
    const header = "import { describe, test } from 'node:test';\n";
    const nested = `${header}describe('suite', () => {\n${example.replace('() => {}', "() => { console.log('not a receipt'); }")}\n});`;
    const other = 'other.test.mjs';
    const otherSource = `${header}${example}`;
    writeFileSync(join(dir, path), nested);
    writeFileSync(join(dir, other), otherSource);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const runtime = execFileSync(process.execPath, ['--test', `--test-reporter=${traceReporter}`, path, other],
      { cwd: dir, encoding: 'utf8', env });
    assert.doesNotMatch(runtime, /not a receipt/);
    assert.deepEqual(traceTests(new Map([[path, nested], [other, otherSource]]), new Map(), runtime, [id], effective, new Set()),
      { [id]: [{ path, name: ['suite', name] }, { path: other, name: [name] }] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the traceability job verifies the registered build and writes a bounded receipt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sdlc-trace-job-'));
  try {
    const baseline = fixtureBaseline({}, { 'REQ-099-001': 'a'.repeat(64) });
    const state = await approvedBuild(baseline, []);
    state.phase = 'validating';
    const job = startJob(state, 'validate', '2026-09-08T12:05:00Z');
    for (const [file, text] of baseline.files) {
      const destination = join(dir, 'baseline', file);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, text);
    }
    const candidatePath = 'test/notes.test.ts';
    mkdirSync(join(dir, 'source', 'test'), { recursive: true });
    writeFileSync(join(dir, 'source', candidatePath), example);
    writeFileSync(join(dir, '.sdlc-context.json'), JSON.stringify({ state, policy: baseline.policy }));
    const output = join(dir, 'github-output');
    const runtime = join(dir, 'trace-results.jsonl');
    const execute = (sha = job.inputSha) => spawnSync(process.execPath, [resolve('src/worker.ts'), 'traceability'], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: output, SDLC_ISSUE: String(state.issueNumber),
        SDLC_JOB: job.id, SDLC_SOURCE_SHA: sha, SDLC_CONTROL_SHA: job.controlSha, SDLC_TRACE_RESULTS: runtime },
    });
    writeFileSync(runtime, report.replaceAll(path, candidatePath));
    const pass = execute();
    assert.equal(pass.status, 0, pass.stderr);
    assert.deepEqual(JSON.parse(readFileSync(output, 'utf8').trim().slice('traceability='.length)), {
      buildHash: state.plan!.buildHash, planHash: job.planHash, tests: { [id]: [{ path: candidatePath, name: [name] }] },
    });
    writeFileSync(output, '');
    assert.match(execute('b'.repeat(40)).stderr, /Dispatch does not match/);
    assert.equal(readFileSync(output, 'utf8'), '');
    writeFileSync(join(dir, 'source', candidatePath), example.replace(id, 'REQ-099-001'));
    assert.notEqual(execute().status, 0);
    assert.match(readFileSync(output, 'utf8'), /^diagnostics="Unknown requirement: REQ-099-001: test\/notes\.test\.ts/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
