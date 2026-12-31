import { buildHash, digest, hasFrozenInputs, matchesBuildPlan, planHash, resolveRequirement, type Approval, type Phase, type Plan } from './domain.ts';
import type { Advisories, Amendment, AmendmentDecision, BuildRequest, BuildState, Cost, DelegatedDecision, PrFeedback, Recovery, Report, SpecState } from './contracts.ts';
import type { DependencyPatch } from './dependencies.ts';
import { profileFor, stageForPhase, stagePhases, usagePersona, type Stage } from './profiles.ts';

export type { Stage } from './profiles.ts';
const delegatedDecisionStages: readonly Stage[] = ['decompose', 'code', 'security', 'test', 'document', 'review'];

export interface Task {
  id: string;
  title: string;
  description: string;
  acceptance: string[];
  dependsOn: string[];
  issueNumber?: number;
  completed: boolean;
  blockedBy?: string;
  requirementIds?: string[];
  steps?: { id: string; description: string; acceptanceIndexes: number[]; completed: boolean }[];
}

export interface Job {
  id: string;
  stage: Stage;
  inputSha: string;
  controlSha: string;
  planHash: string | null;
  specSha?: string;
  specHash?: string;
  taskId: string | null;
  feedback: string;
  attempt: number;
  createdAt: string;
  dispatchedAt?: string;
  runId?: number;
  costedRun?: number;
  stepId?: string;
  executionHash?: string;
  purpose?: 'amendment' | 'baseline_preflight' | 'dependency_preflight' | 'dependency_repair' | 'pr_feedback';
  findingsHash?: string;
  probeSha?: string;
}

export interface Spend {
  runs: number;
  runnerMs: number;
  credits: number;
  nearLimit: number;
  preempted: number;
  historyComplete: boolean;
  models?: string[];
}

export type JobIdentity = Pick<Job, 'id' | 'stage' | 'inputSha' | 'controlSha' | 'planHash' | 'createdAt' | 'runId'> &
  Partial<Pick<Job, 'taskId' | 'attempt'>>;

export interface DelegatedDecisionRecord {
  grantId: string;
  optionId: string;
  rationale: string;
  evidence: string[];
  job: JobIdentity;
  decidedAt: string;
}

export interface PendingCost {
  job: JobIdentity;
  expiresAt: string;
  observed?: Cost & { runnerMs: number };
  acceptedResult?: { outcome: Report['outcome']; outputSha: string };
}

export interface UsageRecord {
  job: JobIdentity;
  persona: string | null;
  observed?: PendingCost['observed'];
  acceptedResult?: PendingCost['acceptedResult'];
}

export interface Evidence {
  stage: Stage;
  kind?: Lifecycle['kind'];
  sha: string;
  jobId: string;
  runId: number;
  summary: string;
  specHash?: string;
  advisories?: Advisories;
  traceability?: Report['traceability'];
  trace?: Report['trace'];
}

export interface TargetRef { id: number; repository: string }

// An accepted `/sdlc revise` feedback and the plan version that it requested.
export interface Revision { version: number; feedback: string; actor: string; commentId: number; at: string }

