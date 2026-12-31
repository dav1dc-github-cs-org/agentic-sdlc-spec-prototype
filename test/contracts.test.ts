import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assertReportFor, costSchema, lifecycleSchema, migrateLifecycle, parseBuildCommentEvent, parseBuildRequest, parseIntakeEvent, planPolicySchema, policySchema,
  reportSchema, requirementIdSchema, resolvePolicy, withinSpecBudget, workerReportSchema, type SpecProposal } from '../src/contracts.ts';
import { assessChanges, describeCapabilities, mergeSnapshots, validateChanges } from '../src/changes.ts';
import { approvePlan, digest, makePlan } from '../src/domain.ts';
import { branchFor, createLifecycle, createTaskIssues, startJob, type Lifecycle } from '../src/lifecycle.ts';
import { enterPreflight, requirementChange, routeRecovery, validateRequirementCoverage } from '../src/recovery.ts';
import { advanceDependency, dependencyChanges, fetchPackageFiles, fileDigest, selectedDependencies, validateDependencyChanges,
  validatePlanPolicy, verifyDependencyFiles } from '../src/dependencies.ts';

export const policy = policySchema.parse(JSON.parse(readFileSync('.github/sdlc/policy.json', 'utf8')));

const hash = 'a'.repeat(64);
const sha = 'b'.repeat(40);
const permissions = { allowTaskSplits: false, vendorSecurityPatches: [], dependencies: [] };
const spec: NonNullable<Lifecycle['spec']> = { changeType: 'feature', features: ['012'], allocation: { 'NEW-1': 'REQ-012-001' } };
const build: NonNullable<Lifecycle['build']> = { specSha: sha, specHash: hash, manifestHash: null, constitutionHash: hash,
  scope: { added: ['REQ-012-001'], modified: [], retired: [], rework: ['1000'] }, requestedBy: 'writer', grants: [] };
const change = { feature: '012', op: 'add' as const, id: 'NEW-1', text: 'x'.repeat(1238),
  scenarios: [{ given: 'an open issue', when: 'a writer starts a build', then: 'a build starts' }] };
const contentHash = ({ scenarios, text }: Pick<typeof change, 'scenarios' | 'text'>) =>
  digest({ scenarios: scenarios.map(({ given, when, then }) => ({ given, then, when })), text });
const proposal: SpecProposal = [{ ...change, contentHash: contentHash(change), baseHash: null }];

test('spec policy defaults are opt-in, and build limits use the global schema ceilings, not delivery settings', () => {
  assert.equal(policy.spec, undefined);
  const enabled = policySchema.parse({ ...policy, spec: {} }).spec!;
  assert.deepEqual(enabled, {
    specPaths: ['specs/**'], derivedPaths: ['specs/*/requirements.json', 'specs/changes/**', '.sdlc/build-manifest.json'],
    constitutionPaths: ['.specify/**'], maxFeatures: 50, maxRequirements: 400, maxSpecBytes: 400000,
    maxRequirementChars: 2000, maxProposalChars: 48000,
    build: { label: 'agentic-SDLC-build', maxScopeRequirements: 100, maxTasks: 12, maxJobs: 80, maxFiles: 60,
      maxChangeBytes: 1000000, tag: false, statusIssue: null },
  });
  for (const statusIssue of [null, 42]) {
    assert.equal(policySchema.parse({ ...policy, spec: { build: { statusIssue } } }).spec!.build.statusIssue, statusIssue);
  }
  for (const invalid of [{ label: policy.label }, { label: policy.label.toLowerCase() }, { maxTasks: 13 }, { maxJobs: 101 },
    { maxScopeRequirements: 101 }, { maxFiles: 61 }, { maxChangeBytes: 1000001 }, { statusIssue: 0 }, { bypass: true }]) {
    assert.throws(() => policySchema.parse({ ...policy, spec: { build: invalid } }));
  }
});

test('build intake parses form fields, not free text or notes, and never truncates a partial build', () => {
  const parse = (body: string, max = 50) => parseBuildRequest(body, 'writer', max);
  const request = { requestedBy: 'writer', grants: [] };
  const form = (list: string) => `### Release name\r\n\r\nv1.2_rc-1\r\n\r\n### Feature list\r\n\r\n${list}\r\n\r\n### Notes\r\n\r\n### Feature list\r\n3`;
  assert.deepEqual(parse('Build all features'), request);
  assert.deepEqual(parse(form('_No response_')), { ...request, name: 'v1.2_rc-1' });
  assert.deepEqual(parse(form('12, 001, 012, 1234')), { ...request, name: 'v1.2_rc-1', features: ['001', '012', '1234'] });
  const fifty = Array.from({ length: 50 }, (_, i) => String(1 + i)).join(',');
  assert.deepEqual(parse(form(fifty)), { ...request, name: 'v1.2_rc-1', features: fifty.split(',').map(id => id.padStart(3, '0')) });
  for (const invalid of ['0', '1,,2', '1,', '-1', '1.5', '1-2', '12-read', '1e2', '9007199254740992', `${fifty},51`]) {
    assert.match(String(parse(form(invalid))), /Build refused: use 1 to 50/);
  }
  assert.match(String(parse(form('1, 2'), 1)), /Build refused: use 1 to 1/);
  for (const name of ['', 'bad name', 'a/b', 'x'.repeat(41), '_No response_', '..', 'x.lock', '.hidden', 'trailing.']) {
    assert.equal(parse(`### Release name\n${name}`), parse('### Release name\n'));
  }
  assert.match(String(parse('### Release name\n')), /Build refused: the release name must be .*no `\.lock` suffix/);
  assert.match(String(parse('### Feature list\n12\n### Feature list\n13')), /only once/);
});

test('an unfrozen build can only persist as a stopped request without job or grant authority', () => {
  const request = { requestedBy: 'writer', grants: [] };
  const state = { ...createLifecycle(12, 'writer', 'Build', sha), kind: 'build', intake: 'label',
    branch: branchFor('build', 12, 1), build: request, phase: 'blocked' };
  assert.deepEqual(migrateLifecycle(state), state);
  assert.equal(migrateLifecycle({ ...state, phase: 'cancelled' }).phase, 'cancelled');
  for (const fields of [{ intake: undefined }, { requester: 'author' }, { phase: 'preflighting' }, { sequence: 1 },
    { resumePhase: 'researching' }, { plan: makePlan('Plan', 0) }, { build: { ...request, grants: ['test/old.ts'] } },
    { build: { ...request, specSha: sha } }]) assert.throws(() => migrateLifecycle({ ...state, ...fields }));
});

