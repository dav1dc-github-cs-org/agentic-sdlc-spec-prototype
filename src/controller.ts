import { approvePlan, buildHash, digest, makePlan, parseCommand, type Phase } from './domain.ts';
import { approvedGrants, assertFrozen, bindBuildPlan, budgetStop, buildComment, buildPolicy, BuildRefusal, freezeBuild, frozenBuild, initialBuildWrite,
  manifestHash, SpecBaselineDefect, staleBuild, type BuildBaseline } from './build.ts';
import { acquireBuildLock, provisionalBuild, reconcileLocks, withFeatureLocks, type LockStore, type PublicationState } from './locks.ts';
import { assertReportFor, parseBuildRequest, reportSchema, type BuildCommentIntake, type BuildRequest, type Change, type Cost, type FeedbackThread,
  type Intake, type Policy, type Report } from './contracts.ts';
import { commandRefusal, controls, pendingMaintenance, usageRefusal, type Role } from './commands.ts';
import { acceptBudgetStop, changeAuthority, changeLimits, SourceConstitutionChanged, SpecGateError, validateChanges, validateControllerChanges,
  type SnapshotEntry } from './changes.ts';
import { allocate, changeRecord, checkFeatures, classifyFindings, prepareSpecPlan, proposalFeatures, ProposalError, staleSpec, verifySpecWrite,
  type ProposalSnapshot } from './spec-proposal.ts';
import { advanceDependency, dependencyPlan, selectedDependencies, validateDependencyChanges, validatePlanPolicy } from './dependencies.ts';
import { acceptTriage, beginFeedback, collectFindings, feedbackReply, feedbackStatus, feedbackSummary, notOwned,
  validateTriage, type CopilotThread, type FeaturePull } from './feedback.ts';
import { activateVendorRepair, baselineRecheck, beginAmendment, decideAmendment, describeAmendment, describeRetention, enterPreflight, exhaustedFeedbackRepair,
  recordRevision, recoveryGuidance, resolveTaskRecoveries, retainCompletedTasks, routeRecovery, specDefectIssue, validateMaintenance,
  validateRequirementCoverage } from './recovery.ts';
import {
  acceptDelegatedDecision, adoptControlRevision, assertApproved, assertCurrentResult, assertPublishable, BudgetExceeded, createLifecycle, deferCost, forgetCost,
  formatObservedModels,
  branchFor, createTaskIssues, hasEvidence, nextPublicationPhase, nextTask, observeCost, previousPlanVersion, recordChange,
  recordUsageResult, requestRepair, resolvedRequirements, settleCost, specBinding, startJob, validateTasks, type Job, type JobIdentity, type Lifecycle, type PendingCost,
  type Task,
} from './lifecycle.ts';
import { afterGate, afterTasks, isCheck, profileFor, runsBaselinePreflight, stageForPhase } from './profiles.ts';
import { intakeDecision, labelPresence, refusalText, resolveSpecMode } from './intake.ts';
import { validateConvergence, validateTraceReceipt } from './traceability.ts';
import { buildManifestPath } from './spec.ts';

export interface Issue {
  number: number;
  title: string;
  body: string;
  author: string;
  open: boolean;
  // The label for the stored kind, or the delivery label when checking a new intake.
  labeled: boolean;
  // The build label; set only when the policy configures spec mode.
  buildLabeled?: boolean;
}
export interface Comment { id: number; body: string; actor: string; human: boolean; createdAt: string }
export interface Run { id: number; status: string; conclusion: string | null; url: string }
export interface RecordState { state: Lifecycle; version?: string; needsMigration?: boolean }
// The target's default branch; controlSha is the trusted control revision when it lives in a different repository.
export interface Baseline { branch: string; sha: string; controlSha?: string }

export function controlRevision(baseline: Baseline): string {
  return baseline.controlSha ?? baseline.sha;
}

export class RetryablePlatformError extends Error {
  readonly retryable = true;
}

export interface Platform extends LockStore {
  readonly repository: string;
  issue(number: number, kind?: Lifecycle['kind']): Promise<Issue>;
  comments(number: number): Promise<Comment[]>;
  canWrite(actor: string): Promise<boolean>;
  baseline(): Promise<Baseline>;
  proposalBase(sha: string, features: string[], frozenSha?: string): Promise<ProposalSnapshot>;
  specCandidate(state: Lifecycle): Promise<string>;
  integrateSpec(state: Lifecycle, targetSha: string, beforePush: (sha: string) => Promise<void>): Promise<string | undefined>;
  supersedeSpec(state: Lifecycle): Promise<void>;
  buildBaseline(base: Baseline, mode?: 'snapshot' | 'with-tests'): Promise<BuildBaseline>;
  baselineTests(state: Lifecycle): Promise<string[]>;
  sourceFiles(sha: string): Promise<ReadonlyMap<string, SnapshotEntry>>;
  integration(state: Lifecycle): Promise<string>;
  applyIntegration(state: Lifecycle, job: Job, expectedHash: string): Promise<string>;
  publishMaintenance(state: Lifecycle, recoveryId: string, hash: string): Promise<number>;
  trustedPathsChanged(from: string, to: string): Promise<boolean>;
  task(parent: Lifecycle, task: Task): Promise<number>;
  linkTasks(state: Lifecycle): Promise<void>;
  dispatch(job: Job, state: Lifecycle): Promise<void>;
  findRun(job: JobIdentity): Promise<Run | undefined>;
  cancelRun(runId: number): Promise<void>;
  report(run: Run, job: Job, kind?: Lifecycle['kind']): Promise<Report>;
  cost(run: Run, job: JobIdentity): Promise<Cost & { runnerMs: number }>;
  applyChanges(state: Lifecycle, job: Job, changes: Change[], beforePush?: (sha: string) => Promise<void>, derived?: Change[]): Promise<string>;
  publish(state: Lifecycle, expectedBase?: string): Promise<number>;
  findPublication(state: Lifecycle): Promise<number | undefined>;
  pullRequest(number: number): Promise<'open' | 'closed' | 'merged'>;
  feedbackPull(state: Lifecycle): Promise<FeaturePull>;
  copilotReview(state: Lifecycle, request: boolean): Promise<'complete' | 'waiting' | 'pending' | 'unavailable'>;
  copilotThreads(state: Lifecycle, pull: FeaturePull): AsyncIterable<CopilotThread>;
  setDraft(pull: FeaturePull, draft: boolean): Promise<void>;
  // skipped: the thread or its root comment was deleted or replaced after collection.
  respondToThread(state: Lifecycle, thread: FeedbackThread, body: string, resolve: boolean, beforeReopen: () => Promise<void>):
    Promise<{ replied: boolean; resolved: boolean; skipped?: boolean }>;
  retryReopen(pull: FeaturePull, thread: FeedbackThread): Promise<void>;
  closeTasks(state: Lifecycle): Promise<void>;
  releaseBuildTag(name: string, mergeSha: string): Promise<'complete' | 'conflict'>;
  retireTasks(numbers: number[]): Promise<void>;
}

const terminalPhases: Phase[] = ['cancelled', 'merged'];
const ownershipLost = `${notOwned}. Its author, feature marker, branch or base changed. ` +
  'Restore it, then a writer can use /sdlc retry to continue the round.';

// No command, label or PR event can change the phase of these lifecycles again; only pending costs can still settle.
function finished(state: Lifecycle): boolean {
  return state.phase === 'merged' || state.phase === 'cancelled' && !state.prNumber;
}

function quiescent(state: Lifecycle): boolean {
  return state.quiescent === true && (finished(state) || !!state.kind && state.phase === 'cancelled') && !state.pendingCosts?.length &&
    !state.publishIntent && !state.locks?.desired.length && !state.locks?.acquired.length &&
    (!state.buildRelease || !!state.buildRelease.tasksClosed && (!state.buildRelease.tag || !!state.buildRelease.tagged));
}

function transientPlatformError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const candidate = error as Error & { status?: unknown; code?: unknown; cause?: { code?: unknown };
    retryable?: unknown; response?: { headers?: Record<string, string> } };
  const status = Number(candidate.status);
  const code = String(candidate.code ?? candidate.cause?.code ?? '');
  const transientCodes = new Set(['EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH', 'ETIMEDOUT',
    'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET']);
  const headers = candidate.response?.headers;
  return candidate.retryable === true || transientCodes.has(code) || status === 404 || status === 408 ||
    status === 429 || status >= 500 && status <= 599 ||
    status === 403 && (headers?.['retry-after'] !== undefined || headers?.['x-ratelimit-remaining'] === '0');
}

export class Controller {
  readonly platform: Platform;
  readonly policy: Policy;
  readonly clock: () => Date;
  // Whether new intakes in this repository start spec lifecycles. It never changes the kind of an existing record.
  readonly specMode: boolean;

  // `specRepository` says that this repository qualifies for spec mode: the control repository, or a registered target
  // whose entry has `spec: true`. A target controller built without it never starts spec lifecycles.
  constructor(platform: Platform, policy: Policy, clock = () => new Date(), specRepository = !platform.target) {
    this.platform = platform;
    this.policy = policy;
    this.clock = clock;
    this.specMode = resolveSpecMode(policy, specRepository);
  }

