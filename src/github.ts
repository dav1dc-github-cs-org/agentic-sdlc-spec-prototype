import { Octokit } from '@octokit/rest';
import { createHash } from 'node:crypto';
import { unzipSync } from 'fflate';
import { buildHash, digest } from './domain.ts';
import { assertSourceConstitution, baselineTestPaths, changeAuthority, changeLimits, isBuildManifest, isProtectedPath, isTestPath,
  maintenanceForbidden, mergeSnapshots, SourceConstitutionChanged, SpecGateError, validateChanges, validateControllerChanges, validateSpecCandidate } from './changes.ts';
import { approvedGrants, assertFrozen, budgetStop, buildDebt, buildManifest, BuildRefusal, checkedBuildSnapshot, frozenBuild, initialBuildWrite, manifestHash,
  SpecBaselineDefect, type BuildBaseline } from './build.ts';
import { assertIntegration } from './recovery.ts';
import { validateDependencyChanges } from './dependencies.ts';
import { costSchema, lifecycleSchema, maxStateBytes, migrateLifecycle, reportSchema, shaSchema, targetRefSchema, withinSpecBudget, type Change, type Cost,
  type FeedbackThread, type Policy, type Report } from './contracts.ts';
import { feedbackSummary, type CopilotThread, type FeaturePull } from './feedback.ts';
import { intakeDecision, labelPresence, resolveSpecMode } from './intake.ts';
import { activeDecisions, assertApproved, assertPublishable, BudgetExceeded, formatObservedModels, validBranch, type Job, type JobIdentity, type Lifecycle, type TargetRef, type Task } from './lifecycle.ts';
import { RetryablePlatformError, type Baseline, type Comment, type Issue, type Platform, type RecordState, type Run } from './controller.ts';
import { checkLockPath, lockFileSchema, lockRoot, provisionalBuild, type LockOwner } from './locks.ts';
import { assertExposure, receiptWorkflow, registryPath, runTitle, sameRepository, splitRepository, targetBindingChanged } from './targets.ts';
import { checkJobs, isCheck, profileFor } from './profiles.ts';
import { buildManifestPath, buildManifestSchema, constitutionPath, maxSpecFiles, requirementsSchema, specFeature, specHash } from './spec.ts';
import { validateConvergence, validateTraceReceipt } from './traceability.ts';
import { changeRecord, deltaTable, ProposalError, verifySpecWrite, type ProposalSnapshot } from './spec-proposal.ts';

function blobSha(content: string) {
  return createHash('sha1').update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest('hex');
}

export function workerFile(job: Pick<Job, 'stage'>): string {
  return isCheck(job.stage) ? 'sdlc-checks.yml' : 'sdlc-agent.lock.yml';
}

export function decodeReportArchive(bytes: Uint8Array): Report {
  if (bytes.byteLength > 2_000_000) throw new Error('Artifact exceeds size limit');
  // Filtering on the declared size keeps a compressed entry from being inflated before it is bounded.
  const files = unzipSync(bytes, {
    filter: file => file.name === 'result.json' && file.originalSize <= 2_000_000,
  });
  const report = files['result.json'];
  if (!report || report.byteLength > 2_000_000) throw new Error('Missing or oversized result.json');
  return reportSchema.parse(JSON.parse(Buffer.from(report).toString('utf8')));
}

export function decodeCostArchive(bytes: Uint8Array): Cost {
  if (bytes.byteLength > 10_000) throw new Error('Cost artifact exceeds size limit');
  const files = unzipSync(bytes, {
    filter: file => file.name === 'cost.json' && file.originalSize <= 10_000,
  });
  const cost = files['cost.json'];
  if (!cost) throw new Error('Missing cost.json');
  return costSchema.parse(JSON.parse(Buffer.from(cost).toString('utf8')));
}

function missing(error: unknown): boolean {
  return error instanceof Error && 'status' in error && error.status === 404;
}

function validBuildTagName(name: string): boolean {
  return /^[A-Za-z0-9._-]{1,40}$/.test(name) && !name.includes('..') &&
    !name.startsWith('.') && !name.endsWith('.') && !name.endsWith('.lock');
}

export function neutralizeClosingKeywords(markdown: string): string {
  const reference = String.raw`(?:(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+|https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d+)`;
  const keyword = String.raw`\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b(?=\s+${reference})`;
  return markdown.replace(new RegExp(keyword, 'gi'), '$1 issue');
}

function boundedMarkdown(markdown: string, maxBytes: number, overflowNotice: string): string {
  if (Buffer.byteLength(markdown, 'utf8') <= maxBytes) return markdown;
  const suffix = `\n\n> Summary shortened. ${overflowNotice}`;
  const availableBytes = maxBytes - Buffer.byteLength(suffix, 'utf8');
  let prefix = '';
  let prefixBytes = 0;
  for (const character of markdown) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (prefixBytes + characterBytes > availableBytes) break;
    prefix += character;
    prefixBytes += characterBytes;
  }
  return `${prefix.trimEnd()}${suffix}`;
}

export interface TargetBinding extends TargetRef { api: Octokit }

type Scope = { owner: string; repo: string };

const reviewer = 'copilot-pull-request-reviewer';
const copilotBot = (user: { type: string; login: string } | null) =>
  user?.type === 'Bot' && (user.login === reviewer || user.login === `${reviewer}[bot]`);
const featureMarker = (state: Lifecycle) => `<!-- sdlc:${state.kind ?? 'feature'}:${state.issueNumber}:${state.plan!.hash} -->`;
type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
type ReviewComment = {
  fullDatabaseId: string | number | null;
  author: { __typename: string; login: string } | null;
  body: string;
  pullRequestReview: { commit: { oid: string } | null } | null;
};
type ReviewThread = { id: string; isResolved: boolean; isOutdated: boolean; path: string; line: number | null;
  comments: { nodes: ReviewComment[] } };
const commentFields = 'fullDatabaseId body author { __typename login } pullRequestReview { commit { oid } }';

function copilotRoot(comment: ReviewComment | undefined, head: string): comment is ReviewComment {
  return comment?.author?.__typename === 'Bot' && comment.author.login === reviewer &&
    comment.pullRequestReview?.commit?.oid === head;
}

function nextCursor(page: Page<unknown>, previous: string | null): string | null {
  if (!page.pageInfo.hasNextPage) return null;
  const cursor = page.pageInfo.endCursor;
  if (!cursor || previous === cursor) throw new Error('Invalid review pagination cursor');
  return cursor;
}

function notFound(error: unknown): boolean {
  const errors = (error as { errors?: { type?: string }[] } | null)?.errors;
  return Array.isArray(errors) && errors.length > 0 && errors.every(item => item.type === 'NOT_FOUND');
}

export class GitHub implements Platform {
  // Issues, Git data, pull requests, and checks live in the target; state, dispatch, and run evidence stay in the control plane.
  readonly api: Octokit;
  readonly scope: Scope;
  readonly repository: string;
  readonly controlApi: Octokit;
  readonly control: Scope;
  readonly target?: TargetRef;
  readonly policy: Policy;
  readonly botLogin: string;
  readonly model: string;
  // Reconciliation reads the same lists repeatedly; caches live only for the duration of one process.
  private readonly commentCache = new Map<number, Awaited<ReturnType<GitHub['fetchComments']>>>();
  private botIssues?: Awaited<ReturnType<GitHub['fetchBotIssues']>>;

  constructor(repository: string, policy: Policy, botLogin: string, api: Octokit, model = 'auto', target?: TargetBinding) {
    const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(repository);
    if (!match || !/^[a-z0-9-]+\[bot\]$/.test(botLogin)) throw new Error('Invalid repository or App bot identity');
    this.control = { owner: match[1]!, repo: match[2]! };
    this.controlApi = api;
    if (target) {
      const binding = targetRefSchema.safeParse({ id: target.id, repository: target.repository });
      if (!binding.success || sameRepository(target.repository, repository)) throw new Error('Invalid foreign target binding');
      this.target = binding.data;
      this.scope = splitRepository(binding.data.repository);
      this.api = target.api;
    } else {
      this.scope = this.control;
      this.api = api;
    }
    this.policy = policy;
    this.repository = `${this.scope.owner}/${this.scope.repo}`;
    this.botLogin = botLogin;
    this.model = model || 'auto';
  }

  async issue(number: number, kind?: Lifecycle['kind']): Promise<Issue> {
    const { data } = await this.api.issues.get({ ...this.scope, issue_number: number });
    if (data.pull_request) throw new Error('Pull request comments are not issue commands');
    if (!data.user?.login) throw new Error('Issue author is unavailable');
    const present = labelPresence(data.labels.map(label => typeof label === 'string' ? label : label.name ?? ''), this.policy);
    return { number, title: data.title, body: data.body ?? '', author: data.user.login,
      open: data.state === 'open', labeled: kind === 'build' ? present.build : present.delivery,
      ...this.policy.spec ? { buildLabeled: present.build } : {} };
  }

  private async fetchComments(number: number) {
    return this.api.paginate(this.api.issues.listComments, { ...this.scope, issue_number: number, per_page: 100 });
  }

  private async cachedComments(number: number) {
    const cached = this.commentCache.get(number);
    if (cached) return cached;
    const comments = await this.fetchComments(number);
    this.commentCache.set(number, comments);
    return comments;
  }

  async comments(number: number): Promise<Comment[]> {
    const comments = await this.cachedComments(number);
    return comments.flatMap(comment => comment.user?.login ? [{ id: comment.id, body: comment.body ?? '',
      actor: comment.user.login, human: comment.user.type === 'User' && comment.created_at === comment.updated_at,
      createdAt: comment.created_at }] : []);
  }

  async canWrite(actor: string): Promise<boolean> {
    try {
      const { data } = await this.api.repos.getCollaboratorPermissionLevel({ ...this.scope, username: actor });
      return ['write', 'maintain', 'admin'].includes(data.permission) || data.user?.permissions?.push === true;
    } catch (error) { if (missing(error)) return false; throw error; }
  }

  // Every target contact first proves the registered identity and that mirroring its content cannot widen its audience.
  async verifyTarget() {
    if (!this.target) throw new Error('No foreign target is bound');
    const { data: repo } = await this.api.repos.get(this.scope);
    if (repo.id !== this.target.id || !sameRepository(repo.full_name, this.target.repository)) {
      throw new Error('Target repository identity changed; revalidate its registry entry before continuing');
    }
    const { data: control } = await this.controlApi.repos.get(this.control);
    assertExposure(control, repo);
    return { repo, control };
  }