test('only version 2 accepts spec fields and only on a matching lifecycle', () => {
  const state = createLifecycle(12, 'writer', 'Feature', sha);
  const job = startJob(state, 'research', '2026-09-08T12:00:00Z');
  const evidence = [{ stage: 'scan', sha, jobId: job.id, runId: 9, summary: 'Checked', specHash: hash }];
  const changeState = { ...state, kind: 'spec_change', spec, branch: branchFor('spec_change', 12, 1) };
  const buildState = { ...state, kind: 'build', build, intake: 'comment', branch: branchFor('build', 12, 1),
    job: { ...job, specHash: hash, specSha: sha }, evidence };
  for (const valid of [changeState, buildState]) assert.deepEqual(migrateLifecycle(valid), valid);
  for (const invalid of [{ ...changeState, build }, { ...buildState, spec }, { ...buildState, build: undefined },
    { ...state, spec }, { ...state, intake: 'comment' }, { ...changeState, spec: { ...spec, file: 'untrusted' } },
    { ...buildState, job: { ...buildState.job, specSha: 'c'.repeat(40) } },
    { ...buildState, evidence: [{ ...evidence[0], specHash: digest('stale') }] },
    { ...buildState, build: { ...build, scope: { ...build.scope, retired: build.scope.added } } },
    { ...changeState, spec: { ...spec, allocation: { ...spec.allocation, 'NEW-2': 'REQ-012-001' } } },
    { ...changeState, spec: { ...spec, allocation: { 'NEW-1': 'REQ-001' } } }]) assert.throws(() => migrateLifecycle(invalid));
  for (const fields of [{ kind: 'build' }, { intake: 'label' }, { spec }, { build }, { job: buildState.job }, { evidence },
    { plan: makePlan('Change', 0, permissions, proposal) }, { locks: { desired: [], acquired: [] } },
    { publishIntent: { branch: state.branch, headSha: sha } }]) {
    assert.throws(() => migrateLifecycle({ ...state, schemaVersion: 1, spend: undefined, ...fields }));
  }
  assert.equal(createTaskIssues('spec_change'), false);
  assert.equal(createTaskIssues('build'), true);
  assert.equal(createTaskIssues(), true);
});

test('plans, grants, and tasks share the ID grammar and keep proposal text out of the permission budget', () => {
  const state = createLifecycle(12, 'writer', 'Feature', sha);
  const task = { id: 'work', title: 'Work', description: 'Work', acceptance: ['Works'], dependsOn: [], completed: false };
  const grant = { id: 'DEC-001', question: 'Which adapter?', selectionCriteria: ['Prefer the existing adapter'],
    options: [{ id: 'a', description: 'First' }, { id: 'b', description: 'Second' }] };
  for (const [kind, requirements] of [
    [undefined, [{ id: 'REQ-001', text: 'Work' }]],
    ['spec_change', [{ id: 'NEW-1' }, { id: 'REQ-1000-001' }]],
    ['build', Array.from({ length: 100 }, (_, i) => ({ id: `REQ-012-${String(i + 1).padStart(3, '0')}`, hash }))],
  ] as const) {
    const requirementIds = requirements.map(item => item.id);
    const policy = planPolicySchema.parse({ ...permissions, requirements, decisionGrants: [{ ...grant, requirementIds: requirementIds.slice(0, 2) }] });
    assert.ok(JSON.stringify(policy).length <= 16000);
    const plan = makePlan('Plan', 0, policy, kind === 'spec_change' ? proposal : undefined);
    const tasks = [{ ...task, requirementIds }];
    for (const candidate of [undefined, 'spec_change', 'build'] as const) {
      const record: Lifecycle = { ...state, kind: candidate, branch: branchFor(candidate, 12, 1),
        spec: candidate === 'spec_change' ? spec : undefined, build: candidate === 'build' ? build : undefined };
      assert.equal(lifecycleSchema.safeParse({ ...record, plan }).success, kind === candidate);
      const finalIdsOnly = kind === 'build' && candidate === 'spec_change';
      assert.equal(lifecycleSchema.safeParse({ ...record, tasks }).success, kind === candidate || finalIdsOnly);
      if (kind === candidate) validateRequirementCoverage(tasks, { ...record, plan });
    }
  }
  for (const invalid of ['NEW-0', 'NEW-01', 'REQ-12-001', 'REQ-000-001', 'REQ-0012-001', 'REQ-012-000']) {
    assert.equal(requirementIdSchema.spec_change.safeParse(invalid).success, false);
  }
  assert.throws(() => planPolicySchema.parse({ ...permissions, requirements: [{ id: 'REQ-001', text: change.text }] }));
  assert.throws(() => planPolicySchema.parse({ ...permissions,
    requirements: Array.from({ length: 20 }, () => ({ id: 'REQ-001', text: 'x'.repeat(1000) })) }), /permission budget/);
});

test('a scenario-only edit invalidates approval and completed work, including build references', () => {
  const plan = makePlan('Plan', 0, permissions, proposal);
  const changed = structuredClone(plan);
  const entry = changed.specProposal![0]!;
  entry.scenarios[0]!.then = 'a build is refused';
  assert.throws(() => approvePlan({ phase: 'awaiting_approval', plan: changed, version: 1, authorized: true,
    actor: 'writer', commentId: 3, at: '2026-09-08T12:00:00Z' }), /integrity/);
  entry.contentHash = contentHash(entry);
  const task = { id: 'work', title: 'Work', description: 'Work', acceptance: ['Works'], dependsOn: [], completed: true };
  assert.equal(requirementChange(task, plan, changed), 'requirements changed: NEW-1');
  const reference = (hash: string) => makePlan('Build', 0, { ...permissions, requirements: [{ id: 'REQ-012-001', hash }] });
  assert.equal(requirementChange(task, reference(hash), reference(entry.contentHash)), 'requirements changed: REQ-012-001');
});