  async tick(number: number, intake?: Intake, buildComment?: BuildCommentIntake): Promise<void> {
    let record = await this.platform.load(number);
    let issue: Issue | undefined;
    if (buildComment) {
      if (buildComment.issueNumber !== number ||
          !record && (!this.specMode || !buildComment.open)) return;
      const { actor, commentId, commentBody, createdAt, command } = buildComment;
      const live = (await this.platform.comments(number)).find(comment => comment.id === commentId);
      if (!live?.human || live.actor.toLowerCase() !== actor.toLowerCase() ||
          live.body !== commentBody || live.createdAt !== createdAt || !await this.platform.canWrite(actor)) return;
      const key = `comment:${commentId}`;
      if (!record?.state.processedEvents.includes(key)) {
        if (!record) {
          issue = await this.platform.issue(number);
          if (!issue.open) return;
        }
        if (command.kind === 'invalid' || record) {
          if (this.platform.target) return;
          const reason = command.kind === 'invalid' ?
            `${command.reason} Edited comments are not read, so post the corrected command in a new comment.` :
            commandRefusal(record!.state, 'build', 'maintainer', this.policy);
          await this.platform.comment(number, key, `Command rejected: ${reason}`);
          if (record) {
            record.state.processedEvents.push(key);
            await this.platform.save(record);
          }
          return;
        }
        const baseline = await this.platform.baseline();
        const state = createLifecycle(number, actor, this.requestText(buildComment.title, buildComment.body),
          baseline.sha, baseline.branch, controlRevision(baseline), this.platform.target,
          { requestedBy: actor, grants: [], ...(command.name ? { name: command.name } : {}) });
        state.intake = 'comment';
        state.processedEvents.push(key);
        record = { state };
      }
    }
    if (record?.state.kind === 'build' && !this.specMode) return;
    if (record?.needsMigration) await this.platform.save(record);
    // Returning here still finds the stored record, so a relabel or a new receipt cannot start a second lifecycle.
    if (record && quiescent(record.state)) return;
    // Reap terminal owners even when the issue is no longer readable. An intent still needs exact PR discovery.
    if (record?.state.kind && terminalPhases.includes(record.state.phase) && !record.state.publishIntent) {
      const { state } = record;
      await this.reconcileCosts(record);
      if (state.phase === 'cancelled' && state.prNumber) {
        const pull = await this.platform.feedbackPull(state);
        if (await this.stopIfClosed(record, pull.disposition, pull)) return;
        await this.syncLocks(record, 'open');
        await this.status(state);
        return;
      }
      await this.syncLocks(record, state.phase === 'merged' ? 'merged' : 'none');
      return this.finalStatus(record);
    }
    issue ??= await this.platform.issue(number, record?.state.kind);
    if (!record) {
      if (!intake || intake.issueNumber !== number || !issue.open) return;
      const decision = intakeDecision({ delivery: issue.labeled, build: this.policy.spec !== undefined && issue.buildLabeled === true },
        this.specMode);
      // A writer's event for one label cannot authorize a later switch to the other label.
      const event = labelPresence([intake.label ?? this.policy.label], this.policy);
      const matches = event.delivery && issue.labeled || event.build && issue.buildLabeled;
      if (decision.action === 'ignore' || !matches ||
          issue.author.toLowerCase() !== intake.requester.toLowerCase() || !await this.platform.canWrite(intake.actor)) return;
      if (decision.action === 'refuse') {
        // One idempotent comment names the conflict; no state exists, so a later single label starts normally.
        await this.platform.comment(number, 'intake-refused', refusalText(this.policy.label, this.policy.spec!.build.label));
        return;
      }
      let initial: 'delivery' | 'spec_change' | BuildRequest;
      if (decision.action === 'build') {
        const build = parseBuildRequest(intake.body, intake.actor, this.policy.spec!.maxFeatures);
        if (typeof build === 'string') {
          await this.platform.comment(number, 'build-refused', build);
          return;
        }
        initial = build;
      } else initial = decision.kind;
      const baseline = await this.platform.baseline();
      record = { state: createLifecycle(number, intake.requester,
        this.requestText(intake.title, intake.body), baseline.sha, baseline.branch, controlRevision(baseline), this.platform.target,
        initial) };
      if (record.state.kind === 'build') {
        issue.labeled = issue.buildLabeled === true;
      } else {
        if (this.baselinePreflight(record.state)) enterPreflight(record.state, 'baseline', 'researching');
        await this.platform.save(record);
      }
    }
    const state = record.state;
    const intakeCancelled = !issue.open || state.intake !== 'comment' && !issue.labeled;
    await this.reconcileCosts(record);
    let recovered: number | undefined;
    let publication: PublicationState = 'none';
    if (state.publishIntent && !state.prNumber) {
      recovered = await this.platform.findPublication(state);
      if (recovered) publication = await this.platform.pullRequest(recovered);
      // An open PR still needs the idempotent review and check before normal publication can finish.
      if (!recovered || publication !== 'open' || terminalPhases.includes(state.phase) || intakeCancelled) {
        state.prNumber = recovered;
        delete state.publishIntent;
        await this.platform.save(record);
      }
    }
    if (state.kind === 'build' && (!record.version || provisionalBuild(state)) && !terminalPhases.includes(state.phase)) {
      if (!(state.intake === 'comment' && intakeCancelled) && await acquireBuildLock(this.platform, record)) return;
    } else if (state.locks && (!state.prNumber || state.phase === 'merged')) {
      await this.syncLocks(record, state.phase === 'merged' && state.prNumber ? 'merged' : publication);
    }
    if (finished(state)) return this.finalStatus(record);
    let pull: FeaturePull | undefined;
    if (state.prNumber) {
      if (state.kind || this.policy.prFeedback && !terminalPhases.includes(state.phase)) pull = await this.platform.feedbackPull(state);
      const disposition = pull?.disposition ?? await this.platform.pullRequest(state.prNumber);
      if (state.spec?.superseding && disposition !== 'merged' && !intakeCancelled) {
        await this.syncLocks(record, 'open');
        await this.finishSpecRevision(record, issue);
        pull = undefined;
      } else {
        if (await this.stopIfClosed(record, disposition, pull)) return;
        if (state.locks) await this.syncLocks(record, disposition);
      }
    }
    if (intakeCancelled) {
      if (state.spec) delete state.spec.superseding;
      if (state.phase !== 'cancelled') await this.interrupt(record, 'cancelled');
      await this.status(state);
      return;
    }
    if (terminalPhases.includes(state.phase)) return;
    if (state.build && !('scope' in state.build) && !state.build.failure) {
      await this.freeze(state, state.build);
      await this.platform.save(record);
    }
    const comments = (await this.platform.comments(number)).sort((first, second) => first.id - second.id);
    const present = new Set(comments.map(comment => `comment:${comment.id}`));
    state.processedEvents = state.processedEvents.filter(key => present.has(key));
    // One permission lookup per actor and tick, so repeated comments by one actor cannot multiply API calls.
    const writers = new Map<string, Promise<boolean>>();
    for (const comment of comments) {
      const key = `comment:${comment.id}`;
      if (!comment.human || state.processedEvents.includes(key)) continue;
      const command = parseCommand(comment.body);
      if (!command) continue;
      const actor = comment.actor.toLowerCase();
      if (!writers.has(actor)) writers.set(actor, this.platform.canWrite(comment.actor));
      const maintainer = await writers.get(actor)!;
      const requester = state.build?.requestedBy ?? state.requester;
      const role: Role = maintainer ? 'maintainer' : actor === requester.toLowerCase() ? 'requester' : 'other';
      const profile = profileFor(state.kind);
      const refusal = commandRefusal(state, command.kind, role, this.policy, pull);
      if (!maintainer && (command.kind === 'build' || command.kind === 'invalid' &&
          (role === 'other' || profile.writerOnly || command.operation === 'build'))) continue;
      const specApproval = state.kind === 'spec_change' && command.kind === 'approve' && !refusal;
      if (!specApproval) state.processedEvents.push(key);
      let checkingSpec = false;
      try {
        if (command.kind === 'build') throw new Error(refusal);
        if (command.kind === 'invalid') throw new Error(usageRefusal(state, command, this.policy, refusal!));
        if (refusal) throw new Error(command.kind === 'pause' && role !== 'other' && (maintainer || !profile.writerOnly) &&
          ['paused', 'blocked'].includes(state.phase) ? `${refusal}. ${controls(state, this.policy, pull)}` : refusal);
        if (command.kind === 'address') {
          beginFeedback(state, this.policy, command.round, { actor: comment.actor, commentId: comment.id, at: comment.createdAt },
            this.clock().toISOString(), pull);
        } else if (command.kind === 'propose-maintenance') {
          const recovery = pendingMaintenance(state).find(item => item.id === command.recoveryId);
          if (recovery?.maintenance?.hash !== command.hash) throw new Error('Unknown or stale maintenance proposal');
          recovery.maintenanceAuthorization = { actor: comment.actor, commentId: comment.id, hash: command.hash, at: comment.createdAt };
        } else if (command.kind === 'amend') {
          const baseline = await this.platform.baseline();
          // A foreign target's base is not a control revision, so compare the trusted revision it was pinned to.
          const changed = await this.platform.trustedPathsChanged(state.target ? state.controlSha : state.baseSha, controlRevision(baseline));
          const previousJob = state.job;
          beginAmendment(state, baseline, this.request(issue), command.feedback, maintainer, changed);
          if (previousJob) this.retainCost(state, previousJob);
          await this.platform.save(record);
          if (previousJob) {
            const run = await this.platform.findRun(previousJob);
            if (run && run.status !== 'completed') await this.platform.cancelRun(run.id);
          }
        } else if (command.kind === 'approve-amendment' || command.kind === 'reject-amendment') {
          decideAmendment(state, command.version, comment.actor, comment.id, comment.createdAt, maintainer,
            await this.platform.baseline(), this.request(issue), command.kind === 'approve-amendment');
        } else if (command.kind === 'approve') {
          if (this.request(issue) !== state.request) throw new Error('Issue changed; request a revised plan first');
          let baseline: Baseline | undefined;
          const checkRevision = async (baseline: Baseline) => baseline.branch !== state.baseBranch ||
            await this.platform.trustedPathsChanged(state.controlSha, controlRevision(baseline))
            ? 'The trusted revision changed since this plan; request a revised plan first' : undefined;
          if (!state.kind) {
            baseline = await this.platform.baseline();
            const refusal = await checkRevision(baseline);
            if (refusal) throw new Error(refusal);
          }
          const approval = approvePlan({
            phase: state.phase, plan: state.plan, version: command.version, authorized: true,
            actor: comment.actor, commentId: comment.id, at: comment.createdAt,
          });
          if (state.kind === 'build') {
            checkingSpec = true;
            baseline = await this.platform.baseline();
            const inputs = await this.platform.buildBaseline(baseline);
            await assertFrozen(state, inputs);
            const rejected = await checkRevision(baseline);
            checkingSpec = false;
            if (rejected) throw new Error(rejected);
            frozenBuild(state).grants = approvedGrants(state, inputs);
          }
          if (specApproval) {
            const limits = this.policy.spec;
            if (!limits) throw new Error('Spec mode is not enabled');
            const { specProposal, changeType, fix } = state.plan!;
            const spec = state.spec!;
            if (!specProposal?.length || changeType !== spec.changeType || JSON.stringify(fix) !== JSON.stringify(spec.fix) ||
                JSON.stringify(proposalFeatures(specProposal)) !== JSON.stringify(spec.features)) {
              throw new Error('Invalid spec request; use /sdlc revise');
            }
            const created = String(number).padStart(3, '0');
            const features = spec.features.filter(feature => feature !== created);
            checkingSpec = true;
            const rejected = await withFeatureLocks(this.platform, record, features, limits.maxFeatures, async () => {
              baseline = await this.platform.baseline();
              const refusal = await checkRevision(baseline);
              if (refusal) return refusal;
              try {
                const base = await this.platform.proposalBase(baseline.sha, spec.features, state.baseSha);
                checkFeatures(base, spec.features, number, limits);
                spec.allocation = allocate(base.requirements, specProposal);
              } catch (error) {
                if (error instanceof SourceConstitutionChanged) return error.message;
                if (error instanceof ProposalError) return staleSpec;
                throw error;
              }
            });
            checkingSpec = false;
            if (rejected) throw new Error(rejected);
          }
          if (!baseline) throw new Error('Missing approval baseline');
          const moved = baseline.sha !== state.baseSha;
          state.approval = approval;
          // No work exists yet, so the approved plan starts from the revision it is approved against.
          state.baseSha = baseline.sha;
          if (specApproval) approval.specBinding = specBinding(state);
          state.headSha = baseline.sha;
          adoptControlRevision(state, controlRevision(baseline));
          state.phase = 'decomposing';
          if (moved && this.baselinePreflight(state)) enterPreflight(state, 'baseline', 'decomposing');
          else activateVendorRepair(state);
        } else if (command.kind === 'revise' || command.kind === 'retry' && state.build && !('scope' in state.build)) {
          const request = state.build && (state.intake === 'comment' || command.kind === 'retry' ?
            { requestedBy: state.build.requestedBy, name: state.build.name, features: state.build.features, grants: [] } satisfies BuildRequest :
            parseBuildRequest(issue.body, state.build.requestedBy, this.policy.spec!.maxFeatures));
          if (typeof request === 'string') throw new Error(request);
          if (command.kind === 'retry' && state.request !== this.request(issue)) throw new Error('Issue changed; use /sdlc revise.');
          checkingSpec = !!request || !!state.spec;
          const version = Math.max(previousPlanVersion(state), state.amendment?.version ?? 0) + 1;
          if (command.kind === 'revise') {
            state.feedback = command.feedback.slice(0, 24000);
            state.revisions = recordRevision(state.revisions, { version, feedback: state.feedback, actor: comment.actor,
              commentId: comment.id, at: comment.createdAt });
          }
          if (state.spec && state.prNumber) {
            // Persist authorization and feedback before closing. A closed superseded PR is not a release signal.
            state.spec.superseding = state.prNumber;
            await this.platform.save(record);
            await this.finishSpecRevision(record, issue);
            pull = undefined;
          } else await this.replan(record, issue, request);
        } else if (command.kind === 'cancel' || command.kind === 'pause') {
          if (command.kind === 'cancel' && recovered) {
            state.prNumber = recovered;
            delete state.publishIntent;
          }
          await this.interrupt(record, command.kind === 'pause' ? 'paused' : 'cancelled');
        } else if (command.kind === 'resume' || command.kind === 'retry') {
          if (command.kind === 'retry') {
            if (state.recoveries?.some(item => baselineRecheck(state, item))) {
              checkingSpec = true;
              const baseline = await this.platform.baseline();
              if (state.kind === 'build') await assertFrozen(state, await this.platform.buildBaseline(baseline, 'snapshot'));
              checkingSpec = false;
              if (baseline.branch !== state.baseBranch || state.approval && baseline.sha !== state.baseSha) {
                throw new Error('The approved baseline changed. Use `/sdlc revise <feedback>`.');
              }
              state.preflight!.sourceSha = baseline.sha;
              if (!state.approval) {
                state.headSha = baseline.sha;
                state.baseSha = baseline.sha;
                state.controlSha = controlRevision(baseline);
              }
            }
            for (const recovery of state.recoveries ?? []) {
              if (exhaustedFeedbackRepair(state, recovery) || baselineRecheck(state, recovery)) recovery.status = 'active';
            }
          }
          state.phase = state.resumePhase!;
          if (state.job) this.retainCost(state, state.job);
          state.job = undefined;
          state.failures = 0;
          state.error = undefined;
        } else throw new Error('Command not valid in this phase.');
      } catch (error) {
        if (error instanceof BuildRefusal) {
          state.phase = 'blocked';
          state.resumePhase = undefined;
          state.error = staleBuild;
        } else {
          if (checkingSpec || error instanceof Error && 'status' in error) throw error;
          await this.platform.comment(number, key, `Command rejected: ${this.message(error)}`);
        }
      }
      // Only the final approval or rejection can consume this event, never the intermediate lock receipts.
      if (specApproval) state.processedEvents.push(key);
      await this.platform.save(record);
      if (terminalPhases.includes(state.phase)) break;
    }

    const round = state.prFeedback;
    if (state.phase === 'pr_open' && (!round || round.status === 'done')) {
      await this.status(state, pull);
      return;
    }
    if (round && !terminalPhases.includes(state.phase)) {
      if (!this.policy.prFeedback || !pull) return this.blockFeedback(record, 'PR feedback is no longer enabled. The round cannot continue.');
      if (!pull.owned) return this.blockFeedback(record, ownershipLost);
      if (round.pendingReady || round.pendingReopen) this.assertReplyable(state, pull);
      if (round.pendingReopen) {
        await this.platform.retryReopen(pull, round.pendingReopen);
        round.pendingReopen = undefined;
        return this.discardFeedback(record, pull);
      }
      // Only an exact controller commit persisted before the ref write can resume across a lost acknowledgement.
      const pending = round.pendingPush;
      if (pull.headSha !== state.headSha && pull.headSha !== state.spec?.pendingIntegration?.headSha &&
          !(pending && pending.jobId === state.job?.id && pending.sha === pull.headSha)) {
        return this.discardFeedback(record, pull);
      }
    }

    if (state.retiredTasks.length) {
      await this.platform.retireTasks(state.retiredTasks);
      state.retiredTasks = [];
      await this.platform.save(record);
    }
    for (const recovery of pendingMaintenance(state)) if (recovery.maintenanceAuthorization &&
        recovery.maintenance?.hash === recovery.maintenanceAuthorization.hash) {
      recovery.maintenancePr = await this.platform.publishMaintenance(state, recovery.id, recovery.maintenanceAuthorization.hash);
      state.error = `Baseline repair proposal #${recovery.maintenancePr} needs maintainer review and merge. Then use /sdlc amend <feedback>.`;
      await this.platform.save(record);
    }

    if (this.request(issue) !== (state.amendment?.request ?? state.request) && !['paused', 'blocked', 'cancelled'].includes(state.phase)) {
      await this.interrupt(record, 'blocked');
      state.error = round && !state.spec ? 'Issue text changed. PR feedback cannot change the approved scope. Open a separate issue for new scope.' :
        state.kind ? 'Issue text changed. Use /sdlc revise <feedback> to start over.' :
        'Issue text changed. Use /sdlc amend <feedback> to retain approved work or /sdlc revise <feedback> to start over.';
      await this.platform.save(record);
    }
    await this.status(state);
    if (['awaiting_approval', 'awaiting_amendment', 'paused', 'blocked', 'cancelled'].includes(state.phase)) return;
    const current = await this.platform.baseline();
    if (state.kind === 'build' && (current.sha !== state.baseSha || controlRevision(current) !== state.controlSha)) {
      if (!await this.checkFreeze(record, current)) return;
    }
    if (current.branch !== state.baseBranch ||
        await this.platform.trustedPathsChanged(state.controlSha, controlRevision(current))) {
      await this.interrupt(record, 'blocked');
      state.error = round && !state.spec ? 'The trusted revision changed. PR feedback cannot continue under a different trusted revision.' :
        state.kind ? 'The trusted revision changed. Use /sdlc revise <feedback> to start over.' :
        'The trusted revision changed. A maintainer can use /sdlc amend <feedback> to retain work, or /sdlc revise <feedback> to start over.';
      await this.platform.save(record);
      await this.status(state);
      return;
    }

    if (state.job) {
      const triage = state.job.purpose === 'pr_feedback';
      if (round?.status === 'repairing' && pull && !pull.draft) {
        await this.platform.setDraft(pull, true);
        pull.draft = true;
      }
      await this.collect(record);
      if (state.job || ['blocked', 'awaiting_approval'].includes(state.phase)) {
        await this.status(state);
        return;
      }
      if (triage) {
        pull = await this.currentFeedbackPull(record);
        if (!pull) return;
      }
    }
    if (controlRevision(current) !== state.controlSha) {
      // No job is registered here, so adopting the head cannot invalidate a pending result, and
      // workflow_dispatch only ever runs at the head: a stale pin would silently skip every worker.
      adoptControlRevision(state, controlRevision(current));
      await this.platform.save(record);
    }
    if (state.retryAt && this.clock().getTime() < Date.parse(state.retryAt)) {
      await this.status(state);
      return;
    }
    state.retryAt = undefined;
    if (state.phase === 'decomposing' && profileFor(state.kind).synthesized.includes('decompose')) {
      assertApproved(state);
      const requirementIds = resolvedRequirements(state, state.plan!.specProposal!.map(entry => entry.id));
      const tasks = [{ id: 'update-specs', title: 'Update specifications', dependsOn: [], completed: false, requirementIds,
        description: 'Update the affected spec.md prose and plan.md using the approved requirement blocks.',
        acceptance: ['Preserve all approved blocks exactly and apply only the approved requirement changes.'] }];
      validateTasks(tasks, this.policy.maxTasks);
      validateRequirementCoverage(tasks, state);
      state.tasks = tasks;
      state.phase = 'coding';
      await this.platform.save(record);
    }
    if (state.tasks.length && createTaskIssues(state.kind)) {
      for (const task of state.tasks) {
        if (!task.issueNumber) {
          task.issueNumber = await this.platform.task(state, task);
          state.tasksLinked = undefined;
          await this.platform.save(record);
        }
      }
      if (!state.tasksLinked) {
        await this.platform.linkTasks(state);
        state.tasksLinked = true;
        await this.platform.save(record);
      }
    }
    if (round?.status === 'repairing' && pull && !pull.draft) await this.platform.setDraft(pull, true);
    if (state.phase === 'publishing') {
      if (state.kind === 'build' && !await this.checkFreeze(record, await this.platform.baseline())) return;
      try { assertPublishable(state); }
      catch (error) {
        state.resumePhase = 'coding';
        state.phase = 'blocked';
        state.error = this.message(error);
        await this.platform.save(record);
        await this.status(state);
        return;
      }
      if (state.spec && !recovered) {
        const target = state.spec.pendingIntegration?.targetSha ?? current.sha;
        if (target !== (state.spec.integratedSha ?? state.baseSha)) {
          try {
            const head = await this.platform.integrateSpec(state, target, async headSha => {
              state.spec!.pendingIntegration = { targetSha: target, headSha };
              await this.platform.save(record);
            });
            if (head) {
              recordChange(state, head);
              state.spec.integratedSha = target;
              delete state.spec.pendingIntegration;
              state.phase = nextPublicationPhase(state);
              await this.platform.save(record);
            }
          } catch (error) {
            if (!(error instanceof SpecGateError)) throw error;
            return this.rejectCandidate(record, error);
          }
        }
      }
    }
    if (state.phase === 'publishing') {
      if (state.kind && !state.prNumber && !state.publishIntent) {
        state.publishIntent = { branch: state.branch, headSha: state.headSha };
        await this.platform.save(record);
      }
      let number: number;
      try { number = await this.platform.publish(state, state.kind ? current.sha : undefined); }
      catch (error) {
        if (error instanceof BuildRefusal && state.kind === 'build') {
          state.error = error.message;
          await this.interrupt(record, 'blocked', false);
          await this.status(state);
          return;
        }
        if (!(error instanceof SpecGateError)) throw error;
        return this.rejectCandidate(record, error);
      }
      if (state.prNumber && state.prNumber !== number) throw new Error('Feedback cannot change the feature PR');
      state.prNumber = number;
      delete state.publishIntent;
      state.phase = 'pr_open';
      if (round) {
        round.repairedSha = state.headSha;
        round.status = 'replying';
      } else if (state.kind !== 'build' && this.policy.prFeedback?.autoRound) {
        beginFeedback(state, this.policy, 1, 'auto', this.clock().toISOString());
      }
      await this.platform.save(record);
      if (state.prFeedback) {
        pull = await this.currentFeedbackPull(record);
        if (!pull) return;
      }
    }
    if (state.phase === 'pr_open' && state.prFeedback && pull) {
      if (state.prFeedback.status === 'waiting' && await this.settleFeedback(record, pull)) {
        // Review pagination can outlive the head we started collecting from.
        if (!await this.currentFeedbackPull(record)) return;
        await this.platform.save(record);
      }
      if (state.prFeedback.status === 'replying') await this.replyToFeedback(record, pull);
    }
    // Recovery can clear prior evidence while retaining the failed gate's phase.
    if (state.kind === 'spec_change' && (state.phase === 'validating' || state.phase === 'reviewing')) {
      if (!hasEvidence(state, 'scan')) state.phase = 'scanning';
      else if (!hasEvidence(state, 'validate')) state.phase = 'validating';
    }
    const stage = stageForPhase(profileFor(state.kind), state.phase);
    if (stage) {
      const limits = changeLimits(this.policy, state.kind);
      if (state.sequence >= limits.maxJobs) {
        // A build cannot continue under another budget: only a revised scope starts new work.
        state.resumePhase = state.kind === 'build' ? undefined : state.phase;
        state.phase = 'blocked';
        state.error = state.kind === 'build' ?
          budgetStop(`The job budget of ${limits.maxJobs} is exhausted, and jobs of earlier plan versions count`) :
          'Total job budget exhausted. A maintainer must assess the remaining work.';
        await this.platform.save(record);
      } else {
        if (state.kind === 'spec_change' && !state.preflight && !state.spec!.specHash &&
            profileFor(state.kind).publication.some(gate => gate === stage)) {
          try { state.spec!.specHash = await this.platform.specCandidate(state); }
          catch (error) {
            if (!(error instanceof SpecGateError)) throw error;
            return this.rejectCandidate(record, error);
          }
        }
        startJob(state, stage, this.clock().toISOString());
        await this.platform.save(record);
        await this.send(record);
      }
    }
    await this.status(state);
  }