export interface Lifecycle {
  schemaVersion: 2;
  kind?: 'spec_change' | 'build';
  intake?: 'label' | 'comment';
  spec?: SpecState;
  build?: BuildState;
  buildOutput?: { headSha: string; manifestHash: string };
  buildRelease?: { mergeSha: string; tasksClosed?: boolean; tag?: string; tagged?: boolean };
  locks?: { desired: string[]; acquired: string[]; retained?: string[] };
  publishIntent?: { branch: string; headSha: string };
  issueNumber: number;
  // Absent for the control repository itself, so existing state needs no migration.
  target?: TargetRef;
  requester: string;
  request: string;
  phase: Phase;
  baseSha: string;
  baseBranch: string;
  controlSha: string;
  headSha: string;
  branch: string;
  plan?: Plan;
  approval?: Approval;
  tasks: Task[];
  tasksLinked?: boolean;
  retiredTasks: number[];
  job?: Job;
  evidence: Evidence[];
  processedEvents: string[];
  sequence: number;
  repairs: number;
  failures: number;
  spend: Spend;
  pendingCosts?: PendingCost[];
  usageHistory?: UsageRecord[];
  recoveries?: Recovery[];
  retryAt?: string;
  dependencyChoices?: Record<string, number>;
  dependencyPatches?: DependencyPatch[];
  amendment?: Amendment;
  amendmentHistory?: AmendmentDecision[];
  // Which completed tasks the decomposition after an integrated amendment kept, and why it kept no other one; display only.
  retention?: { version: number; kept: string[]; dropped: { id: string; reasons: string[] }[] };
  revisions?: Revision[];
  decisionHistory?: DelegatedDecisionRecord[];
  decisionRecovery?: boolean;
  planVersion?: number;
  preflight?: { kind: 'baseline' | 'dependencies' | 'installed'; sourceSha: string;
    resumePhase: 'researching' | 'awaiting_approval' | 'awaiting_amendment' | 'decomposing' };
  // Measured by a baseline preflight under the trusted revision; context for agents, never gate evidence.
  baselineCoverage?: { lines: number; branches: number; baseSha: string; controlSha: string };
  vendorRepair?: string;
  maintenanceRecovery?: string;
  feedback: string;
  resumePhase?: Phase;
  error?: string;
  prNumber?: number;
  prFeedback?: PrFeedback;
  // Set after a finished lifecycle settles its costs and writes its final status; scans then stop after the state read.
  quiescent?: true;
}

export type LifecycleKind = 'delivery' | NonNullable<Lifecycle['kind']>;

export function createTaskIssues(kind: LifecycleKind = 'delivery'): boolean {
  return !profileFor(kind).synthesized.includes('decompose');
}

export function branchFor(kind: LifecycleKind | undefined, issue: number, version: number): string {
  const prefix = { delivery: 'epic', spec_change: 'spec', build: 'build' }[kind ?? 'delivery'];
  return `agentic/${prefix}-${issue}-v${version}`;
}

export function previousPlanVersion(state: Lifecycle): number {
  return Math.max(state.planVersion ?? 0, state.plan?.version ?? 0, ...(state.amendmentHistory ?? []).map(item => item.version));
}

export function validBranch(state: Lifecycle, checkVersion = true): boolean {
  const version = Number(state.branch.split('-v').at(-1));
  if (!Number.isSafeInteger(version) || version < 1 || state.branch !== branchFor(state.kind, state.issueNumber, version)) return false;
  if (!checkVersion || version === (state.plan?.version ?? 1)) return true;
  // Revision moves the branch before research replaces the plan. Amendment keeps the old branch until approval.
  return ['researching', 'preflighting', 'maintaining', 'paused', 'blocked', 'cancelled'].includes(state.phase) &&
    version === previousPlanVersion(state) + 1;
}

export function createLifecycle(issueNumber: number, requester: string, request: string, baseSha: string, baseBranch = 'main',
  controlSha = baseSha, target?: TargetRef, initial: 'delivery' | 'spec_change' | BuildRequest = 'delivery'): Lifecycle {
  if (!Number.isSafeInteger(issueNumber) || issueNumber < 1 || !/^[a-f0-9]{40}$/.test(baseSha) ||
      !/^[a-f0-9]{40}$/.test(controlSha)) {
    throw new Error('Lifecycle requires an issue number and immutable commit SHA');
  }
  const kind = typeof initial === 'string' ? initial : 'build';
  const state: Lifecycle = {
    schemaVersion: 2,
    // The kind is fixed here; a later policy or label change never rewrites it. The spec state is a placeholder that
    // the spec-change research stage replaces with the real classification.
    ...(kind === 'spec_change' ? { kind, intake: 'label', spec: { changeType: 'feature' as const, features: [], allocation: {} } } : {}),
    issueNumber, ...(target ? { target: { id: target.id, repository: target.repository } } : {}),
    requester, request, phase: 'researching',
    baseSha, headSha: baseSha, baseBranch, controlSha, branch: branchFor(kind, issueNumber, 1),
    tasks: [], retiredTasks: [], evidence: [], processedEvents: [], sequence: 0, repairs: 0, failures: 0, feedback: '',
    spend: { runs: 0, runnerMs: 0, credits: 0, nearLimit: 0, preempted: 0, historyComplete: true },
  };
  if (typeof initial === 'string') return state;
  return { ...state, kind: 'build', intake: 'label', requester: initial.requestedBy, build: initial,
    phase: 'blocked', error: 'Waiting for the build lock and snapshot.' };
}

