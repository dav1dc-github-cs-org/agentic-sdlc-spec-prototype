import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { phaseSchema, stageSchema } from '../src/contracts.ts';
import { approvePlan, digest, makePlan, type Phase } from '../src/domain.ts';
import { registerFrozenBuild } from './fixtures/build.ts';
import { assertPublishable, createLifecycle, nextPublicationPhase, startJob, type Evidence } from '../src/lifecycle.ts';
import { afterGate, afterTasks, checkJobs, lifecycleKinds, profileFor, runsBaselinePreflight, stageForPhase, stagePhases,
  type Stage } from '../src/profiles.ts';
import { readPersona } from '../src/worker.ts';

const delivery = profileFor();
const legacyGates = ['scan', 'security', 'test', 'validate', 'document', 'review'] as const;
const legacyPhases: Record<typeof legacyGates[number], Phase> = {
  scan: 'scanning', security: 'security', test: 'testing', validate: 'validating', document: 'documenting', review: 'reviewing',
};

test('delivery preserves the original phase map and successful transitions, including rescans', () => {
  const oldStages: Partial<Record<Phase, Stage>> = {
    researching: 'research', decomposing: 'decompose', coding: 'code', scanning: 'scan',
    security: 'security', testing: 'test', validating: 'validate', documenting: 'document', reviewing: 'review',
    amending: 'research', integrating: 'integrate', preflighting: 'scan', maintaining: 'maintain', triaging: 'review',
  };
  for (const phase of phaseSchema.options) assert.equal(stageForPhase(delivery, phase), oldStages[phase]);
  for (const [ready, complete, phase] of [
    [true, false, 'coding'], [false, true, 'scanning'], [false, false, 'blocked'],
  ] as const) assert.equal(afterTasks(delivery, ready, complete), phase);
  for (const [gate, changed, prepared, phase] of [
    ['scan', false, false, 'security'], ['security', false, false, 'testing'], ['security', false, true, 'validating'],
    ['test', true, true, 'scanning'], ['test', false, true, 'validating'], ['validate', false, true, 'documenting'],
    ['document', true, false, 'scanning'], ['document', false, true, 'reviewing'], ['review', false, true, 'publishing'],
  ] as const) assert.equal(afterGate(delivery, gate, changed, prepared), phase);
});

test('delivery matches the old first-missing-gate walk for shuffled, duplicate and stale evidence', () => {
  let seed = 83;
  const random = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * limit);
  };
  const headSha = 'a'.repeat(40);
  for (let walk = 0; walk < 2000; walk++) {
    const evidence: Evidence[] = Array.from({ length: random(36) }, (_, index) => ({
      stage: legacyGates[random(legacyGates.length)]!, sha: random(2) ? headSha : 'b'.repeat(40),
      jobId: `123-${index + 1}`, runId: index + 1, summary: 'Passed',
    }));
    const missing = legacyGates.find(stage => !evidence.some(item => item.stage === stage && item.sha === headSha));
    assert.equal(nextPublicationPhase({ evidence, headSha }), missing ? legacyPhases[missing] : 'publishing');
  }
});