  private async syncLocks(record: RecordState, publication: PublicationState): Promise<void> {
    await reconcileLocks(this.platform, record, publication, this.policy.spec?.maxFeatures ?? 0);
  }

  private async finishSpecRevision(record: RecordState, issue: Issue): Promise<void> {
    const { state } = record;
    assertApproved(state);
    const revision = state.revisions?.at(-1);
    if (!revision || revision.version !== previousPlanVersion(state) + 1 || revision.feedback !== state.feedback) {
      throw new Error('Spec revision does not match the saved command');
    }
    if (state.prFeedback?.pendingReopen) {
      const pull = await this.platform.feedbackPull(state);
      this.assertReplyable(state, pull);
      if (!pull.owned || pull.disposition !== 'open' || pull.headSha !== state.headSha) {
        throw new Error('The spec PR changed before thread recovery');
      }
      await this.platform.retryReopen(pull, state.prFeedback.pendingReopen);
      state.prFeedback.pendingReopen = undefined;
      await this.platform.save(record);
    }
    await this.platform.supersedeSpec(state);
    state.prNumber = undefined;
    state.prFeedback = undefined;
    delete state.spec!.superseding;
    await this.replan(record, issue);
  }

  private async replan(record: RecordState, issue: Issue, request?: BuildRequest): Promise<void> {
    const { state } = record;
    const baseline = await this.platform.baseline();
    const previousJob = state.job;
    if (previousJob) this.retainCost(state, previousJob);
    state.retiredTasks.push(...state.tasks.flatMap(task => task.issueNumber ? [task.issueNumber] : []));
    state.job = undefined;
    if (state.amendment) state.planVersion = Math.max(previousPlanVersion(state), state.amendment.version);
    state.amendment = undefined;
    state.retention = undefined;
    state.preflight = undefined;
    state.vendorRepair = undefined;
    state.maintenanceRecovery = undefined;
    state.dependencyChoices = undefined;
    for (const recovery of state.recoveries ?? []) recovery.status = 'resolved';
    state.request = this.request(issue);
    state.approval = undefined;
    if (state.spec) {
      state.spec.allocation = {};
      delete state.spec.specHash;
      delete state.spec.proposalRepair;
      delete state.spec.integratedSha;
      delete state.spec.pendingIntegration;
    }
    state.baseSha = baseline.sha;
    state.controlSha = controlRevision(baseline);
    state.headSha = baseline.sha;
    delete state.buildOutput;
    state.baseBranch = baseline.branch;
    state.branch = branchFor(state.kind, state.issueNumber, previousPlanVersion(state) + 1);
    state.tasks = [];
    state.tasksLinked = undefined;
    state.evidence = [];
    state.error = undefined;
    state.phase = 'researching';
    state.resumePhase = undefined;
    if (request) {
      state.planVersion = previousPlanVersion(state) || undefined;
      state.plan = undefined;
      state.failures = 0;
      state.retryAt = undefined;
      await this.freeze(state, request);
    } else if (this.baselinePreflight(state)) enterPreflight(state, 'baseline', 'researching');
    await this.platform.save(record);
    if (previousJob) {
      const run = await this.platform.findRun(previousJob);
      if (run && run.status !== 'completed') await this.platform.cancelRun(run.id);
    }
  }