export function deferCost(state: Lifecycle, job: Job, expiresAt: string, observed?: PendingCost['observed']): PendingCost | undefined {
  if (job.costedRun !== undefined || !job.dispatchedAt && job.runId === undefined) return;
  state.pendingCosts ??= [];
  let pending = state.pendingCosts.find(item => item.job.id === job.id);
  if (!pending) {
    pending = { job: { id: job.id, stage: job.stage, inputSha: job.inputSha, controlSha: job.controlSha,
      planHash: job.planHash, createdAt: job.createdAt, taskId: job.taskId, attempt: job.attempt }, expiresAt };
    state.pendingCosts.push(pending);
  }
  if (job.runId !== undefined) pending.job.runId = job.runId;
  if (observed) observeCost(pending, observed);
  return pending;
}

export function observeCost(pending: PendingCost, cost: NonNullable<PendingCost['observed']>): void {
  const previous = pending.observed;
  const creditLimit = cost.creditLimit ?? previous?.creditLimit;
  pending.observed = { ...cost, runnerMs: Math.max(cost.runnerMs, previous?.runnerMs ?? 0),
    credits: cost.credits ?? previous?.credits ?? null, preempted: cost.preempted ?? previous?.preempted ?? null };
  if (creditLimit !== undefined) pending.observed.creditLimit = creditLimit;
  const requestedModel = previous?.requestedModel ?? cost.requestedModel;
  if (requestedModel !== undefined) pending.observed.requestedModel = requestedModel;
  const snapshots = [previous?.tokenUsage, cost.tokenUsage].filter(snapshot => snapshot !== undefined);
  const ranks = { unavailable: 0, partial: 1, available: 2 };
  snapshots.sort((left, right) => ranks[right.status] - ranks[left.status] ||
    right.models.reduce((total, model) => total + model.requests, 0) - left.models.reduce((total, model) => total + model.requests, 0));
  if (snapshots[0]) pending.observed.tokenUsage = structuredClone(snapshots[0]);
  const models = [...new Set([...previous?.models ?? [], ...cost.models ?? []])].sort().slice(0, 20);
  if (models.length) pending.observed.models = models;
}

export function forgetCost(state: Lifecycle, jobId: string): void {
  if (!state.pendingCosts) return;
  state.pendingCosts = state.pendingCosts.filter(item => item.job.id !== jobId);
  if (!state.pendingCosts.length) delete state.pendingCosts;
}

// A run the limiter pre-empted is counted only as pre-empted: the two outcomes are exclusive.
export function recordSpend(state: Lifecycle, cost: NonNullable<PendingCost['observed']>, maxCredits: number): void {
  const creditLimit = cost.creditLimit ?? maxCredits;
  state.spend.runs += 1;
  state.spend.runnerMs += Math.max(0, cost.runnerMs);
  state.spend.credits += Math.max(0, cost.credits ?? 0);
  if (cost.models?.length) state.spend.models = [...new Set([...state.spend.models ?? [], ...cost.models])].sort();
  if (cost.credits === null || cost.preempted === null) state.spend.historyComplete = false;
  if (cost.preempted) state.spend.preempted += 1;
  else if (cost.preempted === false && cost.credits !== null && creditLimit > 0 && cost.credits >= creditLimit * 0.8) {
    state.spend.nearLimit += 1;
  }
}