test('spec and build data have independent content, scope, and serialized size bounds', () => {
  const plan = makePlan('Plan', 0, permissions, proposal);
  const limits = policySchema.parse({ ...policy, spec: {} }).spec!;
  assert.ok(withinSpecBudget({ spec, plan }));
  assert.equal(withinSpecBudget({ spec, plan }, { ...limits, maxRequirementChars: 1237 }), false);
  assert.equal(withinSpecBudget({ spec, plan }, { ...limits, maxProposalChars: JSON.stringify(proposal).length - 1 }), false);
  assert.ok(withinSpecBudget({ spec }, { ...limits, maxSpecBytes: 10 }));
  assert.equal(withinSpecBudget({ spec: { ...spec, features: ['x'.repeat(1_000_000)] } }), false);
  assert.equal(withinSpecBudget({ spec: { ...spec, features: Array(51).fill('012') } }), false);
  const modified = Array.from({ length: 100 }, (_, i) => `REQ-012-${String(i + 2).padStart(3, '0')}`);
  assert.equal(withinSpecBudget({ build: { ...build, scope: { ...build.scope, modified } } }), false);
  const state = { ...createLifecycle(12, 'writer', 'Feature', sha), kind: 'spec_change', spec, branch: branchFor('spec_change', 12, 1) };
  const entries = Array.from({ length: 35 }, (_, i) => ({ ...proposal[0]!, id: `NEW-${i + 1}` }));
  assert.throws(() => lifecycleSchema.parse({ ...state, plan: { ...plan, specProposal: entries } }), /proposal budget/);
  const retired = { ...change, op: 'retire', id: 'REQ-012-001', baseHash: hash, contentHash: null };
  assert.doesNotThrow(() => lifecycleSchema.parse({ ...state, plan: { ...plan, specProposal: [retired] } }));
  assert.throws(() => lifecycleSchema.parse({ ...state, plan: { ...plan, specProposal: [{ ...retired, baseHash: null }] } }));
});

test('worker proposals cannot supply hashes, and report extensions require the registered kind and stage', () => {
  const base = { jobId: '12-1', inputSha: sha, outcome: 'pass', summary: 'Done' };
  const research = { changeType: 'fix', fix: { classification: 'spec_gap', symptom: 'Missing result', requirementIds: ['NEW-1'] },
    specDelta: [change] };
  for (const fields of [{ contentHash: hash }, { baseHash: null }, { text: 'x'.repeat(2001) }]) {
    assert.throws(() => workerReportSchema.parse({ outcome: 'pass', summary: 'Done', ...research, specDelta: [{ ...change, ...fields }] }));
  }
  for (const [kind, stage, fields] of [
    ['spec_change', 'research', research],
    ['spec_change', 'review', { kind: 'spec_change', outcome: 'changes_requested', findings: [
      { path: 'specs/012-notes/spec.md', line: 12, requirementIds: ['REQ-012-001'], target: 'bound_text', text: 'Ambiguous' }] }],
    ['build', 'review', { trace: { 'REQ-012-001': { code: ['a.ts'], tests: ['a.test.ts'] } }, convergence: 'converged' }],
    ['build', 'review', { convergence: [{ id: 'REQ-012-001', gap: 'Missing test' }] }],
  ] as const) {
    const report = reportSchema.parse({ ...base, ...fields });
    assertReportFor(kind, stage, report);
    assert.throws(() => assertReportFor(undefined, stage, report));
    assert.throws(() => assertReportFor(kind, 'code', report));
    assert.throws(() => assertReportFor(kind === 'build' ? 'spec_change' : 'build', stage, report));
  }
  for (const category of ['spec_defect', 'spec_conflict', 'spec_baseline_defect']) {
    const report = reportSchema.parse({ ...base, outcome: 'blocked', blocker: { category, scope: 'repository', paths: [],
      constraint: 'Cannot proceed', diagnostics: [], remedies: ['Revise'] } });
    assert.throws(() => assertReportFor('delivery', 'research', report));
    const state: Lifecycle = { ...createLifecycle(12, 'writer', 'Feature', sha), kind: 'spec_change', spec,
      branch: branchFor('spec_change', 12, 1) };
    enterPreflight(state, 'baseline', 'researching');
    const at = '2026-09-08T12:00:00Z';
    const job = startJob(state, 'validate', at);
    assert.equal(routeRecovery(state, job, report, policy, [], at).action, 'reject');
    assert.equal(state.phase, 'blocked');
  }
});

test('a budget stop is a bare blocked result that only the collector can add', () => {
  const stop = { jobId: '12-1', inputSha: sha, outcome: 'blocked', summary: 'Build stopped', budget: { limit: 'files', observed: 61 }, changes: [] };
  assert.deepEqual(reportSchema.parse(stop), stop);
  assert.equal(reportSchema.parse({ ...stop, budget: { limit: 'bytes', observed: 1_000_001 } }).budget?.limit, 'bytes');
  for (const extra of [{ outcome: 'pass' }, { outcome: 'changes_requested' }, { changes: [{ path: 'apps/a.js', content: 'a' }] },
    { blocker: { category: 'incomplete_work', scope: 'task', paths: [], constraint: 'Stopped', diagnostics: [], remedies: ['Retry'] } },
    { plan: 'A smaller plan' }, { tasks: [{ id: 'first', title: 'First', description: 'Work', acceptance: ['Works'], dependsOn: [] }] },
    { trace: { 'REQ-012-001': { code: ['a.ts'], tests: ['a.test.ts'] } } }, { convergence: 'converged' },
    { budget: { limit: 'tasks', observed: 13 } }, { budget: { limit: 'files', observed: 0 } }, { budget: { limit: 'files', observed: 1.5 } },
    { budget: { limit: 'files', observed: 61, summary: 'More text' } }, { budget: { limit: 'files' } }]) {
    assert.throws(() => reportSchema.parse({ ...stop, ...extra }), JSON.stringify(extra));
  }
  // The agent's own report has no field for it, so a stop can only come from the collector.
  assert.throws(() => workerReportSchema.parse({ outcome: 'blocked', summary: 'Build stopped', budget: stop.budget }));
});

test('runtime credit limit defaults to 250 and overrides only the policy credit budget', () => {
  assert.equal(policy.maxJobCredits, 250);
  for (const value of [undefined, '']) assert.deepEqual(resolvePolicy(policy, value), policy);
  for (const value of ['1', '250', '500', '10000']) {
    assert.deepEqual(resolvePolicy(policy, value), { ...policy, maxJobCredits: Number(value) });
  }
  for (const value of ['0', '-1', '1.5', '10001', 'NaN', 'auto', '1e3', '001', ' 250 ', '250\n', '1\n2', '1;exit 0']) {
    assert.throws(() => resolvePolicy(policy, value), /SDLC_AIC_CREDIT_LIMIT/);
  }
  assert.throws(() => resolvePolicy({ ...policy, coverage: { ...policy.coverage, lines: 0 } }, '500'));
});