test('registered profiles select the ordered work, synthesized steps, and exact publication gates', () => {
  for (const [kind, preflight, publication, scan, validate, synthesized] of [
    ['delivery', 'code', legacyGates, ['codeql', 'audit', 'secrets'], ['tests'], []],
    ['spec_change', 'spec', ['scan', 'validate', 'review'], ['secrets'], ['spec-check'], ['decompose']],
    ['build', 'snapshot-and-code', legacyGates, ['codeql', 'audit', 'secrets'], ['tests', 'traceability'], []],
  ] as const) {
    const profile = profileFor(kind);
    assert.equal(profile.preflight, preflight);
    assert.deepEqual(profile.stages, ['research', 'decompose', 'code', ...publication]);
    assert.deepEqual(profile.publication, publication);
    assert.deepEqual(profile.scan, scan);
    assert.deepEqual(profile.validate, validate);
    assert.deepEqual(profile.synthesized, synthesized);
    const state = createLifecycle(123, 'writer', 'Request', 'a'.repeat(40));
    if (kind !== 'delivery') state.kind = kind;
    if (kind === 'spec_change') state.spec = { changeType: 'feature', features: ['012'], allocation: {}, specHash: digest('spec') };
    state.plan = makePlan('Approved plan', 0);
    const build = kind === 'build' ? registerFrozenBuild(state) : undefined;
    state.approval = approvePlan({ phase: 'awaiting_approval', plan: state.plan, version: 1, authorized: true,
      actor: 'writer', commentId: 1, at: '2026-09-08T12:00:00Z' });
    state.headSha = 'b'.repeat(40);
    state.tasks = [{ id: 'one', description: 'Task', acceptance: ['Done'], completed: true, title: 'Task', dependsOn: [] }];
    for (const gate of publication) {
      assert.equal(nextPublicationPhase(state), legacyPhases[gate]);
      assert.equal(stageForPhase(profile, legacyPhases[gate]), gate);
      state.phase = 'publishing';
      assert.throws(() => assertPublishable(state), new RegExp(`Missing current ${gate}`));
      const id = state.evidence.length + 1;
      state.evidence.push({ kind: state.kind, stage: gate, jobId: `123-${id}`, runId: id, sha: state.headSha, summary: 'Passed',
        ...(build && gate === 'validate' ? { traceability: { buildHash: state.plan.buildHash!, planHash: state.plan.hash,
          tests: { 'REQ-012-001': [{ path: 'test/notes.test.ts', name: ['REQ-012-001'] }] } } } : {}),
        ...(build && gate === 'review' ? { trace: { 'REQ-012-001': { code: ['src/notes.ts'], tests: ['test/notes.test.ts'] } } } : {}),
        ...(kind !== 'delivery' ? { specHash: digest('spec') } : {}) });
      assert.equal(afterGate(profile, gate, false, false), nextPublicationPhase(state));
    }
    assert.doesNotThrow(() => assertPublishable(state));
    if (build) {
      const { traceability } = state.evidence[3]!;
      delete state.evidence[3]!.traceability;
      assert.throws(() => assertPublishable(state), /Missing current validate/);
      state.evidence[3]!.traceability = traceability;
      delete state.evidence[5]!.trace;
      assert.throws(() => assertPublishable(state), /Missing current review/);
    }
    if (kind === 'spec_change') {
      for (const specHash of [undefined, digest('old')]) {
        state.evidence[1]!.specHash = specHash;
        assert.throws(() => assertPublishable(state), /Missing current validate/);
      }
      state.evidence[1]!.specHash = state.spec!.specHash;
      state.evidence[2]!.sha = state.baseSha;
      assert.throws(() => assertPublishable(state), /Missing current review/);
    }
    state.evidence[0]!.kind = kind === 'spec_change' ? 'build' : 'spec_change';
    assert.throws(() => assertPublishable(state), /Missing current scan/);
    for (const stage of [...profile.skipped, ...profile.synthesized]) {
      state.phase = stagePhases[stage];
      assert.equal(stageForPhase(profile, state.phase), undefined);
      assert.throws(() => startJob(state, stage, state.approval!.at), /phase/);
    }
  }
});