  private async freeze(state: Lifecycle, request: BuildRequest): Promise<void> {
    if (!state.locks?.acquired.length) throw new Error('Build freeze requires the build lock');
    try {
      const inputs = await this.platform.buildBaseline({ branch: state.baseBranch, sha: state.baseSha, controlSha: state.controlSha });
      state.build = await freezeBuild(request, inputs);
      state.phase = 'researching';
      state.error = undefined;
      if (this.baselinePreflight(state)) enterPreflight(state, 'baseline', 'researching');
    } catch (error) {
      if (!(error instanceof BuildRefusal)) throw error;
      state.build = { ...request, failure: error instanceof SpecBaselineDefect ? 'spec_baseline_defect' : 'refused' };
      state.phase = 'blocked';
      state.error = error.message;
    }
  }

  private async checkFreeze(record: RecordState, base: Baseline): Promise<boolean> {
    try {
      await assertFrozen(record.state, await this.platform.buildBaseline(base, 'snapshot'));
      return true;
    } catch (error) {
      if (!(error instanceof BuildRefusal)) throw error;
      record.state.error = staleBuild;
      await this.interrupt(record, 'blocked', false);
      await this.status(record.state);
      return false;
    }
  }

  private async frozenInputs(state: Lifecycle, mode: 'snapshot' | 'with-tests'): Promise<BuildBaseline> {
    return this.platform.buildBaseline({ branch: state.baseBranch, sha: frozenBuild(state).specSha, controlSha: state.controlSha }, mode);
  }

  private async stopIfClosed(record: RecordState, disposition: FeaturePull['disposition'], pull?: FeaturePull): Promise<boolean> {
    const state = record.state;
    if (disposition === 'open' || !state.kind && disposition === 'closed' && state.phase === 'cancelled') return false;
    const recordedKind = state.spec || state.kind === 'build';
    const verified = !recordedKind || pull?.owned && pull.headSha === state.headSha && pull.mergeSha &&
      nextPublicationPhase(state) === 'publishing' &&
      (state.kind !== 'build' || state.buildOutput?.headSha === state.headSha && pull.buildManifestMatches);
    if (state.spec) delete state.spec.superseding;
    if (disposition === 'merged' && !verified) {
      state.error = state.kind === 'build' ?
        'Build merge not credited. The PR identity, gated head, merge commit or manifest could not be verified.' :
        'Spec merge not credited. The PR identity, gated head or merge commit could not be verified.';
    }
    if (state.job || (disposition === 'closed' || !verified) && state.phase !== 'cancelled') {
      await this.interrupt(record, 'cancelled');
    }
    if (disposition === 'merged' && verified) {
      if (state.spec) {
        assertApproved(state);
        state.spec.mergeSha = pull!.mergeSha;
        state.error = undefined;
      }
      if (state.kind === 'build') {
        assertApproved(state);
        const tag = this.policy.spec?.build.tag ? frozenBuild(state).name ?? `issue-${state.issueNumber}-v${state.plan!.version}` : undefined;
        state.buildRelease = { mergeSha: pull!.mergeSha!, ...(tag ? { tag } : {}) };
        state.error = undefined;
      }
      state.phase = 'merged';
      if (state.kind !== 'build') await this.platform.closeTasks(state);
      await this.platform.save(record);
    }
    if (state.locks) await this.syncLocks(record, disposition);
    if (recordedKind) await this.finalStatus(record);
    else await this.status(state);
    return true;
  }

  private async finalStatus(record: RecordState): Promise<void> {
    const { state } = record;
    const release = state.buildRelease;
    if (release && !release.tasksClosed) {
      await this.platform.closeTasks(state);
      release.tasksClosed = true;
      await this.platform.save(record);
    }
    if (release?.tag && !release.tagged && this.policy.spec?.build.tag) {
      if (await this.platform.releaseBuildTag(release.tag, release.mergeSha) === 'conflict') {
        const error = `Build tag build/${release.tag} conflicts with the verified merge. A maintainer must resolve the conflict.`;
        if (state.error !== error) {
          state.error = error;
          await this.platform.save(record);
        }
        await this.status(state);
        return;
      }
      release.tagged = true;
      state.error = undefined;
      await this.platform.save(record);
    }
    await this.status(state);
    // A failed status write or unsettled cost keeps this record in the scheduled scan.
    if (!state.pendingCosts?.length && !state.quiescent && (!release?.tag || release.tagged)) {
      state.quiescent = true;
      await this.platform.save(record);
    }
  }

  private async currentFeedbackPull(record: RecordState): Promise<FeaturePull | undefined> {
    const pull = await this.platform.feedbackPull(record.state);
    if (await this.stopIfClosed(record, pull.disposition, pull)) return;
    if (!pull.owned) return this.blockFeedback(record, ownershipLost);
    if (pull.headSha === record.state.headSha) return pull;
    await this.discardFeedback(record, pull);
  }

  // Keeps the round for a writer's /sdlc retry once the cause is resolved; repeated ticks write nothing new.
  private async blockFeedback(record: RecordState, reason: string): Promise<undefined> {
    const state = record.state;
    if (state.phase !== 'blocked') {
      state.error = reason;
      await this.interrupt(record, 'blocked');
    }
    await this.status(state);
    return undefined;
  }

  private async discardFeedback(record: RecordState, pull: FeaturePull): Promise<void> {
    const state = record.state;
    const round = state.prFeedback!;
    // A failed or unacknowledged ready mutation may have exposed the outside commit.
    if (round.pendingReady && !pull.draft) {
      await this.platform.setDraft(pull, true);
      const current = await this.platform.feedbackPull(state);
      if (await this.stopIfClosed(record, current.disposition, current)) return;
      if (!current.owned) return this.blockFeedback(record, ownershipLost);
      if (current.id !== pull.id || !current.draft) throw new Error('The PR draft rollback was not confirmed');
      pull = current;
    }
    round.pendingReady = undefined;
    round.findings = [];
    round.findingsHash = undefined;
    round.verdicts = [];
    round.pendingPush = undefined;
    round.status = 'done';
    state.feedback = '';
    state.error = 'PR feedback stopped. The PR head changed outside the registered job. Findings were discarded.';
    await this.interrupt(record, 'pr_open');
    await this.status(state, pull);
  }

  private async settleFeedback(record: RecordState, pull: FeaturePull): Promise<boolean> {
    const state = record.state;
    const round = state.prFeedback!;
    const policy = this.policy.prFeedback!;
    const timeout = this.clock().getTime() - Date.parse(round.startedAt) >= policy.settleMinutes * 60_000;
    const missing: typeof round.missingSources = [];
    let threads: AsyncIterable<CopilotThread> | undefined;
    if (policy.sources.includes('copilot_review')) {
      let review: Awaited<ReturnType<Platform['copilotReview']>> | undefined;
      try {
        review = await this.platform.copilotReview(state, !timeout && !pull.reviewPending && !round.reviewRequest);
      } catch (error) {
        // After the time limit an unreadable source is incomplete. It must not hold back the other source.
        if (!timeout || !(error instanceof Error && ('status' in error || transientPlatformError(error)))) throw error;
      }
      // An earlier review on this head is not the result of a review that is still requested.
      if (review === 'complete' && !pull.reviewPending) threads = this.platform.copilotThreads(state, pull);
      else {
        missing.push('copilot_review');
        if (review === 'pending' || review === 'unavailable') {
          round.reviewRequest = review;
          await this.platform.save(record);
        }
      }
    }
    const scan = policy.sources.includes('pipeline_codeql') ?
      state.evidence.find(item => item.stage === 'scan' && item.sha === round.headSha && item.advisories) : undefined;
    if (policy.sources.includes('pipeline_codeql') && !scan) missing.push('pipeline_codeql');
    if (missing.length && !timeout) return false;
    round.missingSources = missing;
    await collectFindings(round, threads, scan);
    if (round.status === 'triaging') state.phase = 'triaging';
    return true;
  }

  private assertReplyable(state: Lifecycle, pull: FeaturePull): void {
    const round = state.prFeedback!;
    assertApproved(state);
    const repaired = round.verdicts.some(item => item.verdict === 'fix');
    if (round.status !== 'replying' || !round.triageJobId || round.planHash !== state.plan!.hash ||
        round.findingsHash !== digest(round.findings) ||
        (repaired ? !round.repairJobId || round.repairedSha !== state.headSha || round.headSha === state.headSha ||
          nextPublicationPhase(state) !== 'publishing' : round.headSha !== state.headSha || round.pendingReady || round.pendingReopen)) {
      throw new Error('Cannot reply without a current, completed PR feedback round');
    }
    const { pendingReady, pendingReopen } = round;
    if (pendingReady && (pendingReady.pullId !== pull.id || pendingReady.sha !== state.headSha)) {
      throw new Error('The pending ready transition does not match the repaired PR');
    }
    if (pendingReopen && !round.findings.some(item => item.source === 'copilot_review' &&
        item.threads.some(thread => thread.id === pendingReopen.id && thread.commentId === pendingReopen.commentId))) {
      throw new Error('The pending thread does not belong to this feedback round');
    }
  }