export function settleCost(state: Lifecycle, pending: PendingCost, maxCredits: number): void {
  const existing = state.usageHistory?.find(record => record.job.id === pending.job.id);
  if (existing) {
    for (const key of ['stage', 'inputSha', 'controlSha', 'planHash', 'createdAt', 'runId', 'taskId', 'attempt'] as const) {
      if (existing.job[key] !== pending.job[key]) throw new Error('Settled cost job identity changed');
    }
    return;
  }
  if (pending.job.runId !== undefined && state.usageHistory?.some(record => record.job.runId === pending.job.runId)) {
    throw new Error('Usage run already belongs to another job');
  }
  const persona = usagePersona(pending.job.stage);
  state.usageHistory ??= [];
  state.usageHistory.push({ job: { ...pending.job }, persona,
    ...(pending.observed ? { observed: structuredClone(pending.observed) } : {}),
    ...(pending.acceptedResult ? { acceptedResult: { ...pending.acceptedResult } } : {}) });
  if (pending.observed) recordSpend(state, pending.observed, maxCredits);
}

export function recordUsageResult(state: Lifecycle, job: Job, outcome: Report['outcome'], outputSha: string): void {
  const record = state.usageHistory?.find(item => item.job.id === job.id) ??
    state.pendingCosts?.find(item => item.job.id === job.id);
  if (record && record.job.runId === job.runId && record.job.inputSha === job.inputSha) {
    record.acceptedResult = { outcome, outputSha };
  }
}

export function formatObservedModels(models: readonly string[] = []): string {
  if (!models.length) return 'unavailable';
  const displayed = models.slice(0, 20).map(model => `\`${model}\``).join(', ');
  return displayed + (models.length > 20 ? ` (+${models.length - 20} more recorded)` : '');
}

// A budget stop is final for a build: the controller never drops or merges work to fit. A file or byte breach names the
// limit and the first count or size that crossed it, so the collector can report it and the controller can recheck it.
export interface BudgetBreach { limit: 'files' | 'bytes'; observed: number }
export class BudgetExceeded extends Error {
  budget?: BudgetBreach;

  constructor(message: string, budget?: BudgetBreach) {
    super(message);
    this.budget = budget;
  }
}

export function validateTasks(tasks: Task[], maximum: number): void {
  if (tasks.length > maximum) throw new BudgetExceeded('Task count exceeds policy');
  if (!tasks.length) throw new Error('Task count exceeds policy');
  const byId = new Map(tasks.map(task => [task.id, task]));
  if (byId.size !== tasks.length) throw new Error('Duplicate task IDs');
  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(id: string): void {
    if (visiting.has(id)) throw new Error('Cyclic task dependencies');
    if (visited.has(id)) return;
    const task = byId.get(id);
    if (!task) throw new Error('Unknown task dependency');
    visiting.add(id);
    task.dependsOn.forEach(visit);
    visiting.delete(id);
    visited.add(id);
  }
  tasks.forEach(task => visit(task.id));
}

export function nextTask(state: Lifecycle): Task | undefined {
  return state.tasks.find(task => !task.completed && !task.blockedBy && task.dependsOn.every(id =>
    state.tasks.some(dependency => dependency.id === id && dependency.completed)));
}

export function hasApprovedPlan(state: Lifecycle): boolean {
  const { plan, approval } = state;
  return !!plan && !!approval && plan.hash === approval.planHash && plan.hash === planHash(plan) &&
    (state.kind !== 'build' || !!state.build && 'scope' in state.build && matchesBuildPlan(state.build, plan) &&
      digest(state.build.grants) === digest(plan.policy?.mutableTests ?? [])) &&
    (!plan.changeType || state.kind === 'spec_change' && !!state.spec && approval.specBinding === specBinding(state));
}

export function assertApproved(state: Lifecycle): void {
  if (!hasApprovedPlan(state)) throw new Error('An intact approved plan is required');
}