test('the preflight stage follows the profile: the spec profile checks the spec and never scans code', () => {
  for (const [kind, stage] of [['delivery', 'scan'], ['spec_change', 'validate'], ['build', 'scan']] as const) {
    const profile = profileFor(kind);
    assert.equal(stageForPhase(profile, 'preflighting'), stage);
    assert.ok(profile.deterministic.includes(stage));
  }
  const spec = profileFor('spec_change');
  // The preflight reuses the registered jobs of its stage, so it needs the spec check and neither CodeQL nor the scanners.
  assert.deepEqual(checkJobs(spec, 'validate', false), { required: ['prepare', 'tests'], jobs: ['prepare', 'spec-check'] });
  assert.deepEqual(checkJobs(spec, 'validate', true).required, ['source', 'prepare', 'tests']);
  assert.ok(checkJobs(delivery, 'scan', false).required.includes('codeql'));
  const state = createLifecycle(123, 'writer', 'Request', 'a'.repeat(40), 'main', 'a'.repeat(40), undefined, 'spec_change');
  state.phase = 'preflighting';
  state.preflight = { kind: 'baseline', sourceSha: state.headSha, resumePhase: 'researching' };
  assert.throws(() => startJob(state, 'scan', '2026-09-08T12:00:00Z'), /Stage does not match lifecycle phase/);
  const job = startJob(state, 'validate', '2026-09-08T12:00:00Z');
  assert.deepEqual([job.purpose, job.stage, job.probeSha, job.inputSha], ['baseline_preflight', 'validate', state.headSha, state.headSha]);
});

test('only a spec change preflights the baseline whatever policy.preflight says', () => {
  for (const kind of lifecycleKinds) {
    const profile = profileFor(kind);
    for (const enabled of [false, undefined]) assert.equal(runsBaselinePreflight(profile, enabled), kind === 'spec_change', `${kind}, ${enabled}`);
    assert.equal(runsBaselinePreflight(profile, true), true, kind);
  }
});

test('workflow choices cover the profiles and check jobs use the registered selection', () => {
  const checks = parse(readFileSync('.github/workflows/sdlc-checks.yml', 'utf8'));
  const source = parse(readFileSync('.github/workflows/sdlc-agent.md', 'utf8').split('---')[1]!);
  const compiled = parse(readFileSync('.github/workflows/sdlc-agent.lock.yml', 'utf8'));
  const agents = new Set(lifecycleKinds.flatMap(kind => profileFor(kind).agents));
  const deterministic = new Set(lifecycleKinds.flatMap(kind => profileFor(kind).deterministic));
  assert.deepEqual(new Set(stageSchema.options), new Set([...agents, ...deterministic]));
  for (const workflow of [source, compiled]) assert.deepEqual(workflow.on.workflow_dispatch.inputs.stage.options, [...agents]);
  assert.deepEqual(checks.on.workflow_dispatch.inputs.stage.options, [...deterministic]);
  assert.deepEqual(checks.on.workflow_dispatch.inputs.kind.options, lifecycleKinds);
  for (const job of [checks.jobs.prepare, checks.jobs.result]) {
    assert.ok(job.steps.some((step: { env?: Record<string, string> }) => step.env?.SDLC_KIND === '${{ inputs.kind }}'));
  }
  assert.match(checks.jobs.codeql.if, /needs\.prepare\.outputs\.codeql/);
  assert.equal(checks.jobs.security.strategy.matrix.scanner, '${{ fromJSON(needs.prepare.outputs.scanners) }}');
  for (const scanner of ['audit', 'secrets']) {
    assert.equal(checks.jobs.security.steps.find((step: { id?: string }) => step.id === scanner).if, `matrix.scanner == '${scanner}'`);
  }
  const spec = checks.jobs.tests.steps.find((step: { id?: string }) => step.id === 'spec');
  assert.equal(spec.if, "needs.prepare.outputs.validation == 'spec-check'");
  assert.match(spec.run, /worker\.ts spec-check --source source --baseline baseline --base "\$BASE_SHA"/);
});

test('the registered role uses its kind overlay, or the ordinary role only if absent', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-roles-'));
  try {
    writeFileSync(join(directory, 'review.agent.md'), 'Review');
    writeFileSync(join(directory, 'review.spec_change.agent.md'), 'Analyze');
    assert.equal(readPersona(directory, 'review', 'spec_change'), 'Analyze');
    assert.equal(readPersona(directory, 'review', 'delivery'), 'Review');
    assert.equal(readPersona(directory, 'review', 'build'), 'Review');
    mkdirSync(join(directory, 'review.build.agent.md'));
    assert.throws(() => readPersona(directory, 'review', 'build'), /EISDIR/);
    assert.throws(() => readPersona(directory, 'decompose', 'spec_change'), /No agent/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