  private async replyToFeedback(record: RecordState, pull: FeaturePull): Promise<void> {
    const state = record.state;
    const round = state.prFeedback!;
    this.assertReplyable(state, pull);
    const repaired = round.verdicts.some(item => item.verdict === 'fix');
    if (repaired && pull.draft) {
      if (!round.pendingReady) {
        round.pendingReady = { pullId: pull.id, sha: state.headSha };
        await this.platform.save(record);
      }
      await this.platform.setDraft(pull, false);
    }
    if (round.pendingReady) {
      round.pendingReady = undefined;
      await this.platform.save(record);
    }
    if (!repaired) await this.platform.comment(state.issueNumber, `feedback:r${round.round}`, feedbackSummary(round));
    // Resolve duplicates only after their primary thread has actually been resolved.
    const ordered = [...round.verdicts].sort((a, b) => Number(a.verdict === 'duplicate') - Number(b.verdict === 'duplicate'));
    for (const verdict of ordered) {
      const finding = round.findings.find(item => item.id === verdict.id)!;
      if (finding.source !== 'copilot_review') continue;
      const primary = round.findings.find(item => item.id === verdict.duplicateOf);
      const fixed = verdict.verdict === 'fix' || primary?.source === 'copilot_review' &&
        round.verdicts.some(item => item.id === primary.id && item.verdict === 'fix') &&
        primary.threads.every(thread => round.resolvedThreadIds.includes(thread.id));
      const resolve = this.policy.prFeedback!.resolveFixedBotThreads && fixed;
      for (const thread of finding.threads) {
        const replied = round.repliedThreadIds.includes(thread.id);
        if (round.resolvedThreadIds.includes(thread.id) || round.skippedThreadIds?.includes(thread.id) || replied && !resolve) continue;
        const result = await this.platform.respondToThread(state, thread, feedbackReply(round, verdict), resolve, async () => {
          round.pendingReopen = thread;
          await this.platform.save(record);
        });
        if (result.skipped) (round.skippedThreadIds ??= []).push(thread.id);
        else {
          if (!replied && result.replied) round.repliedThreadIds.push(thread.id);
          if (result.resolved) round.resolvedThreadIds.push(thread.id);
        }
        await this.platform.save(record);
      }
    }
    for (const { fingerprint } of round.findings) round.fingerprints.push({ fingerprint, round: round.round });
    round.status = 'done';
    await this.platform.save(record);
  }

  private async send(record: RecordState): Promise<void> {
    const job = record.state.job!;
    job.dispatchedAt = this.clock().toISOString();
    await this.platform.save(record);
    try { await this.platform.dispatch(job, record.state); }
    catch (error) {
      if (!(error instanceof SpecGateError)) throw error;
      await this.rejectCandidate(record, error);
    }
  }

  private async rejectCandidate(record: RecordState, error: SpecGateError): Promise<void> {
    const state = record.state;
    state.job = undefined;
    state.evidence = [];
    state.phase = 'blocked';
    state.resumePhase = undefined;
    state.error = `Spec gate rejected: ${error.message}. Use /sdlc revise <feedback>.`;
    await this.platform.save(record);
    await this.status(state);
  }