export function specBinding(state: Lifecycle): string {
  const { features, allocation, changeType, fix } = state.spec!;
  return digest({ kind: state.kind, baseSha: state.baseSha, planHash: state.plan?.hash, features, changeType, fix,
    allocationHash: digest(Object.entries(allocation).sort(([a], [b]) => a.localeCompare(b))) });
}

export function resolvedRequirements(state: Lifecycle, ids: string[]): string[] {
  if (state.kind !== 'spec_change') return ids;
  return ids.map(id => resolveRequirement(id, state.spec!.allocation));
}

// Only for a caller that proved that no protected path changed: the trusted harness that measured the baseline is the same.
export function adoptControlRevision(state: Lifecycle, controlSha: string): void {
  if (state.baselineCoverage?.controlSha === state.controlSha) state.baselineCoverage.controlSha = controlSha;
  state.controlSha = controlSha;
}

// The gate compares each candidate with state.baseSha, so numbers for another base or harness would mislead an agent.
export function currentBaselineCoverage(state: Lifecycle, controlSha = state.controlSha):
  { lines: number; branches: number; sha: string } | undefined {
  const measured = state.baselineCoverage;
  if (!measured || measured.baseSha !== state.baseSha || measured.controlSha !== controlSha) return undefined;
  return { lines: measured.lines, branches: measured.branches, sha: measured.baseSha };
}

export function executionHash(state: Lifecycle): string {
  return digest({ ...(state.kind === 'spec_change' ? { specBinding: specBinding(state), integratedSha: state.spec?.integratedSha } : {}),
  build: state.build && 'scope' in state.build ? buildHash(state.build) : undefined,
  tasks: state.tasks.map(task => ({ id: task.id, description: task.description,
    acceptance: task.acceptance, dependsOn: task.dependsOn, requirementIds: task.requirementIds,
    steps: task.steps?.map(step => ({ id: step.id, description: step.description, acceptanceIndexes: step.acceptanceIndexes })) })),
  decisions: activeDecisions(state).map(item => ({ grantId: item.grantId, optionId: item.optionId,
    rationale: item.rationale, evidence: item.evidence, job: item.job })),
  dependencyChoices: Object.entries(state.dependencyChoices ?? {}).sort(([first], [second]) => first.localeCompare(second)),
  amendment: state.amendment ? { version: state.amendment.version, sourceSha: state.amendment.sourceSha,
    targetSha: state.amendment.targetSha, controlSha: state.amendment.controlSha } : undefined,
  prFeedback: state.prFeedback && { round: state.prFeedback.round, headSha: state.prFeedback.headSha,
    findingsHash: state.prFeedback.findingsHash, verdicts: state.prFeedback.verdicts },
  preflight: state.preflight, vendorRepair: state.vendorRepair, maintenanceRecovery: state.maintenanceRecovery });
}

export function activeDecisions(state: Lifecycle): DelegatedDecisionRecord[] {
  const planHash = state.plan?.hash;
  if (!planHash) return [];
  return (state.decisionHistory ?? []).filter(item => item.job.planHash === planHash);
}