  async baseline(): Promise<Baseline> {
    if (this.target) {
      const { repo, control } = await this.verifyTarget();
      return { branch: repo.default_branch, sha: await this.head(repo.default_branch),
        controlSha: await this.controlHead(control.default_branch) };
    }
    const { data: repo } = await this.api.repos.get(this.scope);
    return { branch: repo.default_branch, sha: await this.head(repo.default_branch) };
  }

  async controlRevision(): Promise<{ branch: string; sha: string }> {
    const { data: repo } = await this.controlApi.repos.get(this.control);
    return { branch: repo.default_branch, sha: await this.controlHead(repo.default_branch) };
  }

  private async controlHead(branch: string): Promise<string> {
    return (await this.controlApi.git.getRef({ ...this.control, ref: `heads/${branch}` })).data.object.sha;
  }

  private async controlFile(path: string, ref: string): Promise<unknown> {
    try {
      const { data } = await this.controlApi.repos.getContent({ ...this.control, path, ref });
      if (Array.isArray(data) || data.type !== 'file' || data.size > 1_000_000) return undefined;
      return JSON.parse(Buffer.from(data.content, 'base64').toString('utf8'));
    } catch (error) {
      if (missing(error) || error instanceof SyntaxError) return undefined;
      throw error;
    }
  }

  private ownsState(state: Lifecycle): boolean {
    return this.target ? state.target?.id === this.target.id : state.target === undefined;
  }

  private statePath(number: number): string {
    return this.target ? `targets/${this.target.id}/issues/${number}.json` : `issues/${number}.json`;
  }

  async readLock(path: string) {
    const kind = checkLockPath(path, this.target);
    try {
      const { data } = await this.controlApi.repos.getContent({ ...this.control, path, ref: this.policy.stateBranch });
      if (Array.isArray(data) || data.type !== 'file' || data.size > 1024 || !data.sha) throw new Error('Invalid lock file');
      const { owner } = lockFileSchema.parse(JSON.parse(Buffer.from(data.content, 'base64').toString('utf8')));
      if (owner.kind !== kind) throw new Error('Lock owner kind mismatch');
      return { owner, sha: data.sha };
    } catch (error) { if (missing(error)) return undefined; throw error; }
  }

  async createLock(path: string, owner: LockOwner): Promise<void> {
    if (checkLockPath(path, this.target) !== owner.kind) throw new Error('Lock owner kind mismatch');
    const content = Buffer.from(JSON.stringify(lockFileSchema.parse({ owner })) + '\n').toString('base64');
    const { data } = await this.controlApi.repos.createOrUpdateFileContents({ ...this.control, path,
      branch: this.policy.stateBranch, content, message: `Acquire ${path} for #${owner.issueNumber}` });
    if (!data.content?.sha) throw new Error('Lock creation did not return a version');
  }

  async deleteLock(path: string, sha: string): Promise<void> {
    checkLockPath(path, this.target);
    await this.controlApi.repos.deleteFile({ ...this.control, path, branch: this.policy.stateBranch, sha,
      message: `Release ${path}` });
  }

  async discardBuildIntent(record: RecordState): Promise<void> {
    const { state, version } = record;
    if (!version || !this.ownsState(state) || !provisionalBuild(state)) throw new Error('Not a provisional build');
    await this.controlApi.repos.deleteFile({ ...this.control, path: this.statePath(state.issueNumber),
      branch: this.policy.stateBranch, sha: version, message: `Discard refused build intake #${state.issueNumber}` });
  }

  async featureLockPaths(): Promise<string[]> {
    const path = `${lockRoot(this.target)}/feature`;
    return (await this.stateDirectory(path)).map(name => `${path}/${name}`);
  }

  async baselineTests(state: Lifecycle): Promise<string[]> {
    return baselineTestPaths(await this.sourceFiles(state.baseSha), this.policy);
  }

  async sourceFiles(sha: string) {
    return (await this.tree(sha)).files;
  }

  async proposalBase(sha: string, features: string[], frozenSha?: string): Promise<ProposalSnapshot> {
    const files = await this.sourceFiles(sha);
    if (frozenSha && frozenSha !== sha) assertSourceConstitution(await this.sourceFiles(frozenSha), files, this.policy);
    return this.readProposal(files, features);
  }

  private async readProposal(files: Awaited<ReturnType<GitHub['sourceFiles']>>, features: string[], allRecords = false) {
    const limits = this.policy.spec;
    if (!limits || features.length > limits.maxFeatures) throw new ProposalError('feature-count');
    const directories = new Map<string, string>();
    for (const path of files.keys()) {
      const match = /^specs\/(\d{3,})-[^/]+/.exec(path);
      if (!match?.[1]) continue;
      const [directory, feature] = match;
      if (directories.has(feature) && directories.get(feature) !== directory) throw new ProposalError('duplicate-feature');
      directories.set(feature, directory);
    }
    let remaining = limits.maxSpecBytes;
    const read = async (path: string) => {
      const file = files.get(path);
      if (!file?.sha || file.type !== 'blob' || file.mode !== '100644' || file.size === undefined ||
          file.size > remaining) throw new ProposalError('invalid-spec-source');
      const { data } = await this.api.git.getBlob({ ...this.scope, file_sha: file.sha });
      const bytes = Buffer.from(data.content, 'base64');
      if (data.encoding !== 'base64' || bytes.length !== file.size) throw new Error('Incomplete spec blob');
      remaining -= bytes.length;
      try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
      catch (error) {
        if (error instanceof TypeError) throw new ProposalError('invalid-utf8');
        throw error;
      }
    };
    const base: ProposalSnapshot = { requirements: {}, specs: {}, featureCount: directories.size, documents: new Map() };
    if (allRecords && directories.size > limits.maxFeatures) throw new ProposalError('feature-count');
    for (const feature of allRecords ? directories.keys() : features) {
      const directory = directories.get(feature);
      if (!directory) continue;
      const path = `${directory}/requirements.json`;
      if (specFeature(path) !== feature) throw new ProposalError('invalid-feature');
      const raw = await read(path);
      let json: unknown;
      try { json = JSON.parse(raw); }
      catch (error) {
        if (error instanceof SyntaxError) throw new ProposalError('base-requirements');
        throw error;
      }
      const result = requirementsSchema.safeParse(json);
      if (!result.success || [...Object.keys(result.data.active), ...Object.keys(result.data.retired)]
        .some(id => !id.startsWith(`REQ-${feature}-`))) throw new ProposalError('base-requirements');
      base.requirements[feature] = result.data;
      if (!features.includes(feature)) continue;
      base.specs[feature] = await read(`${directory}/spec.md`);
      base.documents.set(`${directory}/spec.md`, base.specs[feature]);
      base.documents.set(`${directory}/plan.md`, await read(`${directory}/plan.md`));
    }
    return base;
  }

  async buildBaseline(base: Baseline, mode: 'snapshot' | 'with-tests' = 'with-tests'): Promise<BuildBaseline> {
    const policy = this.policy;
    if (!policy.spec) throw new BuildRefusal('Build refused: spec mode is not enabled.');
    if (this.target && !base.controlSha) throw new Error('Missing control revision for target build');
    const source = await this.sourceFiles(base.sha);
    const control = this.target ? (await this.tree(base.controlSha!, this.controlApi, this.control)).files : source;
    const files = new Map<string, string>();
    const tests = new Map<string, string>();
    let remaining = policy.spec.maxSpecBytes;
    let count = 0;
    for (const [path, entry] of source) {
      const spec = path === 'specs' || path.startsWith('specs/');
      const snapshot = spec || path === constitutionPath || path === buildManifestPath;
      if (entry.type === 'tree' && path !== constitutionPath && path !== buildManifestPath) continue;
      const test = mode === 'with-tests' && isTestPath(path, policy);
      if (!snapshot && !test) continue;
      if (entry.type !== 'blob' || !entry.sha || entry.mode !== '100644' && (snapshot || entry.mode !== '100755') ||
          entry.size === undefined || entry.size > maxStateBytes) {
        if (snapshot) throw new SpecBaselineDefect('file-mode-or-size');
        throw new BuildRefusal('Build refused: cannot inspect a baseline test file.');
      }
      if (spec && (++count > maxSpecFiles || (remaining -= entry.size) < 0)) throw new SpecBaselineDefect('spec-size');
      const { data } = await this.api.git.getBlob({ ...this.scope, file_sha: entry.sha });
      const bytes = Buffer.from(data.content, 'base64');
      if (data.encoding !== 'base64' || bytes.length !== entry.size || data.sha !== entry.sha) {
        throw new Error('Incomplete build input blob');
      }
      try {
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        if (snapshot) files.set(path, text);
        if (test) tests.set(path, text);
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        if (snapshot) throw new SpecBaselineDefect('invalid-utf8');
        throw new BuildRefusal('Build refused: cannot decode a baseline test file.');
      }
    }
    return { sha: base.sha, policy, source, control, files, tests, isAncestor: async sha => {
      if (sha === base.sha) return true;
      try {
        const { data } = await this.api.repos.compareCommitsWithBasehead({ ...this.scope, basehead: `${sha}...${base.sha}` });
        return data.status === 'ahead' && data.merge_base_commit.sha === sha;
      } catch (error) {
        if (missing(error)) return false;
        throw error;
      }
    } };
  }

  private async integrationTree(state: Lifecycle) {
    assertIntegration(state);
    const amendment = state.amendment!;
    const baseline = await this.baseline();
    if (baseline.sha !== amendment.targetSha || baseline.branch !== state.baseBranch) throw new Error('Approved integration baseline moved');
    const base = await this.tree(amendment.baseSha);
    const source = await this.tree(amendment.sourceSha);
    const target = await this.tree(amendment.targetSha);
    const resolutions = amendment.plan?.policy?.integrationResolutions ?? [];
    validateChanges(resolutions.map(item => ({ path: item.path, content: item.content })), 'code', this.policy,
      ...changeAuthority(state, [...new Set([...base.files.keys(), ...target.files.keys()])].filter(path => isTestPath(path, this.policy))));
    return mergeSnapshots(base.files, source.files, target.files, resolutions);
  }

  async integration(state: Lifecycle): Promise<string> {
    return digest(await this.integrationTree(state));
  }