  private async collect(record: RecordState): Promise<void> {
    const state = record.state;
    const job = state.job!;
    const run = await this.platform.findRun(job);
    if (!run) {
      if (!job.dispatchedAt) return this.send(record);
      const age = this.clock().getTime() - Date.parse(job.dispatchedAt);
      if (age < this.policy.dispatchGraceMinutes * 60_000) return;
      if (job.attempt >= this.policy.maxJobAttempts) return this.failed(record, 'Worker dispatch did not produce a run');
      job.attempt += 1;
      return this.send(record);
    }
    job.runId = run.id;
    await this.platform.save(record);
    if (run.status !== 'completed') {
      if (this.clock().getTime() - Date.parse(job.createdAt) > this.policy.jobTimeoutMinutes * 60_000) {
        await this.platform.cancelRun(run.id);
        await this.failed(record, `Worker timed out: ${run.url}`);
      }
      return;
    }
    const failed = run.conclusion !== 'success' &&
      !(run.conclusion === 'failure' && isCheck(job.stage));
    // Every completed run is charged, accepted or not: a rejected result still consumed the budget.
    if (job.costedRun !== run.id) {
      let cost: Cost & { runnerMs: number };
      try {
        cost = await this.platform.cost(run, job);
      } catch (error) {
        const retryable = transientPlatformError(error);
        const age = this.clock().getTime() - Date.parse(job.createdAt);
        if (retryable && age <= this.policy.jobTimeoutMinutes * 60_000) throw error;
        const pending = this.retainCost(state, job);
        if (pending) settleCost(state, pending, this.policy.maxJobCredits);
        forgetCost(state, job.id);
        state.spend.historyComplete = false;
        const reason = retryable ? 'remained unavailable past the job timeout' : 'was rejected';
        return this.failed(record, `Cost receipt for ${job.stage} job ${job.id} ${reason}: ` +
          `${this.message(error).slice(0, 6000)}. Inspect ${run.url}.`, false);
      }
      const pending = this.retainCost(state, job, cost)!;
      cost = pending.observed!;
      if (failed || cost.preempted === true || cost.credits === null || cost.preempted === null) {
        await this.attemptDiagnostics(state, job, run, cost, failed);
      }
      if (cost.credits !== null && cost.preempted !== null) {
        await this.finishCost(record, pending, run);
      } else if (this.clock().getTime() > Date.parse(pending.expiresAt)) {
        await this.finishCost(record, pending, run, 'Telemetry remained incomplete past the collection deadline.');
      } else await this.platform.save(record);
    }
    // A stale freeze rejects every result of the job: an accepted one, a failed one and an interrupted checkpoint.
    if (state.kind === 'build' && !await this.checkFreeze(record, await this.platform.baseline())) return;
    if (failed) {
      // A failed run can still have uploaded a result: a build's budget stop, or the checkpoint of interrupted work.
      const result = await this.failedResult(state, job, run);
      if (result && (await this.stopOnBudget(record, job, run, result) || await this.recoverCheckpoint(record, job, run, result))) return;
      // The worker's strict schema can reject a malformed delta before a result artifact exists.
      if (state.kind === 'spec_change' && job.stage === 'research' && run.conclusion === 'failure') {
        return this.rejectProposal(record, 'research-failed');
      }
      return this.failed(record, `Worker ${run.conclusion ?? 'failed'}: ${run.url}. ` +
        `The ${job.stage} stage is incomplete; see the attempt diagnostics.`);
    }
    let report: Report;
    let proposed: ReturnType<typeof prepareSpecPlan> | undefined;
    let derived: Change[] | undefined;
    let baselineTests: string[] | undefined;
    let researchPlan: Lifecycle['plan'];
    let boundFinding: string | undefined;
    try {
      report = reportSchema.parse(await this.platform.report(run, job, state.kind));
      assertCurrentResult(state, report.jobId, report.inputSha, run.id);
      assertReportFor(state.kind, job.stage, report, this.policy.spec);
      if (report.budget) throw acceptBudgetStop(state.kind, job.stage, report.budget, this.policy);
      if (state.kind === 'spec_change' && (report.specHash !== job.specHash || report.outcome === 'pass' && run.conclusion !== 'success' ||
          job.purpose !== 'baseline_preflight' && report.blocker?.category === 'spec_baseline_defect')) {
        throw new Error('Spec result does not match the registered snapshot or purpose');
      }
      if (state.kind === 'build' && report.changes.length) baselineTests = await this.platform.baselineTests(state);
      validateChanges(report.changes, job.stage, this.policy, ...changeAuthority(state, baselineTests));
      if (state.kind === 'build' && job.stage === 'validate' && report.outcome === 'pass') {
        const build = frozenBuild(state);
        if (!job.planHash || run.conclusion !== 'success') throw new Error('Build validation did not complete successfully');
        validateTraceReceipt(report.traceability, build, buildHash(build), job.planHash, this.policy);
      }
      if (state.kind === 'build' && job.stage === 'review' && job.purpose !== 'pr_feedback') {
        if (report.outcome === 'pass' && !hasEvidence(state, 'validate')) throw new Error('Build review requires current traceability evidence');
        const files = report.trace && Object.keys(report.trace).length ? await this.platform.sourceFiles(job.inputSha) : new Map();
        validateConvergence(report, frozenBuild(state), files, this.policy);
      }
      if (state.kind === 'spec_change' && job.stage === 'review' && job.purpose !== 'pr_feedback') {
        if (report.outcome === 'changes_requested' && !report.findings?.length ||
            report.outcome === 'pass' && report.findings?.length ||
            !report.findings?.length && ['candidate_defect', 'baseline_defect'].includes(report.blocker?.category ?? '')) {
          throw new Error('Spec review requires findings for changes and none for a pass');
        }
        if (report.findings?.length) {
          const { features, allocation } = state.spec!;
          const { documents } = await this.platform.proposalBase(job.inputSha, features, state.baseSha);
          const findings = classifyFindings(report.findings, documents, state.plan!.specProposal!, allocation);
          report.findings = findings;
          const bound = findings.find(item => item.target === 'bound_text');
          if (bound) {
            boundFinding = `Approved text: ${bound.path}:${bound.line} ${bound.requirementIds.join(', ')}: ${bound.text}`;
          } else if (report.outcome !== 'changes_requested' || report.blocker) {
            throw new Error('Editable findings require changes_requested without a blocker');
          }
        }
      }
      if (state.kind === 'spec_change' && job.stage === 'code' && report.outcome === 'pass') {
        const { features, allocation } = state.spec!;
        const base = await this.platform.proposalBase(state.baseSha, features);
        const current = job.inputSha === state.baseSha ? base :
          await this.platform.proposalBase(job.inputSha, features, state.baseSha);
        const documents = new Map(current.documents);
        if (report.changes.every(change => documents.get(change.path) === change.content)) {
          throw new ProposalError('The spec writer must change the candidate');
        }
        for (const { path, content } of report.changes) {
          if (content === null || !/^specs\/[^/]+\/(spec|plan)\.md$/.test(path)) {
            throw new ProposalError('The spec writer can only update spec.md and plan.md');
          }
          documents.set(path, content);
        }
        derived = verifySpecWrite(base, documents, state.plan!.specProposal!, allocation, this.policy.spec!);
        derived.push(changeRecord(state, this.platform.repository));
        validateControllerChanges(derived, this.policy, ...changeAuthority(state));
      }
      if (report.advisories && (job.stage !== 'scan' || !profileFor(state.kind).scan.includes('codeql') || report.outcome !== 'pass')) {
        throw new Error('Only a passing scan can report CodeQL advisories');
      }
      if (job.purpose === 'pr_feedback') {
        validateTriage(state, job, report, this.policy,
          report.verdicts?.some(item => item.verdict === 'fix') ? await this.platform.baselineTests(state) : []);
      } else if (report.verdicts || report.findingsHash) throw new Error('Only PR feedback triage can report verdicts');
      if (state.prFeedback && job.stage === 'code' && report.outcome === 'pass' && !report.changes.length) {
        throw new Error('A PR feedback repair requires a change');
      }
      if (report.integrationHash && job.stage !== 'integrate') throw new Error('Only registered integration jobs may return an integration hash');
      if (report.baselineCoverage && job.purpose !== 'baseline_preflight') {
        throw new Error('Only a registered baseline preflight may report baseline coverage');
      }
      if (job.stage === 'integrate' && report.outcome === 'pass' && report.integrationHash !== await this.platform.integration(state)) {
        throw new Error('Integration result does not match the approved source and baseline');
      }
      if (job.stage === 'decompose' && report.outcome === 'pass') {
        const tasks = (report.tasks ?? []).map(task => ({ ...task, completed: false }));
        validateTasks(tasks, changeLimits(this.policy, state.kind).maxTasks);
        validateRequirementCoverage(tasks, state);
      }
      if (report.planPolicy && job.stage !== 'research') throw new Error('Only research may propose plan permissions');
      validatePlanPolicy(report.planPolicy, this.policy, ...changeAuthority(state));
      if (report.planPolicy?.integrationResolutions?.length && job.purpose !== 'amendment') {
        throw new Error('Conflict resolutions require an amendment proposal');
      }
      validateDependencyChanges(state, job, report.changes);
      if (report.maintenanceChanges) {
        if (job.stage !== 'maintain' || report.outcome !== 'pass') throw new Error('Only maintenance may propose a completed baseline patch');
        validateMaintenance(state, report.maintenanceChanges, this.policy);
      }
      if (job.stage === 'maintain' && report.outcome === 'pass' && !report.maintenanceChanges) throw new Error('Maintenance did not propose a patch');
      if (report.split && job.stage !== 'code') throw new Error('Only coding may propose execution steps');
      if (job.stage === 'research' && report.outcome === 'pass') {
        if (state.kind === 'spec_change') {
          if (!this.policy.spec || !report.specDelta?.length) throw new ProposalError('missing-spec-delta');
          const base = await this.platform.proposalBase(job.inputSha, proposalFeatures(report.specDelta));
          proposed = prepareSpecPlan(report, base, state.issueNumber, previousPlanVersion(state), this.policy.spec);
        } else {
          const inputs = state.kind === 'build' ? await this.frozenInputs(state, report.planPolicy?.mutableTests?.length ?
            'with-tests' : 'snapshot') : undefined;
          const policy = inputs ? buildPolicy(state, inputs, report.planPolicy) : report.planPolicy;
          researchPlan = makePlan(report.plan ?? '',
            job.purpose === 'amendment' ? state.amendment!.version - 1 : previousPlanVersion(state), policy);
          if (inputs) bindBuildPlan(state, researchPlan, inputs);
        }
      }
      if (report.blocker && !boundFinding) {
        baselineTests ??= await this.platform.baselineTests(state);
        routeRecovery(structuredClone(state), job, report, this.policy, baselineTests, this.clock().toISOString());
      }
    } catch (error) {
      if (error instanceof BuildRefusal) {
        state.error = error.message;
        return this.interrupt(record, 'blocked', false);
      }
      if (state.kind === 'build' && error instanceof BudgetExceeded) {
        state.error = this.budgetError(error);
        return this.interrupt(record, 'blocked', false);
      }
      if (transientPlatformError(error)) {
        const age = this.clock().getTime() - Date.parse(job.createdAt);
        if (age <= this.policy.jobTimeoutMinutes * 60_000) throw error;
        return this.failed(record, `Worker result remained unavailable: ${this.message(error)}`);
      }
      if (state.kind === 'spec_change' && job.stage === 'research') {
        return this.rejectProposal(record, error instanceof ProposalError ? error.message : 'invalid-report');
      }
      const message = `Worker output rejected: ${this.message(error)}`;
      if (state.prFeedback) {
        state.error = message.slice(0, 12000);
        return this.interrupt(record, 'blocked');
      }
      return this.failed(record, message);
    }
    if (job.purpose === 'pr_feedback') {
      recordUsageResult(state, job, report.outcome, state.headSha);
      state.job = undefined;
      state.failures = 0;
      state.error = undefined;
      acceptTriage(state, report.verdicts!);
      await this.platform.save(record);
      return;
    }
    if (report.outcome !== 'pass') recordUsageResult(state, job, report.outcome, state.headSha);
    if (boundFinding) {
      state.phase = 'blocked';
      state.job = undefined;
      state.resumePhase = undefined;
      state.evidence = [];
      state.error = `${boundFinding}. Use /sdlc revise <feedback> for a new approval.`;
      await this.platform.save(record);
      return;
    }
    if (job.stage === 'maintain' && report.outcome === 'pass') {
      const recovery = validateMaintenance(state, report.maintenanceChanges!, this.policy);
      recovery.maintenance = { changes: report.maintenanceChanges!, summary: report.summary,
        hash: digest({ baseSha: recovery.maintenanceBase, recoveryId: recovery.id, changes: report.maintenanceChanges }) };
      recordUsageResult(state, job, 'pass', state.headSha);
      state.job = undefined;
      state.phase = 'blocked';
      state.resumePhase = undefined;
      state.failures = 0;
      state.error = `A baseline repair proposal is ready for maintainer review: recovery ${recovery.id}.`;
      await this.platform.save(record);
      return;
    }
    if (state.preflight && report.outcome === 'pass') {
      const preflight = state.preflight;
      recordUsageResult(state, job, report.outcome, state.headSha);
      resolveTaskRecoveries(state, job);
      // The check measured the probed baseline under the job's trusted revision; a run without numbers keeps older ones.
      if (preflight.kind === 'baseline' && report.baselineCoverage) {
        state.baselineCoverage = { ...report.baselineCoverage, baseSha: preflight.sourceSha, controlSha: job.controlSha };
      }
      state.job = undefined;
      state.failures = 0;
      state.error = undefined;
      state.preflight = undefined;
      state.phase = preflight.resumePhase;
      if (preflight.kind === 'baseline' && preflight.resumePhase === 'decomposing' && state.plan?.policy?.dependencies.length) {
        enterPreflight(state, 'dependencies', 'decomposing');
      } else if (preflight.kind === 'installed') {
        const recovery = state.recoveries?.find(item => item.id === state.vendorRepair);
        if (recovery) recovery.status = 'resolved';
        state.vendorRepair = undefined;
      }
      await this.platform.save(record);
      return;
    }
    if (state.preflight?.kind === 'dependencies' && report.blocker && !report.blocker.category.startsWith('spec_')) {
      const paths = report.blocker.paths;
      const files = new Set(selectedDependencies(state).flatMap(({ variant }) => variant.files.map(file => file.path)));
      // A credential in any other file waits for a maintainer. The validator lists a diagnostic without a path for a
      // finding that it cannot place or list, so a secret report is the dependency's only when each diagnostic names one.
      const elsewhere = report.blocker.category === 'capability_gap' && (!report.blocker.diagnostics.length ||
        report.blocker.diagnostics.some(item => !item.path || !files.has(item.path)) || paths.some(path => !files.has(path)));
      if (!elsewhere && advanceDependency(state, paths)) {
        state.job = undefined;
        state.feedback = report.summary;
        await this.platform.save(record);
        return;
      }
      const planPolicy = dependencyPlan(state);
      if (paths.length && paths.every(path => files.has(path) && planPolicy?.vendorSecurityPatches.includes(path)) &&
          report.blocker.diagnostics.length && report.blocker.diagnostics.every(item => item.tool === 'codeql')) {
        const resume = state.preflight.resumePhase;
        const recovery = routeRecovery(state, job, { ...report, blocker: { ...report.blocker, category: 'candidate_defect' } },
          this.policy, await this.platform.baselineTests(state), this.clock().toISOString());
        if (recovery.status === 'active') {
          state.vendorRepair = recovery.id;
          state.preflight = undefined;
          if (state.approval && resume === 'decomposing') activateVendorRepair(state);
          else {
            recovery.status = 'waiting_approval';
            state.phase = resume;
          }
          await this.platform.save(record);
          return;
        }
        await this.platform.save(record);
        return;
      }
      if (!elsewhere && paths.some(path => files.has(path))) report.blocker = { ...report.blocker, category: 'approval_conflict',
        constraint: 'The proposed dependency failed preflight and has no approved passing alternative or security-patch permission' };
    }
    if (report.decision) {
      const resolution = acceptDelegatedDecision(state, job, run.id, report.decision, this.clock().toISOString());
      if (resolution.accepted) {
        recordUsageResult(state, job, report.outcome, state.headSha);
        await this.platform.save(record);
        await this.platform.comment(state.issueNumber, `decision:${job.id}`,
          `### Delegated decision ${report.decision.grantId}\n\n` +
          `Selected approved option **${report.decision.optionId}**.\n\n${report.decision.rationale}\n\n` +
          `Evidence:\n${report.decision.evidence.map(item => `- ${item}`).join('\n')}\n\n` +
          `Bound to plan \`${job.planHash}\`, source \`${job.inputSha}\`, and job \`${job.id}\`. ` +
          'The registered stage will resume with this decision in context. Previous gate evidence was invalidated.');
        return;
      }
      report.summary = `${report.summary}\n\nDelegated decision not accepted: ${resolution.reason}.`;
    }
    if (report.blocker) {
      const recovery = routeRecovery(state, job, report, this.policy, baselineTests!, this.clock().toISOString());
      // The attempt limit or the repair limit can exhaust it; either way a writer may authorize the next coding attempt.
      if (exhaustedFeedbackRepair(state, recovery)) state.resumePhase = 'coding';
      if (state.prFeedback && state.phase === 'maintaining') {
        state.phase = 'blocked';
        state.maintenanceRecovery = undefined;
        state.error = 'PR feedback cannot change the baseline. A maintainer must handle this recovery separately.';
      }
      await this.offerAmendment(state);
      await this.platform.save(record);
      await this.platform.comment(state.issueNumber, `recovery:${recovery.id}`,
        `### Recovery ${recovery.id}\n\nCategory: **${recovery.blocker.category}**. Action: **${recovery.action}**. ` +
        `Status: **${recovery.status}**. Automatic attempts: ${recovery.attempts}.\n\n` +
        `Source: \`${job.inputSha}\`. Trusted revision: \`${job.controlSha}\`. Plan: \`${job.planHash ?? 'not yet approved'}\`.\n\n` +
        `${recoveryGuidance(state, recovery, this.policy)}\n\n${report.summary}\n\nConstraint: ${recovery.blocker.constraint}\n\n` +
        `Proposed remedies (not authorization):\n${recovery.blocker.remedies.map(remedy => `- ${remedy}`).join('\n')}` +
        (state.kind === 'build' && recovery.blocker.category === 'spec_defect' ? `\n\n${specDefectIssue(state, recovery)}` : ''));
      return;
    }
    if (report.outcome === 'blocked') {
      state.resumePhase = state.phase;
      state.phase = 'blocked';
      state.error = report.summary;
      state.job = undefined;
      await this.platform.save(record);
      return;
    }
    if (report.outcome === 'changes_requested') {
      if (['research', 'decompose'].includes(job.stage)) return this.failed(record, report.summary);
      requestRepair(state, Array.isArray(report.convergence) ? JSON.stringify(report.convergence) :
        report.findings?.length ? JSON.stringify(report.findings) : report.summary, this.policy.maxRepairs);
      await this.platform.save(record);
      return;
    }
    if (job.stage === 'integrate') {
      const sha = await this.platform.applyIntegration(state, job, report.integrationHash!);
      recordChange(state, sha);
    } else if (report.changes.length || initialBuildWrite(state, job)) {
      const round = state.prFeedback;
      try {
        const patches = validateDependencyChanges(state, job, report.changes);
        const sha = await this.platform.applyChanges(state, job, report.changes, round ? async sha => {
          round.pendingPush = { jobId: job.id, sha };
          await this.platform.save(record);
        } : undefined, derived);
        if (round) {
          if (sha === job.inputSha) throw new Error('A feedback change must produce a new commit');
          round.pendingPush = undefined;
          if (job.stage === 'code') round.repairJobId ??= job.id;
        }
        if (state.kind === 'build') {
          const output = await this.platform.buildBaseline({ branch: state.baseBranch, sha, controlSha: state.controlSha }, 'snapshot');
          const hash = manifestHash(output.files.get(buildManifestPath));
          if (!hash || sha === state.baseSha) throw new Error('Missing controller-generated build manifest');
          state.buildOutput = { headSha: sha, manifestHash: hash };
        }
        recordChange(state, sha);
        if (patches.length) state.dependencyPatches = [...(state.dependencyPatches ?? []).filter(existing =>
          !patches.some(patch => patch.path === existing.path)), ...patches.map(patch => ({ ...patch, outputSha: sha }))];
      } catch (error) {
        if (round?.pendingPush || error instanceof Error && 'status' in error ||
            state.kind === 'build' && transientPlatformError(error)) throw error;
        if (state.kind === 'build' && error instanceof BudgetExceeded) {
          state.error = this.budgetError(error);
          await this.interrupt(record, 'blocked', false);
          return;
        }
        if (state.kind === 'build' && error instanceof BuildRefusal) {
          state.error = error.message;
          await this.interrupt(record, 'blocked', false);
          return;
        }
        return this.failed(record, `Publisher rejected changes: ${this.message(error)}`);
      }
    }
    recordUsageResult(state, job, report.outcome, state.headSha);
    resolveTaskRecoveries(state, job);
    state.job = undefined;
    state.failures = 0;
    state.error = undefined;
    const profile = profileFor(state.kind);
    if (job.stage === 'research') {
      const plan = proposed?.plan ?? researchPlan!;
      if (proposed) state.spec = proposed.spec;
      state.planVersion = plan.version;
      if (job.purpose === 'amendment' && state.amendment) {
        state.amendment.plan = plan;
        state.decisionRecovery = undefined;
        if (plan.policy?.integrationResolutions?.length) state.amendment.requiredMaintainer = true;
        state.dependencyChoices = undefined;
        state.amendment.status = 'awaiting_approval';
        state.phase = 'awaiting_amendment';
        if (this.policy.preflight && plan.policy?.dependencies.length) {
          enterPreflight(state, 'dependencies', 'awaiting_amendment', state.amendment.targetSha);
        }
      } else {
        state.plan = plan;
        state.decisionRecovery = undefined;
        state.phase = 'awaiting_approval';
        if (this.policy.preflight && plan.policy?.dependencies.length) enterPreflight(state, 'dependencies', 'awaiting_approval');
      }
      state.feedback = '';
    } else if (job.stage === 'integrate') {
      state.baseSha = state.amendment!.targetSha;
      state.amendment!.status = 'integrated';
      state.tasks = [];
      state.tasksLinked = undefined;
      state.phase = 'decomposing';
      for (const recovery of state.recoveries ?? []) {
        if (recovery.id !== state.vendorRepair) recovery.status = 'resolved';
        recovery.checkpoint = undefined;
      }
      activateVendorRepair(state);
    } else if (job.stage === 'decompose') {
      state.tasks = retainCompletedTasks(state, report.tasks!.map(task => ({ ...task, completed: false })));
      state.tasksLinked = undefined;
      state.phase = afterTasks(profile, !!nextTask(state));
    } else if (job.stage === 'code') {
      const task = state.tasks.find(task => task.id === job.taskId);
      if (task) {
        const step = task.steps?.find(item => item.id === job.stepId);
        if (step) step.completed = true;
        task.completed = task.steps ? task.steps.every(item => item.completed) : true;
      }
      state.feedback = '';
      state.phase = afterTasks(profile, !!nextTask(state), state.tasks.every(item => item.completed));
      if (state.phase === 'blocked') {
        state.resumePhase = 'coding';
        state.error = 'Remaining tasks require a recovery decision. Completed work is preserved.';
        await this.offerAmendment(state);
      }
      if (job.purpose === 'dependency_repair') enterPreflight(state, 'installed', 'decomposing');
    } else {
      state.evidence = state.evidence.filter(item => item.stage !== job.stage);
      state.evidence.push({ stage: job.stage, sha: state.headSha, jobId: job.id, runId: run.id, summary: report.summary,
        ...(job.specHash ? { specHash: job.specHash } : {}),
        ...(state.kind ? { kind: state.kind } : {}),
        ...(report.traceability ? { traceability: report.traceability } : {}),
        ...(report.convergence === 'converged' && report.trace ? { trace: report.trace } : {}),
        ...(report.advisories && this.policy.prFeedback?.sources.includes('pipeline_codeql') ? { advisories: report.advisories } : {}) });
      if (state.decisionRecovery || state.prFeedback || state.kind === 'spec_change') {
        if (job.stage === 'document' && report.changes.length) {
          state.evidence = state.evidence.filter(item => item.stage !== 'document');
        }
        if (job.stage === 'review' && nextPublicationPhase(state) !== 'publishing') {
          state.evidence = state.evidence.filter(item => item.stage !== 'review');
        }
        state.phase = nextPublicationPhase(state);
        if (state.phase === 'publishing') state.decisionRecovery = undefined;
      } else {
        state.phase = afterGate(profile, job.stage, report.changes.length > 0, hasEvidence(state, 'test'));
      }
    }
    await this.platform.save(record);
    await this.platform.comment(state.issueNumber, `job:${job.id}`, `### ${job.stage}\n\n${report.summary}\n\n[Workflow evidence](${run.url})`);
  }