test('cost receipts preserve an optional validated run-time credit limit', () => {
  const legacy = { credits: 50, preempted: false };
  assert.deepEqual(costSchema.parse(legacy), legacy);
  assert.deepEqual(costSchema.parse({ credits: null, preempted: null }), { credits: null, preempted: null });
  assert.deepEqual(costSchema.parse({ ...legacy, creditLimit: 500 }), { ...legacy, creditLimit: 500 });
  for (const creditLimit of [0, -1, 1.5, 10001, null, '500']) {
    assert.throws(() => costSchema.parse({ ...legacy, creditLimit }));
  }
});

test('PR feedback is opt-in, bounded, and only version 2 may persist a round', () => {
  const options = { autoRound: true, sources: ['copilot_review', 'pipeline_codeql'], maxRounds: 3, resolveFixedBotThreads: true };
  assert.deepEqual(policySchema.parse({ ...policy, prFeedback: options }).prFeedback, { ...options, settleMinutes: 60 });
  for (const invalid of [{ sources: [] }, { sources: ['human_review'] }, { sources: ['copilot_review', 'copilot_review'] },
    { autoRound: 1 }, { maxRounds: 0 }, { maxRounds: 11 }, { settleMinutes: -1 }, { settleMinutes: 1441 }, { approve: true }]) {
    assert.throws(() => policySchema.parse({ ...policy, prFeedback: { ...options, ...invalid } }));
  }
  const state = createLifecycle(123, 'requester', 'Feature', 'a'.repeat(40));
  const prFeedback = { round: 1, status: 'waiting', headSha: state.headSha, planHash: 'c'.repeat(64),
    trigger: 'auto', startedAt: '2026-09-08T12:00:00Z', findings: [], verdicts: [], fingerprints: [], omitted: 0,
    alreadyAddressed: [], missingSources: [], repliedThreadIds: [], resolvedThreadIds: [] };
  assert.deepEqual(migrateLifecycle({ ...state, prFeedback }).prFeedback, prFeedback);
  assert.throws(() => migrateLifecycle({ ...state, prFeedback, schemaVersion: 1, spend: undefined }));
  assert.throws(() => workerReportSchema.parse({ outcome: 'pass', summary: 'Agent',
    advisories: { diagnostics: [], omitted: 0 } }));
  assert.throws(() => workerReportSchema.parse({ outcome: 'pass', summary: 'Agent', findingsHash: 'f'.repeat(64) }));
});

test('state and worker contracts reject unexpected authority fields', () => {
  const state = createLifecycle(123, 'requester', 'Feature', 'a'.repeat(40));
  assert.deepEqual(lifecycleSchema.parse(state), state);
  assert.throws(() => lifecycleSchema.parse({ ...state, bypass: true }));
  assert.throws(() => reportSchema.parse({ jobId: '123-1', inputSha: 'main', outcome: 'pass', summary: 'Done' }));
  assert.throws(() => reportSchema.parse({ jobId: '123-1', inputSha: 'a'.repeat(40),
    outcome: 'pass', summary: 'Done', approved: true }));
  // Only the deterministic check result carries baseline numbers, and only with a pass; an agent report cannot.
  const passed = { jobId: '123-1', inputSha: 'a'.repeat(40), outcome: 'pass', summary: 'Done', changes: [],
    baselineCoverage: { lines: 97.5, branches: 90 } };
  assert.deepEqual(reportSchema.parse(passed), passed);
  assert.throws(() => reportSchema.parse({ ...passed, outcome: 'changes_requested' }), /requires a passing check result/);
  for (const baselineCoverage of [{ lines: 101, branches: 90 }, { lines: 97.5 }, { ...passed.baselineCoverage, sha: 'a'.repeat(40) }]) {
    assert.throws(() => reportSchema.parse({ ...passed, baselineCoverage }));
  }
  assert.throws(() => workerReportSchema.parse({ outcome: 'pass', summary: 'Done', baselineCoverage: passed.baselineCoverage }));
  const measured = { ...state, baselineCoverage: { lines: 97.5, branches: 90, baseSha: state.baseSha, controlSha: state.controlSha } };
  assert.deepEqual(lifecycleSchema.parse(measured), measured);
  assert.throws(() => lifecycleSchema.parse({ ...measured, baselineCoverage: { lines: 97.5, branches: 90, baseSha: state.baseSha } }));
  const retention = { version: 2, kept: ['first'], dropped: [{ id: 'second', reasons: ['different title'] }] };
  assert.deepEqual(lifecycleSchema.parse({ ...state, retention }), { ...state, retention });
  for (const invalid of [{ ...retention, dropped: [{ id: 'second', reasons: [] }] }, { ...retention, kept: ['First'] },
    { ...retention, version: 0 }, { ...retention, dropped: [{ id: 'second', reasons: ['x'.repeat(301)] }] },
    { ...retention, approved: true }]) assert.throws(() => lifecycleSchema.parse({ ...state, retention: invalid }));
  const revision = { version: 2, feedback: 'Keep the CLI flag', actor: 'requester', commentId: 7, at: '2026-09-08T12:00:00Z' };
  const revised = { ...state, revisions: [revision, { ...revision, version: 3, feedback: 'x'.repeat(23983), commentId: 8 }] };
  assert.deepEqual(lifecycleSchema.parse(revised), revised);
  assert.throws(() => lifecycleSchema.parse({ ...revised, revisions: [...revised.revisions, { ...revision, version: 4, feedback: 'y' }] }),
    /Revision history exceeds its size budget/);
  for (const invalid of [Array.from({ length: 21 }, (_, index) => ({ ...revision, version: index + 2 })), [{ ...revision, feedback: ' ' }],
    [{ ...revision, at: 'yesterday' }], [{ ...revision, approved: true }]]) {
    assert.throws(() => lifecycleSchema.parse({ ...state, revisions: invalid }));
  }
});

test('structured recovery blockers preserve diagnostics without granting authority', () => {
  const report = { jobId: '123-1', inputSha: 'a'.repeat(40), outcome: 'blocked', summary: 'A baseline test requires repair',
    changes: [], blocker: { category: 'baseline_defect', scope: 'repository', paths: ['test/existing.test.ts'],
      constraint: 'Existing baseline tests are immutable', diagnostics: [{ tool: 'codeql',
        ruleId: 'js/regex/missing-regexp-anchor', path: 'test/existing.test.ts', line: 12, message: 'Unanchored URL assertion' }],
      remedies: ['Propose a maintainer-reviewed baseline repair'] } };
  assert.deepEqual(reportSchema.parse(report), report);
  for (const blocker of [
    { ...report.blocker, approved: true },
    { ...report.blocker, category: 'waive_scanner' },
    { ...report.blocker, remedies: [] },
    { ...report.blocker, diagnostics: [{ tool: 'codeql', message: 'Finding', line: -1 }] },
  ]) assert.throws(() => reportSchema.parse({ ...report, blocker }));
  assert.throws(() => reportSchema.parse({ ...report, outcome: 'pass' }), /unresolved blockers/);
  assert.doesNotThrow(() => reportSchema.parse({ ...report, blocker: undefined }));
});