  async publishMaintenance(state: Lifecycle, recoveryId: string, hash: string): Promise<number> {
    const recovery = state.recoveries?.find(item => item.id === recoveryId);
    if (!recovery?.maintenance || recovery.maintenance.hash !== hash || recovery.status !== 'waiting_maintainer' ||
      recovery.maintenanceAuthorization?.hash !== hash ||
        digest({ baseSha: recovery.maintenanceBase, recoveryId, changes: recovery.maintenance.changes }) !== hash) {
      throw new Error('Maintenance proposal integrity check failed');
    }
    const baseline = await this.baseline();
    if (baseline.sha !== recovery.maintenanceBase || baseline.branch !== state.baseBranch) throw new Error('Maintenance baseline moved; request a fresh proposal');
    const branch = `agentic/maintenance-${recoveryId}-${hash.slice(0, 12)}`;
    const message = `SDLC maintenance ${recoveryId} ${hash}`;
    const parent = await this.tree(baseline.sha);
    for (const change of recovery.maintenance.changes) {
      const existing = parent.files.get(change.path);
      if (maintenanceForbidden(change.path, this.policy, state.kind) ||
          !existing || existing.type !== 'blob' || !['100644', '100755'].includes(existing.mode ?? '') ||
          !recovery.blocker.paths.includes(change.path) || change.content === null) throw new Error('Maintenance path is not a diagnosed regular baseline file');
    }
    const { data: tree } = await this.api.git.createTree({ ...this.scope, base_tree: parent.sha,
      tree: recovery.maintenance.changes.map(change => ({ path: change.path, mode: parent.files.get(change.path)!.mode as '100644',
        type: 'blob', content: change.content! })) });
    let head: string;
    try {
      head = await this.head(branch);
      const { data: existing } = await this.api.git.getCommit({ ...this.scope, commit_sha: head });
      if (existing.message !== message || existing.tree.sha !== tree.sha || existing.parents.length !== 1 ||
          existing.parents[0]!.sha !== baseline.sha) throw new Error('Maintenance branch changed outside its approved proposal');
    } catch (error) {
      if (!missing(error)) throw error;
      const { data: commit } = await this.api.git.createCommit({ ...this.scope, message, tree: tree.sha, parents: [baseline.sha] });
      await this.api.git.createRef({ ...this.scope, ref: `refs/heads/${branch}`, sha: commit.sha });
      head = commit.sha;
    }
    const { data: pulls } = await this.api.pulls.list({ ...this.scope, state: 'all', head: `${this.scope.owner}:${branch}`, base: baseline.branch });
    const existing = pulls.find(pull => pull.user?.login === this.botLogin && pull.head.sha === head);
    if (existing) return existing.number;
    const { data: pull } = await this.api.pulls.create({ ...this.scope, head: branch, base: baseline.branch, draft: true,
      title: `Proposed baseline repair for SDLC #${state.issueNumber}`, body: neutralizeClosingKeywords(
        `Related lifecycle #${state.issueNumber}. Recovery ${recoveryId}.\n\n${recovery.maintenance.summary}\n\n` +
        `Explicitly requested draft proposal. Patch hash: ${hash}. No feature approval or gate waiver is granted. ` +
        'Maintainers must review the diff and required CI, then merge normally. Resume the feature through a scoped amendment.') });
    return pull.number;
  }

  async applyIntegration(state: Lifecycle, job: Job, expectedHash: string): Promise<string> {
    const entries = await this.integrationTree(state);
    if (digest(entries) !== expectedHash || state.job?.id !== job.id || job.inputSha !== state.headSha) {
      throw new Error('Integration authority changed');
    }
    return this.writeIntegration(state, entries, state.amendment!.targetSha, job.id);
  }

  async integrateSpec(state: Lifecycle, targetSha: string, beforePush: (sha: string) => Promise<void>) {
    assertPublishable(state);
    if (!state.spec || !this.ownsState(state) || !validBranch(state) || state.publishIntent ||
        state.spec.pendingIntegration && state.spec.pendingIntegration.targetSha !== targetSha) {
      throw new Error('Invalid spec integration');
    }
    const baseSha = state.spec.integratedSha ?? state.baseSha;
    const [base, target] = await Promise.all([this.sourceFiles(baseSha), this.sourceFiles(targetSha)]);
    try { assertSourceConstitution(base, target, this.policy); }
    catch (error) {
      if (!(error instanceof SourceConstitutionChanged)) throw error;
      throw new SpecGateError('trusted-revision-changed', '.specify/');
    }
    let moved = false;
    for (const path of new Set([...base.keys(), ...target.keys()])) {
      if (!path.startsWith('specs/')) continue;
      const from = base.get(path), to = target.get(path);
      if (from?.sha === to?.sha && from?.mode === to?.mode && from?.type === to?.type) continue;
      const feature = /^specs\/(\d+)-/.exec(path)?.[1];
      if (feature && state.spec.features.includes(feature) || path === `specs/changes/issue-${state.issueNumber}.md`) {
        throw new SpecGateError('spec_conflict', path);
      }
      moved = true;
    }
    if (!moved) return;
    await this.specCandidate(state);
    const entries = mergeSnapshots(base, await this.sourceFiles(state.headSha), target);
    return this.writeIntegration(state, entries, targetSha, `spec ${state.plan!.hash}`, beforePush);
  }

  private async writeIntegration(state: Lifecycle, entries: ReturnType<typeof mergeSnapshots>, targetSha: string,
    identity: string, beforePush?: (sha: string) => Promise<void>) {
    const parents = [...new Set([state.headSha, targetSha])];
    const expectedHash = digest(entries);
    const message = `SDLC integration ${identity} ${expectedHash}`;
    let head: string;
    try { head = await this.head(state.branch); }
    catch (error) {
      if (state.spec || !missing(error)) throw error;
      await this.api.git.createRef({ ...this.scope, ref: `refs/heads/${state.branch}`, sha: state.headSha });
      head = state.headSha;
    }
    if (head !== state.headSha) {
      if (state.spec && state.spec.pendingIntegration?.headSha !== head) throw new Error('Unregistered spec integration head');
      const { data: commit } = await this.api.git.getCommit({ ...this.scope, commit_sha: head });
      const existing = [...(await this.tree(head)).files].filter(([, entry]) => entry.type !== 'tree')
        .map(([path, entry]) => ({ path, sha: entry.sha, mode: entry.mode, type: entry.type }))
        .sort((first, second) => first.path < second.path ? -1 : first.path > second.path ? 1 : 0);
      if (commit.message === message && digest(commit.parents.map(parent => parent.sha)) === digest(parents) &&
          digest(existing) === expectedHash) return head;
      throw new Error('Integration branch changed outside the registered job');
    }
    for (const resolution of state.amendment?.plan?.policy?.integrationResolutions ?? []) if (resolution.content !== null) {
      const { data: blob } = await this.api.git.createBlob({ ...this.scope,
        content: Buffer.from(resolution.content).toString('base64'), encoding: 'base64' });
      if (entries.find(entry => entry.path === resolution.path)?.sha !== blob.sha) throw new Error('Integration resolution blob did not match its approved content');
    }
    const { data: tree } = await this.api.git.createTree({ ...this.scope, tree: entries.map(entry => ({
      path: entry.path, sha: entry.sha, mode: entry.mode as '100644', type: entry.type as 'blob',
    })) });
    const { data: commit } = await this.api.git.createCommit({ ...this.scope, message, tree: tree.sha, parents });
    if (beforePush) {
      await beforePush(commit.sha);
      if (state.prNumber) await this.requireDraft(state);
    }
    if (await this.head(state.branch) !== state.headSha) throw new Error('Integration branch moved before publication');
    await this.api.git.updateRef({ ...this.scope, ref: `heads/${state.branch}`, sha: commit.sha, force: false });
    return commit.sha;
  }

  async trustedPathsChanged(from: string, to: string): Promise<boolean> {
    if (from === to) return false;
    const { data } = await this.controlApi.repos.compareCommitsWithBasehead({ ...this.control, basehead: `${from}...${to}` });
    const files = data.files;
    // Only a clean fast-forward with a complete file list can be judged. Reverts, force pushes, and
    // diffs at or past the comparison file cap are indistinguishable from a swapped harness.
    if (data.status !== 'ahead' || files === undefined || files.length >= 300) return true;
    const changed = files.flatMap(file => file.previous_filename === undefined ? [file.filename] : [file.filename, file.previous_filename])
      .filter(path => isProtectedPath(path, this.policy) && !isBuildManifest(path, this.policy) &&
        !(this.policy.spec && path.startsWith('specs/')));
    // Intake-only files govern new receipts, not running lifecycles; the receipt callee is pinned by the registry.
    const intakeOnly = (path: string) => path === registryPath || path === receiptWorkflow || path.startsWith('.github/sdlc/templates/');
    if (changed.some(path => !intakeOnly(path))) return true;
    if (!this.target || !changed.includes(registryPath)) return false;
    return targetBindingChanged(await this.controlFile(registryPath, from), await this.controlFile(registryPath, to), this.target);
  }

  async head(branch: string): Promise<string> {
    return (await this.api.git.getRef({ ...this.scope, ref: `heads/${branch}` })).data.object.sha;
  }

  async load(number: number): Promise<RecordState | undefined> {
    try {
      const { data } = await this.controlApi.repos.getContent({ ...this.control, path: this.statePath(number), ref: this.policy.stateBranch });
      if (Array.isArray(data) || data.type !== 'file' || data.size > maxStateBytes) throw new Error('Invalid state file');
      const stored = JSON.parse(Buffer.from(data.content, 'base64').toString('utf8'));
      const state = migrateLifecycle(stored);
      if (state.issueNumber !== number || !this.ownsState(state) || !validBranch(state)) {
        throw new Error('State identity mismatch');
      }
      return { state, version: data.sha, needsMigration: stored.schemaVersion !== state.schemaVersion };
    } catch (error) { if (missing(error)) return undefined; throw error; }
  }

  async save(record: RecordState): Promise<void> {
    lifecycleSchema.parse(record.state);
    if (!this.ownsState(record.state) || !validBranch(record.state)) throw new Error('State identity mismatch');
    if (this.policy.spec && !withinSpecBudget(record.state, this.policy.spec)) throw new Error('Spec state budget exceeded');
    const content = JSON.stringify(record.state, null, 2) + '\n';
    if (Buffer.byteLength(content) > maxStateBytes) throw new Error('Lifecycle storage budget exceeded');
    await this.ensureStateBranch();
    const { data } = await this.controlApi.repos.createOrUpdateFileContents({
      ...this.control, branch: this.policy.stateBranch, path: this.statePath(record.state.issueNumber),
      message: `SDLC ${this.target ? `${this.target.id}/` : ''}#${record.state.issueNumber}: ${record.state.phase}`,
      content: Buffer.from(content).toString('base64'),
      sha: record.version,
    });
    if (!data.content?.sha) throw new Error('State write did not return a version');
    record.version = data.content.sha;
    delete record.needsMigration;
  }