  private async attemptDiagnostics(state: Lifecycle, job: Job, run: Run, cost: Cost & { runnerMs: number }, failed: boolean): Promise<void> {
    let checkpoint = '';
    if (job.stage === 'security' && failed) {
      try {
        const report = reportSchema.parse(await this.platform.report(run, job));
        assertCurrentResult(state, report.jobId, report.inputSha, run.id);
        assertReportFor(state.kind, job.stage, report, this.policy.spec);
        validateChanges(report.changes, job.stage, this.policy, ...changeAuthority(state));
        checkpoint = `\n\nLast Security checkpoint/result (untrusted diagnostic only, not accepted evidence):\n\n${report.summary.slice(0, 6000)}`;
      } catch {
        checkpoint = '\n\nNo valid current-job Security checkpoint was available. Review completeness is unknown.';
      }
    }
    const credits = cost.credits === null ? 'unavailable' : `${cost.credits.toFixed(1)} AI credits`;
    const cap = cost.creditLimit === undefined ? `${this.policy.maxJobCredits} (current configuration fallback)` : String(cost.creditLimit);
    const preemption = cost.preempted === null ? 'unknown (signal unavailable)' :
      cost.preempted ? 'reported by the workflow' : 'not reported (does not establish completeness)';
    await this.platform.comment(state.issueNumber, `attempt:${job.id}:${run.id}`,
      `### Worker attempt diagnostics\n\nStage: **${job.stage}**. Job: \`${job.id}\`. [Run ${run.id}](${run.url}).\n\n` +
      `Source: \`${job.inputSha}\`. Trusted revision: \`${job.controlSha}\`. Plan: \`${job.planHash ?? 'not yet approved'}\`.\n\n` +
      `Workflow conclusion: ${run.conclusion ?? 'unknown'}. Measured usage: ${credits}. ` +
      `Credit limit: ${cap}. Runner time: ${(cost.runnerMs / 60_000).toFixed(1)} minutes.\n\n` +
      `Pre-emption: ${preemption}. ` +
      (failed ? 'This attempt did not complete the stage and cannot supply passing evidence.' :
        'Telemetry warning: inspect the run and remaining work. Telemetry alone does not prove review completion.') + checkpoint);
  }

  // The result that a failed run uploaded, if any. A missing, malformed or unavailable artifact leaves the ordinary failure rules.
  private async failedResult(state: Lifecycle, job: Job, run: Run): Promise<Report | undefined> {
    if (job.purpose === 'pr_feedback' || !['code', 'security', 'test', 'document', 'review'].includes(job.stage)) return undefined;
    try {
      return reportSchema.parse(await this.platform.report(run, job, state.kind));
    } catch { return undefined; }
  }

  // The worker's collector returns a stop-only result when a build outgrows its file or byte budget. A failed run can carry it
  // too. It is checked like any result of the job, and it blocks the build without a retry, a checkpoint or a follow-on job.
  private async stopOnBudget(record: RecordState, job: Job, run: Run, report: Report): Promise<boolean> {
    const { state } = record;
    if (state.kind !== 'build' || !report.budget) return false;
    try {
      assertCurrentResult(state, report.jobId, report.inputSha, run.id);
      assertReportFor(state.kind, job.stage, report, this.policy.spec);
      state.error = this.budgetError(acceptBudgetStop(state.kind, job.stage, report.budget, this.policy));
    } catch { return false; }
    await this.interrupt(record, 'blocked', false);
    return true;
  }

  private budgetError(error: BudgetExceeded): string {
    const { maxTasks, maxJobs, maxFiles, maxChangeBytes } = changeLimits(this.policy, 'build');
    return budgetStop(`${error.message} (build limits: ${maxTasks} tasks, ${maxJobs} jobs, ${maxFiles} files, ${maxChangeBytes} bytes)`);
  }

  private async recoverCheckpoint(record: RecordState, job: Job, run: Run, report: Report): Promise<boolean> {
    let baseline: string[];
    try {
      if (report.outcome !== 'blocked' || report.blocker?.category !== 'incomplete_work') return false;
      if (record.state.kind === 'spec_change' && (report.specHash !== job.specHash || report.findings?.length)) return false;
      assertCurrentResult(record.state, report.jobId, report.inputSha, run.id);
      assertReportFor(record.state.kind, job.stage, report, this.policy.spec);
      baseline = await this.platform.baselineTests(record.state);
      validateChanges(report.changes, job.stage, this.policy, ...changeAuthority(record.state, baseline));
      validateDependencyChanges(record.state, job, report.changes);
      report.split = undefined;
      routeRecovery(structuredClone(record.state), job, report, this.policy, baseline, this.clock().toISOString());
    } catch { return false; }
    const failures = record.state.failures + 1;
    const recovery = routeRecovery(record.state, job, report, this.policy, baseline, this.clock().toISOString());
    record.state.failures = failures;
    if (failures >= this.policy.maxJobAttempts) {
      recovery.status = 'exhausted';
      record.state.resumePhase = recovery.resumePhase;
      record.state.phase = 'blocked';
      record.state.error = `Worker attempts exhausted. Draft ${recovery.id} is retained but is not accepted evidence. ${run.url}`;
    }
    await this.platform.save(record);
    return true;
  }

  private async offerAmendment(state: Lifecycle): Promise<void> {
    if (!profileFor(state.kind).amendments || state.prFeedback || state.phase !== 'blocked' || state.amendment || !state.approval) return;
    const recovery = state.recoveries?.find(item => item.status === 'waiting_approval');
    if (!recovery) return;
    const baseline = await this.platform.baseline();
    if (controlRevision(baseline) !== state.controlSha || baseline.branch !== state.baseBranch) return;
    beginAmendment(state, baseline, state.request,
      `Prepare a minimal amendment for recovery ${recovery.id}. Preserve completed work and unchanged requirements.\n` +
      `${recovery.blocker.constraint}\nProposed remedies: ${recovery.blocker.remedies.join('\n')}`, false, false);
  }

  private retainCost(state: Lifecycle, job: Job, observed?: PendingCost['observed']): PendingCost | undefined {
    const expiresAt = new Date(this.clock().getTime() + this.policy.jobTimeoutMinutes * 60_000).toISOString();
    return deferCost(state, job, expiresAt, observed);
  }