test('decision grants and proposals are bounded by the approved plan contract', () => {
  const grant = { id: 'DEC-001', question: 'Which compatible adapter should be used?',
    options: [{ id: 'adapter-a', description: 'Use the existing adapter' }, { id: 'adapter-b', description: 'Use the fallback adapter' }],
    selectionCriteria: ['Prefer the adapter already used by adjacent code'],
    requirementIds: ['REQ-001'] };
  const planPolicy = { allowTaskSplits: false, vendorSecurityPatches: [], dependencies: [],
    requirements: [{ id: 'REQ-001', text: 'Keep the integration compatible' }], decisionGrants: [grant] };
  assert.deepEqual(planPolicySchema.parse(planPolicy), planPolicy);
  for (const invalid of [
    { ...planPolicy, decisionGrants: [grant, grant] },
    { ...planPolicy, decisionGrants: [{ ...grant, options: [grant.options[0], grant.options[0]] }] },
    { ...planPolicy, decisionGrants: [{ ...grant, requirementIds: ['REQ-001', 'REQ-001'] }] },
    { ...planPolicy, decisionGrants: [{ ...grant, requirementIds: ['REQ-002'] }] },
    { ...planPolicy, decisionGrants: [{ ...grant, options: [grant.options[0]] }] },
  ]) assert.throws(() => planPolicySchema.parse(invalid));

  const blocked = { jobId: '123-1', inputSha: 'a'.repeat(40), outcome: 'blocked', summary: 'Selection required',
    changes: [], blocker: { category: 'decision_required', scope: 'task', paths: [], constraint: 'Choose a compatible adapter',
      diagnostics: [], remedies: ['Select one option'] },
    decision: { grantId: 'DEC-001', optionId: 'adapter-a', rationale: 'The current code uses this API',
      evidence: ['src/client.ts imports adapter-a'] } };
  assert.deepEqual(reportSchema.parse(blocked), blocked);
  assert.throws(() => reportSchema.parse({ ...blocked, outcome: 'pass' }), /unresolved blockers/);
  assert.throws(() => reportSchema.parse({ ...blocked, changes: [{ path: 'src/feature.ts', content: 'change' }] }),
    /cannot include code or test changes/);
  assert.throws(() => reportSchema.parse({ ...blocked, decision: { ...blocked.decision, evidence: [] } }));
  assert.throws(() => reportSchema.parse({ ...blocked, blocker: { ...blocked.blocker, category: 'capability_gap' } }));
});

test('validation never rewrites the text that plan hashes are computed over', () => {
  const state = createLifecycle(123, 'requester', 'Title\n\nBody\n', 'a'.repeat(40));
  state.plan = makePlan('## Plan\n\nDo the work.\n', 0);
  state.phase = 'awaiting_approval';
  const restored = lifecycleSchema.parse(JSON.parse(JSON.stringify(state)));
  assert.deepEqual(restored, state);
  assert.equal(restored.plan!.hash, digest({ version: restored.plan!.version, body: restored.plan!.body }));
  assert.doesNotThrow(() => approvePlan({ phase: restored.phase, plan: restored.plan, version: 1,
    authorized: true, actor: 'requester', commentId: 1, at: '2026-09-08T12:00:00Z' }));
  assert.throws(() => lifecycleSchema.parse({ ...state, request: '   ' }));
});

test('legacy state without cost history migrates without changing lifecycle authority', () => {
  const state = createLifecycle(123, 'requester', 'Title\n\nBody\n', 'a'.repeat(40));
  state.plan = makePlan('## Plan\n\nKeep the exact approved text.\n', 0);
  state.approval = { actor: 'requester', commentId: 12, planHash: state.plan.hash, at: '2026-09-08T12:00:00Z' };
  state.phase = 'pr_open';
  state.prNumber = 456;
  state.sequence = 4;
  state.tasks = [{ id: 'feature', title: 'Feature', description: 'Implement the feature',
    acceptance: ['Tests pass'], dependsOn: [], issueNumber: 124, completed: true }];
  state.evidence = [{ stage: 'review', sha: state.headSha, jobId: '123-4', runId: 99, summary: 'Reviewed\n' }];
  state.processedEvents = ['comment:12'];
  const legacy = JSON.parse(JSON.stringify({ ...state, schemaVersion: 1, spend: undefined }));
  const before = JSON.stringify(legacy);
  const migrated = migrateLifecycle(legacy);
  assert.deepEqual(migrated, { ...state, spend: { ...state.spend, historyComplete: false } });
  assert.equal(JSON.stringify(legacy), before);
  assert.deepEqual(lifecycleSchema.parse(migrated), migrated);
  assert.deepEqual(migrateLifecycle(JSON.parse(JSON.stringify(migrated))), migrated);
});

test('legacy measured costs and current state survive migration unchanged', () => {
  const state = createLifecycle(123, 'requester', 'Feature', 'a'.repeat(40));
  const totals = { runs: 4, runnerMs: 234_000, credits: 312.5, nearLimit: 1, preempted: 1 };
  const migrated = migrateLifecycle({ ...state, schemaVersion: 1, spend: totals });
  assert.deepEqual(migrated, { ...state, spend: { ...totals, historyComplete: true } });
  assert.deepEqual(migrateLifecycle(state), state);
  assert.equal(state.schemaVersion, 2);
  assert.equal(state.spend.historyComplete, true);
});