  async ensureStateBranch(): Promise<void> {
    try { await this.controlHead(this.policy.stateBranch); return; }
    catch (error) { if (!missing(error)) throw error; }
    const { data: tree } = await this.controlApi.git.createTree({ ...this.control, tree: [
      { path: 'README.md', mode: '100644', type: 'blob', content: 'Controller-owned SDLC state. Do not edit manually.\n' },
    ] });
    const { data: commit } = await this.controlApi.git.createCommit({ ...this.control, tree: tree.sha,
      message: 'Initialize controller-owned SDLC state', parents: [] });
    await this.controlApi.git.createRef({ ...this.control, ref: `refs/heads/${this.policy.stateBranch}`, sha: commit.sha });
  }

  private async stateDirectory(path: string): Promise<string[]> {
    try {
      const { data } = await this.controlApi.repos.getContent({ ...this.control, path, ref: this.policy.stateBranch });
      if (!Array.isArray(data)) throw new Error(`Invalid state directory: ${path}`);
      if (data.length < 1000) return data.map(item => item.name);
    } catch (error) { if (missing(error)) return []; throw error; }
    // Contents stops at 1,000. Walk only this directory's ancestors, not the whole state branch.
    const commit = await this.controlApi.git.getCommit({ ...this.control, commit_sha: await this.controlHead(this.policy.stateBranch) });
    let sha = commit.data.tree.sha;
    for (const name of path.split('/')) {
      const { data } = await this.controlApi.git.getTree({ ...this.control, tree_sha: sha });
      const child = data.tree.find(item => item.type === 'tree' && item.path === name);
      if (data.truncated || !child?.sha) throw new Error('Incomplete state tree');
      sha = child.sha;
    }
    const { data } = await this.controlApi.git.getTree({ ...this.control, tree_sha: sha });
    if (data.truncated) throw new Error(`Incomplete state directory: ${path}`);
    return data.tree.map(item => item.path ?? '');
  }

  async activeIssues(): Promise<number[]> {
    const numbers = new Set<number>();
    const path = this.target ? `targets/${this.target.id}/issues` : 'issues';
    for (const name of await this.stateDirectory(path)) {
      if (/^[1-9]\d*\.json$/.test(name)) numbers.add(Number(name.replace('.json', '')));
    }
    // Foreign intake arrives only through authenticated receipts, so a label alone never starts work there.
    if (this.target) return [...numbers].sort((first, second) => first - second);
    // Discovery only keeps lifecycles moving: the shared label mapping decides which labeled issues are listed, and
    // a listed issue still starts nothing without an authorized intake event.
    const specMode = resolveSpecMode(this.policy, true);
    const queried = this.policy.spec ? [this.policy.label, this.policy.spec.build.label] : [this.policy.label];
    for (const label of queried) {
      const labeled = await this.api.paginate(this.api.issues.listForRepo, {
        ...this.scope, state: 'open', labels: label, per_page: 100,
      });
      for (const issue of labeled) {
        // The query proves its own label; the listed labels add the other one.
        const names = [label, ...(issue.labels ?? []).map(item => typeof item === 'string' ? item : item.name ?? '')];
        if (!issue.pull_request && intakeDecision(labelPresence(names, this.policy), specMode).action !== 'ignore') {
          numbers.add(issue.number);
        }
      }
    }
    return [...numbers].sort((first, second) => first - second);
  }

  async comment(number: number, key: string, body: string): Promise<void> {
    const marker = `<!-- sdlc:${key} -->`;
    const text = `${marker}\n${body}`;
    const comments = await this.cachedComments(number);
    const existing = comments.find(comment => comment.user?.login === this.botLogin && comment.body?.startsWith(marker));
    if (existing?.body === text) return;
    if (existing) await this.api.issues.updateComment({ ...this.scope, comment_id: existing.id, body: text });
    else await this.api.issues.createComment({ ...this.scope, issue_number: number, body: text });
    this.commentCache.delete(number);
  }

  private async fetchBotIssues() {
    return this.api.paginate(this.api.issues.listForRepo, { ...this.scope,
      creator: this.botLogin, state: 'all', per_page: 100 });
  }

