import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { authorize, commandRefusal, controls } from '../src/commands.ts';
import { assertReportFor, blockerSchema, phaseSchema, policySchema, type Report } from '../src/contracts.ts';
import { makePlan, type Command, type Phase } from '../src/domain.ts';
import { assertJobAuthorization, branchFor, createLifecycle, startJob, type LifecycleKind } from '../src/lifecycle.ts';
import { lifecycleKinds } from '../src/profiles.ts';
import { recoveryGuidance, routeRecovery } from '../src/recovery.ts';
import { registerFrozenBuild } from './fixtures/build.ts';

const policy = policySchema.parse({ ...JSON.parse(readFileSync('.github/sdlc/policy.json', 'utf8')), spec: {},
  prFeedback: { autoRound: false, sources: ['copilot_review'], maxRounds: 2, resolveFixedBotThreads: false } });
const sha = 'a'.repeat(40);
const at = '2026-09-08T12:00:00Z';
const operations = ['approve', 'revise', 'amend', 'approve-amendment', 'reject-amendment', 'pause', 'cancel',
  'resume', 'retry', 'address', 'propose-maintenance', 'build', 'invalid'] as const;
type Operation = Command['kind'];

function commandState(kind: LifecycleKind) {
  const state = createLifecycle(123, 'author', 'Request', sha, 'main', sha, undefined,
    kind === 'spec_change' ? kind : 'delivery');
  if (kind === 'build') {
    registerFrozenBuild(state);
    state.branch = branchFor(kind, 123, 1);
  }
  return state;
}

function expected(kind: LifecycleKind, phase: Phase): Operation[] {
  if (phase === 'merged' || phase === 'cancelled') return [];
  if (phase === 'pr_open') return kind === 'spec_change' ? ['address', 'revise'] : ['address'];
  if (kind !== 'delivery' && ['amending', 'awaiting_amendment', 'integrating', 'maintaining'].includes(phase)) return [];
  if (kind === 'spec_change' && ['security', 'testing', 'documenting'].includes(phase)) return [];
  const allowed: Operation[] = ['cancel', 'revise'];
  if (phase === 'awaiting_approval') allowed.push('approve');
  if (kind === 'delivery') {
    allowed.push('amend');
    if (phase === 'awaiting_amendment') allowed.push('approve-amendment', 'reject-amendment');
    if (phase === 'blocked') allowed.push('propose-maintenance');
  }
  allowed.push(phase === 'paused' ? 'resume' : phase === 'blocked' ? 'retry' : 'pause');
  return allowed;
}

test('command authority and displayed controls cover all registered kinds, roles and phases', () => {
  for (const kind of lifecycleKinds) for (const phase of phaseSchema.options) {
    const state = commandState(kind);
    state.phase = phase;
    state.plan = makePlan('Proposal', 0);
    state.resumePhase = 'researching';
    if (phase === 'pr_open') state.prNumber = 45;
    const text = controls(state, policy);
    const displayed = [...text.matchAll(/`\/sdlc ([a-z-]+)[^`]*`/g)].map(match => match[1]);
    const permitted = expected(kind, phase);
    for (const command of operations) {
      const label = `${kind}/${phase}/${command}`;
      for (const role of ['maintainer', 'requester', 'other'] as const) {
        const eligible = role === 'maintainer' || role === 'requester' && kind !== 'build' &&
          !['resume', 'retry', 'propose-maintenance'].includes(command);
        assert.equal(authorize(kind, command, role, phase), eligible && permitted.includes(command), `${label}/${role}`);
      }
      const available = !commandRefusal(state, command, 'maintainer', policy);
      assert.equal(displayed.includes(command), available, `${label}: ${text}`);
      if (available && commandRefusal(state, command, 'requester', policy)) {
        assert.match(text, new RegExp('`/sdlc ' + command + '[^`]*`( on this issue)? \\(maintainer\\)'), label);
      }
    }
  }
  // Unregistered runtime inputs must not inherit delivery or resume privileges.
  assert.equal(Reflect.apply(authorize, null, ['other', 'cancel', 'maintainer', 'coding']), false);
  assert.equal(Reflect.apply(authorize, null, ['delivery', 'constructor', 'maintainer', 'paused']), false);
});