test('migration rejects malformed costs, unknown versions, and unexpected authority', () => {
  const state = createLifecycle(123, 'requester', 'Feature', 'a'.repeat(40));
  const legacy = { ...state, schemaVersion: 1, spend: undefined };
  for (const input of [
    { ...legacy, spend: null },
    { ...legacy, spend: {} },
    { ...legacy, spend: [] },
    { ...legacy, spend: { runs: -1, runnerMs: 0, credits: 0, nearLimit: 0, preempted: 0 } },
    { ...legacy, spend: { runs: 1, runnerMs: 0, credits: 0, nearLimit: 0 } },
    { ...legacy, spend: { runs: 1, runnerMs: 0, credits: 0, nearLimit: 0, preempted: 0, bypass: true } },
    { ...legacy, bypass: true },
    { ...legacy, request: '   ' },
    { ...legacy, schemaVersion: '1' },
    { ...state, schemaVersion: 3 },
    { ...state, schemaVersion: undefined },
    { ...state, spend: undefined },
    { ...state, spend: { ...state.spend, historyComplete: undefined } },
    { ...state, spend: { ...state.spend, historyComplete: 'false' } },
    { ...state, spend: { ...state.spend, runs: 0.5 } },
    { ...state, spend: { ...state.spend, credits: '0' } },
    { ...state, spend: { ...state.spend, credits: Infinity } },
    { ...state, spend: { ...state.spend, credits: NaN } },
    { ...state, spend: { ...state.spend, runnerMs: -1 } },
    { ...legacy, quiescent: true },
    { ...legacy, baselineCoverage: { lines: 97.5, branches: 90, baseSha: state.baseSha, controlSha: state.controlSha } },
    { ...legacy, retention: { version: 1, kept: [], dropped: [] } },
    { ...legacy, revisions: [{ version: 2, feedback: 'Keep the CLI flag', actor: 'requester', commentId: 7, at: '2026-09-08T12:00:00Z' }] },
    { ...state, quiescent: false },
  ]) assert.throws(() => migrateLifecycle(input));
  assert.throws(() => lifecycleSchema.parse(legacy));
});

test('intake is bound to an immutable human label-event snapshot', () => {
  const event = {
    action: 'labeled', label: { name: policy.label }, sender: { login: 'maintainer', type: 'User' },
    issue: { number: 123, title: 'Feature', body: 'Original scope', user: { login: 'requester' } },
  };
  assert.deepEqual(parseIntakeEvent(event, policy.label), {
    issueNumber: 123, actor: 'maintainer', requester: 'requester', title: 'Feature', body: 'Original scope',
  });
  assert.equal(parseIntakeEvent({ ...event, action: 'edited' }, policy.label), undefined);
  assert.equal(parseIntakeEvent({ ...event, label: { name: 'other' } }, policy.label), undefined);
  assert.equal(parseIntakeEvent({ ...event, sender: { login: 'app[bot]', type: 'Bot' } }, policy.label), undefined);
});

test('build comment intake needs a new, unedited human comment in the control repository', () => {
  const user = { login: 'maintainer', type: 'User' };
  const at = '2026-09-10T12:00:00Z';
  const event = {
    action: 'created', repository: { full_name: 'owner/control' }, sender: user,
    issue: { number: 123, title: 'Build', body: 'Original request', state: 'open', user: { login: 'requester' } },
    comment: { id: 17, body: '/sdlc build Release-1', user, created_at: at, updated_at: at },
  };
  assert.deepEqual(parseBuildCommentEvent(event, 'Owner/Control'), {
    issueNumber: 123, open: true, title: 'Build', body: 'Original request', actor: 'maintainer',
    commentId: 17, commentBody: '/sdlc build Release-1', createdAt: at, command: { kind: 'build', name: 'Release-1' },
  });
  for (const invalid of [
    { ...event, action: 'edited' },
    { ...event, repository: { full_name: 'owner/target' } },
    { ...event, sender: { login: 'another-writer', type: 'User' } },
    { ...event, issue: { ...event.issue, pull_request: {} } },
    { ...event, comment: { ...event.comment, user: { ...user, type: 'Bot' } } },
    { ...event, comment: { ...event.comment, updated_at: '2026-09-10T12:00:01Z' } },
  ]) assert.equal(parseBuildCommentEvent(invalid, 'owner/control'), undefined);
});

test('publisher rejects traversal, protected configuration, and case collisions', () => {
  for (const path of ['../escape', '/tmp/escape', 'foo/../bar', '.git/config', 'foo/.GIT/config',
    '.github/workflows/ci.yml', '.GitHub/workflows/ci.yml', 'src/controller.ts',
    '.npmrc', 'nested/.npmrc', 'package.json', 'nested/package.json', 'package-lock.json',
    'npm-shrinkwrap.json', 'nested/npm-shrinkwrap.json',
    'AGENTS.md', 'src/AGENTS.md', 'file\\name', 'file\nname']) {
    assert.throws(() => validateChanges([{ path, content: 'unsafe' }], 'code', policy, 'delivery', {}), Error, path);
  }
  assert.throws(() => validateChanges([{ path: 'README.md', content: '' },
    { path: 'readme.md', content: '' }], 'code', policy, 'delivery', {}), /colliding/);
  assert.throws(() => validateChanges([{ path: 'Dir/first.txt', content: '' },
    { path: 'dir/second.txt', content: '' }], 'code', policy, 'delivery', {}), /colliding/);
  for (const changes of [
    [{ path: 'Foo', content: '' }, { path: 'foo/bar.ts', content: '' }],
    [{ path: 'foo/bar.ts', content: '' }, { path: 'Foo', content: '' }],
  ]) assert.throws(() => validateChanges(changes, 'code', policy, 'delivery', {}), /Conflicting/);
});

test('stage permissions and output budgets are enforced by code', () => {
  assert.doesNotThrow(() => validateChanges([{ path: 'test/new.test.ts', content: 'test' }], 'test', policy, 'delivery', {}));
  assert.throws(() => validateChanges([{ path: 'README.md', content: 'text' }], 'test', policy, 'delivery', {}), /only change tests/);
  assert.doesNotThrow(() => validateChanges([{ path: 'README.md', content: 'text' },
    { path: 'docs/architecture.md', content: 'text' }, { path: 'docs/adr/0001-choice.md', content: 'text' }],
    'document', policy, 'delivery', {}));
  for (const path of ['src/feature/clock.ts', 'test/new.test.ts', 'notes.md'])
    assert.throws(() => validateChanges([{ path, content: 'text' }], 'document', policy, 'delivery', {}), /only change documentation/);
  assert.throws(() => validateChanges([{ path: 'README.md', content: 'text' }], 'security', policy, 'delivery', {}), /Read-only/);
  assert.throws(() => validateChanges([{ path: 'README.md', content: '\0' }], 'code', policy, 'delivery', {}), /Binary/);
  assert.throws(() => validateChanges([{ path: 'README.md', content: 'too much' }], 'code',
    { ...policy, maxChangeBytes: 1 }, 'delivery', {}), /size/);
  assert.throws(() => validateChanges([{ path: 'README.md', content: '' }], 'code',
    { ...policy, maxFiles: 0 }, 'delivery', {}), /file budget/);
});