  async task(parent: Lifecycle, task: Task): Promise<number> {
    const marker = `<!-- sdlc:task:${parent.issueNumber}:${parent.plan!.hash}:${task.id} -->`;
    this.botIssues ??= await this.fetchBotIssues();
    let child = this.botIssues.find(issue => issue.user?.login === this.botLogin && issue.body?.startsWith(marker));
    if (!child) {
      child = (await this.api.issues.create({ ...this.scope, title: task.title,
        body: `${marker}\nParent: #${parent.issueNumber}\n\n${task.description}\n\n## Acceptance criteria\n\n` +
          task.acceptance.map(item => `- ${item}`).join('\n') + `\n\nDependencies: ${task.dependsOn.join(', ') || 'None'}`,
      })).data;
      this.botIssues.push(child);
    }
    const linked = await this.api.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues', {
      ...this.scope, issue_number: parent.issueNumber, per_page: 100,
    });
    if (!linked.some(issue => issue.id === child!.id)) {
      await this.api.request('POST /repos/{owner}/{repo}/issues/{issue_number}/sub_issues', {
        ...this.scope, issue_number: parent.issueNumber, sub_issue_id: child.id,
      });
    }
    return child.number;
  }

  async linkTasks(state: Lifecycle): Promise<void> {
    for (const task of state.tasks) {
      if (!task.dependsOn.length) continue;
      const existing = await this.api.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by', {
        ...this.scope, issue_number: task.issueNumber!, per_page: 100,
      });
      for (const id of task.dependsOn) {
        const dependency = state.tasks.find(candidate => candidate.id === id)!;
        if (existing.some(issue => issue.number === dependency.issueNumber)) continue;
        const { data } = await this.api.issues.get({ ...this.scope, issue_number: dependency.issueNumber! });
        await this.api.request('POST /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by', {
          ...this.scope, issue_number: task.issueNumber!, issue_id: data.id,
        });
      }
    }
  }

  async dispatch(job: Job, state: Lifecycle): Promise<void> {
    if (!this.ownsState(state)) throw new Error('State identity mismatch');
    const profile = profileFor(state.kind);
    // The spec baseline preflight checks the default branch, not a candidate, so only a candidate gate checks the tree diff.
    if (profile.kind === 'spec_change' && job.purpose !== 'baseline_preflight' &&
        profile.publication.some(stage => stage === job.stage)) {
      if (job.inputSha !== state.headSha) throw new Error('Spec gate source changed');
      if (await this.specCandidate(state) !== job.specHash) throw new SpecGateError('candidate-hash');
    }
    // Workers always run in the control repository, so a foreign target dispatches against the control default branch.
    await this.controlApi.actions.createWorkflowDispatch({ ...this.control, workflow_id: workerFile(job),
      ref: this.target ? (await this.controlRevision()).branch : state.baseBranch,
      inputs: { issue: String(state.issueNumber), job: job.id,
        source_sha: job.inputSha, control_sha: job.controlSha, stage: job.stage,
        ...(isCheck(job.stage) ? { kind: profile.kind } : {}),
        ...(this.target ? { target_id: String(this.target.id), target_owner: this.scope.owner, target_name: this.scope.repo } : {}) },
    });
  }

  async findRun(job: JobIdentity): Promise<Run | undefined> {
    const runs = await this.controlApi.paginate(this.controlApi.actions.listWorkflowRuns, {
      ...this.control, workflow_id: workerFile(job), event: 'workflow_dispatch',
      head_sha: job.controlSha, created: `>=${job.createdAt}`, per_page: 100,
    });
    // Job IDs repeat across targets; the target-qualified title keeps one target's run from satisfying another's job.
    const title = runTitle(job.id, this.target);
    const matches = runs.filter(run => run.display_title === title && run.head_sha === job.controlSha &&
      run.actor?.login === this.botLogin && run.run_attempt === 1 &&
      (!job.runId || run.id === job.runId)).sort((first, second) => first.id - second.id);
    const run = matches[0];
    if (!run) return undefined;
    return { id: run.id, status: run.status ?? 'unknown', conclusion: run.conclusion, url: run.html_url };
  }

  async cancelRun(runId: number): Promise<void> {
    await this.controlApi.actions.cancelWorkflowRun({ ...this.control, run_id: runId });
  }

  async report(run: Run, job: Job, kind?: Lifecycle['kind']): Promise<Report> {
    let unsuccessful: string[] = [];
    const analyze = kind === 'spec_change' && job.stage === 'review';
    if (isCheck(job.stage) || analyze) {
      const jobs = await this.controlApi.paginate(this.controlApi.actions.listJobsForWorkflowRun, {
        ...this.control, run_id: run.id, filter: 'latest', per_page: 100,
      });
      const succeeded = (name: string) => {
        const matches = jobs.filter(item => item.name === name);
        return matches.length === 1 && matches[0]!.conclusion === 'success';
      };
      if (isCheck(job.stage)) {
        if (!jobs.some(item => item.name === 'SDLC Check Result')) {
          throw new RetryablePlatformError('The trusted check-result job is not available yet');
        }
        if (!succeeded('SDLC Check Result')) {
          throw new Error('The trusted check-result job did not complete successfully');
        }
        unsuccessful = checkJobs(profileFor(kind), job.stage, !!this.target).jobs.filter(name => !succeeded(name));
      } else {
        unsuccessful = ['agent', ...this.target ? ['source / source'] : []].filter(name => !succeeded(name));
      }
    }
    const artifacts = await this.controlApi.paginate(this.controlApi.actions.listWorkflowRunArtifacts, { ...this.control, run_id: run.id, per_page: 100 });
    const matches = artifacts.filter(artifact => artifact.name === 'sdlc-result' && !artifact.expired);
    if (!matches.length) throw new RetryablePlatformError('The worker artifact is not available yet');
    if (matches.length !== 1 || matches[0]!.size_in_bytes > 2_000_000) throw new Error('Duplicate or oversized worker artifact');
    const response = await this.controlApi.actions.downloadArtifact({ ...this.control, artifact_id: matches[0]!.id, archive_format: 'zip' });
    const report = decodeReportArchive(new Uint8Array(response.data as ArrayBuffer));
    if (isCheck(job.stage) || analyze) {
      if (report.kind !== profileFor(kind).kind) throw new Error('Check kind does not match registered lifecycle');
      if (kind === 'spec_change' && (job.specHash !== report.specHash || job.inputSha !== report.inputSha ||
          job.id !== report.jobId || job.purpose !== 'baseline_preflight' && !job.specHash)) {
        throw new Error('Result does not match registered spec gate');
      }
      if ((report.outcome === 'pass' || analyze && run.conclusion === 'success') && unsuccessful.length) {
        throw new Error(`Missing successful check jobs: ${unsuccessful.join(', ')}`);
      }
    }
    return report;
  }

  async cost(run: Run, job: JobIdentity): Promise<Cost & { runnerMs: number }> {
    const jobs = await this.controlApi.paginate(this.controlApi.actions.listJobsForWorkflowRun, {
      ...this.control, run_id: run.id, filter: 'latest', per_page: 100,
    });
    // Public repositories report zero billable time, so charge the summed job durations instead.
    const runnerMs = jobs.reduce((total, item) => {
      const started = Date.parse(item.started_at ?? '');
      const completed = Date.parse(item.completed_at ?? '');
      return total + (completed > started ? completed - started : 0);
    }, 0);
    if (isCheck(job.stage)) return { runnerMs, credits: 0, preempted: false };
    const artifacts = await this.controlApi.paginate(this.controlApi.actions.listWorkflowRunArtifacts, {
      ...this.control, run_id: run.id, per_page: 100,
    });
    const matches = artifacts.filter(artifact => artifact.name === 'sdlc-cost' && !artifact.expired);
    if (matches.length !== 1 || matches[0]!.size_in_bytes > 10_000) return { runnerMs, credits: null, preempted: null };
    const response = await this.controlApi.actions.downloadArtifact({
      ...this.control, artifact_id: matches[0]!.id, archive_format: 'zip',
    });
    return { runnerMs, ...decodeCostArchive(new Uint8Array(response.data as ArrayBuffer)) };
  }

  private async tree(sha: string, api = this.api, scope = this.scope) {
    const { data: commit } = await api.git.getCommit({ ...scope, commit_sha: sha });
    const { data } = await api.git.getTree({ ...scope, tree_sha: commit.tree.sha, recursive: '1' });
    if (data.truncated) throw new Error('Repository tree is too large for this prototype');
    return { sha: commit.tree.sha, files: new Map(data.tree.map(item => [item.path!, item])) };
  }

  async specCandidate(state: Lifecycle): Promise<string> {
    const [base, head] = await Promise.all([this.sourceFiles(state.spec?.integratedSha ?? state.baseSha), this.sourceFiles(state.headSha)]);
    const [, context] = changeAuthority(state);
    validateSpecCandidate(base, head, this.policy, context);
    const proposal = state.plan?.specProposal;
    if (!state.spec || !proposal?.length || !context.features?.length || !this.policy.spec) throw new SpecGateError('candidate-plan');
    try {
      const { features, allocation } = state.spec;
      const approved = await this.readProposal(state.spec.integratedSha ? await this.sourceFiles(state.baseSha) : base, features);
      const candidate = await this.readProposal(head, features, true);
      const derived = verifySpecWrite(approved, candidate.documents, proposal, allocation, this.policy.spec);
      const record = changeRecord(state, this.repository);
      if (base.has(record.path)) throw new SpecGateError('existing-change-record', record.path);
      derived.push(record);
      for (const { path, content } of derived) {
        if (content === null || head.get(path)?.sha !== blobSha(content)) throw new SpecGateError('candidate-derived', path);
      }
      const hash = specHash(candidate.requirements);
      if (state.spec.specHash && state.spec.specHash !== hash) throw new SpecGateError('candidate-hash');
      return hash;
    } catch (error) {
      if (!(error instanceof ProposalError)) throw error;
      throw new SpecGateError('candidate-plan');
    }
  }

  async applyChanges(state: Lifecycle, job: Job, agentChanges: Change[], beforePush?: (sha: string) => Promise<void>,
    derived: Change[] = []): Promise<string> {
    validateChanges(agentChanges, job.stage, this.policy, ...changeAuthority(state));
    validateDependencyChanges(state, job, agentChanges);
    if (state.headSha !== job.inputSha) throw new Error('Source commit changed during publication');
    if (state.kind === 'build') {
      // An open build PR accepts only a registered feedback repair that changes files on its verified gated head.
      const repair = state.prNumber !== undefined;
      if (derived.length || !this.ownsState(state) || !validBranch(state) || state.job?.id !== job.id ||
          !['code', 'test', 'document'].includes(job.stage) ||
          repair && (state.prFeedback?.status !== 'repairing' || state.publishIntent || !agentChanges.length ||
            state.buildOutput?.headSha !== state.headSha) ||
          !agentChanges.length && !initialBuildWrite(state, job)) {
        throw new Error('Invalid build manifest write');
      }
      assertApproved(state);
      if (state.job.stage !== job.stage || state.job.inputSha !== job.inputSha || job.planHash !== state.plan!.hash) {
        throw new Error('Build edit does not match the registered job and plan');
      }
      await this.requireBuildLock(state);
      const base = { branch: state.baseBranch, controlSha: state.controlSha };
      const baseline = await this.buildBaseline({ ...base, sha: state.baseSha }, 'snapshot');
      await assertFrozen(state, baseline);
      const candidate = await this.buildBaseline({ ...base, sha: job.inputSha });
      if (state.headSha !== state.baseSha && state.buildOutput?.headSha !== state.headSha) {
        throw new BuildRefusal('The candidate head is missing a verified build manifest. Use /sdlc revise.');
      }
      checkedBuildSnapshot(frozenBuild(state), candidate.files, this.policy.spec!, state.buildOutput?.manifestHash);
      derived = [{ path: buildManifestPath, content: buildManifest(state, baseline, candidate, agentChanges) }];
    } else if (state.kind === 'spec_change' || derived.length) {
      if (state.kind !== 'spec_change' || job.stage !== 'code' || !derived.length) throw new Error('Invalid spec write');
    }
    const changes = [...agentChanges, ...derived];
    if (derived.length) {
      validateControllerChanges(derived, this.policy, ...changeAuthority(state));
      const limits = changeLimits(this.policy, state.kind);
      if (state.kind === 'build') {
        const bytes = changes.reduce((sum, change) => sum + Buffer.byteLength(change.content ?? ''), 0);
        if (changes.length > limits.maxFiles) throw new BudgetExceeded('Changed-file budget exceeded', { limit: 'files', observed: changes.length });
        if (bytes > limits.maxChangeBytes) throw new BudgetExceeded('Change-size budget exceeded', { limit: 'bytes', observed: bytes });
      } else if (changes.length > limits.maxFiles ||
          changes.reduce((sum, change) => sum + Buffer.byteLength(change.content ?? ''), 0) > limits.maxChangeBytes) {
        throw new Error('Combined controller and agent changes exceed the file or byte budget');
      }
    }
    const message = `SDLC ${job.id} ${digest(changes)}`;
    let head: string;
    try { head = await this.head(state.branch); }
    catch (error) {
      if (!missing(error) || state.prNumber) throw error;
      await this.api.git.createRef({ ...this.scope, ref: `refs/heads/${state.branch}`, sha: job.inputSha });
      head = job.inputSha;
    }
    if (head !== job.inputSha) {
      const pending = state.prFeedback?.pendingPush;
      if (state.prNumber && (pending?.jobId !== job.id || pending.sha !== head)) throw new Error('Feature PR head changed');
      const { data: commit } = await this.api.git.getCommit({ ...this.scope, commit_sha: head });
      if (commit.message !== message || commit.parents.length !== 1 || commit.parents[0]!.sha !== job.inputSha) {
        throw new Error('Working branch changed outside the active job');
      }
    }
    const source = await this.tree(job.inputSha);
    const sourceTree = source.files;
    const baselineTree = state.baseSha === job.inputSha ? sourceTree : (await this.tree(state.baseSha)).files;
    if (state.spec && baselineTree.has(`specs/changes/issue-${state.issueNumber}.md`)) throw new Error('Change record already exists');
    validateChanges(agentChanges, job.stage, this.policy,
      ...changeAuthority(state, baselineTestPaths(baselineTree, this.policy)));
    const caseFolded = new Map<string, string[]>();
    for (const path of sourceTree.keys()) {
      const folded = path.toLowerCase();
      caseFolded.set(folded, [...(caseFolded.get(folded) ?? []), path]);
    }
    for (const change of changes) {
      const existing = sourceTree.get(change.path);
      if ((state.kind === 'spec_change' || change.path === buildManifestPath && state.kind === 'build') && existing && existing.mode !== '100644') {
        throw new Error(`Invalid spec file mode: ${change.path}`);
      }
      if (existing && (existing.type !== 'blob' || !['100644', '100755'].includes(existing.mode ?? ''))) {
        throw new Error('Only regular text files may be modified');
      }
      if (change.content === null && !existing) throw new Error('Cannot delete a missing file');
      const segments = change.path.split('/');
      for (let depth = 1; depth <= segments.length; depth += 1) {
        const prefix = segments.slice(0, depth).join('/');
        if ((caseFolded.get(prefix.toLowerCase()) ?? []).some(path => path !== prefix)) {
          throw new Error('Existing path has different casing');
        }
        if (depth === segments.length) continue;
        const ancestor = sourceTree.get(prefix);
        if (ancestor && ancestor.type !== 'tree') throw new Error('Non-directory path ancestor');
      }
      if (changes.some(other => other !== change && change.path.startsWith(`${other.path}/`))) {
        throw new Error('Conflicting file and directory changes');
      }
    }
    if (head !== job.inputSha) {
      const expected = new Map([...sourceTree].filter(([, entry]) => entry.type !== 'tree')
        .map(([path, entry]) => [path, { type: entry.type, mode: entry.mode, sha: entry.sha }]));
      for (const change of changes) {
        if (change.content === null) expected.delete(change.path);
        else expected.set(change.path, {
          type: 'blob', mode: sourceTree.get(change.path)?.mode === '100755' ? '100755' : '100644',
          sha: blobSha(change.content),
        });
      }
      const actual = new Map([...(await this.tree(head)).files].filter(([, entry]) => entry.type !== 'tree'));
      if (actual.size !== expected.size || [...expected].some(([path, entry]) => {
        const published = actual.get(path);
        return !published || published.sha !== entry.sha || published.mode !== entry.mode || published.type !== entry.type;
      })) throw new Error('Published tree does not match the registered job proposal');
      return head;
    }
    const { data: tree } = await this.api.git.createTree({ ...this.scope, base_tree: source.sha,
      tree: changes.map(change => ({ path: change.path,
        mode: sourceTree.get(change.path)?.mode === '100755' ? '100755' as const : '100644' as const,
        type: 'blob' as const, ...(change.content === null ? { sha: null } : { content: change.content }),
      })),
    });
    if (state.prNumber && tree.sha === source.sha) throw new Error('A feedback repair must change the source tree');
    if (state.kind === 'build' && tree.sha === source.sha) return job.inputSha;
    const { data: commit } = await this.api.git.createCommit({ ...this.scope, message, tree: tree.sha, parents: [job.inputSha] });
    if (state.prNumber) {
      if (!beforePush) throw new Error('Missing feedback publication intent');
      await beforePush(commit.sha);
      await this.requireDraft(state);
    }
    if (await this.head(state.branch) !== job.inputSha) throw new Error('Working branch moved before publication');
    await this.api.git.updateRef({ ...this.scope, ref: `heads/${state.branch}`, sha: commit.sha, force: false });
    return commit.sha;
  }

  private async requireDraft(state: Lifecycle) {
    const pull = await this.feedbackPull(state);
    if (pull.disposition !== 'open' || !pull.owned || !pull.draft || pull.headSha !== state.headSha) {
      throw new Error('The draft PR changed before the feedback push');
    }
  }

  private async requireBuildLock(state: Lifecycle) {
    const path = `${lockRoot(state.target)}/build.json`;
    const lock = await this.readLock(path);
    if (!state.locks?.acquired.includes(path) || lock?.owner.kind !== 'build' ||
        lock.owner.issueNumber !== state.issueNumber || lock.owner.intake !== (state.intake ?? 'label')) {
      throw new Error('Build publication requires the current exclusive build lock');
    }
  }

  async findPublication(state: Lifecycle): Promise<number | undefined> {
    const intent = state.publishIntent;
    if (!intent || !state.kind || !state.plan || !this.ownsState(state) ||
        intent.branch !== state.branch || intent.headSha !== state.headSha) throw new Error('Stale publication intent');
    const pulls = await this.api.paginate(this.api.pulls.list, { ...this.scope, state: 'all',
      head: `${this.scope.owner}:${intent.branch}`, per_page: 100 });
    if (!pulls.length) return undefined;
    const [pull] = pulls;
    if (pulls.length !== 1 || !pull || pull.user?.login !== this.botLogin || !pull.body?.startsWith(featureMarker(state)) ||
        pull.base.ref !== state.baseBranch || pull.head.ref !== intent.branch || pull.head.sha !== intent.headSha ||
        state.kind === 'build' && !sameRepository(pull.base.repo?.full_name ?? '', this.repository) ||
        !sameRepository(pull.head.repo?.full_name ?? '', `${this.scope.owner}/${this.scope.repo}`)) {
      throw new Error('Uncertain publication: pull request does not match the saved intent');
    }
    return pull.number;
  }

  private async buildPublication(state: Lifecycle, expectedBase: string | undefined, issueUrl: string) {
    // A new PR needs the saved publication intent. A feedback repair republishes the original draft, which
    // assertPublishable has bound to the completed round on a new head.
    const authority = state.prNumber !== undefined ? state.prFeedback?.status === 'repairing' && !state.publishIntent :
      state.publishIntent?.branch === state.branch && state.publishIntent.headSha === state.headSha;
    if (!this.ownsState(state) || !validBranch(state) || !this.policy.spec || !expectedBase ||
        state.buildOutput?.headSha !== state.headSha || !authority) throw new Error('Missing build publication authority');
    await this.requireBuildLock(state);
    const build = frozenBuild(state);
    if (this.policy.spec.build.tag && build.name && !validBuildTagName(build.name)) {
      throw new BuildRefusal('The build release name is not a valid Git tag. Use /sdlc revise.');
    }
    const base = { branch: state.baseBranch, controlSha: state.controlSha };
    const current = await this.buildBaseline({ ...base, sha: expectedBase });
    await assertFrozen(state, current);
    if (!await current.isAncestor(state.baseSha)) {
      throw new BuildRefusal('The default-branch test authority changed. Use /sdlc revise.');
    }
    try { approvedGrants(state, current); }
    catch (error) {
      if (!(error instanceof Error)) throw error;
      throw new BuildRefusal(error.message);
    }
    const candidate = await this.buildBaseline({ ...base, sha: state.headSha }, 'snapshot');
    const { manifest } = checkedBuildSnapshot(build, candidate.files, this.policy.spec, state.buildOutput.manifestHash);
    if (!manifest || manifest.planHash !== state.plan!.hash || manifest.specSha !== build.specSha ||
        digest(manifest.scope) !== digest(build.scope)) throw new Error('The build manifest does not match the approved plan');
    const approvedBase = expectedBase === state.baseSha ? current.source : await this.sourceFiles(state.baseSha);
    const changed = [...new Set([...approvedBase.keys(), ...candidate.source.keys()])].filter(path => {
      const before = approvedBase.get(path);
      const after = candidate.source.get(path);
      return (before?.type === 'blob' || after?.type === 'blob') &&
        (before?.sha !== after?.sha || before?.mode !== after?.mode);
    });
    const bytes = changed.reduce((sum, path) => {
      const entry = candidate.source.get(path);
      if (entry?.type !== 'blob') return sum;
      if (entry.size === undefined) throw new Error('Missing candidate file size');
      return sum + entry.size;
    }, 0);
    const limits = changeLimits(this.policy, 'build');
    if (changed.length > limits.maxFiles || bytes > limits.maxChangeBytes) {
      throw new BuildRefusal(budgetStop('the complete build diff exceeds the file or byte limit'));
    }
    const traceability = state.evidence.find(item => item.stage === 'validate' && item.sha === state.headSha)?.traceability;
    const trace = state.evidence.find(item => item.stage === 'review' && item.sha === state.headSha)?.trace;
    validateTraceReceipt(traceability, build, buildHash(build), state.plan!.hash, this.policy);
    validateConvergence({ outcome: 'pass', convergence: 'converged', trace }, build, candidate.source, this.policy);
    const operation = new Map([
      ...build.scope.added.map(id => [id, 'Add'] as const), ...build.scope.modified.map(id => [id, 'Modify'] as const),
      ...build.scope.retired.map(id => [id, 'Retire'] as const),
    ]);
    const rows = Object.entries(trace!).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([id, paths]) =>
      `| ${id} | ${operation.get(id) ?? 'Rework'} | ${paths.code.length} | ${paths.tests.length} | ${traceability!.tests[id]?.length ?? 0} |`);
    const summary = `| Requirement | Scope | Reviewed code paths | Reviewed test paths | Passing tests |\n` +
      `|---|---|---:|---:|---:|\n${rows.join('\n')}\n\nRework features: ${build.scope.rework.join(', ') || 'none'}.`;
    const requested = await this.buildBaseline({ ...base, sha: build.specSha }, 'snapshot');
    const previousRaw = current.files.get(buildManifestPath);
    const previous = previousRaw === undefined ? undefined : buildManifestSchema.parse(JSON.parse(previousRaw));
    const priorFiles = previous ? (await this.buildBaseline({ ...base, sha: previous.specSha }, 'snapshot')).files : new Map();
    const records: string[] = [];
    for (const [path, content] of [...requested.files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
      const number = /^specs\/changes\/issue-([1-9]\d*)\.md$/.exec(path)?.[1];
      if (!number || priorFiles.get(path) === content) continue;
      const record = (await this.load(Number(number)))?.state;
      if (record?.phase === 'merged' && record.spec?.mergeSha && await requested.isAncestor(record.spec.mergeSha)) {
          records.push(`- [#${number}](https://github.com/${this.repository}/blob/${record.spec.mergeSha}/${path})`);
      }
    }
    const snapshotUrl = `https://github.com/${this.repository}/tree/${build.specSha}/specs`;
    return { summary, details: `## Build snapshot\n\n[Spec \`${build.specSha}\`](${snapshotUrl})\n\n${summary}\n\n` +
      `## Verified spec change records since the previous build snapshot\n\n` +
      `${boundedMarkdown(records.join('\n') || 'None.', 6000, `See the [build issue](${issueUrl}).`)}\n\n` };
  }

  async publish(state: Lifecycle, expectedBase?: string): Promise<number> {
    assertPublishable(state);
    if (await this.head(state.branch) !== state.headSha) throw new Error('Final branch differs from reviewed commit');
    if (state.kind === 'spec_change') await this.specCandidate(state);
    const issueUrl = `https://github.com/${this.scope.owner}/${this.scope.repo}/issues/${state.issueNumber}`;
    const build = state.kind === 'build' ? await this.buildPublication(state, expectedBase, issueUrl) : undefined;
    const marker = featureMarker(state);
    const existing = await this.api.paginate(this.api.pulls.list, { ...this.scope, state: 'all',
      head: `${this.scope.owner}:${state.branch}`, base: state.baseBranch, per_page: 100 });
    const mine = existing.filter(candidate => candidate.user?.login === this.botLogin && candidate.body?.startsWith(marker));
    if (existing.length > mine.length) throw new Error('Working branch already has an unrelated pull request');
    if (build && mine.length > 1) throw new Error('The build branch has more than one owned pull request');
    const open = mine.find(candidate => candidate.state === 'open');
    if (state.kind && open && (open.head.ref !== state.branch || open.base.ref !== state.baseBranch ||
        open.head.sha !== state.headSha || !sameRepository(open.head.repo?.full_name ?? '', this.repository) ||
        state.kind === 'build' && !sameRepository(open.base.repo?.full_name ?? '', this.repository))) {
      throw new Error('Existing pull request does not match the gated head');
    }
    if (state.prNumber && (open?.number !== state.prNumber || !open.draft || open.head.sha !== state.headSha)) {
      throw new Error('Feedback publication requires the original draft PR at the gated head');
    }
    if (state.spec && state.prNumber && await this.head(state.baseBranch) !== expectedBase) {
      throw new Error('Spec base changed before feedback publication');
    }
    let pullNumber = open?.number;
    if (!pullNumber && mine.length) throw new Error('The feature pull request for this plan was already closed');
    const runUrl = (id: number) => `https://github.com/${this.control.owner}/${this.control.repo}/actions/runs/${id}`;
    const evidence = state.evidence.map(item => boundedMarkdown(
      `- **${item.stage}**: ${neutralizeClosingKeywords(item.summary)}\n  ` +
      `[Run ${item.runId}](${runUrl(item.runId)})`,
      1400, `[Full report and evidence](${runUrl(item.runId)})`,
    )).join('\n');
    const active = activeDecisions(state);
    const decisionSummaryBudget = active.length ? Math.floor((state.kind ? 10_000 : 22_000) / active.length) : 1400;
    const decisions = active.map(item => {
      const grant = state.plan!.policy?.decisionGrants?.find(candidate => candidate.id === item.grantId);
      const option = grant?.options.find(candidate => candidate.id === item.optionId);
      const choice = grant && option ? `${grant.question}: ${option.description}` : `${item.grantId}/${item.optionId}`;
      const summary = `- **${neutralizeClosingKeywords(item.grantId)} / ${neutralizeClosingKeywords(item.optionId)}: ` +
        `${neutralizeClosingKeywords(choice)}**: ` +
        `${neutralizeClosingKeywords(item.rationale)}\n  ` +
        `Evidence: ${item.evidence.map(neutralizeClosingKeywords).join('; ')}. ` +
        `[Decision run ${item.job.runId}](${runUrl(item.job.runId!)})`;
      return boundedMarkdown(summary, Math.min(1400, decisionSummaryBudget),
        `[Full decision rationale and evidence in the issue timeline](${issueUrl})`);
    }).join('\n');
    if (!pullNumber) {
      const configuration = neutralizeClosingKeywords(JSON.stringify({
        SDLC_MODEL: this.model,
        SDLC_AIC_CREDIT_LIMIT: this.policy.maxJobCredits,
      }, null, 2));
      const plan = boundedMarkdown(neutralizeClosingKeywords(state.plan!.body), state.kind ? 14_000 : 18_000,
        `[Full approved plan and approval record](${issueUrl})`);
      const delta = state.spec ? `## Delta\n\n${deltaTable(state)}\n\n` : '';
      const body = `${marker}\nCloses #${state.issueNumber}\n\n## Approved plan\n\n${plan}\n\n` +
        `Approved by @${state.approval!.actor}. Plan hash: \`${state.plan!.hash}\`.\n\n${delta}${build?.details ?? ''}` +
        `## Delegated decisions\n\n${decisions || 'None'}\n\n` +
        `Full decision rationale and evidence are recorded in the [issue timeline](${issueUrl}).\n\n` +
        `Reviewed commit${this.policy.prFeedback ? ' at PR creation' : ''}: \`${state.headSha}\`.\n\n## Cost\n\n` +
        `Configuration at PR creation:\n\n\`\`\`json\n${configuration}\n\`\`\`\n\n` +
        'The model setting is a configured selector, not a resolved per-run model. ' +
        'The credit limit applies separately to each inference job, not each turn; earlier runs may have used different settings.\n\n' +
        `**Observed agent models:** ${formatObservedModels(state.spend.models)}.\n\n` +
        'From available primary-agent token-usage telemetry only. Multiple models may be observed, including with auto selection. ' +
        'Missing/legacy runs and separate detection inference are not covered; this is not a billing breakdown.\n\n' +
        `Cost snapshot at PR creation. [Lifecycle status](${issueUrl}) ` +
        'tracks later cost settlement.\n\n' +
        (state.pendingCosts?.length ? `**Pending cost collection:** ${state.pendingCosts.length} job(s) are excluded from these totals.\n\n` : '') +
        (state.spend.historyComplete ? '' :
          '**Partial cost history:** earlier costs unavailable. Totals cover recorded runs only.\n\n') +
        `${(state.spend.runnerMs / 60_000).toFixed(1)} runner minutes and ` +
        `${state.spend.credits.toFixed(1)} AI credits across ${state.spend.runs} runs, ` +
        `including retries, repairs, and superseded plans. ` +
        `${state.spend.nearLimit} run(s) finished near the per-job credit limit; ` +
        `${state.spend.preempted} were pre-empted by it.\n\n## Evidence\n\n${evidence}\n\n` +
        'Agent reviews are advisory. A human must review and merge this PR. No automatic merge is enabled.';
      if (Buffer.byteLength(body, 'utf8') > (build ? 59_999 : 60_000)) {
        throw new Error('Rendered pull request body exceeds its safe publication budget');
      }
      const title = `[Agentic SDLC] ${(await this.issue(state.issueNumber)).title}`.slice(0, 200);
      if (state.kind && (!state.publishIntent || state.publishIntent.branch !== state.branch ||
          state.publishIntent.headSha !== state.headSha || await this.head(state.baseBranch) !== expectedBase ||
          await this.head(state.branch) !== state.headSha)) throw new Error('Spec publication intent or branch changed');
      pullNumber = (await this.api.pulls.create({ ...this.scope, head: state.branch, base: state.baseBranch, draft: false,
        title, body,
      })).data.number;
    }
    const reviewMarker = `<!-- sdlc:review:${state.headSha} -->`;
    const reviews = await this.api.paginate(this.api.pulls.listReviews, { ...this.scope, pull_number: pullNumber, per_page: 100 });
    if (!reviews.some(review => review.user?.login === this.botLogin && review.body.startsWith(reviewMarker) &&
        (!(state.prFeedback || build) || review.commit_id === state.headSha))) {
      const review = neutralizeClosingKeywords(state.evidence.find(item => item.stage === 'review')!.summary);
      const summary = state.prFeedback ? `${boundedMarkdown(review, 22_000, `See ${issueUrl}.`)}\n\n` +
        neutralizeClosingKeywords(feedbackSummary(state.prFeedback)) : review;
      await this.api.pulls.createReview({ ...this.scope, pull_number: pullNumber, commit_id: state.headSha,
        event: 'COMMENT', body: `${reviewMarker}\n## Independent agent review\n\n${summary}` });
    }
    const checks = await this.api.paginate(this.api.checks.listForRef, { ...this.scope, ref: state.headSha, check_name: 'SDLC / Complete', per_page: 100 });
    const complete = (check: typeof checks[number]) => `${check.app?.slug}[bot]` === this.botLogin && check.conclusion === 'success' &&
      (!(state.prFeedback || build) || check.name === 'SDLC / Complete' && check.head_sha === state.headSha && check.status === 'completed');
    if (!checks.some(complete)) {
      const { data } = await this.api.checks.create({ ...this.scope, name: 'SDLC / Complete', head_sha: state.headSha,
        status: 'completed', conclusion: 'success', output: { title: 'Approved plan and current-commit gates passed',
          summary: build ? `${build.summary}\n\n${evidence}` : evidence } });
      if ((state.prFeedback || build) && !complete(data)) throw new Error('The completion check was not confirmed on the gated head');
    }
    return pullNumber;
  }

  async pullRequest(number: number): Promise<'open' | 'closed' | 'merged'> {
    const { data } = await this.api.pulls.get({ ...this.scope, pull_number: number });
    return data.merged ? 'merged' : data.state === 'closed' ? 'closed' : 'open';
  }

  async feedbackPull(state: Lifecycle): Promise<FeaturePull> {
    const { data } = await this.api.pulls.get({ ...this.scope, pull_number: state.prNumber! });
    const disposition = data.merged ? 'merged' : data.state === 'closed' ? 'closed' : 'open';
    const owned = data.user?.login === this.botLogin && data.body?.startsWith(featureMarker(state)) === true &&
      data.head.ref === state.branch && data.base.ref === state.baseBranch && typeof data.draft === 'boolean' &&
      (!state.kind || this.ownsState(state) && data.number === state.prNumber &&
        sameRepository(data.head.repo?.full_name ?? '', this.repository)) &&
      (state.kind !== 'build' || sameRepository(data.base.repo?.full_name ?? '', this.repository));
    let mergeSha: string | undefined;
    if (state.kind && owned && data.merged && data.state === 'closed' && data.head.sha === state.headSha &&
        data.merge_commit_sha && shaSchema.safeParse(data.merge_commit_sha).success) {
      const { data: commit } = await this.api.git.getCommit({ ...this.scope, commit_sha: data.merge_commit_sha });
      if (commit.sha === data.merge_commit_sha) mergeSha = commit.sha;
    }
    let buildManifestMatches: boolean | undefined;
    if (state.kind === 'build' && mergeSha && state.buildOutput?.headSha === state.headSha) {
      const base = { branch: state.baseBranch, controlSha: state.controlSha };
      try {
        const [gate, merged] = await Promise.all([
          this.buildBaseline({ ...base, sha: state.headSha }, 'snapshot'),
          this.buildBaseline({ ...base, sha: mergeSha }, 'snapshot'),
        ]);
        const raw = gate.files.get(buildManifestPath);
        buildManifestMatches = raw !== undefined && raw === merged.files.get(buildManifestPath) &&
          manifestHash(raw) === state.buildOutput.manifestHash;
      } catch (error) {
        if (!(error instanceof SpecBaselineDefect)) throw error;
        buildManifestMatches = false;
      }
    }
    return { disposition, id: data.node_id, headSha: data.head.sha, draft: data.draft === true, owned,
      ...(buildManifestMatches !== undefined ? { buildManifestMatches } : {}),
      ...(mergeSha ? { mergeSha } : {}),
      reviewPending: data.requested_reviewers?.some(copilotBot) ?? false };
  }

  async supersedeSpec(state: Lifecycle): Promise<void> {
    if (!state.prNumber || state.spec?.superseding !== state.prNumber || !validBranch(state)) {
      throw new Error('Missing spec revision intent');
    }
    const check = async () => {
      const pull = await this.feedbackPull(state);
      if (!pull.owned || pull.headSha !== state.headSha || pull.disposition === 'merged') {
        throw new Error('The spec PR changed before supersession');
      }
      return pull.disposition;
    };
    if (await check() === 'open') {
      await this.api.pulls.update({ ...this.scope, pull_number: state.prNumber, state: 'closed' });
      if (await check() !== 'closed') throw new Error('Spec PR closure was not confirmed');
    }
    await this.comment(state.prNumber, `superseded:${state.plan!.hash}`,
      `Superseded by /sdlc revise on #${state.issueNumber}. Plan v${state.plan!.version + 1} requires new approval. Do not reopen this PR.`);
  }

  async copilotReview(state: Lifecycle, request: boolean): Promise<'complete' | 'waiting' | 'pending' | 'unavailable'> {
    const pull = { ...this.scope, pull_number: state.prNumber! };
    const reviews = (await this.api.paginate(this.api.pulls.listReviews, { ...pull, per_page: 100 }))
      .filter(review => copilotBot(review.user) && review.commit_id === state.headSha);
    const checks = (await this.api.paginate(this.api.checks.listForRef, {
      ...this.scope, ref: state.headSha, check_name: reviewer, per_page: 100,
    })).filter(check => check.head_sha === state.headSha && check.name === reviewer);
    const pending = checks.some(check => check.status !== 'completed') || reviews.some(review => review.state === 'PENDING');
    if (reviews.length && checks.length && !pending) return 'complete';
    if (!request || pending || reviews.length) return 'waiting';
    try {
      await this.api.request('POST /repos/{owner}/{repo}/pulls/{pull_number}/copilot-code-review', pull);
    } catch (error) {
      if (!(error instanceof Error) || !('status' in error)) throw error;
      if (error.status === 409) return 'pending';
      const headers = (error as { response?: { headers?: Record<string, string> } }).response?.headers;
      const limited = headers?.['retry-after'] !== undefined || headers?.['x-ratelimit-remaining'] === '0';
      // The endpoint documents user tokens. A permanent refusal for this App falls back to a human request.
      if (error.status === 422 || error.status === 404 || error.status === 403 && !limited) return 'unavailable';
      throw error;
    }
    return 'pending';
  }

  async *copilotThreads(state: Lifecycle, pull: FeaturePull): AsyncGenerator<CopilotThread> {
    let after: string | null = null;
    do {
      const { node } = await this.api.graphql<{ node: { state: string; headRefOid: string; reviewThreads: Page<ReviewThread> } }>(
        `query($id: ID!, $after: String) {
          node(id: $id) { ... on PullRequest {
            state headRefOid reviewThreads(first: 100, after: $after) {
              pageInfo { hasNextPage endCursor }
              nodes { id isResolved isOutdated path line comments(first: 1) { nodes { ${commentFields} } } }
            }
          } }
        }`, { id: pull.id, after });
      if (node.state !== 'OPEN' || node.headRefOid !== state.headSha) throw new Error('PR changed during feedback collection');
      for (const thread of node.reviewThreads.nodes) {
        const first = thread.comments.nodes[0];
        if (thread.isResolved !== false || thread.isOutdated !== false || !copilotRoot(first, state.headSha)) continue;
        yield { thread: { id: thread.id, commentId: Number(first.fullDatabaseId) }, path: thread.path,
          line: thread.line ?? undefined, text: first.body };
      }
      after = nextCursor(node.reviewThreads, after);
    } while (after);
  }

  private async draftMutation(id: string, draft: boolean) {
    const action = draft ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview';
    const result = await this.api.graphql<Record<string, { pullRequest: { isDraft: boolean; headRefOid: string } }>>(
      `mutation($id: ID!) {
        ${action}(input: {pullRequestId: $id}) { pullRequest { isDraft headRefOid } }
      }`, { id });
    return result[action]?.pullRequest;
  }

  async setDraft(pull: FeaturePull, draft: boolean): Promise<void> {
    if (pull.draft === draft) return;
    if (!draft) {
      // GitHub cannot bind the ready mutation to a commit, so check the gated head immediately before it.
      const { node } = await this.api.graphql<{ node: { state: string; headRefOid: string } }>(
        'query($id: ID!) { node(id: $id) { ... on PullRequest { state headRefOid } } }', { id: pull.id });
      if (node.state !== 'OPEN' || node.headRefOid !== pull.headSha) throw new Error('The PR head changed before the ready transition');
    }
    const updated = await this.draftMutation(pull.id, draft);
    if (updated?.isDraft === draft && updated.headRefOid === pull.headSha) return;
    // A push between the check and the mutation must not leave an ungated head ready for review.
    if (!draft && updated?.isDraft === false) {
      const restored = await this.draftMutation(pull.id, true);
      if (restored?.isDraft !== true || restored.headRefOid !== updated.headRefOid) {
        throw new Error('The PR draft rollback was not confirmed');
      }
    }
    throw new Error('The PR draft transition was not confirmed');
  }

  private async reopenThread(id: string): Promise<void> {
    const result = await this.api.graphql<{ unresolveReviewThread: { thread: { isResolved: boolean } } }>(
      'mutation($id: ID!) { unresolveReviewThread(input: {threadId: $id}) { thread { isResolved } } }', { id });
    if (result.unresolveReviewThread.thread.isResolved !== false) throw new Error('Thread reopening was not confirmed');
  }

  async retryReopen(pull: FeaturePull, thread: FeedbackThread): Promise<void> {
    type Thread = { isResolved: boolean; resolvedBy: { login: string } | null; pullRequest: { id: string };
      comments: { nodes: { fullDatabaseId: string }[] } };
    let node: Thread | null;
    try {
      ({ node } = await this.api.graphql<{ node: Thread | null }>(`query($id: ID!) {
        node(id: $id) { ... on PullRequestReviewThread {
          isResolved resolvedBy { login } pullRequest { id } comments(first: 1) { nodes { fullDatabaseId } }
        } }
      }`, { id: thread.id }));
    } catch (error) {
      if (notFound(error)) return;
      throw error;
    }
    // Do not undo a later human resolution or act on a replacement comment.
    if (!node || !node.isResolved || node.resolvedBy && node.resolvedBy.login !== this.botLogin) return;
    if (node.pullRequest.id !== pull.id) throw new Error('The PR binding changed before reopening the thread');
    if (Number(node.comments.nodes[0]?.fullDatabaseId) !== thread.commentId) return;
    await this.reopenThread(thread.id);
  }

  async respondToThread(state: Lifecycle, thread: FeedbackThread, body: string, resolve: boolean, beforeReopen?: () => Promise<void>):
  Promise<{ replied: boolean; resolved: boolean; skipped?: boolean }> {
    const round = state.prFeedback!;
    const marker = `<!-- sdlc:feedback:r${round.round}:${thread.id} -->`;
    const skipped = { replied: false, resolved: false, skipped: true };
    let replied = round.repliedThreadIds.includes(thread.id);
    let after: string | null = null;
    do {
      type ThreadNode = {
        repository: { nameWithOwner: string }; pullRequest: { state: string; number: number; headRefOid: string };
        isResolved: boolean; comments: Page<ReviewComment>;
      };
      let node: ThreadNode | null;
      try {
        ({ node } = await this.api.graphql<{ node: ThreadNode | null }>(`query($id: ID!, $after: String) {
          node(id: $id) { ... on PullRequestReviewThread {
            repository { nameWithOwner } pullRequest { state number headRefOid } isResolved
            comments(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${commentFields} } }
          } }
        }`, { id: thread.id, after }));
      } catch (error) {
        // A deleted thread no longer resolves. Other failures are retried by the next reconciliation.
        if (notFound(error)) return skipped;
        throw error;
      }
      if (!node) return skipped;
      const first = node.comments.nodes[0];
      if (!sameRepository(node.repository.nameWithOwner, `${this.scope.owner}/${this.scope.repo}`) ||
          node.pullRequest.number !== state.prNumber || node.pullRequest.state !== 'OPEN' || node.pullRequest.headRefOid !== state.headSha) {
        throw new Error('The PR or Copilot review thread binding changed');
      }
      // A deleted or replaced root comment cannot take the bound reply. The other threads can still finish.
      if (!after && (!copilotRoot(first, round.headSha) || Number(first.fullDatabaseId) !== thread.commentId)) return skipped;
      replied ||= node.comments.nodes.some(item => item.author?.__typename === 'Bot' &&
        `${item.author.login}[bot]` === this.botLogin && item.body.startsWith(marker));
      if (node.isResolved && (replied || !node.comments.pageInfo.hasNextPage)) return { replied, resolved: true };
      after = nextCursor(node.comments, after);
    } while (after && !replied);
    if (!replied) {
      await this.api.pulls.createReplyForReviewComment({ ...this.scope, pull_number: state.prNumber!,
        comment_id: thread.commentId, body: `${marker}\n${body}` });
    }
    if (resolve) {
      const result = await this.api.graphql<{ resolveReviewThread: { thread: { isResolved: boolean;
        pullRequest: { state: string; headRefOid: string } } } }>(
        'mutation($id: ID!) { resolveReviewThread(input: {threadId: $id}) { thread { isResolved pullRequest { state headRefOid } } } }',
        { id: thread.id });
      const { isResolved, pullRequest } = result.resolveReviewThread.thread;
      if (pullRequest.state !== 'OPEN' || pullRequest.headRefOid !== state.headSha) {
        // A push before the resolution leaves the fix unverified on the new head, so the thread stays open.
        if (isResolved) {
          await beforeReopen?.();
          await this.reopenThread(thread.id);
        }
        throw new Error('The PR head changed before thread resolution');
      }
      if (!isResolved) throw new Error('Thread resolution was not confirmed');
    }
    return { replied: true, resolved: resolve };
  }

  async closeTasks(state: Lifecycle): Promise<void> {
    for (const task of state.tasks) {
      if (task.issueNumber) await this.api.issues.update({ ...this.scope, issue_number: task.issueNumber,
        state: 'closed', state_reason: 'completed' });
    }
  }

  async reportBuildDebt(): Promise<void> {
    const number = this.policy.spec?.build.statusIssue;
    if (!number) return;
    const base = await this.baseline();
    const { requirements, features } = await buildDebt(await this.buildBaseline(base, 'snapshot'));
    const body = `## Build debt on \`${base.branch}\`\n\nUnbuilt requirements: ${requirements.join(', ') || 'none'}.\n\n` +
      `Unbuilt or changed features: ${features.join(', ') || 'none'}.`;
    if (Buffer.byteLength(body) > 65_000) throw new Error('Build debt is too large for the standing issue comment');
    await this.issue(number);
    if (await this.head(base.branch) !== base.sha) throw new Error('Default branch moved during build debt reconciliation');
    await this.comment(number, 'build-debt', body);
  }

  async releaseBuildTag(name: string, mergeSha: string): Promise<'complete' | 'conflict'> {
    if (!this.policy.spec?.build.tag || !validBuildTagName(name) ||
        !shaSchema.safeParse(mergeSha).success) throw new Error('Invalid or disabled build tag');
    const tag = `build/${name}`;
    const ref = `tags/${tag}`;
    const existing = async () => {
      const current = await this.api.git.getRef({ ...this.scope, ref }).catch((error: unknown) => {
        if (missing(error)) return undefined;
        throw error;
      });
      if (!current) return undefined;
      if (current.data.object.type !== 'tag') return 'conflict' as const;
      const { data: annotated } = await this.api.git.getTag({ ...this.scope, tag_sha: current.data.object.sha });
      return annotated.tag === tag && annotated.object.type === 'commit' && annotated.object.sha === mergeSha ?
        'complete' as const : 'conflict' as const;
    };
    const present = await existing();
    if (present) return present;
    const { data: merge } = await this.api.git.getCommit({ ...this.scope, commit_sha: mergeSha });
    const date = merge.committer?.date;
    if (merge.sha !== mergeSha || !date || !Number.isFinite(Date.parse(date))) throw new Error('Invalid build tag target');
    // A retry after a lost tag-object response must create the same Git object.
    const tagger = { name: this.botLogin, email: `${this.botLogin.slice(0, -5)}@users.noreply.github.com`, date };
    const { data } = await this.api.git.createTag({ ...this.scope, tag, message: `Verified SDLC build ${name}`,
      object: mergeSha, type: 'commit', tagger });
    try { await this.api.git.createRef({ ...this.scope, ref: `refs/${ref}`, sha: data.sha }); }
    catch (error) {
      if (!(error instanceof Error && 'status' in error && [409, 422].includes(Number(error.status)))) throw error;
      const observed = await existing();
      if (observed) return observed;
      throw error;
    }
    return 'complete';
  }

  async retireTasks(numbers: number[]): Promise<void> {
    for (const number of numbers) await this.api.issues.update({ ...this.scope, issue_number: number,
      state: 'closed', state_reason: 'not_planned' });
  }
}