  private async reconcileCosts(record: RecordState): Promise<void> {
    for (const pending of [...record.state.pendingCosts ?? []]) {
      if (pending.job.id === record.state.job?.id) continue;
      let run: Run | undefined;
      let cost: PendingCost['observed'];
      let failure: { message: string; retryable: boolean } | undefined;
      try {
        run = await this.platform.findRun(pending.job);
        if (run?.status === 'completed') cost = await this.platform.cost(run, pending.job);
        else if (run) await this.platform.cancelRun(run.id);
      } catch (error) {
        failure = { message: this.message(error),
          retryable: run !== undefined && run.status !== 'completed' || transientPlatformError(error) };
      }
      const discovered = run !== undefined && pending.job.runId !== run.id;
      if (run) pending.job.runId = run.id;
      if (cost) observeCost(pending, cost);
      if (pending.observed && pending.observed.credits !== null && pending.observed.preempted !== null) {
        await this.finishCost(record, pending, run);
      } else if (this.clock().getTime() > Date.parse(pending.expiresAt) || failure && !failure.retryable) {
        const reason = failure ? `Cost collection failed: ${failure.message.slice(0, 6000)}` :
          'The run or its complete telemetry remained unavailable past the collection deadline.';
        await this.finishCost(record, pending, run, reason);
      } else if (discovered || cost) await this.platform.save(record);
    }
  }

  private async finishCost(record: RecordState, pending: PendingCost, run?: Run, reason?: string): Promise<void> {
    const state = record.state;
    if (reason) {
      await this.platform.comment(state.issueNumber, `accounting:${pending.job.id}`,
        `### Incomplete cost accounting\n\nJob: \`${pending.job.id}\` (${pending.job.stage}). ` +
        (run ? `[Run ${run.id}](${run.url}). ` : `Run: ${pending.job.runId ?? 'not discovered'}. `) +
        `Source: \`${pending.job.inputSha}\`. Trusted revision: \`${pending.job.controlSha}\`. ` +
        `Plan: \`${pending.job.planHash ?? 'not yet approved'}\`.\n\n${reason}\n\n` +
        'Only observed values were recorded. Missing telemetry is not measured zero. ' +
        'Automatic collection has stopped; this accounting record does not accept any worker result.');
    }
    settleCost(state, pending, this.policy.maxJobCredits);
    if (reason) state.spend.historyComplete = false;
    if (state.job?.id === pending.job.id && pending.job.runId !== undefined) state.job.costedRun = pending.job.runId;
    forgetCost(state, pending.job.id);
    await this.platform.save(record);
  }

  private async rejectProposal(record: RecordState, rule: string): Promise<void> {
    const state = record.state;
    const diagnostic = `Spec proposal rejected: ${rule.slice(0, 300)}.`;
    if (state.spec!.proposalRepair || state.failures + 1 >= this.policy.maxJobAttempts) {
      state.phase = 'blocked';
      state.resumePhase = undefined;
      state.error = `${diagnostic} Use /sdlc revise <feedback>.`;
      state.job = undefined;
      await this.platform.save(record);
      return;
    }
    state.spec!.proposalRepair = true;
    state.feedback = `${diagnostic} Return a corrected request and specDelta without hashes.\n${state.feedback}`.slice(0, 24000);
    await this.failed(record, diagnostic);
  }

  private async failed(record: RecordState, message: string, retainCost = true): Promise<void> {
    const state = record.state;
    if (retainCost && state.job) this.retainCost(state, state.job);
    state.failures += 1;
    state.job = undefined;
    state.error = message;
    if (state.failures >= this.policy.maxJobAttempts) {
      state.resumePhase = state.phase;
      state.phase = 'blocked';
    }
    await this.platform.save(record);
  }

  private async interrupt(record: RecordState, phase: 'paused' | 'cancelled' | 'blocked' | 'pr_open', resumable = true): Promise<void> {
    const state = record.state;
    const job = state.job;
    if (phase === 'pr_open' || !resumable) state.resumePhase = undefined;
    else if (!['paused', 'blocked', 'cancelled', 'merged'].includes(state.phase)) state.resumePhase = state.phase;
    state.phase = phase;
    if (job) this.retainCost(state, job);
    state.job = undefined;
    await this.platform.save(record);
    if (phase === 'cancelled' && state.locks && !state.prNumber && !state.publishIntent) await this.syncLocks(record, 'none');
    if (job) {
      const run = await this.platform.findRun(job);
      if (run && run.status !== 'completed') await this.platform.cancelRun(run.id);
    }
  }

  private spend(state: Lifecycle): string {
    const { runs, runnerMs, credits, nearLimit, preempted } = state.spend;
    const label = state.spend.historyComplete ? 'Cost' : 'Recorded cost (earlier costs unavailable)';
    return `${label}: ${(runnerMs / 60_000).toFixed(1)} runner minutes, ${credits.toFixed(1)} AI credits ` +
      `over ${runs} run${runs === 1 ? '' : 's'}. Near-limit runs: ${nearLimit}. Pre-empted: ${preempted}. ` +
      (state.pendingCosts?.length ? `Pending cost collection: ${state.pendingCosts.length} job(s), excluded from these totals. ` : '') +
        `Current per-job limit: ${this.policy.maxJobCredits} AI credits.\n\n` +
      `Observed agent models: ${formatObservedModels(state.spend.models)}. ` +
        'Available primary-agent telemetry only; missing/legacy runs and separate detection inference are not covered.';
  }

  private async status(state: Lifecycle, pull?: FeaturePull): Promise<void> {
    const permissionText = (plan: NonNullable<Lifecycle['plan']>) => plan.policy ?
      `\n\nProposed repair permissions and pinned dependencies (included in the plan hash):\n\n\`\`\`json\n${JSON.stringify(plan.policy, null, 2)}\n\`\`\`` : '';
    const profile = profileFor(state.kind);
    const amendment = profile.amendments ? state.amendment : undefined;
    // A delivery lifecycle keeps its original text; every other kind is named.
    const kindLine = state.kind ? `Kind: **${state.kind}**\n\n` : '';
    for (const recovery of state.recoveries ?? []) if (profile.amendments && recovery.maintenance) {
      await this.platform.comment(state.issueNumber, `maintenance:${recovery.id}`,
        `## Proposed baseline repair ${recovery.id}\n\n${recovery.maintenance.summary}\n\n` +
        `Base: \`${recovery.maintenanceBase}\`. Patch hash: \`${recovery.maintenance.hash}\`.\n\n` +
        `Proposed file replacements (untrusted, not applied):\n\n\`\`\`json\n${JSON.stringify(recovery.maintenance.changes, null, 2).slice(0, 30000)}\n\`\`\`\n\n` +
        'This cannot change the feature, waive a gate, or merge itself. A maintainer can explicitly publish a draft PR with ' +
        `\`/sdlc propose-maintenance ${recovery.id} ${recovery.maintenance.hash}\`.` +
        (recovery.maintenancePr ? `\n\nPublished proposal: #${recovery.maintenancePr}.` : ''));
    }
    if (state.phase === 'awaiting_amendment' && amendment?.plan) {
      await this.platform.comment(state.issueNumber, `amendment:${amendment.version}`,
        `## Proposed amendment v${amendment.version}\n\n${amendment.plan.body}${permissionText(amendment.plan)}\n\n` +
        `${describeAmendment(amendment)}\n\n` +
        `Retained source: \`${amendment.sourceSha}\`. New baseline: \`${amendment.targetSha}\`. ` +
        `Trusted revision: \`${amendment.controlSha}\`. Plan hash: \`${amendment.plan.hash}\`.\n\n` +
        'Existing gate evidence will not be reused. Integration and current-commit validation remain mandatory.\n\n' +
        `${amendment.requiredMaintainer ? 'A repository maintainer' : 'The requester or a repository maintainer'} must decide: ` +
        `\`/sdlc approve-amendment v${amendment.version}\` or \`/sdlc reject-amendment v${amendment.version}\`.`);
    }
    if (state.phase === 'awaiting_approval' && state.plan) {
      const { changeType, fix, specProposal, hash, version } = state.plan;
      let description = state.plan.body + permissionText(state.plan);
      if (state.kind === 'spec_change') {
        const request = `Request type: **${changeType}**` +
          (fix ? `\n\nFix classification: **${fix.classification}**\n\n\`\`\`json\n${JSON.stringify(fix)}\n\`\`\`` : '') +
          `\n\nRequirement changes (controller hashes):\n\n\`\`\`json\n${JSON.stringify(specProposal)}\n\`\`\``;
        if (description.length + request.length > 60_000) {
          await this.platform.comment(state.issueNumber, `plan-context:${hash}`,
            `## Plan v${version} details\n\n${description}\n\nPlan hash: \`${hash}\``);
          description = `See the plan v${version} details with the same plan hash.`;
        }
        description += `\n\n${request}`;
      }
      await this.platform.comment(state.issueNumber, `plan:${state.plan.hash}`,
        state.kind === 'build' ? buildComment(state, state.plan, (await this.frozenInputs(state, 'snapshot')).files) :
        `## Proposed plan v${state.plan.version}\n\n${kindLine}${description}\n\nPlan hash: \`${state.plan.hash}\`\n\n` +
        `@${state.requester}: ` +
        `approve with \`/sdlc approve v${state.plan.version}\` or request changes with \`/sdlc revise <feedback>\`.`);
    }
    await this.platform.comment(state.issueNumber, 'status',
      `## Agentic SDLC\n\nState: **${state.phase}**\n\n${kindLine}` +
      (state.spec?.mergeSha ? `Spec merged. Not yet built.\n\nMerge commit: \`${state.spec.mergeSha}\`.\n\n` : '') +
      (state.buildRelease ? `Built from spec ${frozenBuild(state).specSha}.\n\nMerge commit: \`${state.buildRelease.mergeSha}\`.\n\n` : '') +
      (state.approval?.specBinding ? `Approved v${state.plan!.version}. Requirement allocation: \`${JSON.stringify(state.spec!.allocation)}\`.\n\n` : '') +
      `Tasks: ${state.tasks.filter(task => task.completed).length}/${state.tasks.length}. ` +
      `Jobs: ${state.sequence}/${changeLimits(this.policy, state.kind).maxJobs}. Repairs: ${state.repairs}/${this.policy.maxRepairs}.\n\n` +
      (state.retention && state.retention.version === state.plan?.version
        ? `Amendment v${state.retention.version} kept ${describeRetention(state.retention.kept, state.retention.dropped)}\n\n` : '') +
      `${this.spend(state)}\n\n` +
      (state.job ? `Active job: \`${state.job.id}\` (${state.job.stage}).\n\n` : '') +
      (state.preflight ? `Preflight: ${state.preflight.kind}, source \`${state.preflight.sourceSha}\`. Not final candidate evidence.\n\n` : '') +
      (state.vendorRepair ? `Dependency repair ${state.vendorRepair} must pass scanning before feature work continues.\n\n` : '') +
      (state.recoveries?.length ? `Recoveries: ${state.recoveries.map(item =>
        `\`${item.id}\` ${item.action}/${item.status} (${item.attempts} automatic attempts)`).join('; ')}.\n\n` : '') +
      (state.error ? `${state.error}\n\n` : '') +
      (state.prNumber ? `Feature PR: #${state.prNumber}\n\n` : '') +
      (state.prFeedback ? `${feedbackStatus(state.prFeedback)}\n\n` : '') +
      controls(state, this.policy, pull));
  }

  private baselinePreflight(state: Lifecycle): boolean {
    return runsBaselinePreflight(profileFor(state.kind), this.policy.preflight);
  }

  private request(issue: Issue): string { return this.requestText(issue.title, issue.body); }
  private requestText(title: string, body: string): string { return `${title}\n\n${body}`.trim().slice(0, 60000); }
  private message(error: unknown): string { return (error instanceof Error ? error.message : 'Unexpected controller failure').slice(0, 12000); }
}