test('shared capabilities distinguish baseline tests from editable feature tests', () => {
  const baseline = ['test/existing.test.ts'];
  const capabilities = describeCapabilities('code', policy, 'delivery', { baselineTests: [...baseline, ...baseline] });
  assert.deepEqual(capabilities.immutableTests, baseline);
  assert.equal(capabilities.canProposeChanges, true);
  assert.equal(describeCapabilities('security', policy, 'delivery', { baselineTests: baseline }).canProposeChanges, false);
  const added = [{ path: 'test/feature/new.test.ts', content: 'new coverage' }];
  assert.deepEqual(assessChanges(added, 'code', policy, 'delivery', { baselineTests: baseline }), { allowed: true, reason: 'permitted' });
  assert.deepEqual(assessChanges([{ path: baseline[0]!, content: 'changed' }], 'code', policy, 'delivery', { baselineTests: baseline }),
    { allowed: false, reason: 'Existing baseline tests are immutable' });
  assert.equal(assessChanges([{ path: baseline[0]!, content: 'changed' }], 'test', policy, 'delivery', { baselineTests: baseline }).allowed, false);
  assert.equal(assessChanges([{ path: 'src/controller.ts', content: 'changed' }], 'code', policy, 'delivery', { baselineTests: baseline }).allowed, false);
  assert.equal(assessChanges([{ path: '../escape', content: 'changed' }], 'code', policy, 'delivery', { baselineTests: baseline }).allowed, false);
  assert.equal(assessChanges(added, 'security', policy, 'delivery', { baselineTests: baseline }).allowed, false);
});

test('integration snapshots preserve disjoint work and refuse overlapping changes', () => {
  const entry = (sha: string) => ({ sha: sha.repeat(40), mode: '100644', type: 'blob' });
  const base = new Map([['test/existing.test.ts', entry('a')], ['src/feature.ts', entry('b')]]);
  const source = new Map([...base, ['apps/new.js', entry('c')]]);
  const target = new Map([...base, ['test/existing.test.ts', entry('d')]]);
  assert.deepEqual(mergeSnapshots(base, source, target), [
    { path: 'apps/new.js', ...entry('c') }, { path: 'src/feature.ts', ...entry('b') }, { path: 'test/existing.test.ts', ...entry('d') },
  ]);
  source.set('test/existing.test.ts', entry('e'));
  assert.throws(() => mergeSnapshots(base, source, target), /Integration conflict/);
  source.set('test/existing.test.ts', entry('d'));
  assert.equal(mergeSnapshots(base, source, target).length, 3);
});

test('integration resolutions bind exact conflicting blob identities and cannot introduce unrelated edits', () => {
  const entry = (sha: string) => ({ sha: sha.repeat(40), mode: '100644', type: 'blob' });
  const path = 'src/feature/module.ts';
  const base = new Map([[path, entry('a')]]), source = new Map([[path, entry('b')]]), target = new Map([[path, entry('c')]]);
  const resolution = { path, baseSha: 'a'.repeat(40), sourceSha: 'b'.repeat(40), targetSha: 'c'.repeat(40), content: 'reviewed merge' };
  const files = mergeSnapshots(base, source, target, [resolution]);
  assert.equal(files.length, 1);
  assert.notEqual(files[0]!.sha, 'b'.repeat(40));
  assert.deepEqual(mergeSnapshots(base, source, target, [{ ...resolution, content: null }]), []);
  assert.throws(() => mergeSnapshots(base, source, target, [{ ...resolution, targetSha: 'd'.repeat(40) }]), /Stale/);
  assert.throws(() => mergeSnapshots(base, source, target, [resolution, resolution]), /distinct current conflicts/);
  assert.throws(() => mergeSnapshots(base, source, target, [resolution, { ...resolution, path: 'unrelated.ts' }]), /current conflicts/);
  assert.throws(() => validatePlanPolicy({ allowTaskSplits: false, vendorSecurityPatches: [], dependencies: [],
    integrationResolutions: [{ ...resolution, path: 'src/controller.ts' }] }, policy, 'delivery', {}), /Protected file/);
});