export function acceptDelegatedDecision(state: Lifecycle, job: Job, runId: number, proposal: DelegatedDecision, at: string):
  { accepted: true } | { accepted: false; reason: string } {
  try { assertApproved(state); }
  catch { return { accepted: false, reason: 'No intact approved plan authorizes delegated decisions' }; }
  const registered = state.job;
  if (!delegatedDecisionStages.includes(job.stage) || job.purpose !== undefined || job.planHash !== state.plan!.hash ||
      !registered || registered.id !== job.id || registered.stage !== job.stage ||
      registered.inputSha !== job.inputSha || registered.controlSha !== job.controlSha ||
      registered.planHash !== job.planHash || registered.createdAt !== job.createdAt ||
      registered.taskId !== job.taskId || registered.attempt !== job.attempt ||
      registered.stepId !== job.stepId || registered.executionHash !== job.executionHash ||
      registered.purpose !== job.purpose || registered.runId !== runId || job.runId !== runId) {
    return { accepted: false, reason: 'The registered stage or plan does not authorize this decision' };
  }
  const grant = state.plan!.policy?.decisionGrants?.find(item => item.id === proposal.grantId);
  if (!grant) return { accepted: false, reason: `Decision grant ${proposal.grantId} is not in the approved plan` };
  if (grant.requirementIds?.length) {
    const task = state.tasks.find(item => item.id === job.taskId);
    if (!task || resolvedRequirements(state, grant.requirementIds).some(id => !task.requirementIds?.includes(id))) {
      return { accepted: false, reason: `Decision grant ${grant.id} does not apply to the registered task` };
    }
  }
  if (!grant.options.some(option => option.id === proposal.optionId)) {
    return { accepted: false, reason: `Option ${proposal.optionId} is not authorized by decision grant ${grant.id}` };
  }
  if (activeDecisions(state).some(item => item.grantId === grant.id)) {
    return { accepted: false, reason: `Decision grant ${grant.id} was already resolved for this plan` };
  }
  if ((state.decisionHistory?.length ?? 0) >= 100) {
    return { accepted: false, reason: 'Delegated decision history budget exhausted' };
  }
  state.decisionHistory ??= [];
  state.decisionHistory.push({
    grantId: grant.id, optionId: proposal.optionId, rationale: proposal.rationale,
    evidence: [...proposal.evidence],
    job: { id: job.id, stage: job.stage, inputSha: job.inputSha, controlSha: job.controlSha,
      planHash: job.planHash, createdAt: job.createdAt, runId, taskId: job.taskId, attempt: job.attempt },
    decidedAt: at,
  });
  state.job = undefined;
  state.evidence = [];
  state.decisionRecovery = true;
  state.feedback = `Apply approved decision ${grant.id}: select ${proposal.optionId}. ${proposal.rationale}`;
  state.error = undefined;
  state.failures = 0;
  return { accepted: true };
}

export function jobPlan(state: Lifecycle, job: Pick<Job, 'purpose'>): Plan | undefined {
  return job.purpose === 'dependency_preflight' && state.amendment?.plan ? state.amendment.plan : state.plan;
}