test('every blocker has a bounded action and operator guidance for each registered kind', () => {
  for (const kind of lifecycleKinds) for (const category of blockerSchema.shape.category.options) {
    const label = `${kind}/${category}`;
    const state = commandState(kind);
    const job = startJob(state, 'research', at);
    const report: Report = { jobId: job.id, inputSha: sha, outcome: 'blocked', summary: 'Check failed', changes: [],
      blocker: { category, scope: 'repository', paths: [], constraint: 'Constraint', diagnostics: [], remedies: ['Inspect'] } };
    if (kind === 'delivery' && category.startsWith('spec_')) {
      assert.throws(() => assertReportFor(kind, job.stage, report), /lifecycle kind/);
      continue;
    }
    assertReportFor(kind, job.stage, report);
    const recovery = routeRecovery(state, job, report, policy, [], at);
    const decision = kind === 'delivery' ? 'amend' : 'reject';
    const expected = { transient: 'retry', candidate_defect: 'repair', incomplete_work: 'continue',
      approval_conflict: decision, decision_required: decision, capability_gap: 'prerequisite',
      baseline_defect: kind === 'delivery' ? 'maintain' : 'prerequisite', unsafe_output: 'reject',
      spec_defect: 'reject', spec_conflict: 'reject', spec_baseline_defect: 'reject' }[category];
    assert.equal(recovery.action, expected, label);
    const automatic = ['retry', 'repair', 'continue'].includes(expected);
    assert.equal(recovery.attempts, automatic ? 1 : 0, label);
    const guidance = recoveryGuidance(state, recovery, policy);
    if (!automatic) {
      assert.equal(state.phase, expected === 'maintain' ? 'maintaining' : 'blocked', label);
      assert.ok(commandRefusal(state, 'retry', 'maintainer', policy), label);
      if (kind !== 'delivery') assert.match(guidance, /\/sdlc revise/, label);
    } else {
      assert.match(guidance, /Automatic limit/, label);
      for (let i = 0; i < policy.maxJobAttempts; i++) routeRecovery(state, job, report, policy, [], at);
      assert.equal(recovery.status, 'exhausted', label);
      assert.equal(state.phase, 'blocked', label);
      assert.equal(recovery.attempts, expected === 'repair' ? 1 : policy.maxJobAttempts, label);
    }
    // Test the full command surface against the actual recovery, not just its phase.
    const permitted: Operation[] = expected === 'maintain' ? ['cancel', 'pause', 'revise'] : ['cancel', 'revise'];
    for (const role of ['maintainer', 'requester', 'other'] as const) {
      for (const command of operations) {
        const eligible = role === 'maintainer' || role === 'requester' && kind !== 'build';
        assert.equal(!commandRefusal(state, command, role, policy), eligible && permitted.includes(command),
          `${label}/${role}/${command}`);
      }
    }
  }
});

test('only a writer can retry a spec baseline failure from registered preflight', () => {
  for (const kind of ['spec_change', 'build'] as const) {
    const state = commandState(kind);
    state.phase = 'preflighting';
    state.preflight = { kind: 'baseline', sourceSha: sha, resumePhase: 'researching' };
    const job = startJob(state, kind === 'spec_change' ? 'validate' : 'scan', at);
    assert.equal(job.purpose, 'baseline_preflight');
    const recovery = routeRecovery(state, job, { jobId: job.id, inputSha: sha, outcome: 'blocked',
      summary: 'Invalid default branch', changes: [], blocker: { category: 'spec_baseline_defect',
        scope: 'repository', paths: ['.specify/memory/constitution.md'], constraint: 'Missing constitution',
        diagnostics: [], remedies: ['Restore the constitution'] } }, policy, [], at);
    assert.equal(recovery.attempts, 0, kind);
    assert.match(recoveryGuidance(state, recovery, policy), /human must repair the default branch.*writer can use `\/sdlc retry`/s);
    for (const role of ['maintainer', 'requester', 'other'] as const) {
      const expected = role === 'maintainer' ? ['revise', 'cancel', 'retry'] :
        role === 'requester' && kind === 'spec_change' ? ['revise', 'cancel'] : [];
      for (const command of operations) {
        assert.equal(!commandRefusal(state, command, role, policy), expected.includes(command),
          `${kind}/${role}/${command}`);
      }
    }
  }
});

test('reserved baseline files never start maintenance, and an amendment cannot masquerade as research', () => {
  for (const kind of lifecycleKinds) {
    const state = commandState(kind);
    const job = startJob(state, 'research', at);
    if (state.kind) assert.throws(() => assertJobAuthorization(state, { ...job, purpose: 'amendment' }), /registered profile/);
    const recovery = routeRecovery(state, job, { jobId: job.id, inputSha: sha, outcome: 'blocked', summary: 'Invalid baseline',
      changes: [], blocker: { category: 'candidate_defect', scope: 'task', paths: ['.specify/memory/constitution.md'],
        constraint: 'The constitution is missing', diagnostics: [], remedies: ['Restore'] } }, policy, [], at);
    assert.equal(recovery.action, 'prerequisite');
    assert.equal(state.phase, 'blocked');
    assert.equal(state.maintenanceRecovery, undefined);
  }
});