test('dependency preflight verifies pinned bytes and limits alternatives and security patch authority', () => {
  const state = createLifecycle(123, 'requester', 'Feature', 'a'.repeat(40));
  const files = [
    { path: 'apps/vendor/library.js', archivePath: 'package/library.js', sha256: fileDigest('upstream'), role: 'runtime' as const },
    { path: 'apps/vendor/LICENSE', archivePath: 'package/LICENSE', sha256: fileDigest('license'), role: 'license' as const },
  ];
  const policyForPlan = { allowTaskSplits: true, vendorSecurityPatches: [files[0]!.path], dependencies: [
    { id: 'library', package: 'library', license: 'MIT', variants: [{ version: '1.0.0', files }, { version: '1.0.1', files }] },
  ] };
  state.plan = makePlan('Use the pinned library', 0, policyForPlan);
  const fetcher = () => new Map([['package/library.js', Buffer.from('upstream')], ['package/LICENSE', Buffer.from('license')]]);
  assert.deepEqual(dependencyChanges(state, policy, fetcher), files.map(file => ({ path: file.path,
    content: file.role === 'license' ? 'license' : 'upstream' })));
  assert.throws(() => dependencyChanges(state, policy, () => new Map()), /integrity mismatch/);
  assert.equal(advanceDependency(state, ['unrelated.ts']), false);
  assert.equal(advanceDependency(state, [files[0]!.path]), true);
  assert.equal(advanceDependency(state, [files[0]!.path]), false);
  assert.throws(() => validatePlanPolicy(policyForPlan, policy, 'spec_change', {}), /cannot install dependencies/);
  assert.throws(() => validatePlanPolicy({ ...policyForPlan, vendorSecurityPatches: [files[1]!.path] }, policy, 'delivery', {}), /non-license/);
  const job = { id: '123-2', stage: 'code' as const, inputSha: state.headSha, controlSha: state.controlSha,
    planHash: state.plan.hash, taskId: null, feedback: 'Repair', attempt: 1, createdAt: '2026-09-17T12:00:00Z' };
  assert.throws(() => validateDependencyChanges(state, job, [{ path: files[0]!.path, content: 'patched' }]), /authority/);
  state.recoveries = [{ id: '123-1', fingerprint: 'a'.repeat(64), job: { ...job, id: '123-1', stage: 'scan' },
    blocker: { category: 'candidate_defect', scope: 'repository', paths: [files[0]!.path], constraint: 'Scanner finding',
      diagnostics: [{ tool: 'codeql', path: files[0]!.path, ruleId: 'js/incomplete-sanitization', message: 'Finding' }], remedies: ['Repair'] },
    action: 'repair', status: 'active', resumePhase: 'scanning', attempts: 1, attemptedKeys: [] }];
  const patch = validateDependencyChanges(state, job, [{ path: files[0]!.path, content: 'patched' }])[0]!;
  assert.equal(patch.upstreamSha256, files[0]!.sha256);
  assert.equal(patch.patchedSha256, fileDigest('patched'));
  assert.throws(() => validateDependencyChanges(state, job, [{ path: files[1]!.path, content: 'changed license' }]), /authority/);
  assert.throws(() => validateDependencyChanges(state, job, [{ path: files[0]!.path, content: null }]), /cannot be deleted/);
  assert.throws(() => validateDependencyChanges(state, { ...job, purpose: 'dependency_repair' },
    [{ path: 'apps/unrelated.js', content: 'unapproved work' }]), /only change approved dependency/);
  assert.deepEqual(validateDependencyChanges(state, job, [{ path: files[0]!.path, content: 'upstream' }]), []);
  assert.throws(() => validatePlanPolicy({ ...policyForPlan, dependencies: [policyForPlan.dependencies[0]!, policyForPlan.dependencies[0]!] }, policy, 'delivery', {}), /Duplicate/);
  const variant = policyForPlan.dependencies[0]!.variants[0]!;
  assert.throws(() => validatePlanPolicy({ ...policyForPlan, dependencies: [{ ...policyForPlan.dependencies[0]!,
    variants: [{ ...variant, files: [files[0]!] }] }] }, policy, 'delivery', {}), /license file/);
  assert.throws(() => validatePlanPolicy({ ...policyForPlan, dependencies: [{ ...policyForPlan.dependencies[0]!,
    variants: [variant, { ...variant, files: [files[0]!] }] }] }, policy, 'delivery', {}), /preserve installed paths/);
  assert.throws(() => validatePlanPolicy({ ...policyForPlan, dependencies: [{ ...policyForPlan.dependencies[0]!,
    variants: [{ ...variant, files: [{ ...files[0]!, archivePath: 'package/../escape' }, files[1]!] }] }] }, policy, 'delivery', {}), /Unsafe archive/);
  state.dependencyChoices = { unknown: 0 };
  assert.throws(() => selectedDependencies(state), /Unapproved dependency selection/);
  state.dependencyChoices = { library: 2 };
  assert.throws(() => selectedDependencies(state), /Unapproved dependency alternative/);
  state.job = { ...job, stage: 'scan', purpose: 'baseline_preflight' };
  assert.deepEqual(selectedDependencies(state), []);
});

test('package preflight reads bounded archive members without executing package scripts or forwarding credentials', () => {
  let scratch = '';
  const calls: string[] = [];
  const files = fetchPackageFiles('library', '1.0.0', ['package/lib.js'], (command, args, options) => {
    scratch = options.cwd;
    calls.push(command);
    assert.equal(options.env.GH_TOKEN, undefined);
    assert.equal(options.env.NODE_TEST_CONTEXT, undefined);
    assert.equal(options.env.SDLC_APP_PRIVATE_KEY, undefined);
    if (command === 'npm') {
      assert.ok(args.includes('--ignore-scripts'));
      assert.ok(args.includes('--registry=https://registry.npmjs.org'));
      assert.ok(args.includes(`--userconfig=${join(options.cwd, 'user.npmrc')}`));
      assert.ok(args.includes(`--globalconfig=${join(options.cwd, 'global.npmrc')}`));
      writeFileSync(join(options.cwd, 'fixture.tgz'), 'archive');
      return Buffer.from(JSON.stringify([{ filename: 'fixture.tgz' }]));
    }
    assert.deepEqual(args, ['-xOf', '-', '--', 'package/lib.js']);
    assert.equal(Buffer.from(options.input!).toString(), 'archive');
    assert.equal(options.maxBuffer, 512_000);
    return Buffer.from('library bytes');
  });
  assert.deepEqual(calls, ['npm', 'tar']);
  assert.equal(Buffer.from(files.get('package/lib.js')!).toString(), 'library bytes');
  assert.equal(existsSync(scratch), false);
  for (const filename of ['../escape.tgz', '/tmp/escape.tgz', 'not-an-archive', null]) {
    assert.throws(() => fetchPackageFiles('library', '1.0.0', [], () => Buffer.from(JSON.stringify([{ filename }]))), /archive name/);
  }
});

test('installed dependency checks accept only original bytes or a current-plan recorded security patch', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-installed-dependency-'));
  try {
    mkdirSync(join(directory, 'vendor'));
    const state = createLifecycle(123, 'requester', 'Feature', 'a'.repeat(40));
    const files = [
      { path: 'vendor/lib.js', archivePath: 'package/lib.js', sha256: fileDigest('upstream'), role: 'runtime' as const },
      { path: 'vendor/LICENSE', archivePath: 'package/LICENSE', sha256: fileDigest('license'), role: 'license' as const },
    ];
    state.plan = makePlan('Pinned dependency', 0, { allowTaskSplits: false, vendorSecurityPatches: [files[0]!.path], dependencies: [
      { id: 'library', package: 'library', license: 'MIT', variants: [{ version: '1.0.0', files }] },
    ] });
    writeFileSync(join(directory, 'vendor/lib.js'), 'upstream');
    writeFileSync(join(directory, 'vendor/LICENSE'), 'license');
    assert.doesNotThrow(() => verifyDependencyFiles(state, directory));
    writeFileSync(join(directory, 'vendor/lib.js'), 'patched');
    assert.throws(() => verifyDependencyFiles(state, directory), /integrity mismatch/);
    state.dependencyPatches = [{ dependencyId: 'library', path: files[0]!.path, upstreamSha256: fileDigest('upstream'),
      patchedSha256: fileDigest('patched'), planHash: state.plan.hash, jobId: '123-2', inputSha: state.headSha, outputSha: 'b'.repeat(40) }];
    assert.doesNotThrow(() => verifyDependencyFiles(state, directory));
    state.dependencyPatches[0]!.planHash = 'f'.repeat(64);
    assert.throws(() => verifyDependencyFiles(state, directory), /integrity mismatch/);
    rmSync(join(directory, 'vendor/lib.js'));
    symlinkSync(join(directory, 'vendor/LICENSE'), join(directory, 'vendor/lib.js'));
    assert.throws(() => verifyDependencyFiles(state, directory));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});