export function assertJobAuthorization(state: Lifecycle, job: Job): void {
  const profile = profileFor(state.kind);
  if (state.kind === 'spec_change' && job.purpose !== 'baseline_preflight' &&
      profile.publication.some(stage => stage === job.stage) &&
      (!state.spec?.specHash || job.specHash !== state.spec.specHash || job.specSha !== state.headSha ||
        job.inputSha !== state.headSha || job.executionHash !== executionHash(state) || job.planHash !== state.plan?.hash)) {
    throw new Error('Stale or missing spec candidate binding');
  }
  if (state.kind === 'build' && (!hasFrozenInputs(state.build) || job.specSha !== state.build.specSha ||
      job.specHash !== state.build.specHash || job.executionHash !== executionHash(state))) {
    throw new Error('Stale or missing frozen build inputs');
  }
  if (state.kind && (stageForPhase(profile, state.phase) !== job.stage || job.purpose === 'amendment')) {
    throw new Error('Job does not match registered profile');
  }
  const round = state.prFeedback;
  if (round || state.phase === 'triaging' || job.purpose === 'pr_feedback' || job.findingsHash) {
    assertApproved(state);
    if (!round || !state.prNumber || job.taskId !== null || job.stepId || job.probeSha ||
        round.planHash !== state.plan!.hash || job.planHash !== round.planHash ||
        job.controlSha !== state.controlSha || job.inputSha !== state.headSha || job.executionHash !== executionHash(state) ||
        !round.findings.length || round.findingsHash !== digest(round.findings)) throw new Error('Stale PR feedback binding');
    if (state.phase === 'triaging' || job.purpose === 'pr_feedback' || round.status === 'triaging') {
      if (state.phase !== 'triaging' || round.status !== 'triaging' || job.stage !== 'review' || job.purpose !== 'pr_feedback' ||
          job.id !== round.triageJobId || job.findingsHash !== round.findingsHash ||
          job.inputSha !== round.headSha) throw new Error('Invalid registered PR feedback triage');
    } else if (round.status !== 'repairing' || job.purpose || job.findingsHash || state.phase !== stagePhases[job.stage] ||
        !round.triageJobId || !round.verdicts.some(item => item.verdict === 'fix') ||
        job.stage !== 'code' && !profile.publication.some(stage => stage === job.stage)) {
      throw new Error('Invalid PR feedback repair job');
    }
    return;
  }
  if (job.stage === 'maintain') {
    const recovery = state.recoveries?.find(item => item.id === state.maintenanceRecovery);
    if (state.phase !== 'maintaining' || recovery?.status !== 'waiting_maintainer' || !recovery.maintenanceBase ||
        recovery.maintenance) throw new Error('Maintenance requires a registered unresolved baseline defect');
    return;
  }
  if (job.purpose === 'baseline_preflight' || job.purpose === 'dependency_preflight') {
    const plan = jobPlan(state, job);
    if (state.kind === 'spec_change' && (job.purpose !== 'baseline_preflight' || state.preflight?.kind !== 'baseline' ||
        job.inputSha !== state.baseSha || job.probeSha !== state.baseSha || job.specHash)) {
      throw new Error('Invalid spec baseline preflight');
    }
    if (job.stage !== stageForPhase(profile, 'preflighting') || state.phase !== 'preflighting' || !state.preflight ||
        job.probeSha !== state.preflight.sourceSha || job.purpose === 'dependency_preflight' &&
        (!plan || plan.hash !== planHash(plan))) throw new Error('Invalid registered preflight');
    return;
  }
  if (job.stage !== 'research') assertApproved(state);
}

export function startJob(state: Lifecycle, stage: Stage, at: string): Job {
  if (state.job) throw new Error('A job is already active');
  if (state.kind === 'build' && !hasFrozenInputs(state.build)) throw new Error('Stale or missing frozen build inputs');
  if (stageForPhase(profileFor(state.kind), state.phase) !== stage || state.phase === 'preflighting' && !state.preflight) {
    throw new Error('Stage does not match lifecycle phase');
  }
  if (!['research', 'maintain'].includes(stage) && state.phase !== 'preflighting') assertApproved(state);
  const task = stage === 'code' && !state.vendorRepair && !state.prFeedback ? nextTask(state) : undefined;
  const stepId = task?.steps?.find(step => !step.completed)?.id;
  if (stage === 'code' && !task && !state.feedback) throw new Error('No dependency-ready task');
  state.sequence += 1;
  const purpose: Job['purpose'] = state.phase === 'triaging' ? 'pr_feedback' : state.phase === 'amending' ? 'amendment' :
    state.phase === 'preflighting' ? (state.preflight!.kind === 'baseline' ? 'baseline_preflight' as const : 'dependency_preflight' as const) :
      stage === 'code' && state.vendorRepair ? 'dependency_repair' as const : undefined;
  state.job = {
    id: `${state.issueNumber}-${state.sequence}`, stage, inputSha: state.headSha, controlSha: state.controlSha,
    ...(state.build && 'scope' in state.build ? { specSha: state.build.specSha, specHash: state.build.specHash } : {}),
    ...(state.kind === 'spec_change' && state.spec?.specHash && profileFor(state.kind).publication.some(gate => gate === stage) ?
      { specSha: state.headSha, specHash: state.spec.specHash } : {}),
    planHash: jobPlan(state, { purpose })?.hash ?? null, taskId: task?.id ?? null,
    ...(stepId ? { stepId } : {}), executionHash: executionHash(state),
    ...(purpose ? { purpose } : {}), ...(state.preflight ? { probeSha: state.preflight.sourceSha } : {}),
    feedback: state.feedback, attempt: 1, createdAt: at,
  };
  if (purpose === 'pr_feedback' && state.prFeedback) {
    state.prFeedback.triageJobId = state.job.id;
    state.job.findingsHash = state.prFeedback.findingsHash;
  }
  assertJobAuthorization(state, state.job);
  return state.job;
}

export function assertCurrentResult(state: Lifecycle, jobId: string, sha: string, runId: number): Job {
  const job = state.job;
  if (!job || job.id !== jobId || job.inputSha !== sha || job.runId !== runId ||
      state.headSha !== sha || job.controlSha !== state.controlSha || job.planHash !== (jobPlan(state, job)?.hash ?? null)) {
    throw new Error('Stale or unrecognized worker result');
  }
  if (job.executionHash !== undefined && job.executionHash !== executionHash(state)) throw new Error('Execution breakdown changed');
  if (['paused', 'cancelled', 'blocked'].includes(state.phase)) throw new Error('Lifecycle is not running');
  assertJobAuthorization(state, job);
  return job;
}

export function recordChange(state: Lifecycle, sha: string): void {
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Changes require an immutable commit SHA');
  if (sha !== state.headSha) {
    state.headSha = sha;
    state.evidence = [];
    if (state.spec) delete state.spec.specHash;
  }
}

type GateState = Pick<Lifecycle, 'kind' | 'evidence' | 'headSha' | 'build' | 'spec' | 'plan'>;

export function hasEvidence(state: GateState, stage: Stage): boolean {
  return state.evidence.some(item => item.stage === stage && item.sha === state.headSha && item.kind === state.kind &&
    (state.kind !== 'spec_change' || !!state.spec?.specHash && item.specHash === state.spec.specHash) &&
    (state.kind !== 'build' || state.build && 'scope' in state.build && item.specHash === state.build.specHash &&
      (stage !== 'validate' || !!item.traceability && item.traceability.buildHash === buildHash(state.build) &&
        item.traceability.planHash === state.plan?.hash) && (stage !== 'review' || !!item.trace)));
}

function missingGate(state: GateState) {
  return profileFor(state.kind).publication.find(stage => !hasEvidence(state, stage));
}

export function nextPublicationPhase(state: GateState): Phase {
  const missing = missingGate(state);
  return missing ? stagePhases[missing] : 'publishing';
}

export function requestRepair(state: Lifecycle, feedback: string, maximum: number): void {
  state.job = undefined;
  state.evidence = [];
  state.feedback = feedback;
  if (state.kind === 'spec_change' && state.repairs >= maximum) {
    state.phase = 'blocked';
    state.resumePhase = undefined;
    state.error = 'Spec repair budget exhausted. Use /sdlc revise <feedback>.';
    return;
  }
  state.repairs += 1;
  if (state.repairs > maximum) {
    state.phase = 'blocked';
    state.resumePhase = 'coding';
    state.error = 'Repair budget exhausted; maintainer intervention required';
  } else {
    state.phase = 'coding';
  }
}

export function assertPublishable(state: Lifecycle): void {
  assertApproved(state);
  const round = state.prFeedback;
  if ((state.prNumber || round) && (!state.prNumber || !round || round.status !== 'repairing' ||
      !round.triageJobId || !round.repairJobId || round.pendingPush ||
      state.headSha === round.headSha || state.plan!.hash !== round.planHash || round.findingsHash !== digest(round.findings) ||
      !round.verdicts.some(item => item.verdict === 'fix'))) {
    throw new Error('Publishing to an existing PR requires a completed feedback repair on a new head');
  }
  if (state.amendment || state.preflight || state.vendorRepair || state.recoveries?.some(item => item.status !== 'resolved')) {
    throw new Error('Unresolved recovery prevents publication');
  }
  if (state.phase !== 'publishing' || state.job || !state.tasks.length ||
      state.tasks.some(task => !task.completed) || state.headSha === state.baseSha) {
    throw new Error('Lifecycle is not ready for publication');
  }
  const missing = missingGate(state);
  if (missing) throw new Error(`Missing current ${missing} evidence`);
}