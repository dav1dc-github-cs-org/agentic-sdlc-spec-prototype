import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { Controller, RetryablePlatformError, type Baseline, type Comment, type Platform, type RecordState, type Run } from '../src/controller.ts';
import { buildManifest, frozenBuild, staleBuild, type BuildBaseline } from '../src/build.ts';
import { costSchema, lifecycleSchema, migrateLifecycle, policySchema, type Change, type Cost, type FeedbackThread, type Intake,
  type Policy, type Report, type Verdict } from '../src/contracts.ts';
import type { CopilotThread, FeaturePull } from '../src/feedback.ts';
import { acceptDelegatedDecision, adoptControlRevision, assertApproved, assertCurrentResult, assertJobAuthorization, branchFor, createLifecycle,
  currentBaselineCoverage, resolvedRequirements, startJob, type Job, type Lifecycle, type Task } from '../src/lifecycle.ts';
import type { LockOwner } from '../src/locks.ts';
import { approvePlan, buildHash, makePlan, parseCommand, planHash } from '../src/domain.ts';
import { fileDigest } from '../src/dependencies.ts';
import { buildManifestPath, checkSpecSnapshot, computeDelta, constitutionPath, parseSpec, requirementBlocks,
  requirementHash, requirementsSchema, specHash, type BuildManifest } from '../src/spec.ts';
import { renderProposal, type ProposalSnapshot } from '../src/spec-proposal.ts';
import { validateRequirementCoverage } from '../src/recovery.ts';
import { isCheck, stagePhases, type Stage } from '../src/profiles.ts';
import { SourceConstitutionChanged, SpecGateError } from '../src/changes.ts';

const policy = { ...policySchema.parse(JSON.parse(readFileSync('.github/sdlc/policy.json', 'utf8'))), preflight: false };
const baseSha = 'a'.repeat(40);
const readNote = (file: string) => readFileSync(`test/fixtures/spec/012-read-note/${file}`, 'utf8');
const addNote: NonNullable<Report['specDelta']>[number] = { feature: '012', op: 'add', id: 'NEW-1',
  text: 'The reader must show a title.', scenarios: [{ given: 'a note', when: 'I read it', then: 'I see a title' }] };
function specResearch(feature = '012'): Partial<Report> {
  return { plan: 'Update the specification.', changeType: 'feature', specDelta: [{ ...addNote, feature }] };
}

class FakePlatform implements Platform {
  readonly repository = 'owner/repo';
  mergeSha: string | undefined = 'd'.repeat(40);
  async supersedeSpec(state: Lifecycle) {
    assert.equal(this.stored!.state.spec!.superseding, state.prNumber);
    this.disposition = 'closed';
  }
  async integrateSpec(_state: Lifecycle, _target: string, beforePush: (sha: string) => Promise<void>): Promise<string | undefined> {
    this.integrations++;
    const sha = 'f'.repeat(40);
    await beforePush(sha);
    return sha;
  }
  raw?: string;
  version?: string;
  saveFailure?: unknown;
  input = { number: 123, title: 'Feature', body: 'Implement a feature', author: 'requester', open: true, labeled: true };
  messages: Comment[] = [];
  outputs = new Map<string, string>();
  dispatched: Job[] = [];
  dispatchFailure?: unknown;
  runs = new Map<string, Run>();
  reports = new Map<number, Report>();
  reportFailure?: unknown;
  cancelled: number[] = [];
  cancelFailure?: unknown;
  changed = 0;
  published = 0;
  closedTasks = 0;
  retired: number[] = [];
  baselineSha = baseSha;
  immutableTests: string[] = [];
  trustedChange = false;
  disposition: 'open' | 'closed' | 'merged' = 'open';
  head?: string;
  draft = false;
  owned = true;
  reviewPending = false;
  review: 'complete' | 'waiting' | 'pending' | 'unavailable' = 'complete';
  reviewFailure?: unknown;
  reviewRequests = 0;
  polls = 0;
  threads: CopilotThread[] = [];
  feedbackEvents: string[] = [];
  responses = new Map<string, string>();
  resolutions = new Set<string>();
  deletedThreads = new Set<string>();
  losePush = false;
  loseReply = false;
  // GitHub.comment() also reads the issue comments, so each call here is at least one comment read.
  calls = { issue: 0, comments: 0, comment: 0, pullRequest: 0, canWrite: 0 };
  commentFailure?: unknown;
  async issue(_number: number, _kind?: Lifecycle['kind']) { this.calls.issue += 1; return this.input; }
  async comments() { this.calls.comments += 1; return this.messages; }
  async canWrite(actor: string) { this.calls.canWrite += 1; return actor === 'maintainer'; }
  async baseline() { return { branch: 'main', sha: this.baselineSha }; }
  builds = new Map<string, BuildBaseline>();
  async buildBaseline(base: Baseline): Promise<BuildBaseline> {
    if (!this.builds.has(base.sha)) {
      const files = new Map([[constitutionPath, 'Constitution']]);
      for (const name of ['spec.md', 'plan.md', 'requirements.json']) {
        files.set(`specs/012-read-note/${name}`, readNote(name));
      }
      const source = new Map([[constitutionPath, { mode: '100644', type: 'blob', sha: baseSha }]]);
      this.builds.set(base.sha, { sha: base.sha, files, source, control: new Map(source), tests: new Map(),
        policy: specPolicy, isAncestor: async () => true });
    }
    return this.builds.get(base.sha)!;
  }
  async baselineTests() { return this.immutableTests; }
  trees = new Map<string, Map<string, { type: string; mode: string }>>();
  async sourceFiles(sha: string) { return this.trees.get(sha) ?? new Map(); }
  specFiles = new Map<string, string>();
  async specCandidate(state: Lifecycle) {
    return specHash((await this.proposalBase(state.headSha, ['012', '013'])).requirements);
  }
  async proposalBase(sha: string, features: string[], _frozenSha?: string): Promise<ProposalSnapshot> {
    const snapshot: ProposalSnapshot = { featureCount: 2, requirements: {}, specs: {}, documents: new Map() };
    for (const feature of features) {
      const prefix = `specs/${feature}-read-note/`;
      const read = (file: string) => sha !== this.baselineSha && this.specFiles.has(prefix + file) ?
        this.specFiles.get(prefix + file)! : readNote(file).replaceAll('REQ-012-', `REQ-${feature}-`);
      if (!['012', '013'].includes(feature) && !this.specFiles.has(prefix + 'spec.md')) continue;
      snapshot.requirements[feature] = requirementsSchema.parse(JSON.parse(read('requirements.json')));
      snapshot.specs[feature] = read('spec.md');
      snapshot.documents.set(prefix + 'spec.md', read('spec.md')).set(prefix + 'plan.md', read('plan.md'));
    }
    return snapshot;
  }
  async integration() { return 'e'.repeat(64); }
  integrations = 0;
  maintenancePublished = 0;
  async publishMaintenance() { this.maintenancePublished += 1; return 127; }
  async applyIntegration(_state: Lifecycle, _job: Job, expectedHash: string) {
    assert.equal(expectedHash, 'e'.repeat(64));
    this.integrations += 1;
    return 'f'.repeat(40);
  }
  async trustedPathsChanged(from: string, to: string) { return from !== to && this.trustedChange; }
  locks = new Map<string, { owner: LockOwner; sha: string }>();
  async readLock(path: string) { return this.locks.get(path); }
  async featureLockPaths() { return [...this.locks.keys()].filter(path => path.startsWith('locks/feature/')); }
  async createLock(path: string, owner: LockOwner) {
    if (this.locks.has(path)) throw Object.assign(new Error('Exists'), { status: 422 });
    this.locks.set(path, { owner, sha: this.version! });
  }
  async deleteLock(path: string, sha: string) {
    assert.equal(this.locks.get(path)?.sha, sha);
    this.locks.delete(path);
  }
  async discardBuildIntent() { throw new Error('Unexpected build intake'); }
  async findPublication() { return this.published ? 126 : undefined; }
  // Mirrors GitHub.save/GitHub.load exactly: raw JSON on write, schema-validated on read.
  async load() {
    if (this.raw === undefined) return undefined;
    const stored = JSON.parse(this.raw);
    const state = migrateLifecycle(stored);
    return { state, version: this.version, needsMigration: stored.schemaVersion !== state.schemaVersion };
  }
  async save(record: RecordState) {
    lifecycleSchema.parse(record.state);
    if (this.saveFailure) throw this.saveFailure;
    assert.equal(record.version, this.version, 'State write conflict');
    this.raw = JSON.stringify(record.state);
    this.version = `${Number(this.version ?? 0) + 1}`;
    record.version = this.version;
    delete record.needsMigration;
  }
  get stored(): { state: Lifecycle } | undefined {
    return this.raw === undefined ? undefined : { state: lifecycleSchema.parse(JSON.parse(this.raw)) };
  }
  patch(change: (state: Lifecycle) => void): void {
    const state = lifecycleSchema.parse(JSON.parse(this.raw!));
    change(state);
    this.raw = JSON.stringify(state);
  }
  async comment(_number: number, key: string, body: string) {
    this.calls.comment += 1;
    if (this.commentFailure) throw this.commentFailure;
    this.outputs.set(key, body);
  }
  async task(_state: Lifecycle, task: Task) { return task.id === 'first' ? 124 : 125; }
  linked = 0;
  async linkTasks() { this.linked += 1; }
  async dispatch(job: Job) {
    this.dispatched.push(structuredClone(job));
    if (this.dispatchFailure) throw this.dispatchFailure;
  }
  async findRun(job: Job) { return this.runs.get(job.id); }
  async cancelRun(runId: number) {
    this.cancelled.push(runId);
    if (this.cancelFailure) throw this.cancelFailure;
  }
  async report(run: Run) {
    if (this.reportFailure) throw this.reportFailure;
    return this.reports.get(run.id)!;
  }
  costs: (Cost & { runnerMs: number })[] = [];
  charged: number[] = [];
  costFailure?: unknown;
  async cost(run: Run) {
    this.charged.push(run.id);
    if (this.costFailure) throw this.costFailure;
    return this.costs.shift() ?? { runnerMs: 60_000, credits: 10, preempted: false };
  }
  async applyChanges(state: Lifecycle, _job: Job, changes: Change[], beforePush?: (sha: string) => Promise<void>, derived: Change[] = []) {
    if (state.prFeedback?.pendingPush?.sha && this.head === state.prFeedback.pendingPush.sha) return this.head;
    if (state.kind === 'spec_change') {
      for (const { path, content } of [...changes, ...derived]) this.specFiles.set(path, content!);
    }
    this.changed += 1;
    const sha = this.changed.toString(16).padStart(40, '0');
    if (state.kind === 'build') {
      const base = await this.buildBaseline({ branch: state.baseBranch, sha: state.baseSha });
      const candidate = await this.buildBaseline({ branch: state.baseBranch, sha: state.headSha });
      this.builds.set(sha, { ...candidate, sha, files: new Map(candidate.files).set(buildManifestPath, buildManifest(state, base, candidate, changes)) });
    }
    if (state.prFeedback) {
      assert.ok(this.draft);
      await beforePush!(sha);
      this.head = sha;
      this.feedbackEvents.push('push');
      if (this.losePush) throw new Error('Lost feedback push acknowledgement');
    }
    return sha;
  }
  async publish(state: Lifecycle) {
    if (state.kind === 'build') {
      assert.deepEqual(this.stored!.state.publishIntent, state.prNumber ? undefined : { branch: state.branch, headSha: state.headSha });
      assert.equal(state.buildOutput?.headSha, state.headSha);
    }
    this.published += 1;
    if (state.prFeedback) {
      assert.ok(this.draft);
      assert.equal(state.prNumber, 126);
      this.feedbackEvents.push('publish');
    }
    return 126;
  }
  async pullRequest() { this.calls.pullRequest += 1; return this.disposition; }
  buildManifestMatches = true;
  async feedbackPull(state: Lifecycle) {
    return { disposition: await this.pullRequest(), headSha: this.head ?? state.headSha, mergeSha: this.mergeSha,
      id: 'PR_126', draft: this.draft, reviewPending: this.reviewPending, owned: this.owned, buildManifestMatches: this.buildManifestMatches };
  }
  async copilotReview(_state: Lifecycle, request: boolean) {
    this.polls += 1;
    if (this.reviewFailure) throw this.reviewFailure;
    if (this.review === 'complete') return this.review;
    if (!request || this.review === 'waiting') return 'waiting' as const;
    this.reviewRequests += 1;
    return this.review;
  }
  async *copilotThreads() { yield* this.threads; }
  async setDraft(pull: FeaturePull, draft: boolean) {
    assert.equal(pull.draft, this.draft);
    assert.notEqual(this.draft, draft);
    this.draft = draft;
    this.feedbackEvents.push(draft ? 'draft' : 'ready');
  }
  async retryReopen(_pull: FeaturePull, thread: FeedbackThread) {
    if (this.resolutions.delete(thread.id)) this.feedbackEvents.push(`reopen:${thread.id}`);
  }
  async respondToThread(state: Lifecycle, thread: FeedbackThread, body: string, resolve: boolean, _beforeReopen: () => Promise<void>) {
    assert.ok(!this.draft);
    if (this.deletedThreads.has(thread.id)) return { replied: false, resolved: false, skipped: true };
    const key = `${state.prFeedback!.round}:${thread.id}`;
    if (!this.responses.has(key)) {
      this.feedbackEvents.push(`reply:${thread.id}`);
      this.responses.set(key, body);
    }
    if (this.loseReply) throw new Error('Lost feedback reply acknowledgement');
    if (resolve) {
      this.feedbackEvents.push(`resolve:${thread.id}`);
      this.resolutions.add(thread.id);
    }
    return { replied: true, resolved: resolve };
  }
  async closeTasks() { this.closedTasks += 1; }
  async releaseBuildTag(_name: string, _mergeSha: string): Promise<'complete' | 'conflict'> { return 'complete'; }
  async retireTasks(numbers: number[]) { this.retired.push(...numbers); }
  reply(body: string, actor = 'requester') {
    this.messages.push({ id: this.messages.length + 1, body, actor, human: true, createdAt: '2026-09-08T12:00:00Z' });
  }
  finish(extra: Partial<Report> = {}, conclusion = 'success') {
    const job = this.stored!.state.job!;
    const id = this.reports.size + 1;
    this.runs.set(job.id, { id, status: 'completed', conclusion, url: `https://github.com/owner/repo/actions/runs/${id}` });
    this.reports.set(id, { jobId: job.id, inputSha: job.inputSha, outcome: 'pass', summary: 'Checked successfully', changes: [],
      ...(this.stored!.state.kind === 'spec_change' && job.specHash ? { kind: 'spec_change', specHash: job.specHash } : {}), ...extra });
  }
}

function controllerProcessFixture(states: Record<string, unknown>, interruptWrite = false) {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-controller-migration-'));
  const store = join(directory, 'store.json');
  const preload = join(directory, 'mock-github.mjs');
  // The entry point reads configuration from its working directory; an empty registry keeps a deployment's targets out.
  mkdirSync(join(directory, '.github/sdlc'), { recursive: true });
  copyFileSync('.github/sdlc/policy.json', join(directory, '.github/sdlc/policy.json'));
  writeFileSync(join(directory, '.github/sdlc/targets.json'), JSON.stringify({ schemaVersion: 1, targets: [] }));
  writeFileSync(store, JSON.stringify({ states, comments: {}, requests: [], writes: [], interruptWrite }));
  writeFileSync(preload, String.raw`
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
const filename = process.env.MOCK_STORE;
const sha = state => createHash('sha1').update(JSON.stringify(state)).digest('hex');
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  const method = input instanceof Request ? input.method : init?.method || 'GET';
  const path = decodeURIComponent(url.pathname);
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  const store = JSON.parse(readFileSync(filename, 'utf8'));
  store.requests.push(method + ' ' + path);
  const respond = (data, status = 200) => {
    writeFileSync(filename, JSON.stringify(store));
    const response = new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
    Object.defineProperty(response, 'url', { value: url.href });
    return response;
  };
  if (url.origin !== 'https://api.github.com') return respond({ message: 'Unexpected origin' }, 500);
  if (method === 'GET' && path === '/repos/owner/repo') return respond({ default_branch: 'main' });
  if (method === 'GET' && /^\/repos\/owner\/repo\/git\/ref\/heads\/(main|sdlc-state)$/.test(path)) {
    return respond({ object: { sha: 'a'.repeat(40) } });
  }
  if (method === 'GET' && path === '/repos/owner/repo/contents/issues') {
    return respond(Object.keys(store.states).map(number => ({ name: number + '.json', type: 'file' })));
  }
  if (method === 'GET' && path === '/repos/owner/repo/issues') return respond([]);
  const record = /^\/repos\/owner\/repo\/contents\/issues\/(\d+)\.json$/.exec(path);
  if (record) {
    const number = record[1];
    const state = store.states[number];
    if (method === 'GET') {
      const content = JSON.stringify(state);
      return respond({ type: 'file', sha: sha(state), size: Buffer.byteLength(content),
        content: Buffer.from(content).toString('base64') });
    }
    if (method === 'PUT' && body.branch === 'sdlc-state') {
      if (body.sha !== sha(state)) return respond({ message: 'State write conflict' }, 409);
      store.states[number] = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
      store.writes.push(method + ' ' + path);
      if (store.interruptWrite) {
        store.interruptWrite = false;
        writeFileSync(filename, JSON.stringify(store));
        throw new Error('Lost migration acknowledgement');
      }
      return respond({ content: { sha: sha(store.states[number]) } });
    }
  }
  const issue = /^\/repos\/owner\/repo\/issues\/(\d+)$/.exec(path);
  if (method === 'GET' && issue) {
    return respond({ number: Number(issue[1]), title: 'Feature', body: '',
      user: { login: 'requester' }, state: 'closed', labels: [] });
  }
  const comments = /^\/repos\/owner\/repo\/issues\/(\d+)\/comments$/.exec(path);
  if (comments) {
    const number = comments[1];
    if (method === 'GET') return respond(store.comments[number] || []);
    if (method === 'POST') {
      const comment = { id: Number(number), body: body.body, user: { login: 'sdlc[bot]', type: 'Bot' },
        created_at: '2026-09-11T12:00:00Z', updated_at: '2026-09-11T12:00:00Z' };
      (store.comments[number] ||= []).push(comment);
      store.writes.push(method + ' ' + path);
      return respond(comment);
    }
  }
  return respond({ message: 'Unexpected request: ' + method + ' ' + path }, 500);
};
`);
  const eventPath = join(directory, 'event.json');
  return {
    execute: (overrides: Record<string, string> = {}, event?: unknown) => {
      if (event !== undefined) writeFileSync(eventPath, JSON.stringify(event));
      return spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, resolve('src/main.ts')], {
          cwd: directory, encoding: 'utf8', env: {
            GH_TOKEN: 'unused-fixture-token', GITHUB_REPOSITORY: 'owner/repo', SDLC_BOT_LOGIN: 'sdlc[bot]',
            GITHUB_SHA: baseSha, MOCK_STORE: store,
            ...(event === undefined ? {} : { GITHUB_EVENT_PATH: eventPath }),
            ...(process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {}),
            ...overrides,
          },
        });
    },
    read: () => JSON.parse(readFileSync(store, 'utf8')),
    dispose: () => rmSync(directory, { recursive: true, force: true }),
  };
}

function intake(platform: FakePlatform, actor = 'maintainer'): Intake {
  return { issueNumber: platform.input.number, actor, requester: platform.input.author,
    title: platform.input.title, body: platform.input.body };
}

test('registered spec gates survive interruption and reject stale or wrong-kind results before publication', async () => {
  for (const target of [undefined, { id: 42, repository: 'octo/app' }]) {
    const platform = new FakePlatform();
    const controller = new Controller(platform, policy);
    const state = createLifecycle(123, 'requester', 'Feature\n\nImplement a feature', baseSha, 'main', baseSha, target);
    state.kind = 'spec_change';
    state.branch = branchFor(state.kind, 123, 1);
    state.spec = { changeType: 'feature', features: ['012'], allocation: { 'NEW-1': 'REQ-012-001' } };
    state.plan = makePlan('Update the spec', 0);
    state.approval = approvePlan({ phase: 'awaiting_approval', plan: state.plan, version: 1, authorized: true,
      actor: 'requester', commentId: 1, at: '2026-09-08T12:00:00Z' });
    state.tasks = [{ id: 'update-specs', title: 'Spec', description: 'Write spec', acceptance: ['Updated'], dependsOn: [], completed: true }];
    state.headSha = 'b'.repeat(40);
    state.phase = 'scanning';
    await platform.save({ state });
    await controller.tick(123);
    const current = () => platform.stored!.state;
    assert.equal(current().job?.stage, 'scan');
    assert.match(platform.outputs.get('status')!, /Controls \(spec_change\)/);
    assert.doesNotMatch(platform.outputs.get('status')!, /\/sdlc amend/);
    platform.finish({ kind: 'delivery' });
    await controller.tick(123);
    assert.equal(current().evidence.length, 0);
    assert.equal(current().job?.stage, 'scan');
    platform.finish({ kind: 'spec_change' });
    await controller.tick(123);
    assert.equal(current().job?.stage, 'validate');
    const interrupted = current().job!;
    platform.reply('/sdlc pause');
    await controller.tick(123);
    assert.equal(current().phase, 'paused');
    platform.reply('/sdlc resume', 'maintainer');
    await controller.tick(123);
    assert.notEqual(current().job?.id, interrupted.id);
    platform.finish({ kind: 'spec_change', jobId: interrupted.id });
    await controller.tick(123);
    assert.deepEqual(current().evidence.map(item => item.stage), ['scan']);
    assert.equal(current().job?.stage, 'validate');
    platform.finish({ kind: 'spec_change' });
    await controller.tick(123);
    assert.equal(current().job?.stage, 'review');
    assert.equal(platform.published, 0);
    platform.finish();
    await controller.tick(123);
    assert.deepEqual(current().evidence.map(item => item.stage), ['scan', 'validate', 'review']);
    assert.ok(current().evidence.every(item => item.specHash && item.specHash === current().spec!.specHash &&
      item.sha === current().headSha));
    assert.equal(platform.published, 1);
    assert.equal(platform.linked, 0);
    assert.equal(current().tasks[0]!.issueNumber, undefined);
  }
});

async function planned() {
  const platform = new FakePlatform();
  const controller = new Controller(platform, policy);
  await controller.tick(123, intake(platform));
  platform.finish({ plan: 'Implement the feature with regression coverage.' });
  await controller.tick(123);
  return { platform, controller };
}

async function specPlan() {
  return plannedSpecChange(specPolicy);
}

async function registeredPlan(kind: 'spec_change' | 'build') {
  if (kind === 'spec_change') {
    const { platform } = await planned();
    platform.patch(state => {
      state.kind = kind;
      state.branch = branchFor(kind, state.issueNumber, 1);
      state.spec = { changeType: 'feature', features: ['012'], allocation: {} };
    });
    return { platform, controller: new Controller(platform, specPolicy) };
  }
  const platform = new FakePlatform();
  const controller = new Controller(platform, specPolicy);
  await controller.tick(123, buildEvent(platform));
  platform.finish({ plan: 'Implement the frozen build.' });
  await controller.tick(123);
  return { platform, controller };
}

test('a stored comment build needs an open issue, not a label, even during publication recovery', async () => {
  const { platform, controller } = await registeredPlan('build');
  platform.input.labeled = false;
  platform.locks.get('locks/build.json')!.owner.intake = 'comment';
  platform.patch(state => { state.intake = 'comment'; });
  await controller.tick(123);
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_approval');
  platform.published = 1;
  const path = 'locks/build.json';
  platform.locks.set(path, { owner: { kind: 'build', issueNumber: 123, intake: 'comment' }, sha: 'lock' });
  platform.patch(state => {
    state.phase = 'publishing';
    state.locks = { desired: [path], acquired: [path] };
    state.publishIntent = { branch: state.branch, headSha: state.headSha };
  });
  platform.commentFailure = new Error('Status interrupted');
  await assert.rejects(controller.tick(123), /Status interrupted/);
  assert.ok(platform.stored!.state.publishIntent);
  assert.equal(platform.stored!.state.prNumber, undefined);
  platform.commentFailure = undefined;
  platform.input.open = false;
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'cancelled');
  assert.equal(platform.stored!.state.prNumber, 126);
  assert.equal(platform.locks.size, 1);
  platform.disposition = 'closed';
  await controller.tick(123);
  assert.equal(platform.locks.size, 0);
});

test('a build requires current write access, not issue authorship or a previous writer identity', async () => {
  const { platform, controller } = await registeredPlan('build');
  const current = () => platform.stored!.state;
  for (const body of ['approve v1', 'revise Change it', 'pause', 'cancel', 'approve']) platform.reply(`/sdlc ${body}`);
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_approval');
  assert.equal(current().approval, undefined);
  assert.equal(platform.outputs.has('comment:5'), false);
  assert.match(platform.outputs.get('status')!, /Controls \(build\): `\/sdlc approve v1` \(maintainer\)/);
  assert.match(platform.outputs.get(`plan:${platform.stored!.state.plan!.hash}`)!, /requested by @maintainer/);
  platform.canWrite = async () => false;
  platform.reply('/sdlc approve v1', 'maintainer');
  await controller.tick(123);
  assert.equal(current().approval, undefined);
  platform.canWrite = async actor => actor === 'maintainer';
  platform.reply('/sdlc approve v1', 'maintainer');
  await controller.tick(123);
  assert.equal(current().approval?.commentId, 7);
  assert.equal(platform.stored!.state.job?.stage, 'decompose');
});

test('build commands never resume existing paused lifecycles; non-writer build requests are silent', async () => {
  for (const kind of ['delivery', 'spec_change', 'build'] as const) {
    const { platform, controller } = kind === 'delivery' ? await planned() : await registeredPlan(kind);
    platform.reply('/sdlc pause', 'maintainer');
    await controller.tick(123);
    const before = platform.raw;
    platform.reply('/sdlc build');
    platform.reply('/sdlc build bad name');
    await controller.tick(123);
    assert.equal(platform.raw, before);
    assert.equal(platform.outputs.has('comment:2'), false);
    assert.equal(platform.outputs.has('comment:3'), false);
    platform.reply('/sdlc build release-1', 'maintainer');
    await controller.tick(123);
    assert.equal(platform.outputs.get('comment:4'), 'Command rejected: Command not valid in this phase.');
    assert.equal(platform.stored!.state.phase, 'paused');
    assert.equal(platform.stored!.state.job, undefined);
  }
});

test('new kinds stop even task-local conflicts without offering an amendment or running maintenance', async () => {
  for (const kind of ['spec_change', 'build'] as const) {
    for (const category of ['approval_conflict', 'decision_required', 'baseline_defect', 'spec_defect', 'spec_conflict'] as const) {
      const { platform, controller } = await registeredPlan(kind);
      platform.patch(state => {
        state.approval = approvePlan({ phase: state.phase, plan: state.plan, version: 1, authorized: true,
          actor: 'maintainer', commentId: 99, at: '2026-09-08T12:00:00Z' });
        state.phase = 'coding';
        state.tasks = ['first', 'second'].map(id => ({ id, title: id, description: id, dependsOn: [], acceptance: ['Pass'], completed: false }));
      });
      await controller.tick(123);
      const job = platform.stored!.state.job!;
      const paths = [category === 'baseline_defect' ? '.specify/memory/constitution.md' : 'specs/012-notes/spec.md'];
      platform.finish({ outcome: 'blocked', blocker: { category, scope: 'task', paths,
        constraint: 'Conflicting requirements', diagnostics: [], remedies: ['Review'] } });
      await controller.tick(123);
      const count = platform.dispatched.length;
      assert.equal(platform.stored!.state.phase, 'blocked');
      assert.equal(platform.stored!.state.amendment, undefined);
      assert.equal(platform.stored!.state.maintenanceRecovery, undefined);
      const comment = platform.outputs.get(`recovery:${job.id}`)!;
      assert.match(comment, /\/sdlc revise/);
      if (kind === 'build' && category === 'spec_defect') assert.match(comment, /Proposed spec change issue: Conflicting requirements/);
      if (category === 'spec_conflict') assert.match(comment, /012-notes/);
      for (const command of ['amend', 'amend Replace scope', 'approve-amendment v2', 'reject-amendment v2',
        `propose-maintenance ${job.id} ${'a'.repeat(64)}`, 'retry']) platform.reply(`/sdlc ${command}`, 'maintainer');
      await controller.tick(123);
      for (let id = 1; id <= 4; id++) assert.match(platform.outputs.get(`comment:${id}`)!, /\/sdlc revise/);
      assert.match(platform.outputs.get('comment:5')!, /Maintenance is not supported/);
      assert.equal(platform.maintenancePublished, 0);
      assert.equal(platform.dispatched.length, count);
      assert.equal(platform.stored!.state.phase, 'blocked');
      assert.doesNotMatch(platform.outputs.get('status')!, /\/sdlc (amend|propose-maintenance|retry)/);
    }
  }
});

test('only a writer can repeat failed spec baseline preflight on the repaired default branch', async () => {
  for (const kind of ['spec_change', 'build'] as const) {
    const { platform, controller } = await registeredPlan(kind);
    platform.patch(state => {
      state.plan = undefined;
      state.phase = 'preflighting';
      state.preflight = { kind: 'baseline', sourceSha: baseSha, resumePhase: 'researching' };
    });
    await controller.tick(123);
    const first = platform.stored!.state.job!;
    platform.finish({ kind, outcome: 'blocked', summary: 'Missing constitution: .specify/memory/constitution.md',
      blocker: { category: 'spec_baseline_defect', scope: 'repository', paths: ['.specify/memory/constitution.md'],
        constraint: 'Missing constitution', diagnostics: [], remedies: ['Restore'] } });
    await controller.tick(123);
    assert.equal(platform.stored!.state.phase, 'blocked');
    assert.match(platform.outputs.get('status')!, /human must repair the default branch[\s\S]+\/sdlc retry/);
    assert.equal(platform.stored!.state.recoveries![0]!.attempts, 0);
    platform.reply('/sdlc retry');
    await controller.tick(123);
    assert.equal(platform.stored!.state.phase, 'blocked');
    platform.baselineSha = 'e'.repeat(40);
    platform.reply('/sdlc retry', 'maintainer');
    platform.saveFailure = new Error('Lost state write');
    await assert.rejects(controller.tick(123), /Lost state write/);
    platform.saveFailure = undefined;
    await controller.tick(123);
    const next = platform.stored!.state.job!;
    assert.notEqual(next.id, first.id);
    assert.equal(next.purpose, 'baseline_preflight');
    assert.equal(next.probeSha, platform.baselineSha);
    assert.equal(next.inputSha, platform.baselineSha);
    platform.finish({ kind, jobId: first.id, inputSha: baseSha });
    await controller.tick(123);
    assert.equal(platform.stored!.state.phase, 'preflighting');
    platform.finish({ kind });
    await controller.tick(123);
    assert.equal(platform.stored!.state.recoveries![0]!.status, 'resolved');
    assert.equal(platform.stored!.state.phase, 'researching');
  }
});

test('stale and unauthorized approvals cannot take locks, and a rejected revision check releases them', async () => {
  const { platform, controller } = await specPlan();
  platform.reply('/sdlc approve v1', 'outsider');
  platform.reply('/sdlc approve v2');
  await controller.tick(123);
  assert.equal(platform.stored!.state.locks, undefined);
  assert.match(platform.outputs.get('comment:2')!, /stale/);
  platform.reply('/sdlc approve v1');
  platform.baselineSha = 'b'.repeat(40);
  platform.trustedChange = true;
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:3')!, /trusted revision/);
  assert.equal(platform.locks.size, 0);
  assert.deepEqual(platform.stored!.state.locks, { desired: [], acquired: [] });
  assert.equal(platform.stored!.state.approval, undefined);
});

for (const crash of ['after intent', 'after create', 'before approval']) {
  test(`spec approval restart ${crash} rechecks the command without consuming it`, async () => {
    const { platform, controller } = await specPlan();
    platform.reply('/sdlc approve v1');
    const create = platform.createLock.bind(platform);
    const save = platform.save.bind(platform);
    platform.createLock = async (path, owner) => {
      if (crash === 'after intent') throw Object.assign(new Error('Unavailable'), { status: 503 });
      await create(path, owner);
      if (crash === 'after create') throw new Error('Connection lost');
    };
    platform.save = async record => {
      if (record.state.approval) throw new Error('Interrupted approval save');
      await save(record);
    };
    await assert.rejects(controller.tick(123), /Unavailable|Connection lost|Interrupted approval/);
    const path = 'locks/feature/012.json';
    assert.deepEqual(platform.stored!.state.processedEvents, []);
    assert.deepEqual(platform.stored!.state.spec!.allocation, {});
    assert.deepEqual(platform.stored!.state.locks?.desired, [path]);
    assert.deepEqual(platform.stored!.state.locks?.acquired, crash === 'before approval' ? [path] : []);
    assert.equal(platform.locks.has(path), crash !== 'after intent');
    platform.createLock = create;
    platform.save = save;
    await new Controller(platform, controller.policy).tick(123);
    assert.deepEqual(platform.stored!.state.processedEvents, ['comment:1']);
    assert.deepEqual(platform.stored!.state.locks, { desired: [path], acquired: [path] });
    assert.equal(platform.stored!.state.approval!.commentId, 1);
    assert.deepEqual(platform.stored!.state.spec!.allocation, { 'NEW-1': 'REQ-012-003' });
    assert.equal(platform.locks.size, 1);
  });
}

test('revision preserves ownership until the new approval; cancellation without a PR releases it', async () => {
  const { platform, controller } = await specPlan();
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  const original = platform.locks.get('locks/feature/012.json');
  assert.ok(original);
  platform.reply('/sdlc revise Change another feature');
  await controller.tick(123);
  assert.equal(platform.locks.get('locks/feature/012.json'), original);
  // The revision checks the default branch before research, whatever policy.preflight says.
  assert.equal(platform.stored!.state.phase, 'preflighting');
  platform.finish({ kind: 'spec_change' });
  await controller.tick(123);
  assert.deepEqual(platform.stored!.state.spec!.allocation, {});
  platform.finish(specResearch('013'));
  await controller.tick(123);
  platform.reply('/sdlc approve v2');
  await controller.tick(123);
  assert.deepEqual(platform.stored!.state.spec!.allocation, { 'NEW-1': 'REQ-013-003' });
  assert.deepEqual([...platform.locks.keys()], ['locks/feature/013.json']);
  platform.reply('/sdlc cancel');
  await controller.tick(123);
  assert.equal(platform.locks.size, 0);
});

test('publication intent survives interruption before PR creation and cancellation keeps the lock until closure', async () => {
  const { platform, controller } = await specPlan();
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  platform.patch(state => {
    state.phase = 'publishing';
    state.job = undefined;
    state.headSha = 'b'.repeat(40);
    state.tasks = [{ id: 'spec', title: 'Spec', description: 'Write it', acceptance: ['Works'], dependsOn: [], completed: true }];
    state.spec!.specHash = 'c'.repeat(64);
    state.evidence = (['scan', 'validate', 'review'] as const).map(stage =>
      ({ stage, kind: state.kind, jobId: `job-${stage}`, runId: 1, summary: 'Passed', sha: state.headSha, specHash: state.spec!.specHash }));
  });
  const publish = platform.publish.bind(platform);
  platform.publish = async state => {
    assert.deepEqual(platform.stored!.state.publishIntent, { branch: state.branch, headSha: state.headSha });
    throw new Error('Interrupted before PR creation');
  };
  await assert.rejects(controller.tick(123), /Interrupted before PR creation/);
  assert.equal(platform.published, 0);
  assert.equal(platform.locks.size, 1);
  platform.publish = async state => {
    assert.deepEqual(platform.stored!.state.publishIntent, { branch: state.branch, headSha: state.headSha });
    await publish(state);
    throw new Error('Lost PR response');
  };
  await assert.rejects(controller.tick(123), /Lost PR response/);
  assert.equal(platform.stored!.state.prNumber, undefined);
  platform.reply('/sdlc cancel');
  const restart = new Controller(platform, controller.policy);
  const lookup = platform.findPublication.bind(platform);
  platform.findPublication = async () => { throw new Error('Uncertain publication'); };
  await assert.rejects(restart.tick(123), /Uncertain publication/);
  assert.ok(platform.stored!.state.publishIntent);
  assert.equal(platform.locks.size, 1);
  platform.findPublication = lookup;
  await restart.tick(123);
  assert.equal(platform.stored!.state.phase, 'cancelled');
  assert.equal(platform.stored!.state.prNumber, 126);
  assert.equal(platform.locks.size, 1);
  await restart.tick(123);
  assert.equal(platform.stored!.state.prNumber, 126);
  assert.equal(platform.stored!.state.publishIntent, undefined);
  assert.equal(platform.locks.size, 1);
  platform.disposition = 'closed';
  await restart.tick(123);
  assert.equal(platform.locks.size, 0);
  assert.equal(platform.published, 1);
});

test('a merge interrupted before lock deletion finishes cleanup before it becomes quiescent', async () => {
  const { platform, controller } = await analyzeSpec();
  platform.finish();
  await controller.tick(123);
  platform.disposition = 'merged';
  const remove = platform.deleteLock.bind(platform);
  platform.deleteLock = async () => { throw new Error('Delete interrupted'); };
  await assert.rejects(controller.tick(123), /Delete interrupted/);
  assert.equal(platform.stored!.state.phase, 'merged');
  assert.equal(platform.stored!.state.spec!.mergeSha, platform.mergeSha);
  assert.equal(platform.stored!.state.quiescent, undefined);
  assert.equal(platform.locks.size, 1);
  platform.deleteLock = remove;
  await new Controller(platform, controller.policy).tick(123);
  assert.equal(platform.locks.size, 0);
  assert.equal(platform.stored!.state.quiescent, true);
  assert.match(platform.outputs.get('status')!, /Spec merged\. Not yet built\./);
  assert.equal(platform.closedTasks, 1);
});

async function coding() {
  const context = await planned();
  context.platform.reply('/sdlc approve v1');
  await context.controller.tick(123);
  context.platform.finish({ tasks: [
    { id: 'second', title: 'Second task', description: 'Depends on first', acceptance: ['Works'], dependsOn: ['first'] },
    { id: 'first', title: 'First task', description: 'Independent', acceptance: ['Works'], dependsOn: [] },
  ] });
  await context.controller.tick(123);
  return context;
}

async function codingWithDecisionGrant() {
  const platform = new FakePlatform();
  const controller = new Controller(platform, policy);
  await controller.tick(123, intake(platform));
  platform.finish({ plan: 'Implement the feature using a compatible adapter.',
    planPolicy: { allowTaskSplits: false, vendorSecurityPatches: [], dependencies: [],
      decisionGrants: [{ id: 'DEC-001', question: 'Which compatible adapter should be used?',
        options: [{ id: 'adapter-a', description: 'Use the existing adapter' },
          { id: 'adapter-b', description: 'Use the fallback adapter' }],
        selectionCriteria: ['Prefer the adapter already used by adjacent code'] }] } });
  await controller.tick(123);
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  platform.finish({ tasks: [{ id: 'feature', title: 'Feature', description: 'Implement the feature',
    acceptance: ['The adapter works'], dependsOn: [] }] });
  await controller.tick(123);
  return { platform, controller };
}

test('controller routes verified recovery and rejects unchanged retries without granting new authority', async () => {
  const { platform, controller } = await coding();
  const blocker = { category: 'baseline_defect' as const, scope: 'task' as const, paths: ['test/feature/new.test.ts'],
    constraint: 'A new feature test was mistaken for an immutable baseline', diagnostics: [], remedies: ['Repair the new test'] };
  platform.finish({ outcome: 'blocked', blocker });
  await controller.tick(123);
  assert.equal(platform.stored!.state.recoveries![0]!.action, 'repair');
  assert.equal(platform.stored!.state.phase, 'coding');
  assert.equal(platform.changed, 0);
  platform.finish({ outcome: 'blocked', blocker });
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
  const dispatched = platform.dispatched.length;
  platform.reply('/sdlc retry', 'maintainer');
  await controller.tick(123);
  assert.equal(platform.dispatched.length, dispatched);
  assert.match(platform.outputs.get('comment:2')!, /retry cannot change its authority/);
  assert.equal(platform.stored!.state.recoveries![0]!.attempts, 1);
  assert.equal(platform.stored!.state.recoveries![0]!.status, 'exhausted');
  assert.match(platform.outputs.get('status')!, /^Controls: `\/sdlc amend <feedback>`, `\/sdlc revise <feedback>`, `\/sdlc cancel`\.$/m);
});

test('status controls list only the commands that the current state accepts', async () => {
  const controls = (platform: FakePlatform) => /^Controls: .*$/m.exec(platform.outputs.get('status')!)?.[0];
  const { platform, controller } = await planned();
  assert.equal(controls(platform), 'Controls: `/sdlc approve v1`, `/sdlc pause`, `/sdlc revise <feedback>`, `/sdlc cancel`.');
  platform.reply('/sdlc pause');
  await controller.tick(123);
  assert.equal(controls(platform), 'Controls: `/sdlc resume` (maintainer), `/sdlc revise <feedback>`, `/sdlc cancel`.');
  platform.reply('/sdlc pause');
  await controller.tick(123);
  assert.equal(platform.outputs.get(`comment:${platform.messages.at(-1)!.id}`),
    'Command rejected: Lifecycle is already paused. Controls: `/sdlc resume` (maintainer), `/sdlc revise <feedback>`, `/sdlc cancel`.');
  assert.equal(platform.stored!.state.resumePhase, 'awaiting_approval');
  const approved = await coding();
  approved.platform.patch(state => { state.phase = 'blocked'; state.resumePhase = 'coding'; });
  await approved.controller.tick(123);
  assert.equal(controls(approved.platform),
    'Controls: `/sdlc retry` (maintainer), `/sdlc amend <feedback>`, `/sdlc revise <feedback>`, `/sdlc cancel`.');
});

test('malformed commands get one recorded reply for authorized actors and none for other actors', async () => {
  const { platform, controller } = await planned();
  const plan = platform.stored!.state.plan;
  platform.reply('/sdlc revise');
  platform.reply('/sdlc approve 1', 'maintainer');
  platform.reply('/sdlc revise', 'stranger');
  platform.reply('/sdlc unknown', 'stranger');
  const lookups = platform.calls.canWrite;
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_approval');
  assert.deepEqual(platform.stored!.state.plan, plan);
  assert.deepEqual(platform.stored!.state.processedEvents, ['comment:1', 'comment:2']);
  assert.match(platform.outputs.get('comment:1')!,
    /^Command rejected: `\/sdlc revise` needs feedback text\. .* Edited comments are not read, so post the corrected command in a new comment\.$/);
  assert.match(platform.outputs.get('comment:2')!, /^Command rejected: `\/sdlc approve` needs a plan version/);
  assert.equal(platform.outputs.has('comment:3'), false);
  assert.equal(platform.outputs.has('comment:4'), false);
  // The requester, the maintainer, and one lookup shared by both comments of the other actor.
  assert.equal(platform.calls.canWrite, lookups + 3);
  platform.outputs.delete('comment:1');
  platform.outputs.delete('comment:2');
  const version = platform.version;
  await controller.tick(123);
  assert.equal(platform.outputs.has('comment:1'), false);
  assert.equal(platform.outputs.has('comment:2'), false);
  assert.equal(platform.version, version);
  platform.reply('/sdlc revise Keep the existing API.');
  await controller.tick(123);
  assert.equal(platform.stored!.state.feedback, 'Keep the existing API.');
  assert.equal(platform.stored!.state.phase, 'researching');
});

test('a malformed command on an open feature PR gets the PR review rejection', async () => {
  const { platform, controller } = await planned();
  platform.patch(state => { state.phase = 'pr_open'; state.prNumber = 126; });
  platform.reply('/sdlc revise');
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:1')!, /^Command rejected: The feature pull request #126 is open/);
});

test('controller accepts an exact approved decision, persists it, and resumes with old evidence invalidated', async () => {
  const { platform, controller } = await codingWithDecisionGrant();
  const job = platform.stored!.state.job!;
  assert.equal(job.stage, 'code');
  platform.patch(state => {
    state.evidence = [{ stage: 'scan', sha: state.headSha, jobId: 'older-job', runId: 99, summary: 'Previously passed' }];
  });
  platform.finish({ outcome: 'blocked', summary: 'Adapter selection is ambiguous',
    blocker: { category: 'decision_required', scope: 'task', paths: [], constraint: 'Choose an adapter',
      diagnostics: [], remedies: ['Select a compatible option'] },
    decision: { grantId: 'DEC-001', optionId: 'adapter-a', rationale: 'Adjacent code already uses this API',
      evidence: ['src/client.ts imports the same adapter'] } });
  await controller.tick(123);

  const state = platform.stored!.state;
  assert.equal(state.phase, 'coding');
  assert.equal(state.job!.stage, 'code');
  assert.equal(state.decisionHistory!.length, 1);
  assert.equal(state.decisionHistory![0]!.grantId, 'DEC-001');
  assert.equal(state.decisionHistory![0]!.optionId, 'adapter-a');
  assert.equal(state.decisionHistory![0]!.job.id, job.id);
  assert.equal(state.evidence.length, 0);
  assert.equal(platform.dispatched.at(-1)!.stage, 'code');
  assert.match(platform.outputs.get(`decision:${job.id}`)!, /Bound to plan/);
});

test('a review-stage decision reruns invalidated gates before publishing', async () => {
  const { platform, controller } = await codingWithDecisionGrant();
  platform.finish({ changes: [{ path: 'feature.txt', content: 'Implement the approved choice' }] });
  await controller.tick(123);
  for (const stage of ['scan', 'security', 'test', 'validate', 'document']) {
    assert.equal(platform.stored!.state.job!.stage, stage);
    platform.finish();
    await controller.tick(123);
  }
  assert.equal(platform.stored!.state.job!.stage, 'review');

  platform.finish({ outcome: 'blocked', summary: 'Review needs the approved adapter choice',
    blocker: { category: 'decision_required', scope: 'task', paths: [], constraint: 'Select the approved adapter',
      diagnostics: [], remedies: ['Apply the granted adapter choice'] },
    decision: { grantId: 'DEC-001', optionId: 'adapter-a', rationale: 'Adjacent code uses the same adapter',
      evidence: ['src/client.ts imports the adapter'] } });
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.stage, 'review');

  platform.finish();
  await controller.tick(123);
  assert.equal(platform.dispatched.at(-1)?.stage, 'scan');
  assert.equal(platform.stored!.state.evidence.some(item => item.stage === 'review'), false);
  const rerun: string[] = [];
  for (const stage of ['scan', 'security', 'test', 'validate', 'document', 'review']) {
    assert.equal(platform.dispatched.at(-1)?.stage, stage);
    rerun.push(stage);
    platform.finish();
    await controller.tick(123);
    if (stage !== 'review') assert.equal(platform.published, 0);
  }
  assert.deepEqual(rerun, ['scan', 'security', 'test', 'validate', 'document', 'review']);
  assert.equal(platform.published, 1);
});

test('controller rejects a decision option that the approved grant did not authorize', async () => {
  const { platform, controller } = await codingWithDecisionGrant();
  const job = platform.stored!.state.job!;
  platform.finish({ outcome: 'blocked', summary: 'No approved option applies',
    blocker: { category: 'decision_required', scope: 'task', paths: [], constraint: 'Choose an adapter',
      diagnostics: [], remedies: ['Amend the approved plan'] },
    decision: { grantId: 'DEC-001', optionId: 'adapter-c', rationale: 'A third adapter appears useful',
      evidence: ['A new package was found'] } });
  await controller.tick(123);
  const state = platform.stored!.state;
  assert.equal(state.decisionHistory, undefined);
  assert.equal(state.phase, 'amending');
  assert.equal(state.job!.purpose, 'amendment');
  assert.ok(platform.outputs.get(`recovery:${state.recoveries![0]!.id}`));
  assert.equal(state.recoveries![0]!.blocker.category, 'decision_required');
  assert.equal(job.stage, 'code');
});

test('structured transient recovery waits with bounded backoff before dispatching again', async () => {
  const { platform } = await coding();
  let now = new Date('2026-09-17T12:00:00Z');
  const controller = new Controller(platform, policy, () => now);
  platform.finish({ outcome: 'blocked', blocker: { category: 'transient', scope: 'task', paths: [],
    constraint: 'Temporary service interruption', diagnostics: [{ tool: 'platform', message: 'Connection reset' }],
    remedies: ['Retry after backoff'] } });
  const dispatched = platform.dispatched.length;
  await controller.tick(123);
  assert.equal(platform.dispatched.length, dispatched);
  now = new Date('2026-09-17T12:00:30Z');
  await controller.tick(123);
  assert.equal(platform.dispatched.length, dispatched + 1);
  assert.equal(platform.stored!.state.retryAt, undefined);
});

test('approved amendments preserve source, require fresh authority, and integrate before revalidation', async () => {
  const { platform, controller } = await coding();
  platform.finish({ changes: [{ path: 'src/feature/new.ts', content: 'implemented' }] });
  await controller.tick(123);
  const preserved = platform.stored!.state.headSha;
  const originalBranch = platform.stored!.state.branch;
  platform.baselineSha = 'b'.repeat(40);
  platform.trustedChange = true;
  platform.reply('/sdlc amend Repair the baseline and retain the implemented feature.', 'maintainer');
  await controller.tick(123);
  assert.equal(platform.stored!.state.headSha, preserved);
  assert.equal(platform.stored!.state.branch, originalBranch);
  assert.equal(platform.stored!.state.job!.purpose, 'amendment');
  platform.finish({ plan: 'Same feature with an approved baseline repair.' });
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_amendment');
  platform.reply('/sdlc approve-amendment v2');
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_amendment');
  platform.reply('/sdlc approve-amendment v2', 'maintainer');
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.stage, 'integrate');
  assert.equal(platform.stored!.state.headSha, preserved);
  platform.finish({ integrationHash: 'e'.repeat(64) });
  await controller.tick(123);
  assert.equal(platform.integrations, 1);
  assert.equal(platform.stored!.state.baseSha, platform.baselineSha);
  assert.equal(platform.stored!.state.headSha, 'f'.repeat(40));
  assert.equal(platform.stored!.state.branch, 'agentic/epic-123-v2');
  assert.equal(platform.stored!.state.job!.stage, 'decompose');
  assert.deepEqual(platform.stored!.state.evidence, []);
  await controller.tick(123);
  assert.equal(platform.integrations, 1);
});

test('the status shows which completed tasks an integrated amendment kept and why it kept no other one', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, policy);
  await controller.tick(123, intake(platform));
  const permissions = { allowTaskSplits: false, vendorSecurityPatches: [], dependencies: [] };
  const requirements = [{ id: 'REQ-001', text: 'The first part works' }, { id: 'REQ-002', text: 'The second part works' }];
  platform.finish({ plan: 'Implement both parts.', planPolicy: { ...permissions, requirements } });
  await controller.tick(123);
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  const first = { id: 'first', title: 'First part', description: 'Independent', acceptance: ['Works'], dependsOn: [],
    requirementIds: ['REQ-001'] };
  const second = { id: 'second', title: 'Second part', description: 'Also independent', acceptance: ['Works'], dependsOn: [],
    requirementIds: ['REQ-002'] };
  platform.finish({ tasks: [first, second] });
  await controller.tick(123);
  for (const path of ['src/feature/first.ts', 'src/feature/second.ts']) {
    platform.finish({ changes: [{ path, content: 'implemented' }] });
    await controller.tick(123);
  }
  assert.equal(platform.stored!.state.phase, 'scanning');
  platform.reply('/sdlc amend Add a third part.');
  await controller.tick(123);
  platform.finish({ plan: 'Implement three parts.', planPolicy: { ...permissions,
    requirements: [...requirements, { id: 'REQ-003', text: 'The third part works' }] } });
  await controller.tick(123);
  platform.reply('/sdlc approve-amendment v2');
  await controller.tick(123);
  platform.finish({ integrationHash: 'e'.repeat(64) });
  await controller.tick(123);
  platform.finish({ tasks: [first, { ...second, title: 'Second part, reworded' }, { id: 'third', title: 'Third part',
    description: 'New work', acceptance: ['Works'], dependsOn: [], requirementIds: ['REQ-003'] }] });
  await controller.tick(123);
  assert.deepEqual(platform.stored!.state.tasks.map(task => [task.id, task.completed]),
    [['first', true], ['second', false], ['third', false]]);
  assert.match(platform.outputs.get('status')!,
    /Tasks: 1\/3\.[^\n]*\n\nAmendment v2 kept 1 of 2 completed tasks: `first`\. Not kept: `second` \(different title\)\.\n\n/);

  // The record describes only the plan version that it was made for, and a full revision removes it.
  platform.patch(state => { state.retention!.version = 1; });
  await controller.tick(123);
  assert.doesNotMatch(platform.outputs.get('status')!, /completed tasks/);
  platform.patch(state => { state.retention!.version = 2; });
  platform.reply('/sdlc revise Start again with one part.');
  await controller.tick(123);
  assert.equal(platform.stored!.state.retention, undefined);
  assert.doesNotMatch(platform.outputs.get('status')!, /completed tasks/);
});

test('amendment proposals show the requirement diff and retention preview, and research keeps revision feedback', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, policy);
  await controller.tick(123, intake(platform));
  const permissions = { allowTaskSplits: false, vendorSecurityPatches: [], dependencies: [] };
  const requirements = [{ id: 'REQ-001', text: 'The CLI prints a summary' }, { id: 'REQ-002', text: 'The CLI accepts a --quiet flag' },
    { id: 'REQ-003', text: 'The CLI writes a log file' }];
  platform.finish({ plan: 'Implement the CLI.', planPolicy: { ...permissions,
    requirements: [requirements[0]!, { id: 'REQ-002', text: 'The CLI is silent' }, requirements[2]!] } });
  await controller.tick(123);
  platform.reply('/sdlc revise Use an explicit --quiet flag instead of silent output.');
  await controller.tick(123);
  const revision = { version: 2, feedback: 'Use an explicit --quiet flag instead of silent output.', actor: 'requester', commentId: 1,
    at: '2026-09-08T12:00:00Z' };
  assert.deepEqual(platform.stored!.state.revisions, [revision]);
  assert.equal(platform.stored!.state.branch, 'agentic/epic-123-v2');
  platform.finish({ plan: 'Implement the CLI with a quiet flag.', planPolicy: { ...permissions, requirements } });
  await controller.tick(123);
  platform.reply('/sdlc approve v2');
  await controller.tick(123);
  platform.finish({ tasks: [
    { id: 'first', title: 'Summary', description: 'Print the summary', acceptance: ['Works'], dependsOn: [], requirementIds: ['REQ-001'] },
    { id: 'second', title: 'Flag and log', description: 'Add the flag and the log', acceptance: ['Works'], dependsOn: [],
      requirementIds: ['REQ-002', 'REQ-003'] }] });
  await controller.tick(123);
  platform.finish({ changes: [{ path: 'src/feature/summary.ts', content: 'implemented' }] });
  await controller.tick(123);
  assert.deepEqual(platform.stored!.state.tasks.map(task => task.completed), [true, false]);

  platform.reply('/sdlc amend Print the summary as JSON, drop the log file, and add a --verbose flag.');
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.purpose, 'amendment');
  assert.deepEqual(platform.stored!.state.revisions, [revision]);
  platform.finish({ plan: 'Implement the CLI with JSON output.', planPolicy: { ...permissions, allowTaskSplits: true, requirements: [
    { id: 'REQ-001', text: 'The CLI prints a JSON summary' }, requirements[1]!, { id: 'REQ-004', text: 'The CLI accepts a --verbose flag' }] } });
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_amendment');
  const proposal = platform.outputs.get('amendment:3')!;
  assert.ok(proposal.includes('\n```\n\n### Changes from approved plan v2\n\n' +
    'Requirement changes: added REQ-004; removed REQ-003; changed REQ-001.\n\n```diff\n' +
    '-REQ-001: "The CLI prints a summary"\n+REQ-001: "The CLI prints a JSON summary"\n-REQ-003: "The CLI writes a log file"\n' +
    '+REQ-004: "The CLI accepts a --verbose flag"\n```\n\n' +
    'Changed plan policy fields: `allowTaskSplits` (false to true). The permissions above show the proposed values.\n\n' +
    'If decomposition copies each completed task unchanged, the controller keeps 0 of 1 completed tasks. ' +
    'Not kept: `first` (requirements changed: REQ-001). Decomposition after integration decides, and the issue status then shows ' +
    'the result.\n\nRetained source: '), proposal);

  // A proposal that keeps the approved plan says so, and keeps the completed task with its work.
  platform.reply('/sdlc reject-amendment v3');
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
  platform.reply('/sdlc amend Keep the approved plan on the new baseline.');
  await controller.tick(123);
  platform.finish({ plan: 'Implement the CLI with a quiet flag.', planPolicy: { ...permissions, requirements } });
  await controller.tick(123);
  assert.match(platform.outputs.get('amendment:4')!, /### Changes from approved plan v2\n\nNo requirement changes\.\n\n/);
  assert.match(platform.outputs.get('amendment:4')!, /\n\nNo other plan policy changes\.\n\nIf decomposition copies each completed task unchanged, the controller keeps 1 of 1 completed tasks: `first`\. Decomposition/);
  assert.deepEqual(platform.stored!.state.revisions, [revision]);
});

test('amendment approvals reject a moved baseline and explicit rejection preserves the implementation', async () => {
  const { platform, controller } = await coding();
  platform.reply('/sdlc amend Retain the feature with a narrower dependency policy.');
  await controller.tick(123);
  platform.finish({ plan: 'A bounded replacement policy.' });
  await controller.tick(123);
  const source = platform.stored!.state.headSha;
  platform.baselineSha = 'b'.repeat(40);
  platform.reply('/sdlc approve-amendment v2', 'maintainer');
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_amendment');
  assert.equal(platform.integrations, 0);
  platform.baselineSha = baseSha;
  platform.reply('/sdlc reject-amendment v2');
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.stored!.state.headSha, source);
  assert.equal(platform.stored!.state.amendmentHistory![0]!.decision, 'rejected');
});

test('preflight scans the baseline before inference and never supplies candidate gate evidence', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, { ...policy, preflight: true });
  await controller.tick(123, intake(platform));
  assert.equal(platform.stored!.state.job!.purpose, 'baseline_preflight');
  assert.equal(platform.stored!.state.job!.probeSha, baseSha);
  assert.equal(platform.stored!.state.approval, undefined);
  platform.finish();
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.stage, 'research');
  assert.deepEqual(platform.stored!.state.evidence, []);
});

test('preflight continuation resolves its blocker and full revision rechecks the new baseline', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, { ...policy, preflight: true });
  await controller.tick(123, intake(platform));
  platform.finish({ outcome: 'changes_requested', blocker: { category: 'incomplete_work', scope: 'repository', paths: [],
    constraint: 'Scanner service unavailable', diagnostics: [{ tool: 'platform', message: 'Scanner could not run' }], remedies: ['Retry'] } }, 'failure');
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.purpose, 'baseline_preflight');
  platform.finish();
  await controller.tick(123);
  assert.equal(platform.stored!.state.recoveries![0]!.status, 'resolved');
  assert.equal(platform.stored!.state.job!.stage, 'research');
  platform.finish({ plan: 'An initial plan' });
  await controller.tick(123);
  platform.reply('/sdlc revise Changed approach.');
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.purpose, 'baseline_preflight');
});

test('failed coding workflows retain bound drafts without accepted results or source publication', async () => {
  const { platform, controller } = await coding();
  const failedJob = platform.stored!.state.job!;
  platform.finish({ outcome: 'blocked', summary: 'Partial draft before timeout', changes: [{ path: 'apps/draft.js', content: 'draft' }],
    blocker: { category: 'incomplete_work', scope: 'task', paths: [], constraint: 'Time limit', diagnostics: [], remedies: ['Continue'] } }, 'failure');
  await controller.tick(123);
  assert.equal(platform.changed, 0);
  assert.notEqual(platform.stored!.state.job!.id, failedJob.id);
  assert.equal(platform.stored!.state.headSha, failedJob.inputSha);
  assert.deepEqual(platform.stored!.state.recoveries![0]!.checkpoint!.changes, [{ path: 'apps/draft.js', content: 'draft' }]);
  assert.equal(platform.stored!.state.usageHistory!.find(item => item.job.id === failedJob.id)!.acceptedResult, undefined);
});

test('baseline maintenance proposals require an exact patch hash and explicit maintainer publication', async () => {
  const { platform, controller } = await coding();
  platform.immutableTests = ['test/existing.test.ts'];
  platform.finish({ outcome: 'blocked', blocker: { category: 'candidate_defect', scope: 'repository', paths: platform.immutableTests,
    constraint: 'Scanner finding in baseline', diagnostics: [{ tool: 'codeql', path: platform.immutableTests[0]!, message: 'Finding' }],
    remedies: ['Prepare a baseline repair'] } });
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.stage, 'maintain');
  platform.finish({ maintenanceChanges: [{ path: platform.immutableTests[0]!, content: 'fixed assertion' }] });
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.changed, 0);
  assert.equal(platform.maintenancePublished, 0);
  const recovery = platform.stored!.state.recoveries![0]!;
  platform.reply(`/sdlc propose-maintenance ${recovery.id} ${recovery.maintenance!.hash}`);
  await controller.tick(123);
  assert.equal(platform.maintenancePublished, 0);
  platform.reply(`/sdlc propose-maintenance ${recovery.id} ${'f'.repeat(64)}`, 'maintainer');
  await controller.tick(123);
  assert.equal(platform.maintenancePublished, 0);
  platform.reply(`/sdlc propose-maintenance ${recovery.id} ${recovery.maintenance!.hash}`, 'maintainer');
  await controller.tick(123);
  assert.equal(platform.maintenancePublished, 1);
  await controller.tick(123);
  assert.equal(platform.maintenancePublished, 1);
  assert.equal(platform.stored!.state.recoveries![0]!.maintenancePr, 127);
});

test('dependency preflight can request approved repair but cannot start application code before rescanning', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, { ...policy, preflight: true });
  await controller.tick(123, intake(platform));
  platform.finish();
  await controller.tick(123);
  const vendorPath = 'apps/vendor/lib.js';
  platform.finish({ plan: 'Use the pinned dependency and allow security repairs', planPolicy: {
    allowTaskSplits: false, vendorSecurityPatches: [vendorPath], dependencies: [{ id: 'library', package: 'library', license: 'MIT', variants: [{
      version: '1.0.0', files: [
        { path: vendorPath, archivePath: 'package/lib.js', role: 'runtime', sha256: fileDigest('upstream') },
        { path: 'apps/vendor/LICENSE', archivePath: 'package/LICENSE', role: 'license', sha256: fileDigest('license') },
      ],
    }] }],
  } });
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.purpose, 'dependency_preflight');
  platform.finish({ outcome: 'changes_requested', blocker: { category: 'candidate_defect', scope: 'repository', paths: [vendorPath],
    constraint: 'CodeQL finding', diagnostics: [{ tool: 'codeql', path: vendorPath, ruleId: 'js/incomplete-sanitization', message: 'Finding' }],
    remedies: ['Repair after approval'] } }, 'failure');
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_approval');
  assert.equal(platform.stored!.state.job, undefined);
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.purpose, 'dependency_repair');
  platform.finish({ changes: [{ path: vendorPath, content: 'patched' }] });
  await controller.tick(123);
  assert.equal(platform.stored!.state.preflight!.kind, 'installed');
  assert.equal(platform.stored!.state.job!.stage, 'scan');
  assert.equal(platform.stored!.state.dependencyPatches![0]!.patchedSha256, fileDigest('patched'));
  platform.finish();
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.stage, 'decompose');
  assert.equal(platform.stored!.state.vendorRepair, undefined);
  assert.deepEqual(platform.stored!.state.evidence, []);
});

test('stale amendment proposals can be replaced without reusing a version or losing source', async () => {
  const { platform, controller } = await coding();
  platform.reply('/sdlc amend First proposed repair.');
  await controller.tick(123);
  platform.finish({ plan: 'First proposed amendment.' });
  await controller.tick(123);
  const source = platform.stored!.state.headSha;
  platform.baselineSha = 'b'.repeat(40);
  platform.trustedChange = true;
  platform.reply('/sdlc amend Updated baseline with the same retained feature.', 'maintainer');
  await controller.tick(123);
  platform.finish({ plan: 'Replacement amendment.' });
  await controller.tick(123);
  assert.equal(platform.stored!.state.amendment!.version, 3);
  assert.equal(platform.stored!.state.amendment!.plan!.version, 3);
  assert.equal(platform.stored!.state.headSha, source);
  platform.reply('/sdlc approve-amendment v2', 'maintainer');
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_amendment');
});

test('approval conflicts automatically prepare an amendment but never approve their own remedy', async () => {
  const { platform, controller } = await coding();
  const head = platform.stored!.state.headSha;
  const oldApproval = platform.stored!.state.approval;
  platform.finish({ outcome: 'blocked', blocker: { category: 'approval_conflict', scope: 'repository',
    paths: ['apps/vendor/library.js'], constraint: 'The approved dependency pin prevents the scanner fix', diagnostics: [],
    remedies: ['Ask for an exact vendor security-patch permission'] } });
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.purpose, 'amendment');
  assert.equal(platform.stored!.state.headSha, head);
  assert.deepEqual(platform.stored!.state.approval, oldApproval);
  platform.finish({ plan: 'Proposed explicit security patch authority.' });
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_amendment');
  assert.equal(platform.integrations, 0);
  assert.deepEqual(platform.stored!.state.approval, oldApproval);
});

test('malformed recovery splits consume bounded failures instead of repeating collection forever', async () => {
  const { platform, controller } = await coding();
  for (let attempt = 0; attempt < policy.maxJobAttempts; attempt += 1) {
    platform.finish({ outcome: 'blocked', blocker: { category: 'incomplete_work', scope: 'task', paths: [],
      constraint: 'More work', diagnostics: [], remedies: ['Split'] }, split: [
      { id: 'one', description: 'First', acceptanceIndexes: [0] }, { id: 'two', description: 'Second', acceptanceIndexes: [0] },
    ] });
    await controller.tick(123);
  }
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.stored!.state.failures, policy.maxJobAttempts);
});

test('superseding a trusted-baseline amendment cannot remove its maintainer approval requirement', async () => {
  const { platform, controller } = await coding();
  platform.baselineSha = 'b'.repeat(40);
  platform.trustedChange = true;
  platform.reply('/sdlc amend Adopt the repaired trusted baseline.', 'maintainer');
  await controller.tick(123);
  platform.finish({ plan: 'Trusted-baseline amendment.' });
  await controller.tick(123);
  platform.reply('/sdlc amend Same baseline with different wording.');
  await controller.tick(123);
  assert.equal(platform.stored!.state.amendment!.version, 2);
  assert.equal(platform.stored!.state.amendment!.requiredMaintainer, true);
  platform.reply('/sdlc approve-amendment v2');
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_amendment');
  platform.reply('/sdlc amend Replace the first proposal explicitly.', 'maintainer');
  await controller.tick(123);
  platform.finish({ plan: 'Replacement trusted-baseline amendment.' });
  await controller.tick(123);
  assert.equal(platform.stored!.state.amendment!.requiredMaintainer, true);
  platform.reply('/sdlc revise Start a fresh plan.', 'maintainer');
  await controller.tick(123);
  platform.finish({ plan: 'Fresh full-revision plan.' });
  await controller.tick(123);
  assert.equal(platform.stored!.state.plan!.version, 4);
  assert.equal(platform.stored!.state.branch, 'agentic/epic-123-v4');
});

test('authorized maintenance publication retries after a lost response without a second command', async () => {
  const { platform, controller } = await coding();
  platform.immutableTests = ['test/existing.test.ts'];
  platform.finish({ outcome: 'blocked', blocker: { category: 'baseline_defect', scope: 'repository', paths: platform.immutableTests,
    constraint: 'Immutable baseline', diagnostics: [], remedies: ['Propose repair'] } });
  await controller.tick(123);
  platform.finish({ maintenanceChanges: [{ path: platform.immutableTests[0]!, content: 'fixed' }] });
  await controller.tick(123);
  const recovery = platform.stored!.state.recoveries![0]!;
  platform.reply(`/sdlc propose-maintenance ${recovery.id} ${recovery.maintenance!.hash}`, 'maintainer');
  let calls = 0;
  platform.publishMaintenance = async () => {
    calls += 1;
    if (calls === 1) throw new Error('Lost publication response');
    return 127;
  };
  await assert.rejects(controller.tick(123), /Lost publication/);
  assert.equal(platform.stored!.state.recoveries![0]!.maintenanceAuthorization!.hash, recovery.maintenance!.hash);
  await controller.tick(123);
  assert.equal(platform.stored!.state.recoveries![0]!.maintenancePr, 127);
  await controller.tick(123);
  assert.equal(calls, 2);
});

test('approved execution splits run each step before marking the original task complete', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, policy);
  await controller.tick(123, intake(platform));
  platform.finish({ plan: 'Implement both accepted outcomes', planPolicy: {
    allowTaskSplits: true, vendorSecurityPatches: [], dependencies: [],
  } });
  await controller.tick(123);
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  platform.finish({ tasks: [{ id: 'first', title: 'Feature', description: 'Implement feature',
    acceptance: ['Happy path works', 'Invalid input rejected'], dependsOn: [] }] });
  await controller.tick(123);
  platform.finish({ outcome: 'blocked', blocker: { category: 'incomplete_work', scope: 'task', paths: [],
    constraint: 'Task needs smaller execution steps', diagnostics: [], remedies: ['Split the same acceptance criteria'] }, split: [
    { id: 'happy-path', description: 'Implement happy path', acceptanceIndexes: [0] },
    { id: 'invalid-input', description: 'Implement invalid input rejection', acceptanceIndexes: [1] },
  ] });
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.stepId, 'happy-path');
  platform.finish({ changes: [{ path: 'apps/feature.js', content: 'happy path' }] });
  await controller.tick(123);
  assert.equal(platform.stored!.state.tasks[0]!.completed, false);
  assert.equal(platform.stored!.state.job!.stepId, 'invalid-input');
  platform.finish({ changes: [{ path: 'apps/feature.js', content: 'both paths' }] });
  await controller.tick(123);
  assert.equal(platform.stored!.state.tasks[0]!.completed, true);
  assert.equal(platform.stored!.state.tasks.length, 1);
  assert.equal(platform.stored!.state.job!.stage, 'scan');
});

test('legacy waiting and terminal lifecycles are migrated once without restarting work', async () => {
  for (const phase of ['awaiting_approval', 'paused', 'pr_open', 'merged', 'cancelled'] as const) {
    const { platform, controller } = await planned();
    const state = platform.stored!.state;
    delete state.usageHistory;
    delete state.planVersion;
    state.phase = phase;
    if (phase === 'pr_open') state.prNumber = 126;
    platform.raw = JSON.stringify({ ...state, schemaVersion: 1, spend: undefined });
    const version = Number(platform.version);
    const dispatched = platform.dispatched.length;
    // A finished record also saves its quiescent mark once, after the final status write.
    const writes = phase === 'merged' || phase === 'cancelled' ? 2 : 1;
    await controller.tick(123);
    assert.deepEqual(platform.stored!.state, { ...state, spend: {
      runs: 0, runnerMs: 0, credits: 0, nearLimit: 0, preempted: 0, historyComplete: false,
    }, ...writes === 2 ? { quiescent: true } : {} });
    assert.match(platform.outputs.get('status')!, /Recorded cost \(earlier costs unavailable\)/);
    assert.equal(Number(platform.version), version + writes);
    await controller.tick(123);
    assert.equal(Number(platform.version), version + writes);
    assert.equal(platform.dispatched.length, dispatched);
    assert.equal(platform.published, 0);
  }
});

test('controller persists migration before PR effects and retries a failed state write', async () => {
  const { platform, controller } = await planned();
  const state = platform.stored!.state;
  delete state.usageHistory;
  delete state.planVersion;
  state.phase = 'pr_open';
  state.prNumber = 126;
  const legacy = JSON.stringify({ ...state, schemaVersion: 1, spend: undefined });
  platform.raw = legacy;
  platform.outputs.clear();
  let inspected = 0;
  platform.pullRequest = async () => { inspected += 1; return 'open'; };
  platform.saveFailure = new Error('Interrupted migration');
  await assert.rejects(controller.tick(123), /Interrupted migration/);
  assert.equal(platform.raw, legacy);
  assert.equal(inspected, 0);
  assert.equal(platform.outputs.size, 0);
  platform.saveFailure = undefined;
  await controller.tick(123);
  assert.equal(platform.stored!.state.schemaVersion, 2);
  assert.equal(inspected, 1);
  assert.equal(platform.published, 0);
});

test('migrating a legacy plan does not authorize an untrusted approval command', async () => {
  const { platform, controller } = await planned();
  const state = platform.stored!.state;
  delete state.usageHistory;
  delete state.planVersion;
  platform.raw = JSON.stringify({ ...state, schemaVersion: 1, spend: undefined });
  const dispatched = platform.dispatched.length;
  platform.reply('/sdlc approve v1', 'stranger');
  await controller.tick(123);
  assert.equal(platform.stored!.state.schemaVersion, 2);
  assert.equal(platform.stored!.state.phase, 'awaiting_approval');
  assert.equal(platform.stored!.state.approval, undefined);
  assert.deepEqual(platform.stored!.state.plan, state.plan);
  assert.equal(platform.dispatched.length, dispatched);
  assert.equal(platform.published, 0);
  assert.match(platform.outputs.get('comment:1')!, /only the requester or a repository maintainer/);
});

test('legacy migration cannot bypass the trusted-revision gate or accept an old job', async () => {
  const { platform, controller } = await coding();
  const state = platform.stored!.state;
  delete state.usageHistory;
  delete state.planVersion;
  const job = state.job!;
  platform.raw = JSON.stringify({ ...state, schemaVersion: 1, spend: undefined });
  platform.baselineSha = 'b'.repeat(40);
  platform.trustedChange = true;
  platform.runs.set(job.id, { id: 50, status: 'in_progress', conclusion: null, url: 'https://github.com/run/50' });
  const dispatched = platform.dispatched.length;
  await controller.tick(123);
  assert.equal(platform.stored!.state.schemaVersion, 2);
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.stored!.state.job, undefined);
  assert.equal(platform.stored!.state.controlSha, state.controlSha);
  assert.deepEqual(platform.stored!.state.approval, state.approval);
  assert.deepEqual(platform.cancelled, [50]);
  assert.match(platform.stored!.state.error!, /trusted revision changed/);
  platform.runs.set(job.id, { id: 50, status: 'completed', conclusion: 'success', url: 'https://github.com/run/50' });
  platform.reports.set(50, { jobId: job.id, inputSha: job.inputSha, outcome: 'pass', summary: 'Late result',
    changes: [{ path: 'feature.txt', content: 'Must not be applied' }] });
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.dispatched.length, dispatched);
  assert.equal(platform.changed, 0);
  assert.equal(platform.published, 0);
  assert.equal(platform.charged.filter(runId => runId === 50).length, 1);
  assert.equal(platform.stored!.state.spend.historyComplete, false);
  assert.equal(platform.stored!.state.pendingCosts, undefined);
});

test('controller entry point isolates corrupt state and migrates closed issues idempotently', () => {
  const legacy = { ...createLifecycle(1, 'requester', 'Feature', baseSha), phase: 'cancelled', schemaVersion: 1, spend: null };
  const valid = { ...createLifecycle(2, 'requester', 'Feature', baseSha), phase: 'cancelled', schemaVersion: 1, spend: undefined };
  const current = { ...createLifecycle(3, 'requester', 'Feature', baseSha), phase: 'merged' };
  const fixture = controllerProcessFixture({ 1: legacy, 2: valid, 3: current });
  try {
    let requests = 0;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = fixture.execute();
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Issue #1:/);
      assert.match(result.stderr, /spend/);
      assert.doesNotMatch(result.stderr, /Unexpected|Issue #[23]:/);
      assert.match(result.stdout, /Reconciled issue #2/);
      assert.match(result.stdout, /Reconciled issue #3/);
      const saved = fixture.read();
      assert.deepEqual(saved.states['1'], legacy);
      assert.deepEqual(saved.states['2'], { ...migrateLifecycle(JSON.parse(JSON.stringify(valid))), quiescent: true });
      assert.deepEqual(saved.states['3'], { ...current, quiescent: true });
      assert.deepEqual(saved.writes, [
        'PUT /repos/owner/repo/contents/issues/2.json',
        'POST /repos/owner/repo/issues/2/comments', 'PUT /repos/owner/repo/contents/issues/2.json',
        'POST /repos/owner/repo/issues/3/comments', 'PUT /repos/owner/repo/contents/issues/3.json',
      ]);
      assert.match(saved.comments['2'][0].body, /earlier costs unavailable/);
      // A quiescent record costs one state read: no issue, comment, or PR request follows it.
      if (attempt === 1) {
        assert.deepEqual(saved.requests.slice(requests).filter((request: string) => /\/issues\/[23]\b/.test(request)), [
          'GET /repos/owner/repo/contents/issues/2.json', 'GET /repos/owner/repo/contents/issues/3.json',
        ]);
      }
      requests = saved.requests.length;
    }
    const selected = fixture.execute({ SDLC_ISSUE: '2' });
    assert.equal(selected.status, 0, selected.stderr);
    assert.equal(selected.stdout.trim(), 'Reconciled issue #2');
    assert.equal(fixture.read().writes.length, 5);
  } finally { fixture.dispose(); }
});

test('controller entry point recovers a committed migration after losing its acknowledgement', () => {
  const legacy = { ...createLifecycle(1, 'requester', 'Feature', baseSha), phase: 'cancelled', schemaVersion: 1, spend: undefined };
  const fixture = controllerProcessFixture({ 1: legacy }, true);
  try {
    const interrupted = fixture.execute();
    assert.equal(interrupted.status, 1);
    assert.match(interrupted.stderr, /Lost migration acknowledgement/);
    const saved = fixture.read();
    assert.deepEqual(saved.states['1'], migrateLifecycle(JSON.parse(JSON.stringify(legacy))));
    assert.deepEqual(saved.writes, ['PUT /repos/owner/repo/contents/issues/1.json']);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const recovered = fixture.execute();
      assert.equal(recovered.status, 0, recovered.stderr);
      assert.deepEqual(fixture.read().states, { 1: { ...saved.states['1'], quiescent: true } });
      assert.deepEqual(fixture.read().writes, [
        'PUT /repos/owner/repo/contents/issues/1.json', 'POST /repos/owner/repo/issues/1/comments',
        'PUT /repos/owner/repo/contents/issues/1.json',
      ]);
    }
  } finally { fixture.dispose(); }
});

test('controller entry point rejects missing credentials and stale code before migration', () => {
  const legacy = { ...createLifecycle(1, 'requester', 'Feature', baseSha), phase: 'cancelled', schemaVersion: 1, spend: undefined };
  const fixture = controllerProcessFixture({ 1: legacy });
  try {
    const missing = fixture.execute({ GH_TOKEN: '' });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /scoped GitHub App token is required/);
    assert.deepEqual(fixture.read().requests, []);
    const stale = fixture.execute({ GITHUB_SHA: 'b'.repeat(40) });
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /Controller revision is stale/);
    assert.deepEqual(fixture.read().requests, ['GET /repos/owner/repo', 'GET /repos/owner/repo/git/ref/heads/main']);
    assert.deepEqual(fixture.read().writes, []);
    assert.deepEqual(fixture.read().states, JSON.parse(JSON.stringify({ 1: legacy })));
  } finally { fixture.dispose(); }
});

test('controller entry point selects only the issue named by each supported event', () => {
  const states = Object.fromEntries([1, 2].map(number => [number, {
    ...createLifecycle(number, 'requester', 'Feature', baseSha), phase: 'cancelled', schemaVersion: 1, spend: undefined,
  }]));
  for (const event of [
    { workflow_run: { display_title: 'SDLC 2-7' } },
    { issue: { number: 2 } },
    { action: 'labeled', label: { name: policy.label }, sender: { login: 'maintainer', type: 'User' },
      issue: { number: 2, title: 'Feature', body: '', user: { login: 'requester' } } },
  ]) {
    const fixture = controllerProcessFixture(states);
    try {
      const result = fixture.execute({}, event);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), 'Reconciled issue #2');
      assert.deepEqual(fixture.read().states['1'], JSON.parse(JSON.stringify(states['1'])));
      assert.equal(fixture.read().states['2'].schemaVersion, 2);
      assert.equal(fixture.read().states['2'].quiescent, true);
      assert.deepEqual(fixture.read().writes, [
        'PUT /repos/owner/repo/contents/issues/2.json', 'POST /repos/owner/repo/issues/2/comments',
        'PUT /repos/owner/repo/contents/issues/2.json',
      ]);
    } finally { fixture.dispose(); }
  }
});

test('controller entry point reads only the state of quiescent records and fully reconciles active ones', () => {
  const finished = (number: number, phase: 'merged' | 'cancelled') =>
    ({ ...createLifecycle(number, 'requester', 'Feature', baseSha), phase, quiescent: true });
  const active = { ...createLifecycle(3, 'requester', 'Feature', baseSha), phase: 'awaiting_approval' };
  const fixture = controllerProcessFixture({ 1: finished(1, 'merged'), 2: finished(2, 'cancelled'), 3: active });
  try {
    for (let scan = 0; scan < 3; scan += 1) {
      const result = fixture.execute();
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(result.stdout.trim().split('\n'), [1, 2, 3].map(number => `Reconciled issue #${number}`));
    }
    const saved = fixture.read();
    assert.deepEqual(saved.requests.filter((request: string) => /\/issues\/[12]\b/.test(request)), [
      'GET /repos/owner/repo/contents/issues/1.json', 'GET /repos/owner/repo/contents/issues/2.json',
      'GET /repos/owner/repo/contents/issues/1.json', 'GET /repos/owner/repo/contents/issues/2.json',
      'GET /repos/owner/repo/contents/issues/1.json', 'GET /repos/owner/repo/contents/issues/2.json',
    ]);
    // The closed issue cancels the active record; the next scan marks it quiescent, and the third reads only its state.
    assert.deepEqual(saved.writes, [
      'PUT /repos/owner/repo/contents/issues/3.json', 'POST /repos/owner/repo/issues/3/comments',
      'PUT /repos/owner/repo/contents/issues/3.json',
    ]);
    assert.deepEqual(saved.states['3'], { ...active, phase: 'cancelled', resumePhase: 'awaiting_approval', quiescent: true });
    assert.equal(saved.requests.filter((request: string) => request === 'GET /repos/owner/repo/issues/3').length, 2);
  } finally { fixture.dispose(); }
});

test('controller entry point ignores PR events before loading or migrating state', () => {
  const fixture = controllerProcessFixture({
    1: { ...createLifecycle(1, 'requester', 'Feature', baseSha), schemaVersion: 1, spend: undefined },
  });
  try {
    const result = fixture.execute({}, { issue: { number: 1, pull_request: {} } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.deepEqual(fixture.read().requests, ['GET /repos/owner/repo', 'GET /repos/owner/repo/git/ref/heads/main']);
    assert.deepEqual(fixture.read().writes, []);
    assert.equal(fixture.read().states['1'].schemaVersion, 1);
  } finally { fixture.dispose(); }
});

test('controller entry point never routes a target-qualified run to a control-repository issue', () => {
  const fixture = controllerProcessFixture({
    2: { ...createLifecycle(2, 'requester', 'Feature', baseSha), schemaVersion: 1, spend: undefined },
  });
  try {
    const result = fixture.execute({}, { workflow_run: { display_title: 'SDLC 42/2-7' } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.deepEqual(fixture.read().writes, []);
    assert.equal(fixture.read().states['2'].schemaVersion, 1);
  } finally { fixture.dispose(); }
});

test('controller entry point rejects invalid issue selections without touching saved records', () => {
  const fixture = controllerProcessFixture({
    1: { ...createLifecycle(1, 'requester', 'Feature', baseSha), schemaVersion: 1, spend: undefined },
  });
  try {
    for (const issue of ['0', '-1', 'not-a-number', '9007199254740992']) {
      const result = fixture.execute({ SDLC_ISSUE: issue });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Invalid issue number/);
      assert.deepEqual(fixture.read().writes, []);
      assert.equal(fixture.read().states['1'].schemaVersion, 1);
    }
  } finally { fixture.dispose(); }
});

test('label intake is authorized and duplicate events do not duplicate dispatch', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, policy);
  await controller.tick(123);
  assert.equal(platform.stored, undefined);
  await controller.tick(123, intake(platform, 'stranger'));
  assert.equal(platform.stored, undefined);
  await controller.tick(123, intake(platform));
  await controller.tick(123);
  assert.equal(platform.dispatched.length, 1);
});

test('an issue edit after labeling cannot replace the authorized intake snapshot', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, policy);
  const authorized = intake(platform);
  platform.input.body = 'Substituted scope';
  await controller.tick(123, authorized);
  assert.equal(platform.stored!.state.request, 'Feature\n\nImplement a feature');
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.dispatched.length, 0);
});

test('research stops for approval and only explicit authorized approval resumes', async () => {
  const { platform, controller } = await planned();
  assert.equal(platform.stored!.state.phase, 'awaiting_approval');
  platform.reply('/sdlc approve v1', 'stranger');
  await controller.tick(123);
  assert.equal(platform.dispatched.length, 1);
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.stage, 'decompose');
  await controller.tick(123);
  assert.equal(platform.dispatched.length, 2);
});

test('revision invalidates approval and rejects approval of the old version', async () => {
  const { platform, controller } = await planned();
  platform.reply('/sdlc revise Prefer a smaller implementation');
  await controller.tick(123);
  platform.finish({ plan: 'A smaller revised plan.' });
  await controller.tick(123);
  assert.equal(platform.stored!.state.plan!.version, 2);
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_approval');
  assert.match(platform.outputs.get('comment:2')!, /stale/);
});

test('complete lifecycle rescans test changes and publishes exactly one final PR', async () => {
  const { platform, controller } = await coding();
  const firstJob = platform.stored!.state.job!;
  assert.equal(platform.stored!.state.job!.taskId, 'first');
  platform.finish({ changes: [{ path: 'feature.txt', content: 'First' }] });
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.taskId, 'second');
  const firstUsage = platform.stored!.state.usageHistory!.find(record => record.job.id === firstJob.id)!;
  assert.equal(firstUsage.job.inputSha, firstJob.inputSha);
  assert.equal(firstUsage.job.taskId, 'first');
  assert.deepEqual(firstUsage.acceptedResult, { outcome: 'pass', outputSha: platform.stored!.state.headSha });
  platform.finish({ changes: [{ path: 'feature.txt', content: 'Both tasks' }] });
  await controller.tick(123);
  for (const stage of ['scan', 'security']) {
    assert.equal(platform.stored!.state.job!.stage, stage);
    platform.finish();
    await controller.tick(123);
  }
  assert.equal(platform.stored!.state.job!.stage, 'test');
  platform.finish({ changes: [{ path: 'test/feature.test.ts', content: 'A real regression test' }] });
  await controller.tick(123);
  for (const stage of ['scan', 'security', 'validate', 'document', 'review']) {
    assert.equal(platform.published, 0);
    assert.equal(platform.stored!.state.job!.stage, stage);
    platform.finish();
    await controller.tick(123);
  }
  assert.equal(platform.published, 1);
  assert.equal(platform.stored!.state.phase, 'pr_open');
  const history = platform.stored!.state.usageHistory!;
  assert.deepEqual(history.map(record => record.job.stage),
    ['research', 'decompose', 'code', 'code', 'scan', 'security', 'test', 'scan', 'security', 'validate', 'document', 'review']);
  assert.ok(history.every(record => record.acceptedResult?.outcome === 'pass'));
  assert.equal(history.find(record => record.job.stage === 'scan')!.persona, null);
  assert.deepEqual(history.find(record => record.job.id === firstJob.id), firstUsage);
  await controller.tick(123);
  assert.equal(platform.published, 1);
  platform.disposition = 'merged';
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'merged');
  assert.equal(platform.closedTasks, 1);
  await controller.tick(123);
  assert.equal(platform.closedTasks, 1);
});

test('replanning retires old tasks and checkpoints the new scope before starting another worker', async () => {
  const { platform, controller } = await coding();
  platform.reply('/sdlc revise Use the smaller alternative');
  await controller.tick(123);
  assert.deepEqual(platform.retired.sort(), [124, 125]);
  assert.equal(platform.stored!.state.approval, undefined);
  assert.deepEqual(platform.stored!.state.tasks, []);
  assert.equal(platform.stored!.state.branch, 'agentic/epic-123-v2');
  assert.equal(platform.stored!.state.job!.stage, 'research');
});

test('security findings return to coding with a bounded repair loop', async () => {
  const { platform, controller } = await coding();
  platform.finish(); await controller.tick(123);
  platform.finish({ changes: [{ path: 'feature.txt', content: 'Feature' }] }); await controller.tick(123);
  for (let attempt = 0; attempt <= policy.maxRepairs; attempt += 1) {
    platform.finish({ outcome: 'changes_requested', summary: 'Fix the vulnerable dependency' }, 'failure');
    await controller.tick(123);
    if (attempt < policy.maxRepairs) {
      assert.equal(platform.stored!.state.job!.stage, 'code');
      platform.finish(); await controller.tick(123);
    }
  }
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.published, 0);
});

test('a proven validate failure gets bounded coding repairs that see its file and line', async () => {
  const { platform, controller } = await coding();
  const validate = async () => {
    for (let step = 0; step < 6 && platform.stored!.state.job!.stage !== 'validate'; step += 1) {
      platform.finish();
      await controller.tick(123);
    }
    assert.equal(platform.stored!.state.job!.stage, 'validate');
  };
  platform.finish({ changes: [{ path: 'src/text/cut.ts', content: 'First' }] }); await controller.tick(123);
  platform.finish({ changes: [{ path: 'src/text/cut.ts', content: 'Both tasks' }] }); await controller.tick(123);
  await validate();
  const location = 'src/text/cut.ts:5 has branches coverage 87.5% (7 of 8); uncovered branches at lines 5';
  const blocker = { category: 'candidate_defect' as const, scope: 'repository' as const, paths: ['src/text/cut.ts'],
    constraint: 'Coverage policy', remedies: ['Add tests that run the uncovered branch'], diagnostics: [{ tool: 'tests' as const,
      ruleId: 'coverage.branches', path: 'src/text/cut.ts', line: 5, message: `branches coverage regressed. ${location}` }] };
  const summary = `Required checks failed or did not run: tests.\n\nTest diagnostics (untrusted check data):\n${location}`;
  platform.finish({ outcome: 'changes_requested', summary, blocker, inputSha: 'f'.repeat(40) }, 'failure');
  await controller.tick(123);
  assert.match(platform.stored!.state.error!, /Stale or unrecognized worker result/);
  assert.equal(platform.stored!.state.repairs, 0);
  await controller.tick(123);
  for (let repair = 1; repair <= policy.maxRepairs; repair += 1) {
    platform.finish({ outcome: 'changes_requested', summary, blocker }, 'failure');
    await controller.tick(123);
    const state = platform.stored!.state;
    assert.equal(state.job!.stage, 'code');
    assert.equal(state.repairs, repair);
    assert.ok(state.job!.feedback.includes(location));
    assert.match(platform.outputs.get(`recovery:${state.recoveries!.at(-1)!.id}`)!,
      /Category: \*\*candidate_defect\*\*\. Action: \*\*repair\*\*\. Status: \*\*active\*\*[\s\S]*src\/text\/cut\.ts:5 has branches/);
    platform.finish({ changes: [{ path: 'src/text/cut.ts', content: `Repair ${repair}` }] });
    await controller.tick(123);
    await validate();
  }
  platform.finish({ outcome: 'changes_requested', summary, blocker }, 'failure');
  await controller.tick(123);
  const state = platform.stored!.state;
  assert.equal(state.phase, 'blocked');
  assert.equal(state.repairs, policy.maxRepairs);
  assert.equal(state.recoveries!.at(-1)!.status, 'exhausted');
  assert.ok(state.error!.includes(location));
  assert.equal(platform.published, 0);
});

test('a failed audit asks for lockfile maintenance and a secret finding waits for a maintainer, never a rerun', async () => {
  const advisory = 'critical GHSA-ghv9-86vm-4v8m in cross-spawn >=7.0.0 <7.1.0 at node_modules/cross-spawn: Command injection';
  const audit = { category: 'candidate_defect' as const, scope: 'repository' as const, paths: ['package-lock.json'],
    constraint: 'The dependency audit must find no high or critical vulnerabilities', remedies: ['Update the vulnerable packages'],
    diagnostics: [{ tool: 'audit' as const, ruleId: 'GHSA-ghv9-86vm-4v8m', path: 'package-lock.json', message: advisory }] };
  const credential = 'Potential github-pat credential at src/config.ts:3';
  const secret = { category: 'capability_gap' as const, scope: 'repository' as const, paths: ['src/config.ts'],
    constraint: 'Secret scanning must find no credentials in the scanned source', remedies: ['Revoke or rotate each exposed credential'],
    diagnostics: [{ tool: 'secrets' as const, ruleId: 'github-pat', path: 'src/config.ts', line: 3, message: credential }] };
  const preflight = async () => {
    const platform = new FakePlatform();
    const controller = new Controller(platform, { ...policy, preflight: true });
    await controller.tick(123, intake(platform));
    return { platform, controller };
  };
  const scan = async () => {
    const started = await coding();
    started.platform.finish({ changes: [{ path: 'src/text/cut.ts', content: 'First' }] }); await started.controller.tick(123);
    started.platform.finish({ changes: [{ path: 'src/text/cut.ts', content: 'Both tasks' }] }); await started.controller.tick(123);
    assert.equal(started.platform.stored!.state.job!.stage, 'scan');
    return started;
  };
  // The pilot's baseline audit failure, then the same finding in a candidate scan: the lockfile is protected in both.
  for (const start of [preflight, scan]) {
    for (const [blocker, text] of [[audit, advisory], [secret, credential]] as const) {
      const { platform, controller } = await start();
      platform.finish({ outcome: 'changes_requested', blocker,
        summary: `Required checks failed or did not run: security.\n\nSecurity scan diagnostics (untrusted scanner data):\n${text}` }, 'failure');
      await controller.tick(123);
      const state = platform.stored!.state;
      const recovery = state.recoveries!.at(-1)!;
      assert.deepEqual([recovery.status, recovery.attempts, state.repairs], ['waiting_maintainer', 0, 0]);
      const comment = platform.outputs.get(`recovery:${recovery.id}`)!;
      assert.ok(comment.includes(text));
      if (blocker === audit) {
        assert.deepEqual([recovery.blocker.category, recovery.action, state.phase], ['baseline_defect', 'maintain', 'maintaining']);
        assert.equal(state.job!.stage, 'maintain');
        assert.ok(state.job!.feedback.includes('GHSA-ghv9-86vm-4v8m'));
        assert.match(comment, /Category: \*\*baseline_defect\*\*\. Action: \*\*maintain\*\*\. Status: \*\*waiting_maintainer\*\*/);
      } else {
        assert.deepEqual([recovery.blocker.category, recovery.action, state.phase], ['capability_gap', 'prerequisite', 'blocked']);
        assert.equal(state.job, undefined);
        assert.equal(state.maintenanceRecovery, undefined);
        platform.reply('/sdlc retry', 'maintainer');
        await controller.tick(123);
        assert.equal(platform.stored!.state.job, undefined);
        assert.equal(platform.stored!.state.phase, 'blocked');
      }
    }
  }
});

test('a secret finding in staged dependency files tries the next alternative and never becomes a vendor repair', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, { ...policy, preflight: true });
  await controller.tick(123, intake(platform));
  platform.finish();
  await controller.tick(123);
  const vendorPath = 'apps/vendor/lib.js';
  const variant = (version: string) => ({ version, files: [
    { path: vendorPath, archivePath: 'package/lib.js', role: 'runtime' as const, sha256: fileDigest(version) },
    { path: 'apps/vendor/LICENSE', archivePath: 'package/LICENSE', role: 'license' as const, sha256: fileDigest('license') },
  ] });
  // The patch permission names the file, but it covers only CodeQL findings.
  platform.finish({ plan: 'Use the pinned dependency', planPolicy: { allowTaskSplits: false, vendorSecurityPatches: [vendorPath],
    dependencies: [{ id: 'library', package: 'library', license: 'MIT', variants: [variant('1.0.0'), variant('1.0.1')] }] } });
  await controller.tick(123);
  const secret = { outcome: 'changes_requested' as const, blocker: { category: 'capability_gap' as const, scope: 'repository' as const,
    paths: [vendorPath], constraint: 'Secret scanning must find no credentials in the scanned source', remedies: ['Revoke or rotate'],
    diagnostics: [{ tool: 'secrets' as const, ruleId: 'generic-api-key', path: vendorPath, line: 3,
      message: `Potential generic-api-key credential at ${vendorPath}:3` }] } };
  platform.finish(secret, 'failure');
  await controller.tick(123);
  assert.equal(platform.stored!.state.dependencyChoices!.library, 1);
  assert.equal(platform.stored!.state.job!.purpose, 'dependency_preflight');
  platform.finish(secret, 'failure');
  await controller.tick(123);
  const state = platform.stored!.state;
  const recovery = state.recoveries!.at(-1)!;
  assert.deepEqual([recovery.blocker.category, recovery.action, recovery.status, state.phase],
    ['approval_conflict', 'amend', 'waiting_approval', 'blocked']);
  assert.deepEqual([state.vendorRepair, state.job, state.repairs], [undefined, undefined, 0]);
});

test('a secret report that names another file, or cannot place each finding, waits for a maintainer in a dependency preflight',
  async () => {
    const vendorPath = 'apps/vendor/lib.js';
    const variant = (version: string) => ({ version, files: [
      { path: vendorPath, archivePath: 'package/lib.js', role: 'runtime' as const, sha256: fileDigest(version) },
      { path: 'apps/vendor/LICENSE', archivePath: 'package/LICENSE', role: 'license' as const, sha256: fileDigest('license') },
    ] });
    const staged = { tool: 'secrets' as const, ruleId: 'generic-api-key', path: vendorPath, line: 3,
      message: `Potential generic-api-key credential at ${vendorPath}:3` };
    // An application credential next to a staged one, a finding outside the scanned directory, an unlisted finding,
    // a path that no diagnostic names, and a report without diagnostics.
    for (const [paths, diagnostics] of [
      [[vendorPath, 'src/config.ts'], [staged, { tool: 'secrets' as const, ruleId: 'github-pat', path: 'src/config.ts', line: 2,
        message: 'Potential github-pat credential at src/config.ts:2' }]],
      [[vendorPath], [staged, { tool: 'secrets' as const, ruleId: 'private-key', message: 'Potential private-key credential' }]],
      [[vendorPath], [staged, { tool: 'secrets' as const, message: '1 more potential credential not listed, so their files are not known' }]],
      [[vendorPath, 'src/config.ts'], [staged]],
      [[vendorPath], []],
    ] as const) {
      const platform = new FakePlatform();
      const controller = new Controller(platform, { ...policy, preflight: true });
      await controller.tick(123, intake(platform));
      platform.finish();
      await controller.tick(123);
      platform.finish({ plan: 'Use the pinned dependency', planPolicy: { allowTaskSplits: false, vendorSecurityPatches: [vendorPath],
        dependencies: [{ id: 'library', package: 'library', license: 'MIT', variants: [variant('1.0.0'), variant('1.0.1')] }] } });
      await controller.tick(123);
      platform.finish({ outcome: 'changes_requested', blocker: { category: 'capability_gap', scope: 'repository', paths: [...paths],
        constraint: 'Secret scanning must find no credentials in the scanned source', remedies: ['Revoke or rotate'],
        diagnostics: [...diagnostics] } }, 'failure');
      await controller.tick(123);
      const state = platform.stored!.state;
      const recovery = state.recoveries!.at(-1)!;
      const label = JSON.stringify([paths, diagnostics.length]);
      assert.equal(state.dependencyChoices?.library, undefined, label);
      assert.deepEqual([recovery.blocker.category, recovery.action, recovery.status, state.phase, state.job],
        ['capability_gap', 'prerequisite', 'waiting_maintainer', 'blocked', undefined], label);
    }
  });

test('the next dependency alternative is a new preflight input, so its unexplained failure reruns within the budget', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, { ...policy, preflight: true });
  await controller.tick(123, intake(platform));
  platform.finish();
  await controller.tick(123);
  const vendorPath = 'apps/vendor/lib.js';
  const variant = (version: string) => ({ version, files: [
    { path: vendorPath, archivePath: 'package/lib.js', role: 'runtime' as const, sha256: fileDigest(version) },
    { path: 'apps/vendor/LICENSE', archivePath: 'package/LICENSE', role: 'license' as const, sha256: fileDigest('license') },
  ] });
  platform.finish({ plan: 'Use the pinned dependency', planPolicy: { allowTaskSplits: false, vendorSecurityPatches: [],
    dependencies: [{ id: 'library', package: 'library', license: 'MIT', variants: [variant('1.0.0'), variant('1.0.1')] }] } });
  await controller.tick(123);
  const unexplained = { outcome: 'changes_requested' as const, blocker: { category: 'incomplete_work' as const,
    scope: 'repository' as const, paths: [], constraint: 'Required deterministic checks have not completed successfully',
    diagnostics: [{ tool: 'platform' as const, message: 'codeql: failure' }], remedies: ['Inspect the failed check'] } };
  const status = () => {
    const state = platform.stored!.state;
    const recovery = state.recoveries!.find(item => item.action === 'continue')!;
    return [state.dependencyChoices?.library ?? 0, recovery.status, recovery.attempts, state.phase, state.job?.purpose];
  };
  platform.finish(unexplained, 'failure');
  await controller.tick(123);
  assert.deepEqual(status(), [0, 'active', 1, 'preflighting', 'dependency_preflight']);
  // The rerun finds a defect in the staged file, so the controller selects the next alternative with the same source.
  platform.finish({ outcome: 'changes_requested', blocker: { category: 'candidate_defect', scope: 'repository', paths: [vendorPath],
    constraint: 'CodeQL finding', diagnostics: [{ tool: 'codeql', path: vendorPath, ruleId: 'js/incomplete-sanitization',
      message: 'Finding' }], remedies: ['Use the next alternative'] } }, 'failure');
  await controller.tick(123);
  assert.deepEqual(status(), [1, 'active', 1, 'preflighting', 'dependency_preflight']);
  platform.finish(unexplained, 'failure');
  await controller.tick(123);
  assert.deepEqual(status(), [1, 'active', 2, 'preflighting', 'dependency_preflight']);
  // An identical input, or the shared attempt budget, still stops the reruns.
  platform.finish(unexplained, 'failure');
  await controller.tick(123);
  assert.deepEqual(status(), [1, 'exhausted', 2, 'blocked', undefined]);
});

test('late review findings invalidate evidence and force every gate after a no-change repair', async () => {
  const { platform, controller } = await coding();
  platform.finish({ changes: [{ path: 'feature.txt', content: 'First' }] });
  await controller.tick(123);
  platform.finish({ changes: [{ path: 'feature.txt', content: 'Complete' }] });
  await controller.tick(123);
  for (const stage of ['scan', 'security', 'test', 'validate', 'document']) {
    assert.equal(platform.stored!.state.job!.stage, stage);
    platform.finish();
    await controller.tick(123);
  }
  assert.equal(platform.stored!.state.job!.stage, 'review');
  assert.deepEqual(platform.stored!.state.evidence.map(item => item.stage),
    ['scan', 'security', 'test', 'validate', 'document']);
  platform.finish({ outcome: 'changes_requested', summary: 'Repair the late review finding' });
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.stage, 'code');
  assert.deepEqual(platform.stored!.state.evidence, []);
  assert.equal(platform.published, 0);

  platform.finish();
  await controller.tick(123);
  const rerun: string[] = [];
  for (const stage of ['scan', 'security', 'test', 'validate', 'document', 'review']) {
    assert.equal(platform.stored!.state.job!.stage, stage);
    rerun.push(platform.stored!.state.job!.stage);
    platform.finish();
    await controller.tick(123);
    if (stage !== 'review') assert.equal(platform.published, 0);
  }
  assert.deepEqual(rerun, ['scan', 'security', 'test', 'validate', 'document', 'review']);
  assert.equal(platform.published, 1);
});

test('documentation changes invalidate gate evidence and re-verify before review', async () => {
  const { platform, controller } = await coding();
  platform.finish({ changes: [{ path: 'feature.txt', content: 'First' }] });
  await controller.tick(123);
  platform.finish({ changes: [{ path: 'feature.txt', content: 'Both tasks' }] });
  await controller.tick(123);
  for (const stage of ['scan', 'security', 'test', 'validate']) {
    assert.equal(platform.stored!.state.job!.stage, stage);
    platform.finish();
    await controller.tick(123);
  }
  assert.equal(platform.stored!.state.job!.stage, 'document');
  platform.finish({ changes: [{ path: 'docs/architecture.md', content: 'Documented behaviour' }] });
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'scanning');
  assert.deepEqual(platform.stored!.state.evidence.map(item => item.stage), ['document']);
  for (const stage of ['scan', 'security', 'test', 'validate', 'document']) {
    assert.equal(platform.stored!.state.job!.stage, stage);
    assert.equal(platform.published, 0);
    platform.finish();
    await controller.tick(123);
  }
  assert.equal(platform.stored!.state.job!.stage, 'review');
  platform.finish();
  await controller.tick(123);
  assert.equal(platform.published, 1);
});

test('every completed run is charged once, including one the credit limiter pre-empted', async () => {
  const { platform, controller } = await coding();
  const before = platform.stored!.state.spend;
  assert.ok(before.runs > 0, 'earlier stages must already be charged');

  const nearLimitCredits = policy.maxJobCredits * 0.95;
  const preemptedCredits = policy.maxJobCredits + 5;
  platform.costs = [{ runnerMs: 120_000, credits: nearLimitCredits, preempted: false }];
  platform.finish({ changes: [{ path: 'feature.txt', content: 'First' }] });
  await controller.tick(123);
  assert.equal(platform.stored!.state.spend.nearLimit, 1);
  assert.equal(platform.stored!.state.spend.preempted, 0);

  platform.costs = [{ runnerMs: 30_000, credits: preemptedCredits, preempted: true }];
  platform.finish({ changes: [{ path: 'feature.txt', content: 'Both' }] });
  await controller.tick(123);
  const spend = platform.stored!.state.spend;
  assert.equal(spend.preempted, 1);
  assert.equal(spend.nearLimit, 1, 'a pre-empted run must not also count as near the limit');
  assert.equal(spend.credits, before.credits + nearLimitCredits + preemptedCredits);
  assert.equal(spend.runnerMs, before.runnerMs + 150_000);

  const charged = platform.charged.length;
  await controller.tick(123);
  assert.equal(platform.charged.length, charged, 'a run is charged once, not once per tick');
  assert.doesNotMatch(platform.outputs.get('status')!, /earlier costs unavailable/);
});

test('cancelled, paused, and superseded jobs settle costs after reload without accepting their results', async () => {
  for (const command of ['/sdlc cancel', '/sdlc pause', '/sdlc revise Use a smaller plan']) {
    const { platform } = await coding();
    const before = platform.stored!.state;
    const job = before.job!;
    const run = { id: 40, status: 'in_progress', conclusion: null, url: 'https://github.com/owner/repo/actions/runs/40' };
    platform.runs.set(job.id, run);
    platform.reply(command);
    await new Controller(platform, policy).tick(123);
    const interrupted = platform.stored!.state;
    assert.notEqual(interrupted.job?.id, job.id);
    assert.equal(interrupted.pendingCosts!.length, 1);
    assert.equal(interrupted.pendingCosts![0]!.job.inputSha, job.inputSha);
    assert.equal(interrupted.pendingCosts![0]!.job.controlSha, job.controlSha);
    assert.equal(interrupted.pendingCosts![0]!.job.planHash, job.planHash);
    assert.match(platform.outputs.get('status')!, /Pending cost collection: 1 job\(s\), excluded from these totals/);
    platform.runs.set(job.id, { ...run, status: 'completed', conclusion: 'success' });
    platform.reports.set(run.id, { jobId: job.id, inputSha: job.inputSha, outcome: 'pass', summary: 'Old work',
      changes: [{ path: 'feature.txt', content: 'Must never be accepted' }] });
    platform.costs = [{ runnerMs: 120_000, credits: 42, preempted: false, models: ['claude-sonnet-4.6'] }];
    platform.report = async () => { throw new Error('Accounting must never read old results'); };
    await new Controller(platform, policy).tick(123);
    const settled = platform.stored!.state;
    assert.deepEqual(settled.spend, { ...before.spend, runs: before.spend.runs + 1,
      runnerMs: before.spend.runnerMs + 120_000, credits: before.spend.credits + 42, models: ['claude-sonnet-4.6'] });
    assert.match(platform.outputs.get('status')!, /Observed agent models: `claude-sonnet-4\.6`/);
    assert.equal(settled.pendingCosts, undefined);
    assert.equal(settled.phase, interrupted.phase);
    assert.deepEqual(settled.job, interrupted.job);
    assert.deepEqual(settled.approval, interrupted.approval);
    assert.deepEqual(settled.evidence, interrupted.evidence);
    assert.equal(platform.changed, 0);
    assert.equal(platform.published, 0);
    const usage = settled.usageHistory!.find(record => record.job.id === job.id)!;
    assert.deepEqual(usage.job, { id: job.id, stage: job.stage, taskId: job.taskId, attempt: job.attempt,
      inputSha: job.inputSha, controlSha: job.controlSha, planHash: job.planHash, createdAt: job.createdAt, runId: run.id });
    assert.equal(usage.persona, 'sdlc-code');
    assert.deepEqual(usage.observed?.models, ['claude-sonnet-4.6']);
    assert.equal(usage.acceptedResult, undefined);
    await new Controller(platform, policy).tick(123);
    assert.deepEqual(platform.stored!.state.spend, settled.spend);
    assert.deepEqual(platform.stored!.state.usageHistory, settled.usageHistory);
    assert.equal(platform.charged.filter(runId => runId === run.id).length, 1);
  }
});

test('late receipts recover after a stage advances or its result retries, with exactly one tally update', async () => {
  for (const retryResult of [false, true]) {
    const { platform } = await coding();
    const before = platform.stored!.state;
    const job = before.job!;
    platform.finish();
    const run = platform.runs.get(job.id)!;
    platform.costs = [{ runnerMs: 60_000, credits: null, preempted: null, models: ['gpt-5.4'] }];
    if (retryResult) platform.reportFailure = new RetryablePlatformError('Result is not yet visible');
    const first = new Controller(platform, policy).tick(123);
    if (retryResult) await assert.rejects(first, /Result is not yet visible/);
    else await first;
    assert.deepEqual(platform.stored!.state.spend, before.spend);
    assert.equal(platform.stored!.state.pendingCosts!.length, 1);
    assert.equal(platform.stored!.state.job?.costedRun, undefined);
    platform.reportFailure = undefined;
    platform.costs = [{ runnerMs: 120_000, credits: 42, preempted: false, creditLimit: 50 }];
    await new Controller(platform, policy).tick(123);
    const settled = platform.stored!.state;
    assert.deepEqual(settled.spend, { ...before.spend, runs: before.spend.runs + 1,
      runnerMs: before.spend.runnerMs + 120_000, credits: before.spend.credits + 42, nearLimit: before.spend.nearLimit + 1,
      models: ['gpt-5.4'] });
    assert.match(platform.outputs.get('status')!, /Observed agent models: `gpt-5\.4`/);
    assert.equal(settled.pendingCosts, undefined);
    assert.notEqual(settled.job?.id, job.id);
    const usage = settled.usageHistory!.find(record => record.job.id === job.id)!;
    assert.equal(usage.persona, 'sdlc-code');
    assert.equal(usage.job.runId, run.id);
    assert.deepEqual(usage.observed?.models, ['gpt-5.4']);
    assert.deepEqual(usage.acceptedResult, { outcome: 'pass', outputSha: job.inputSha });
    await new Controller(platform, policy).tick(123);
    assert.deepEqual(platform.stored!.state.spend, settled.spend);
    assert.deepEqual(platform.stored!.state.usageHistory, settled.usageHistory);
    assert.equal(platform.charged.filter(runId => runId === run.id).length, 2);
  }
});

test('partial receipts preserve known measurements and original caps without repairing earlier history', async () => {
  for (const historyComplete of [true, false]) {
    const { platform } = await coding();
    platform.patch(state => { state.spend.historyComplete = historyComplete; });
    const before = platform.stored!.state.spend;
    platform.finish();
    platform.costs = [{ runnerMs: 60_000, credits: 200, preempted: null, creditLimit: 250 }];
    await new Controller(platform, policy).tick(123);
    assert.deepEqual(platform.stored!.state.spend, before);
    platform.costs = [{ runnerMs: 30_000, credits: null, preempted: false }];
    await new Controller(platform, { ...policy, maxJobCredits: 500 }).tick(123);
    assert.deepEqual(platform.stored!.state.spend, { ...before, runs: before.runs + 1,
      runnerMs: before.runnerMs + 60_000, credits: before.credits + 200, nearLimit: before.nearLimit + 1 });
    assert.equal(platform.stored!.state.pendingCosts, undefined);
  }
});

test('incomplete receipts expire at a fixed deadline and record only observed values once', async () => {
  for (const retryResult of [false, true]) for (const credits of [null, 37]) {
    const platform = new FakePlatform();
    let time = new Date('2026-09-14T12:00:00Z');
    const tick = () => new Controller(platform, policy, () => time).tick(123);
    await new Controller(platform, policy, () => time).tick(123, intake(platform));
    const job = platform.stored!.state.job!;
    const cost = { runnerMs: 60_000, credits, preempted: null, creditLimit: 250 };
    platform.costs = [cost, cost, cost];
    platform.finish({ plan: 'Implement the feature.' });
    if (retryResult) platform.reportFailure = new RetryablePlatformError('Result not ready');
    if (retryResult) await assert.rejects(tick(), /Result not ready/);
    else await tick();
    const expiresAt = platform.stored!.state.pendingCosts![0]!.expiresAt;
    time = new Date(expiresAt);
    if (retryResult) await assert.rejects(tick(), /Result not ready/);
    else await tick();
    assert.equal(platform.stored!.state.pendingCosts![0]!.expiresAt, expiresAt);
    assert.equal(platform.stored!.state.spend.runs, 0);
    time = new Date(time.getTime() + 1);
    platform.reportFailure = undefined;
    await tick();
    const state = platform.stored!.state;
    assert.equal(state.phase, 'awaiting_approval');
    assert.equal(state.pendingCosts, undefined);
    assert.deepEqual(state.spend, { runs: 1, runnerMs: 60_000, credits: credits ?? 0,
      nearLimit: 0, preempted: 0, historyComplete: false });
    assert.match(platform.outputs.get(`accounting:${job.id}`)!, /collection deadline/);
    assert.match(platform.outputs.get(`accounting:${job.id}`)!, /Missing telemetry is not measured zero/);
    await tick();
    assert.deepEqual(platform.stored!.state.spend, state.spend);
    assert.equal(platform.charged.length, 3);
  }
});

test('abandoned run discovery is bounded even on a closed issue', async () => {
  const platform = new FakePlatform();
  let time = new Date('2026-09-14T12:00:00Z');
  await new Controller(platform, policy, () => time).tick(123, intake(platform));
  const job = platform.stored!.state.job!;
  platform.reply('/sdlc cancel');
  await new Controller(platform, policy, () => time).tick(123);
  platform.input.open = false;
  const pending = platform.stored!.state.pendingCosts![0]!;
  assert.equal(pending.job.runId, undefined);
  time = new Date(Date.parse(pending.expiresAt) + 1);
  await new Controller(platform, policy, () => time).tick(123);
  const state = platform.stored!.state;
  assert.equal(state.phase, 'cancelled');
  assert.equal(state.job, undefined);
  assert.equal(state.pendingCosts, undefined);
  assert.equal(state.spend.historyComplete, false);
  assert.equal(state.spend.runs, 0);
  assert.equal(state.spend.credits, 0);
  assert.equal(platform.charged.length, 0);
  assert.match(platform.outputs.get(`accounting:${job.id}`)!, /Run: not discovered/);
  await new Controller(platform, policy, () => time).tick(123);
  assert.deepEqual(platform.stored!.state.spend, state.spend);
  assert.equal(platform.dispatched.length, 1);
});

test('pending costs settle before terminal and closed-issue returns without starting new work', async () => {
  for (const phase of ['cancelled', 'merged', 'pr_open'] as const) {
    const { platform } = await coding();
    const before = platform.stored!.state;
    const job = before.job!;
    platform.reply('/sdlc cancel');
    await new Controller(platform, policy).tick(123);
    platform.patch(state => { state.phase = phase; if (phase !== 'cancelled') state.prNumber = 126; });
    platform.input.open = false;
    platform.runs.set(job.id, { id: 40, status: 'completed', conclusion: 'cancelled',
      url: 'https://github.com/owner/repo/actions/runs/40' });
    const dispatches = platform.dispatched.length;
    platform.costs = [{ runnerMs: 30_000, credits: 17, preempted: true, creditLimit: 15 }];
    await new Controller(platform, policy).tick(123);
    assert.equal(platform.stored!.state.pendingCosts, undefined);
    assert.deepEqual(platform.stored!.state.spend, { ...before.spend, runs: before.spend.runs + 1,
      runnerMs: before.spend.runnerMs + 30_000, credits: before.spend.credits + 17, preempted: before.spend.preempted + 1 });
    assert.deepEqual(platform.stored!.state.evidence, before.evidence);
    assert.equal(platform.stored!.state.job, undefined);
    assert.equal(platform.dispatched.length, dispatches);
    assert.equal(platform.changed, 0);
    assert.equal(platform.published, 0);
  }
});

test('pending receipt failures retry independently of new work and permanently rejected receipts stop', async () => {
  for (const recover of [false, true]) {
    const platform = new FakePlatform();
    await new Controller(platform, policy).tick(123, intake(platform));
    const job = platform.stored!.state.job!;
    platform.costs = [{ runnerMs: 60_000, credits: null, preempted: null }];
    platform.finish({ plan: 'Implement the feature.' });
    await new Controller(platform, policy).tick(123);
    platform.costFailure = Object.assign(new Error('Telemetry service unavailable'), { status: 503 });
    platform.reply('/sdlc approve v1');
    await new Controller(platform, policy).tick(123);
    assert.equal(platform.stored!.state.phase, 'decomposing');
    assert.equal(platform.stored!.state.pendingCosts![0]!.job.id, job.id);
    assert.equal(platform.stored!.state.failures, 0);
    const active = platform.stored!.state.job!;
    platform.costFailure = recover ? undefined : Object.assign(new Error('Receipt download denied'), { status: 403 });
    platform.costs = [{ runnerMs: 120_000, credits: 42, preempted: false }];
    await new Controller(platform, policy).tick(123);
    const state = platform.stored!.state;
    assert.deepEqual(state.job, active);
    assert.equal(state.pendingCosts, undefined);
    assert.equal(state.spend.runs, 1);
    assert.equal(state.spend.credits, recover ? 42 : 0);
    assert.equal(state.spend.historyComplete, recover);
    assert.equal(state.failures, 0);
    if (!recover) assert.match(platform.outputs.get(`accounting:${job.id}`)!, /Receipt download denied/);
    await new Controller(platform, policy).tick(123);
    assert.deepEqual(platform.stored!.state.spend, state.spend);
    assert.equal(platform.charged.length, 3);
  }
});

test('pending settlement survives rejected state writes and lost committed acknowledgements without double charging', async () => {
  for (const committed of [false, true]) {
    const platform = new FakePlatform();
    await new Controller(platform, policy).tick(123, intake(platform));
    platform.costs = [{ runnerMs: 60_000, credits: null, preempted: null }];
    platform.finish({ plan: 'Implement the feature.' });
    await new Controller(platform, policy).tick(123);
    const cost = { runnerMs: 120_000, credits: 42, preempted: false, creditLimit: 50, models: ['gpt-5.4'] };
    platform.costs = [cost, cost];
    const save = platform.save.bind(platform);
    let interrupted = false;
    platform.save = async record => {
      if (!interrupted && record.state.spend.runs === 1) {
        interrupted = true;
        if (committed) await save(record);
        throw Object.assign(new Error('Settlement write interrupted'), { status: committed ? 503 : 409 });
      }
      await save(record);
    };
    await assert.rejects(new Controller(platform, policy).tick(123), /Settlement write interrupted/);
    assert.equal(platform.stored!.state.spend.runs, committed ? 1 : 0);
    assert.equal(platform.stored!.state.pendingCosts?.length ?? 0, committed ? 0 : 1);
    assert.equal(platform.stored!.state.usageHistory?.length ?? 0, committed ? 1 : 0);
    await new Controller(platform, policy).tick(123);
    const state = platform.stored!.state;
    assert.equal(state.pendingCosts, undefined);
    assert.deepEqual(state.spend, { runs: 1, runnerMs: 120_000, credits: 42,
      nearLimit: 1, preempted: 0, historyComplete: true, models: ['gpt-5.4'] });
    assert.equal(state.usageHistory!.length, 1);
    assert.equal(state.usageHistory![0]!.persona, 'sdlc-research');
    assert.deepEqual(state.usageHistory![0]!.observed, cost);
    await new Controller(platform, policy).tick(123);
    assert.deepEqual(platform.stored!.state.spend, state.spend);
    assert.deepEqual(platform.stored!.state.usageHistory, state.usageHistory);
    assert.equal(platform.charged.length, committed ? 2 : 3);
  }
});

test('failed interruption saves retain active authority and retry before cancellation or accounting effects', async () => {
  const { platform } = await coding();
  const before = platform.stored!.state;
  const job = before.job!;
  const run = { id: 40, status: 'in_progress', conclusion: null, url: 'https://github.com/owner/repo/actions/runs/40' };
  platform.runs.set(job.id, run);
  platform.reply('/sdlc pause');
  platform.saveFailure = Object.assign(new Error('Interruption save conflict'), { status: 409 });
  await assert.rejects(new Controller(platform, policy).tick(123), /Interruption save conflict/);
  assert.deepEqual(platform.stored!.state, before);
  assert.deepEqual(platform.cancelled, []);
  platform.saveFailure = undefined;
  await new Controller(platform, policy).tick(123);
  assert.equal(platform.stored!.state.job, undefined);
  assert.equal(platform.stored!.state.pendingCosts![0]!.job.id, job.id);
  assert.deepEqual(platform.cancelled, [40]);
  platform.runs.set(job.id, { ...run, status: 'completed', conclusion: 'cancelled' });
  await new Controller(platform, policy).tick(123);
  assert.equal(platform.stored!.state.spend.runs, before.spend.runs + 1);
  assert.equal(platform.stored!.state.phase, 'paused');
});

test('near-limit accounting uses the run receipt even after the configured budget changes', async () => {
  const { platform, controller } = await coding();
  platform.costs = [{ runnerMs: 60_000, credits: 300, preempted: false, creditLimit: 500 }];
  platform.finish();
  await controller.tick(123);
  assert.equal(platform.stored!.state.spend.nearLimit, 0);
  platform.costs = [{ runnerMs: 60_000, credits: 80, preempted: false, creditLimit: 100 }];
  platform.finish();
  platform.reportFailure = new RetryablePlatformError('Try later');
  await assert.rejects(controller.tick(123), /Try later/);
  await assert.rejects(controller.tick(123), /Try later/);
  assert.equal(platform.stored!.state.spend.nearLimit, 1);
  assert.match(platform.outputs.get('status')!, /Current per-job limit: 250 AI credits/);
});

test('controller entry point resolves the credit override and rejects invalid limits before API calls', () => {
  const state = { ...createLifecycle(1, 'requester', 'Feature', baseSha), phase: 'merged' };
  for (const value of ['', '500', '0', '-1', '10001', 'not-a-number']) {
    const fixture = controllerProcessFixture({ 1: state });
    try {
      const result = fixture.execute({ SDLC_AIC_CREDIT_LIMIT: value });
      if (value === '' || value === '500') {
        assert.equal(result.status, 0, result.stderr);
        assert.ok(fixture.read().comments['1'][0].body.includes(`Current per-job limit: ${value || '250'} AI credits`));
      } else {
        assert.equal(result.status, 1);
        assert.match(result.stderr, /SDLC_AIC_CREDIT_LIMIT/);
        assert.deepEqual(fixture.read().requests, []);
      }
    } finally { fixture.dispose(); }
  }
});

test('failed Security attempts surface current checkpoints without accepting any review evidence', async () => {
  for (const outcome of ['blocked', 'pass'] as const) {
    const { platform, controller } = await coding();
    for (let completion = 0; completion < 3; completion += 1) { platform.finish(); await controller.tick(123); }
    const job = platform.stored!.state.job!;
    assert.equal(job.stage, 'security');
    platform.costs = [{ runnerMs: 60_000, credits: 252, preempted: true, creditLimit: 250 }];
    platform.finish({ outcome, summary: 'Injection checks reviewed. Authorization checks still pending.' }, 'failure');
    await controller.tick(123);
    const diagnostic = [...platform.outputs.values()].find(message => message.includes('### Worker attempt diagnostics'))!;
    assert.match(diagnostic, /Stage: \*\*security\*\*/);
    assert.ok(diagnostic.includes(job.inputSha));
    assert.ok(diagnostic.includes(job.controlSha));
    assert.ok(diagnostic.includes(job.planHash!));
    assert.match(diagnostic, /Measured usage: 252\.0 AI credits/);
    assert.match(diagnostic, /Pre-emption: reported by the workflow/);
    assert.match(diagnostic, /untrusted diagnostic only, not accepted evidence/);
    assert.match(diagnostic, /Authorization checks still pending/);
    assert.equal(platform.stored!.state.evidence.some(item => item.stage === 'security'), false);
    assert.equal(platform.stored!.state.phase, 'security');
    assert.equal(platform.published, 0);
  }
});

test('failed Security attempts discard stale checkpoints and identify unknown usage', async () => {
  for (const invalid of [
    { inputSha: 'f'.repeat(40) }, { jobId: '123-999' }, { changes: [{ path: 'feature.txt', content: 'Unauthorized' }] },
  ]) {
    const { platform, controller } = await coding();
    for (let completion = 0; completion < 3; completion += 1) { platform.finish(); await controller.tick(123); }
    const credits = platform.stored!.state.spend.credits;
    platform.costs = [{ runnerMs: 60_000, credits: null, preempted: null }];
    platform.finish({ ...invalid, summary: 'Invalid report must not be shown' }, 'failure');
    await controller.tick(123);
    const diagnostic = [...platform.outputs.values()].find(message => message.includes('### Worker attempt diagnostics'))!;
    assert.match(diagnostic, /Measured usage: unavailable/);
    assert.match(diagnostic, /Pre-emption: unknown/);
    assert.match(diagnostic, /No valid current-job Security checkpoint/);
    assert.doesNotMatch(diagnostic, /Invalid report must not be shown/);
    assert.equal(platform.stored!.state.spend.credits, credits);
    assert.equal(platform.stored!.state.pendingCosts!.length, 1);
    assert.equal(platform.stored!.state.spend.preempted, 0);
    assert.equal(platform.stored!.state.evidence.some(item => item.stage === 'security'), false);
    assert.equal(platform.changed, 0);
  }
});

test('retrying diagnostic publication never duplicates the attempt record or its cost', async () => {
  const { platform, controller } = await coding();
  for (let completion = 0; completion < 3; completion += 1) { platform.finish(); await controller.tick(123); }
  const before = platform.stored!.state.spend;
  const cost = { runnerMs: 60_000, credits: 252, preempted: true, creditLimit: 250 };
  platform.costs = [cost, cost];
  platform.finish({ outcome: 'blocked', summary: 'Authorization checks pending.' }, 'failure');
  const comment = platform.comment.bind(platform);
  let interrupted = true;
  platform.comment = async (number, key, body) => {
    await comment(number, key, body);
    if (key.startsWith('attempt:') && interrupted) { interrupted = false; throw new Error('Lost comment acknowledgement'); }
  };
  await assert.rejects(controller.tick(123), /Lost comment acknowledgement/);
  assert.deepEqual(platform.stored!.state.spend, before);
  await controller.tick(123);
  assert.equal(platform.stored!.state.spend.runs, before.runs + 1);
  assert.equal(platform.stored!.state.spend.credits, before.credits + 252);
  assert.equal(platform.stored!.state.spend.preempted, before.preempted + 1);
  assert.equal([...platform.outputs.keys()].filter(key => key.startsWith('attempt:')).length, 1);
  assert.equal(platform.stored!.state.evidence.some(item => item.stage === 'security'), false);
});

test('an unfinished Security checkpoint blocks even when its workflow concludes successfully', async () => {
  const { platform, controller } = await coding();
  for (let completion = 0; completion < 3; completion += 1) { platform.finish(); await controller.tick(123); }
  const evidence = platform.stored!.state.evidence;
  platform.finish({ outcome: 'blocked', summary: 'Security review incomplete. Authorization checks pending.' });
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.stored!.state.resumePhase, 'security');
  assert.deepEqual(platform.stored!.state.evidence, evidence);
  assert.match(platform.outputs.get('status')!, /Security review incomplete/);
  assert.equal(platform.published, 0);
});

test('missing pre-emption signals do not classify a run as confirmed near-limit', async () => {
  const { platform, controller } = await coding();
  platform.costs = [{ runnerMs: 60_000, credits: 249, preempted: null, creditLimit: 250 }];
  platform.finish();
  await controller.tick(123);
  assert.equal(platform.stored!.state.spend.nearLimit, 0);
  assert.equal(platform.stored!.state.spend.preempted, 0);
  assert.match([...platform.outputs.values()].find(message => message.includes('### Worker attempt diagnostics'))!,
    /Pre-emption: unknown/);
});

test('migrated in-flight jobs preserve cost history and charge each run only once across retries', async () => {
  for (const measured of [false, true]) {
    const { platform, controller } = await coding();
    const charged = platform.charged.length;
    platform.costs = [{ runnerMs: 45_000, credits: 33, preempted: false }];
    platform.finish();
    platform.reportFailure = new RetryablePlatformError('Artifact not yet available');
    if (measured) await assert.rejects(controller.tick(123), error => error === platform.reportFailure);
    const state = platform.stored!.state;
    platform.raw = JSON.stringify({ ...state, schemaVersion: 1, usageHistory: undefined, planVersion: undefined,
      spend: measured ? { ...state.spend, historyComplete: undefined } : undefined });
    const expected = measured ? state.spend : {
      runs: 1, runnerMs: 45_000, credits: 33, nearLimit: 0, preempted: 0, historyComplete: false,
    };
    await assert.rejects(controller.tick(123), error => error === platform.reportFailure);
    await assert.rejects(controller.tick(123), error => error === platform.reportFailure);
    assert.deepEqual(platform.stored!.state.spend, expected);
    assert.equal(platform.charged.length, charged + 1);
    assert.equal(platform.outputs.get('status')!.includes('earlier costs unavailable'), !measured);
    platform.reportFailure = undefined;
    await controller.tick(123);
    assert.deepEqual(platform.stored!.state.spend, expected);
    assert.equal(platform.charged.length, charged + 1);
    platform.reply('/sdlc revise Prefer a smaller change');
    await controller.tick(123);
    assert.deepEqual(platform.stored!.state.spend, expected);
  }
});

test('a rejected result still consumes budget', async () => {
  const { platform, controller } = await coding();
  const before = platform.stored!.state.spend.credits;
  platform.costs = [{ runnerMs: 45_000, credits: 33, preempted: false }];
  platform.finish({ jobId: '123-999' });
  await controller.tick(123);
  assert.equal(platform.stored!.state.spend.credits, before + 33);
  assert.equal(platform.stored!.state.usageHistory!.at(-1)!.acceptedResult, undefined);
});

test('pause discards in-flight results; only a maintainer can resume', async () => {
  const { platform, controller } = await coding();
  const job = platform.stored!.state.job!;
  platform.runs.set(job.id, { id: 20, status: 'in_progress', conclusion: null, url: 'https://github.com/run/20' });
  platform.reply('/sdlc pause');
  await controller.tick(123);
  assert.equal(platform.stored!.state.job, undefined);
  assert.deepEqual(platform.cancelled, [20]);
  platform.reply('/sdlc resume'); await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'paused');
  platform.reply('/sdlc resume', 'maintainer'); await controller.tick(123);
  assert.notEqual(platform.stored!.state.job!.id, job.id);
});

test('pause and resume cannot restart a blocked lifecycle that retry refuses', async () => {
  const credential = 'Potential github-pat credential at src/config.ts:3';
  const secret = { category: 'capability_gap' as const, scope: 'repository' as const, paths: ['src/config.ts'],
    constraint: 'Secret scanning must find no credentials in the scanned source', remedies: ['Revoke or rotate each exposed credential'],
    diagnostics: [{ tool: 'secrets' as const, ruleId: 'github-pat', path: 'src/config.ts', line: 3, message: credential }] };
  const blockedRecovery = async (status?: 'waiting_approval' | 'exhausted' | 'rejected') => {
    const context = await coding();
    context.platform.finish({ changes: [{ path: 'src/text/cut.ts', content: 'First' }] }); await context.controller.tick(123);
    context.platform.finish({ changes: [{ path: 'src/text/cut.ts', content: 'Both tasks' }] }); await context.controller.tick(123);
    context.platform.finish({ outcome: 'changes_requested', blocker: secret,
      summary: `Required checks failed or did not run: security.\n\nSecurity scan diagnostics (untrusted scanner data):\n${credential}` }, 'failure');
    await context.controller.tick(123);
    if (status) context.platform.patch(state => { state.recoveries![0]!.status = status; });
    return context;
  };
  const recoveryRefusal = 'Command rejected: Recovery requires a changed remedy or an approved amendment; retry cannot change its authority';
  const cases = [
    { reason: 'waiting_maintainer', setup: () => blockedRecovery(), retry: recoveryRefusal },
    { reason: 'waiting_approval', setup: () => blockedRecovery('waiting_approval'), retry: recoveryRefusal },
    { reason: 'exhausted', setup: () => blockedRecovery('exhausted'), retry: recoveryRefusal },
    { reason: 'rejected', setup: () => blockedRecovery('rejected'), retry: recoveryRefusal },
    { reason: 'pending amendment', retry: 'Command rejected: An amendment must complete before execution can resume', setup: async () => {
      const context = await coding();
      context.platform.reply('/sdlc amend Add a third part.');
      await context.controller.tick(123);
      context.platform.patch(state => { state.phase = 'blocked'; state.resumePhase = 'amending'; state.job = undefined; });
      return context;
    } },
  ];
  for (const { reason, setup, retry } of cases) {
    const { platform, controller } = await setup();
    const before = platform.stored!.state;
    assert.equal(before.phase, 'blocked', reason);
    const dispatched = platform.dispatched.length;
    platform.reply('/sdlc retry', 'maintainer');
    platform.reply('/sdlc pause');
    platform.reply('/sdlc resume', 'maintainer');
    await controller.tick(123);
    const after = platform.stored!.state;
    assert.equal(after.phase, 'blocked', reason);
    assert.equal(after.resumePhase, before.resumePhase, reason);
    assert.equal(after.job, undefined, reason);
    assert.equal(platform.dispatched.length, dispatched, reason);
    const replies = platform.messages.slice(-3).map(message => platform.outputs.get(`comment:${message.id}`));
    assert.deepEqual(replies, [retry,
      'Command rejected: A blocked lifecycle has no active work to pause. Controls: `/sdlc amend <feedback>`, `/sdlc revise <feedback>`, `/sdlc cancel`.',
      'Command rejected: Lifecycle is not paused'], reason);
  }
});

test('pause and resume keep unrelated ready work running while a task-local recovery waits', async () => {
  const { platform, controller } = await planned();
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  platform.finish({ tasks: [
    { id: 'first', title: 'First task', description: 'Independent', acceptance: ['Works'], dependsOn: [] },
    { id: 'second', title: 'Second task', description: 'Also independent', acceptance: ['Works'], dependsOn: [] },
  ] });
  await controller.tick(123);
  const stuck = platform.stored!.state.job!.taskId;
  const blocker = { category: 'baseline_defect' as const, scope: 'task' as const, paths: ['test/feature/new.test.ts'],
    constraint: 'A new feature test was mistaken for an immutable baseline', diagnostics: [], remedies: ['Repair the new test'] };
  platform.finish({ outcome: 'blocked', blocker });
  await controller.tick(123);
  platform.finish({ outcome: 'blocked', blocker });
  await controller.tick(123);
  const waiting = platform.stored!.state;
  assert.equal(waiting.phase, 'coding');
  assert.equal(waiting.recoveries![0]!.status, 'exhausted');
  assert.ok(waiting.job && waiting.job.taskId !== stuck);
  platform.reply('/sdlc pause');
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'paused');
  const dispatched = platform.dispatched.length;
  platform.reply('/sdlc resume', 'maintainer');
  await controller.tick(123);
  const resumed = platform.stored!.state;
  assert.equal(resumed.phase, 'coding');
  assert.equal(platform.dispatched.length, dispatched + 1);
  assert.equal(resumed.job!.taskId, waiting.job.taskId);
  assert.equal(resumed.recoveries![0]!.status, 'exhausted');
});

test('issue edits and trusted revision drift stop execution until replanning', async () => {
  const first = await coding();
  first.platform.input.body = 'Changed scope';
  await first.controller.tick(123);
  assert.equal(first.platform.stored!.state.phase, 'blocked');
  const second = await coding();
  second.platform.baselineSha = 'f'.repeat(40);
  second.platform.trustedChange = true;
  await second.controller.tick(123);
  assert.equal(second.platform.stored!.state.phase, 'blocked');
});

test('default branch movement outside trusted paths is adopted instead of blocking', async () => {
  const { platform, controller } = await coding();
  const moved = 'f'.repeat(40);
  platform.baselineSha = moved;
  platform.finish({ changes: [{ path: 'feature.txt', content: 'First' }] });
  await controller.tick(123);
  const state = platform.stored!.state;
  assert.notEqual(state.phase, 'blocked');
  assert.equal(state.controlSha, moved);
  assert.equal(state.job!.controlSha, moved);
});

test('approval pins the plan to the revision it is approved against', async () => {
  const moved = 'f'.repeat(40);
  const adopted = await planned();
  adopted.platform.baselineSha = moved;
  adopted.platform.reply('/sdlc approve v1');
  await adopted.controller.tick(123);
  const state = adopted.platform.stored!.state;
  assert.equal(state.phase, 'decomposing');
  assert.equal(state.baseSha, moved);
  assert.equal(state.headSha, moved);
  assert.equal(state.controlSha, moved);

  const rejected = await planned();
  rejected.platform.baselineSha = moved;
  rejected.platform.trustedChange = true;
  rejected.platform.reply('/sdlc approve v1');
  await rejected.controller.tick(123);
  assert.equal(rejected.platform.stored!.state.phase, 'awaiting_approval');
  assert.match([...rejected.platform.outputs.values()].join('\n'), /trusted revision changed/);
});

class ForeignPlatform extends FakePlatform {
  readonly target = { id: 42, repository: 'octo/app' };
  controlHead = 'c'.repeat(40);
  compared: [string, string][] = [];
  override async baseline() { return { branch: 'main', sha: this.baselineSha, controlSha: this.controlHead }; }
  override async trustedPathsChanged(from: string, to: string) {
    this.compared.push([from, to]);
    return super.trustedPathsChanged(from, to);
  }
}

async function foreignCoding() {
  const platform = new ForeignPlatform();
  const controller = new Controller(platform, policy);
  await controller.tick(123, intake(platform));
  platform.finish({ plan: 'Implement the feature with regression coverage.' });
  await controller.tick(123);
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  platform.finish({ tasks: [{ id: 'first', title: 'First task', description: 'Independent', acceptance: ['Works'], dependsOn: [] }] });
  await controller.tick(123);
  return { platform, controller };
}

test('foreign lifecycles pin the control revision separately from the target baseline', async () => {
  const platform = new ForeignPlatform();
  const controller = new Controller(platform, policy);
  await controller.tick(123, intake(platform));
  let state = platform.stored!.state;
  assert.deepEqual(state.target, platform.target);
  assert.equal(state.baseSha, baseSha);
  assert.equal(state.controlSha, platform.controlHead);
  assert.equal(platform.dispatched[0]!.controlSha, platform.controlHead);
  assert.equal(platform.dispatched[0]!.inputSha, baseSha);

  platform.finish({ plan: 'Implement the feature with regression coverage.' });
  await controller.tick(123);
  const movedTarget = 'f'.repeat(40);
  const movedControl = 'd'.repeat(40);
  platform.baselineSha = movedTarget;
  platform.controlHead = movedControl;
  platform.compared = [];
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  state = platform.stored!.state;
  assert.equal(state.phase, 'decomposing');
  assert.equal(state.baseSha, movedTarget);
  assert.equal(state.headSha, movedTarget);
  assert.equal(state.controlSha, movedControl);
  assert.ok(platform.compared.length > 0);
  for (const pair of platform.compared) assert.ok(!pair.includes(movedTarget) && !pair.includes(baseSha), 'target SHAs are never compared as control revisions');
});

test('foreign target movement never adopts a target SHA as the trusted control revision', async () => {
  const { platform, controller } = await foreignCoding();
  const pinned = platform.stored!.state.controlSha;
  platform.baselineSha = 'f'.repeat(40);
  platform.finish({ changes: [{ path: 'src/feature/new.ts', content: 'First' }] });
  await controller.tick(123);
  let state = platform.stored!.state;
  assert.notEqual(state.phase, 'blocked');
  assert.equal(state.controlSha, pinned);
  assert.equal(state.baseSha, baseSha);

  platform.controlHead = 'd'.repeat(40);
  platform.finish({ changes: [] });
  await controller.tick(123);
  state = platform.stored!.state;
  assert.notEqual(state.phase, 'blocked');
  assert.equal(state.controlSha, 'd'.repeat(40));

  platform.controlHead = 'e'.repeat(40);
  platform.trustedChange = true;
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
});

test('foreign amendments bind both the target baseline and the control revision', async () => {
  const { platform, controller } = await foreignCoding();
  const pinned = platform.stored!.state.controlSha;
  platform.baselineSha = 'f'.repeat(40);
  platform.controlHead = 'd'.repeat(40);
  platform.trustedChange = true;
  platform.compared = [];
  platform.reply('/sdlc amend Adopt the updated control policy and retain the implemented feature.', 'maintainer');
  await controller.tick(123);
  let state = platform.stored!.state;
  assert.deepEqual(platform.compared[0], [pinned, 'd'.repeat(40)]);
  assert.equal(state.amendment!.targetSha, 'f'.repeat(40));
  assert.equal(state.amendment!.controlSha, 'd'.repeat(40));
  assert.equal(state.controlSha, 'd'.repeat(40));
  platform.finish({ plan: 'Same feature under the updated control policy.' });
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_amendment');

  platform.controlHead = 'e'.repeat(40);
  platform.reply('/sdlc approve-amendment v2', 'maintainer');
  await controller.tick(123);
  state = platform.stored!.state;
  assert.equal(state.phase, 'awaiting_amendment');
  assert.equal(platform.integrations, 0);

  platform.controlHead = 'd'.repeat(40);
  platform.reply('/sdlc approve-amendment v2', 'maintainer');
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.stage, 'integrate');
});

test('baseline coverage comes only from a baseline preflight and follows only an unchanged base and harness', async () => {
  const platform = new ForeignPlatform();
  const controller = new Controller(platform, { ...policy, preflight: true });
  await controller.tick(123, intake(platform));
  const numbers = { lines: 97.5, branches: 90 };
  platform.finish({ baselineCoverage: numbers });
  await controller.tick(123);
  let state = platform.stored!.state;
  assert.equal(state.job!.stage, 'research');
  assert.deepEqual(state.baselineCoverage, { ...numbers, baseSha, controlSha: platform.controlHead });
  assert.deepEqual(currentBaselineCoverage(state), { ...numbers, sha: baseSha });

  // Any other job that reports numbers is rejected, and the measured numbers stay.
  platform.finish({ plan: 'Implement the feature.', baselineCoverage: { lines: 1, branches: 1 } });
  await controller.tick(123);
  state = platform.stored!.state;
  assert.equal(state.error, 'Worker output rejected: Only a registered baseline preflight may report baseline coverage');
  assert.deepEqual(state.baselineCoverage, { ...numbers, baseSha, controlSha: platform.controlHead });

  // A control revision without protected-path changes keeps the numbers: at approval and between jobs.
  platform.finish({ plan: 'Implement the feature.' });
  await controller.tick(123);
  platform.controlHead = 'd'.repeat(40);
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  state = platform.stored!.state;
  assert.equal(state.controlSha, 'd'.repeat(40));
  assert.deepEqual(currentBaselineCoverage(state), { ...numbers, sha: baseSha });
  platform.controlHead = 'e'.repeat(40);
  platform.finish({ tasks: [{ id: 'first', title: 'First task', description: 'Independent', acceptance: ['Works'], dependsOn: [] }] });
  await controller.tick(123);
  state = platform.stored!.state;
  assert.equal(state.job!.controlSha, 'e'.repeat(40));
  assert.deepEqual(currentBaselineCoverage(state, state.job!.controlSha), { ...numbers, sha: baseSha });

  // A protected-path change or a new base makes them stale until a baseline preflight measures again.
  platform.controlHead = 'b'.repeat(40);
  platform.trustedChange = true;
  platform.reply('/sdlc amend Adopt the updated control policy.', 'maintainer');
  await controller.tick(123);
  state = platform.stored!.state;
  assert.equal(state.controlSha, 'b'.repeat(40));
  assert.equal(currentBaselineCoverage(state), undefined);
  assert.equal(currentBaselineCoverage({ ...state, controlSha: 'e'.repeat(40), baseSha: 'f'.repeat(40) }), undefined);
  // A later adoption does not revive numbers that an older harness measured.
  const adopted = structuredClone(state);
  adoptControlRevision(adopted, 'c'.repeat(40));
  assert.equal(adopted.controlSha, 'c'.repeat(40));
  assert.equal(currentBaselineCoverage(adopted), undefined);
  platform.reply('/sdlc revise Start again on the current baseline.', 'maintainer');
  await controller.tick(123);
  state = platform.stored!.state;
  assert.equal(state.job!.purpose, 'baseline_preflight');
  assert.equal(currentBaselineCoverage(state), undefined);
  platform.finish({ baselineCoverage: { lines: 95, branches: 85 } });
  await controller.tick(123);
  assert.deepEqual(currentBaselineCoverage(platform.stored!.state), { lines: 95, branches: 85, sha: baseSha });
});

test('untrusted worker output cannot publish policy changes or skip stages', async () => {
  const { platform, controller } = await coding();
  platform.finish({ changes: [{ path: '.github/workflows/ci.yml', content: 'skip tests' }] });
  await controller.tick(123);
  assert.equal(platform.changed, 0);
  assert.equal(platform.stored!.state.job!.stage, 'code');
  platform.finish({ jobId: '123-999' }); await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
});

test('cancelling or removing the intake label stops future work', async () => {
  const { platform, controller } = await coding();
  platform.input.labeled = false;
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'cancelled');
  assert.equal(platform.stored!.state.job, undefined);
});

test('job budget prevents an endless run even after successful agents', async () => {
  const { platform } = await planned();
  platform.reply('/sdlc approve v1');
  await new Controller(platform, { ...policy, maxJobs: 1 }).tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
});

test('closing the feature PR persists cancellation without marking tasks complete', async () => {
  const { platform, controller } = await planned();
  platform.patch(state => { state.phase = 'pr_open'; state.prNumber = 126; });
  platform.disposition = 'closed';
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'cancelled');
  assert.equal(platform.closedTasks, 0);
  assert.match(platform.outputs.get('status')!, /cancelled/);
});

test('finished lifecycles become quiescent, and later scans, relabels, and receipts read only state', async () => {
  for (const phase of ['merged', 'cancelled'] as const) {
    const { platform, controller } = await planned();
    platform.patch(state => { state.phase = phase; });
    const version = Number(platform.version);
    const dispatched = platform.dispatched.length;
    await controller.tick(123);
    const state = platform.stored!.state;
    assert.equal(state.quiescent, true);
    assert.equal(Number(platform.version), version + 1);
    assert.match(platform.outputs.get('status')!, new RegExp(`State: \\*\\*${phase}\\*\\*`));
    const calls = { ...platform.calls };
    platform.input.labeled = false;
    await controller.tick(123);
    platform.input.labeled = true;
    await controller.tick(123, intake(platform));
    assert.deepEqual(platform.calls, calls);
    assert.deepEqual(platform.stored!.state, state);
    assert.equal(Number(platform.version), version + 1);
    assert.equal(platform.dispatched.length, dispatched);
  }
});

test('a finished lifecycle stays in the full scan until its pending costs settle', async () => {
  const { platform } = await coding();
  const job = platform.stored!.state.job!;
  platform.reply('/sdlc cancel');
  await new Controller(platform, policy).tick(123);
  platform.patch(state => { state.phase = 'merged'; state.prNumber = 126; });
  platform.runs.set(job.id, { id: 40, status: 'completed', conclusion: 'cancelled',
    url: 'https://github.com/owner/repo/actions/runs/40' });
  platform.costFailure = Object.assign(new Error('Telemetry service unavailable'), { status: 503 });
  const charged = platform.charged.length;
  for (let scan = 0; scan < 2; scan += 1) {
    const issueReads = platform.calls.issue;
    await new Controller(platform, policy).tick(123);
    assert.equal(platform.calls.issue, issueReads + 1);
    assert.equal(platform.stored!.state.pendingCosts?.[0]?.job.id, job.id);
    assert.equal(platform.stored!.state.quiescent, undefined);
  }
  platform.costFailure = undefined;
  await new Controller(platform, policy).tick(123);
  assert.equal(platform.stored!.state.pendingCosts, undefined);
  assert.equal(platform.stored!.state.quiescent, true);
  assert.match(platform.outputs.get('status')!, /State: \*\*merged\*\*/);
  assert.equal(platform.charged.length, charged + 3);
  const calls = { ...platform.calls };
  await new Controller(platform, policy).tick(123);
  assert.deepEqual(platform.calls, calls);
});

test('a cancelled lifecycle with a feature PR keeps checking it, and a later merge closes tasks before quiescence', async () => {
  const { platform, controller } = await planned();
  platform.patch(state => { state.phase = 'pr_open'; state.prNumber = 126; });
  platform.disposition = 'closed';
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'cancelled');
  for (let scan = 0; scan < 2; scan += 1) {
    const calls = { ...platform.calls };
    await controller.tick(123);
    assert.equal(platform.calls.issue, calls.issue + 1);
    assert.equal(platform.calls.pullRequest, calls.pullRequest + 1);
    assert.equal(platform.stored!.state.quiescent, undefined);
  }
  platform.disposition = 'merged';
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'merged');
  assert.equal(platform.closedTasks, 1);
  await controller.tick(123);
  assert.equal(platform.stored!.state.quiescent, true);
  const calls = { ...platform.calls };
  await controller.tick(123);
  assert.deepEqual(platform.calls, calls);
  assert.equal(platform.closedTasks, 1);
});

test('a failed final status or quiescent write leaves the record in the full scan for a retry', async () => {
  const { platform, controller } = await planned();
  platform.patch(state => { state.phase = 'merged'; });
  const version = platform.version;
  const unavailable = Object.assign(new Error('Comment service unavailable'), { status: 503 });
  platform.commentFailure = unavailable;
  await assert.rejects(controller.tick(123), error => error === unavailable);
  assert.equal(platform.version, version);
  assert.equal(platform.stored!.state.quiescent, undefined);
  platform.commentFailure = undefined;
  const conflict = new Error('State write conflict');
  platform.saveFailure = conflict;
  await assert.rejects(controller.tick(123), error => error === conflict);
  assert.match(platform.outputs.get('status')!, /State: \*\*merged\*\*/);
  assert.equal(platform.stored!.state.quiescent, undefined);
  platform.saveFailure = undefined;
  const issueReads = platform.calls.issue;
  await controller.tick(123);
  assert.equal(platform.calls.issue, issueReads + 1);
  assert.equal(platform.stored!.state.quiescent, true);
  assert.equal(Number(platform.version), Number(version) + 1);
  const calls = { ...platform.calls };
  await controller.tick(123);
  assert.deepEqual(platform.calls, calls);
});

test('lost dispatches reuse their job identity and stop after bounded attempts', async () => {
  const platform = new FakePlatform();
  let time = new Date('2026-09-08T12:00:00Z');
  const controller = new Controller(platform, policy, () => time);
  await controller.tick(123, intake(platform));
  const first = platform.stored!.state.job!.id;
  time = new Date(time.getTime() + policy.dispatchGraceMinutes * 60_000 + 1);
  await controller.tick(123);
  assert.equal(platform.dispatched.length, 2);
  assert.equal(platform.dispatched[1]!.id, first);
  time = new Date(time.getTime() + policy.dispatchGraceMinutes * 60_000 + 1);
  await controller.tick(123);
  assert.notEqual(platform.stored!.state.job!.id, first);
  time = new Date(time.getTime() + policy.dispatchGraceMinutes * 60_000 + 1);
  await controller.tick(123);
  time = new Date(time.getTime() + policy.dispatchGraceMinutes * 60_000 + 1);
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.dispatched.length, 4);
});

test('a lost dispatch response recovers the remote run without dispatching again', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, policy);
  const failure = Object.assign(new Error('Dispatch response lost'), { status: 503 });
  platform.dispatchFailure = failure;
  await assert.rejects(controller.tick(123, intake(platform)), error => error === failure);
  const job = platform.stored!.state.job!;
  assert.ok(job.dispatchedAt);
  assert.equal(platform.dispatched.length, 1);

  platform.dispatchFailure = undefined;
  platform.runs.set(job.id, { id: 42, status: 'in_progress', conclusion: null,
    url: 'https://github.com/owner/repo/actions/runs/42' });
  await controller.tick(123);
  assert.equal(platform.dispatched.length, 1);
  assert.equal(platform.stored!.state.job!.id, job.id);
  assert.equal(platform.stored!.state.job!.runId, 42);
});

test('timed-out workers are cancelled and replaced within the infrastructure budget', async () => {
  const platform = new FakePlatform();
  let time = new Date('2026-09-08T12:00:00Z');
  const controller = new Controller(platform, policy, () => time);
  await controller.tick(123, intake(platform));
  const first = platform.stored!.state.job!.id;
  platform.runs.set(first, { id: 20, status: 'in_progress', conclusion: null, url: 'https://github.com/run/20' });
  time = new Date(time.getTime() + policy.jobTimeoutMinutes * 60_000 + 1);
  await controller.tick(123);
  assert.deepEqual(platform.cancelled, [20]);
  assert.notEqual(platform.stored!.state.job!.id, first);
  assert.equal(platform.stored!.state.failures, 1);
});

test('failed cancellation cannot revive a durably interrupted job', async () => {
  const { platform, controller } = await coding();
  const job = platform.stored!.state.job!;
  platform.runs.set(job.id, { id: 20, status: 'in_progress', conclusion: null,
    url: 'https://github.com/owner/repo/actions/runs/20' });
  const failure = Object.assign(new Error('Cancellation unavailable'), { status: 503 });
  platform.cancelFailure = failure;
  platform.reply('/sdlc pause');
  await assert.rejects(controller.tick(123), error => error === failure);
  assert.equal(platform.stored!.state.phase, 'paused');
  assert.equal(platform.stored!.state.job, undefined);
  assert.deepEqual(platform.cancelled, [20]);

  platform.cancelFailure = undefined;
  platform.runs.set(job.id, { id: 20, status: 'completed', conclusion: 'success',
    url: 'https://github.com/owner/repo/actions/runs/20' });
  const dispatches = platform.dispatched.length;
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'paused');
  assert.equal(platform.stored!.state.job, undefined);
  assert.equal(platform.dispatched.length, dispatches);
});

test('invalid cost receipts and denied downloads exhaust bounded attempts without accepting results', async () => {
  const invalid = costSchema.safeParse({ credits: -1, preempted: false });
  assert.ok(!invalid.success);
  for (const failure of [invalid.error, Object.assign(new Error('Cost download denied'), { status: 403 })]) {
    const { platform, controller } = await coding();
    for (let completion = 0; completion < 3; completion += 1) { platform.finish(); await controller.tick(123); }
    const before = platform.stored!.state;
    assert.equal(before.job!.stage, 'security');
    platform.costFailure = failure;
    let reportReads = 0;
    platform.report = async () => { reportReads += 1; throw new Error('Result must not be read'); };
    for (let attempt = 1; attempt <= policy.maxJobAttempts; attempt += 1) {
      const job = platform.stored!.state.job!;
      platform.finish({ outcome: 'pass', summary: 'Review claims success' });
      const run = platform.runs.get(job.id)!;
      await controller.tick(123);
      const state = platform.stored!.state;
      assert.equal(state.failures, attempt);
      assert.notEqual(state.job?.id, job.id);
      assert.deepEqual(state.spend, { ...before.spend, historyComplete: false });
      assert.deepEqual(state.evidence, before.evidence);
      assert.deepEqual(state.approval, before.approval);
      assert.equal(state.repairs, before.repairs);
      assert.ok(state.error!.includes(`Cost receipt for security job ${job.id} was rejected`));
      assert.ok(state.error!.includes(run.url));
      assert.match(state.error!, /credits|Cost download denied/);
    }
    const state = platform.stored!.state;
    assert.equal(state.phase, 'blocked');
    assert.equal(state.resumePhase, 'security');
    assert.equal(state.job, undefined);
    const requests = platform.charged.length;
    await controller.tick(123);
    assert.equal(platform.charged.length, requests);
    assert.equal(platform.stored!.state.failures, policy.maxJobAttempts);
    assert.match(platform.outputs.get('status')!, /Cost receipt for security job/);
    assert.equal(reportReads, 0);
    assert.equal(platform.changed, 0);
    assert.equal(platform.published, 0);
  }
});

test('transient cost errors preserve the registered job and recover without double charging', async () => {
  for (const failure of [
    new RetryablePlatformError('Cost artifact not yet available'),
    Object.assign(new Error('Cost artifact not ready'), { status: 404 }),
    Object.assign(new Error('Cost service unavailable'), { status: 503 }),
    Object.assign(new Error('Cost rate limited'), { status: 403, response: { headers: { 'retry-after': '60' } } }),
    Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' }),
  ]) {
    const platform = new FakePlatform();
    const controller = new Controller(platform, policy, () => new Date('2026-09-14T12:00:00Z'));
    await controller.tick(123, intake(platform));
    platform.finish({ plan: 'Implement the feature.' });
    const job = platform.stored!.state.job!;
    const before = platform.stored!.state.spend;
    platform.costFailure = failure;
    await assert.rejects(controller.tick(123), error => error === failure);
    assert.equal(platform.stored!.state.job!.id, job.id);
    assert.equal(platform.stored!.state.job!.costedRun, undefined);
    assert.equal(platform.stored!.state.failures, 0);
    assert.deepEqual(platform.stored!.state.spend, before);
    platform.costFailure = undefined;
    platform.costs = [{ runnerMs: 120_000, credits: 42, preempted: false, creditLimit: 250 }];
    await controller.tick(123);
    assert.equal(platform.stored!.state.phase, 'awaiting_approval');
    assert.deepEqual(platform.stored!.state.spend, {
      runs: 1, runnerMs: 120_000, credits: 42, nearLimit: 0, preempted: 0, historyComplete: true,
    });
    const requests = platform.charged.length;
    await controller.tick(123);
    assert.equal(platform.charged.length, requests);
    assert.equal(platform.stored!.state.spend.runs, 1);
  }
});

test('persistent cost errors consume bounded failures after the job deadline', async () => {
  const platform = new FakePlatform();
  let time = new Date('2026-09-14T12:00:00Z');
  const controller = new Controller(platform, policy, () => time);
  await controller.tick(123, intake(platform));
  const failure = Object.assign(new Error('Cost service unavailable'), { status: 503 });
  platform.costFailure = failure;
  for (let attempt = 1; attempt <= policy.maxJobAttempts; attempt += 1) {
    const job = platform.stored!.state.job!;
    platform.finish({ plan: 'Must not be accepted without the cost receipt.' });
    time = new Date(Date.parse(job.createdAt) + policy.jobTimeoutMinutes * 60_000);
    await assert.rejects(controller.tick(123), error => error === failure);
    assert.equal(platform.stored!.state.job!.id, job.id);
    assert.equal(platform.stored!.state.failures, attempt - 1);
    time = new Date(time.getTime() + 1);
    await controller.tick(123);
    assert.notEqual(platform.stored!.state.job?.id, job.id);
    assert.equal(platform.stored!.state.failures, attempt);
    assert.match(platform.stored!.state.error!, /Cost receipt for research job .* remained unavailable past the job timeout/);
    assert.equal(platform.stored!.state.plan, undefined);
    assert.equal(platform.stored!.state.spend.runs, 0);
    assert.equal(platform.stored!.state.spend.historyComplete, false);
  }
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.stored!.state.resumePhase, 'researching');
  assert.equal(platform.stored!.state.job, undefined);
});

test('transient artifact errors preserve the completed job for a later retry', async () => {
  const failures = [
    new RetryablePlatformError('Artifact not visible yet'),
    Object.assign(new Error('Artifact not ready'), { status: 404 }),
    Object.assign(new Error('Request timeout'), { status: 408 }),
    Object.assign(new Error('Rate limited'), { status: 429 }),
    Object.assign(new Error('Secondary rate limit'), { status: 403,
      response: { headers: { 'retry-after': '60' } } }),
    Object.assign(new Error('Artifact service unavailable'), { status: 503 }),
    Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' }),
  ];
  for (const failure of failures) {
    const platform = new FakePlatform();
    const controller = new Controller(platform, policy);
    await controller.tick(123, intake(platform));
    platform.finish({ plan: 'Implement the feature.' });
    const jobId = platform.stored!.state.job!.id;
    platform.reportFailure = failure;
    await assert.rejects(controller.tick(123), error => error === failure);
    assert.equal(platform.stored!.state.job!.id, jobId);
    assert.equal(platform.stored!.state.failures, 0);
    platform.reportFailure = undefined;
    await controller.tick(123);
    assert.equal(platform.stored!.state.phase, 'awaiting_approval');
  }
});

test('persistent artifact errors consume one infrastructure failure after the job timeout', async () => {
  const platform = new FakePlatform();
  let time = new Date('2026-09-08T12:00:00Z');
  const controller = new Controller(platform, policy, () => time);
  await controller.tick(123, intake(platform));
  platform.finish({ plan: 'Implement the feature.' });
  const jobId = platform.stored!.state.job!.id;
  platform.reportFailure = Object.assign(new Error('Artifact service unavailable'), { status: 503 });
  time = new Date(time.getTime() + policy.jobTimeoutMinutes * 60_000 + 1);
  await controller.tick(123);
  assert.notEqual(platform.stored!.state.job!.id, jobId);
  assert.equal(platform.stored!.state.failures, 1);
});

test('surrounding whitespace in the issue and plan survives persistence', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, policy);
  platform.input.body = 'Implement a feature\n';
  await controller.tick(123, intake(platform));
  platform.finish({ plan: '## Plan\n\nImplement the feature with regression coverage.\n' });
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_approval');
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  assert.equal(platform.outputs.get('comment:1'), undefined);
  assert.equal(platform.stored!.state.phase, 'decomposing');
});

test('rejected commands always explain themselves to the commenter', async () => {
  const { platform, controller } = await planned();
  platform.reply('/sdlc approve v1', 'stranger');
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:1')!, /only the requester or a repository maintainer/);
  assert.equal(platform.stored!.state.phase, 'awaiting_approval');
});

test('an open feature PR rejects further commands instead of ignoring them', async () => {
  const { platform, controller } = await planned();
  platform.patch(state => { state.phase = 'pr_open'; state.prNumber = 126; });
  platform.reply('/sdlc cancel');
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:1')!, /pull request #126 is open/);
  assert.match(platform.outputs.get('status')!, /no longer accepts/);
  assert.equal(platform.stored!.state.phase, 'pr_open');
});

const gates = ['scan', 'security', 'test', 'validate', 'document', 'review'] as const;
const advisory = { ruleId: 'js/advisory', path: 'apps/feature.ts', line: 10, level: 'warning',
  securitySeverity: 4.2, message: 'Scanner observation' };

function thread(id: number, text = `Observation ${id}`): CopilotThread {
  return { thread: { id: `T${id}`, commentId: id }, path: 'apps/feature.ts', line: id, text };
}

function verdict(id: string, verdict: Verdict['verdict'], duplicateOf?: string): Verdict {
  return { id, verdict, rationale: `Reason for ${id}`, evidence: [`Evidence for ${id}`], duplicateOf };
}

async function beforePublication(options: Partial<NonNullable<Policy['prFeedback']>> = {}, diagnostics: typeof advisory[] = []) {
  const { platform } = await coding();
  let time = Date.parse('2026-09-08T12:00:00Z');
  const enabled: Policy = { ...policy, prFeedback: { autoRound: true, sources: ['copilot_review', 'pipeline_codeql'],
    maxRounds: 3, settleMinutes: 60, resolveFixedBotThreads: true, ...options } };
  const controller = new Controller(platform, enabled, () => new Date(time));
  for (const content of ['First', 'Second']) {
    platform.finish({ changes: [{ path: 'apps/feature.ts', content }] });
    await controller.tick(123);
  }
  for (const stage of gates) {
    assert.equal(platform.stored!.state.job!.stage, stage);
    platform.finish(stage === 'scan' ? { advisories: { diagnostics, omitted: 0 } } : {});
    if (stage !== 'review') await controller.tick(123);
  }
  const triage = (verdicts: Verdict[], extra: Partial<Report> = {}) =>
    platform.finish({ verdicts, findingsHash: platform.stored!.state.job!.findingsHash, ...extra });
  return { platform, controller, triage, advance: (minutes: number) => { time += minutes * 60_000; } };
}

test('one feedback round groups repeated threads, isolates fixes and publishes only after all six new gates', async () => {
  const { platform, controller, triage } = await beforePublication({}, [advisory]);
  const original = platform.stored!.state;
  platform.threads = [thread(1), thread(2), thread(3), thread(4), { ...thread(1), thread: thread(5).thread }];
  await controller.tick(123);
  const triaging = platform.stored!.state;
  assert.equal(triaging.phase, 'triaging');
  assert.equal(triaging.prFeedback!.round, 1);
  assert.equal(triaging.prFeedback!.trigger, 'auto');
  assert.equal(triaging.job!.purpose, 'pr_feedback');
  assert.equal(triaging.job!.stage, 'review');
  assert.equal(triaging.job!.findingsHash, triaging.prFeedback!.findingsHash);
  assert.equal(triaging.prFeedback!.triageJobId, triaging.job!.id);
  assert.equal(triaging.prFeedback!.findings.length, 5);
  const scan = original.evidence.find(item => item.stage === 'scan')!;
  const finding = triaging.prFeedback!.findings[4]!;
  assert.ok(finding.source === 'pipeline_codeql');
  assert.deepEqual([finding.scanJobId, finding.runId], [scan.jobId, scan.runId]);
  assert.ok(!platform.draft);
  triage([verdict('F4', 'duplicate', 'F1'), verdict('F1', 'fix'), verdict('F2', 'decline'),
    verdict('F3', 'out_of_scope'), verdict('F5', 'fix')]);
  await controller.tick(123);
  const repairing = platform.stored!.state;
  assert.deepEqual(platform.feedbackEvents, ['draft']);
  assert.equal(repairing.job!.stage, 'code');
  assert.equal(repairing.job!.taskId, null);
  assert.equal(repairing.repairs, original.repairs);
  assert.deepEqual(repairing.evidence, []);
  assert.match(repairing.job!.feedback, /untrusted data[\s\S]+Observation 1.+Reason for F1.+Scanner observation/);
  assert.doesNotMatch(repairing.job!.feedback, /Observation [234]|Reason for F[234]/);
  platform.finish({ changes: [{ path: 'apps/feature.ts', content: 'Repaired' }] });
  await controller.tick(123);
  const repaired = platform.stored!.state.headSha;
  assert.notEqual(repaired, original.headSha);
  for (const stage of gates) {
    assert.ok(platform.draft);
    assert.equal(platform.responses.size, 0);
    assert.equal(platform.published, 1);
    const job = platform.stored!.state.job!;
    assert.deepEqual([job.stage, job.inputSha, job.purpose], [stage, repaired, undefined]);
    platform.finish(stage === 'scan' ? { advisories: { diagnostics: [], omitted: 0 } } : {});
    await controller.tick(123);
  }
  const done = platform.stored!.state;
  assert.equal(done.phase, 'pr_open');
  assert.equal(done.prNumber, 126);
  assert.equal(done.prFeedback!.repairedSha, repaired);
  assert.equal(done.prFeedback!.status, 'done');
  assert.equal(done.sequence, original.sequence + 8);
  assert.equal(done.usageHistory!.find(entry => entry.job.id === triaging.job!.id)!.persona, 'sdlc-review');
  assert.deepEqual(done.evidence.map(item => [item.stage, item.sha]), gates.map(stage => [stage, repaired]));
  assert.deepEqual(platform.feedbackEvents, ['draft', 'push', 'publish', 'ready',
    'reply:T1', 'resolve:T1', 'reply:T5', 'resolve:T5', 'reply:T2', 'reply:T3', 'reply:T4', 'resolve:T4']);
  assert.deepEqual(done.prFeedback!.resolvedThreadIds, ['T1', 'T5', 'T4']);
  assert.match(platform.responses.get('1:T1')!, new RegExp(`${repaired}.+${repairing.job!.id}`));
  assert.match(platform.responses.get('1:T2')!, /Reason for F2[\s\S]+Evidence for F2/);
  assert.match(platform.responses.get('1:T3')!, /Reason for F3[\s\S]+separate issue/);
  assert.doesNotMatch(platform.responses.get('1:T3')!, /amend/);
  assert.match(platform.responses.get('1:T4')!, /Same as F1/);
  assert.match(platform.outputs.get('status')!, /address r2/);
  platform.threads = [thread(2), thread(6)];
  await controller.tick(123);
  await controller.tick(123);
  assert.equal(platform.polls, 1);
  assert.equal(platform.stored!.state.sequence, done.sequence);
  platform.reply('/sdlc address r2');
  await controller.tick(123);
  const second = platform.stored!.state;
  assert.equal(second.job!.inputSha, repaired);
  assert.deepEqual(second.prFeedback!.findings.map(item => item.text), ['Observation 6']);
  assert.match(platform.outputs.get('status')!, /1 already addressed in r1/);
  triage([verdict('F1', 'decline')]);
  await controller.tick(123);
  assert.equal(platform.published, 2);
  assert.equal(platform.responses.size, 6);
  assert.ok(platform.responses.has('2:T6'));
  platform.reply('/sdlc address r3', 'maintainer');
  await controller.tick(123);
  assert.equal(platform.stored!.state.prFeedback!.status, 'done');
  assert.match(platform.outputs.get('status')!, /No new findings/);
  assert.doesNotMatch(platform.outputs.get('status')!, /address r4/);
  platform.reply('/sdlc address r4');
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:4')!, /limit/);
});

test('feedback commands require the requester or a writer, a new comment, the exact round and an idle open PR', async () => {
  const { platform, controller, triage } = await beforePublication({ autoRound: false });
  platform.reply('/sdlc address r1');
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:2')!, /open feature PR/);
  assert.match(platform.outputs.get('status')!, /address r1/);
  assert.equal(platform.polls, 0);
  platform.reply('/sdlc address r1', 'stranger');
  platform.reply('/sdlc address r2');
  platform.reply('/sdlc address r1');
  platform.messages.at(-1)!.human = false;
  platform.reply('/sdlc address');
  platform.reply('/sdlc amend Add scope');
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:3')!, /only the requester/);
  assert.match(platform.outputs.get('comment:4')!, /address r1/);
  assert.equal(platform.outputs.has('comment:5'), false);
  assert.match(platform.outputs.get('comment:6')!, /round.+new comment/);
  assert.match(platform.outputs.get('comment:7')!, /manage this change through PR review/);
  assert.equal(platform.polls, 0);
  platform.threads = [thread(1)];
  platform.reply('/sdlc address r1', 'maintainer');
  platform.reply('/sdlc address r2');
  await controller.tick(123);
  assert.deepEqual(platform.stored!.state.prFeedback!.trigger,
    { actor: 'maintainer', commentId: 8, at: platform.messages.at(-2)!.createdAt });
  assert.match(platform.outputs.get('comment:9')!, /already active/);
  platform.reply('/sdlc address r2');
  platform.reply('/sdlc revise Make another PR');
  triage([verdict('F1', 'decline')]);
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:10')!, /already active/);
  assert.match(platform.outputs.get('comment:11')!, /cannot replace/);
  assert.deepEqual(platform.feedbackEvents, ['reply:T1']);
  assert.equal(platform.stored!.state.prFeedback!.round, 1);
  assert.match(platform.outputs.get('status')!, /address r2/);
});

test('a disabled policy does not poll, start triage or authorize address on an open PR', async () => {
  const { platform, controller: enabled } = await beforePublication();
  const controller = new Controller(platform, policy);
  await controller.tick(123);
  platform.reply('/sdlc address r1');
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:2')!, /disabled/);
  assert.doesNotMatch(platform.outputs.get('status')!, /address/);
  assert.equal(platform.stored!.state.phase, 'pr_open');
  assert.equal(platform.stored!.state.prFeedback, undefined);
  await enabled.tick(123);
  assert.equal(platform.stored!.state.prFeedback, undefined);
  assert.match(platform.outputs.get('status')!, /address r1/);
  assert.equal(platform.polls, 0);
});

test('disabling feedback interrupts an active job only once and cannot post replies', async () => {
  const { platform, controller } = await beforePublication();
  platform.threads = [thread(1)];
  await controller.tick(123);
  const job = platform.stored!.state.job!;
  const run = { id: 99, status: 'in_progress', conclusion: null, url: 'run' };
  platform.runs.set(job.id, run);
  const disabled = new Controller(platform, policy, controller.clock);
  await disabled.tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.stored!.state.job, undefined);
  assert.match(platform.outputs.get('status')!, /no longer enabled/);
  platform.runs.set(job.id, { ...run, status: 'completed', conclusion: 'cancelled' });
  await disabled.tick(123);
  assert.equal(platform.stored!.state.pendingCosts, undefined);
  const version = platform.version;
  await disabled.tick(123);
  assert.equal(platform.version, version);
  assert.deepEqual(platform.cancelled, [run.id]);
  assert.deepEqual(platform.feedbackEvents, []);
});

test('the controller waits for Copilot, requests once and handles unavailable, empty and late reviews', async () => {
  for (const review of ['pending', 'unavailable'] as const) {
    const { platform, controller, advance } = await beforePublication();
    const sequence = platform.stored!.state.sequence;
    platform.review = review;
    await controller.tick(123);
    await controller.tick(123);
    assert.equal(platform.reviewRequests, 1);
    assert.equal(platform.stored!.state.prFeedback!.status, 'waiting');
    assert.equal(platform.stored!.state.job, undefined);
    assert.doesNotMatch(platform.outputs.get('status')!, /address r2/);
    if (review === 'unavailable') {
      assert.match(platform.outputs.get('status')!, /refused.+Request a review/);
      platform.review = 'complete';
    } else advance(60);
    await controller.tick(123);
    assert.equal(platform.stored!.state.prFeedback!.status, 'done');
    assert.match(platform.outputs.get('status')!, /No new findings/);
    if (review === 'pending') assert.match(platform.outputs.get('status')!, /Incomplete: copilot_review/);
    platform.review = 'complete';
    platform.threads = [thread(1)];
    await controller.tick(123);
    assert.equal(platform.stored!.state.sequence, sequence);
    assert.equal(platform.polls, 3);
  }
});

test('the settle limit admits only complete sources and reports unthreaded CodeQL verdicts without another push', async () => {
  const { platform, controller, advance, triage } = await beforePublication({}, [advisory]);
  platform.review = 'waiting';
  platform.threads = [thread(1)];
  await controller.tick(123);
  advance(59);
  await controller.tick(123);
  assert.equal(platform.stored!.state.job, undefined);
  advance(1);
  await controller.tick(123);
  assert.deepEqual(platform.stored!.state.prFeedback!.findings.map(item => item.source), ['pipeline_codeql']);
  triage([verdict('F1', 'decline')]);
  await controller.tick(123);
  assert.match(platform.outputs.get('feedback:r1')!, /js\/advisory.+Scanner observation.+decline.+Reason for F1/);
  assert.match(platform.outputs.get('status')!, /Incomplete: copilot_review/);
  assert.deepEqual(platform.feedbackEvents, []);
});

test('only explicitly retained current scan evidence counts, including an empty scan', async () => {
  for (const complete of [true, false]) {
    const { platform, controller, advance } = await beforePublication({ sources: ['pipeline_codeql'] });
    if (!complete) platform.patch(state => {
      delete state.evidence.find(item => item.stage === 'scan')!.advisories;
      state.evidence.push({ stage: 'scan', sha: baseSha, jobId: '123-1', runId: 1, summary: 'Older',
        advisories: { diagnostics: [advisory], omitted: 0 } });
    });
    await controller.tick(123);
    if (!complete) {
      assert.equal(platform.stored!.state.prFeedback!.status, 'waiting');
      advance(61);
      await controller.tick(123);
      assert.match(platform.outputs.get('status')!, /Incomplete: pipeline_codeql/);
    }
    assert.equal(platform.polls, 0);
    assert.equal(platform.stored!.state.prFeedback!.status, 'done');
    assert.equal(platform.stored!.state.job, undefined);
  }
});

test('feedback collection bounds the count and the complete serialized findings independently', async () => {
  for (const size of [1, 4000]) {
    const { platform, controller } = await beforePublication({ sources: ['copilot_review'] });
    platform.threads = Array.from({ length: 35 }, (_, index) => thread(index + 1, 'x'.repeat(size)));
    await controller.tick(123);
    const round = platform.stored!.state.prFeedback!;
    assert.ok(JSON.stringify(round.findings).length <= 24000);
    if (size === 1) assert.equal(round.findings.length, 30);
    else assert.ok(round.findings.length < 6 && round.findings.length > 0);
    assert.equal(round.omitted, 35 - round.findings.length);
    assert.match(platform.outputs.get('status')!, new RegExp(`limits: ${round.omitted}`));
  }
});

test('malformed thread IDs, empty review bodies and oversized paths do not invalidate other findings', async () => {
  const { platform, controller } = await beforePublication();
  platform.threads = [thread(1, '  '), { ...thread(2), path: 'x'.repeat(241) },
    { ...thread(3), thread: { id: 'T3', commentId: 0 } }, thread(4)];
  await controller.tick(123);
  const round = platform.stored!.state.prFeedback!;
  assert.equal(round.omitted, 3);
  assert.deepEqual(round.findings.map(item => [item.id, item.text]), [['F1', 'Observation 4']]);
  assert.match(platform.outputs.get('status')!, /invalid data or limits: 3/);
});

test('invalid triage never becomes a repair, a gate pass, or a thread reply', async () => {
  const { platform, controller, triage } = await beforePublication();
  platform.threads = [thread(1), thread(2)];
  await controller.tick(123);
  const snapshot = platform.raw!;
  const one = verdict('F1', 'fix');
  const two = verdict('F2', 'decline');
  const wrong: Partial<Report>[] = [
    { verdicts: [one] }, { verdicts: [one, one] }, { verdicts: [one, verdict('F3', 'decline')] },
    { verdicts: [one, verdict('F2', 'duplicate', 'F2')] }, { verdicts: [one, verdict('F2', 'duplicate', 'F3')] },
    { verdicts: [one, { ...two, evidence: [] }] }, { verdicts: [one, { ...two, rationale: 'x'.repeat(1001) }] },
    { changes: [{ path: 'apps/feature.ts', content: 'Not allowed' }] },
    { inputSha: baseSha }, { jobId: '123-1' }, { findingsHash: '0'.repeat(64) }, { findingsHash: undefined },
    { outcome: 'changes_requested' }, { advisories: { diagnostics: [advisory], omitted: 0 } },
  ];
  const stale: ((state: Lifecycle) => void)[] = [
    state => { state.job!.controlSha = 'b'.repeat(40); },
    state => { state.job!.planHash = '0'.repeat(64); },
    state => { state.job!.executionHash = undefined; },
    state => { state.prFeedback!.findings[0]!.text = 'Replacement'; },
    state => { state.prFeedback!.findingsHash = '1'.repeat(64); },
    state => { state.prFeedback!.headSha = baseSha; },
    state => { state.job!.purpose = undefined; },
  ];
  for (const change of [...wrong, ...stale]) {
    platform.raw = snapshot;
    if (typeof change === 'function') platform.patch(change);
    triage([one, two], typeof change === 'function' ? {} : change);
    await controller.tick(123);
    assert.equal(platform.stored!.state.phase, 'blocked');
    assert.match(platform.stored!.state.error!, /Worker output rejected/);
    assert.equal(platform.stored!.state.evidence.filter(item => item.stage === 'review').length, 1);
    assert.deepEqual(platform.feedbackEvents, []);
  }
});

test('triage cannot authorize a protected or immutable repair, even with a valid report binding', async () => {
  for (const path of ['.github/workflows/ci.yml', 'test/immutable.test.ts']) {
    const { platform, controller, triage } = await beforePublication();
    platform.immutableTests.push('test/immutable.test.ts');
    platform.threads = [{ ...thread(1), path }];
    await controller.tick(123);
    triage([verdict('F1', 'fix')]);
    await controller.tick(123);
    assert.match(platform.stored!.state.error!, /Protected file|immutable/);
    assert.deepEqual(platform.feedbackEvents, []);
  }
});

test('outside pushes discard feedback before collection or while a job is active', async () => {
  for (const when of ['before', 'triage', 'repair']) {
    const { platform, controller, triage } = await beforePublication();
    platform.threads = [thread(1)];
    if (when !== 'before') {
      await controller.tick(123);
      if (when === 'repair') {
        triage([verdict('F1', 'fix')]);
        await controller.tick(123);
      }
      platform.runs.set(platform.stored!.state.job!.id, { id: 50, status: 'in_progress', conclusion: null, url: 'run' });
    }
    platform.head = 'd'.repeat(40);
    await controller.tick(123);
    const stopped = platform.stored!.state;
    assert.equal(stopped.phase, 'pr_open');
    assert.deepEqual(stopped.prFeedback!.findings, []);
    assert.deepEqual(stopped.prFeedback!.verdicts, []);
    assert.equal(stopped.feedback, '');
    assert.equal(stopped.job, undefined);
    assert.match(platform.outputs.get('status')!, /head changed.+discarded/);
    assert.deepEqual(platform.cancelled, when === 'before' ? [] : [50]);
    assert.equal(platform.responses.size, 0);
    assert.equal(platform.changed, 2);
    assert.doesNotMatch(platform.outputs.get('status')!, /address r2/);
    platform.reply('/sdlc address r2');
    await controller.tick(123);
    assert.match(platform.outputs.get('comment:2')!, /head changed/);
    assert.equal(platform.stored!.state.prFeedback!.round, 1);
  }
});

test('an outside push before a manual round is visible in status and consumes no round', async () => {
  const { platform, controller } = await beforePublication({ autoRound: false });
  await controller.tick(123);
  platform.head = 'd'.repeat(40);
  platform.reply('/sdlc address r1');
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:2')!, /head changed/);
  assert.match(platform.outputs.get('status')!, /head changed/);
  assert.doesNotMatch(platform.outputs.get('status')!, /address r1/);
  assert.equal(platform.stored!.state.prFeedback, undefined);
  assert.equal(platform.polls, 0);
});

test('a PR that changes during source collection cannot start a stale triage job', async () => {
  const { platform, controller } = await beforePublication();
  const sequence = platform.stored!.state.sequence;
  platform.copilotThreads = async function* () {
    yield thread(1);
    platform.head = 'd'.repeat(40);
  };
  await controller.tick(123);
  assert.equal(platform.stored!.state.sequence, sequence);
  assert.equal(platform.stored!.state.job, undefined);
  assert.deepEqual(platform.stored!.state.prFeedback!.findings, []);
  assert.match(platform.outputs.get('status')!, /head changed/);
  assert.doesNotMatch(platform.outputs.get('status')!, /address r2/);
});

test('a PR that changes while the triage result is being read gets no draft transition or replies', async () => {
  for (const result of ['fix', 'decline'] as const) {
    const { platform, controller, triage } = await beforePublication();
    platform.threads = [thread(1)];
    await controller.tick(123);
    triage([verdict('F1', result)]);
    const read = platform.report.bind(platform);
    platform.report = async run => {
      platform.head = 'd'.repeat(40);
      return read(run);
    };
    await controller.tick(123);
    assert.deepEqual(platform.feedbackEvents, []);
    assert.equal(platform.outputs.has('feedback:r1'), false);
    assert.match(platform.outputs.get('status')!, /head changed/);
    assert.equal(platform.stored!.state.phase, 'pr_open');
    assert.equal(platform.stored!.state.job, undefined);
  }
});

test('closed and merged PRs and a changed trusted revision interrupt a feedback job before collection', async () => {
  for (const phase of ['cancelled', 'merged', 'blocked']) {
    const { platform, controller } = await beforePublication();
    platform.threads = [thread(1)];
    await controller.tick(123);
    const job = platform.stored!.state.job!;
    platform.runs.set(job.id, { id: 99, status: 'in_progress', conclusion: null, url: 'run' });
    if (phase === 'blocked') {
      platform.trustedChange = true;
      platform.baselineSha = 'b'.repeat(40);
    } else platform.disposition = phase === 'merged' ? 'merged' : 'closed';
    await controller.tick(123);
    assert.equal(platform.stored!.state.phase, phase);
    assert.equal(platform.stored!.state.job, undefined);
    assert.equal(platform.stored!.state.pendingCosts![0]!.job.id, job.id);
    assert.deepEqual(platform.cancelled, [99]);
    assert.deepEqual(platform.feedbackEvents, []);
    assert.doesNotMatch(platform.outputs.get('status')!, /\/sdlc (amend|revise)/);
  }
});

async function beforeFeedbackReady() {
  const { platform, controller, triage } = await beforePublication();
  platform.threads = [thread(1)];
  await controller.tick(123);
  triage([verdict('F1', 'fix')]);
  await controller.tick(123);
  platform.finish({ changes: [{ path: 'apps/feature.ts', content: 'Fixed' }] });
  await controller.tick(123);
  for (const stage of gates) {
    platform.finish();
    if (stage !== 'review') await controller.tick(123);
  }
  return { platform, controller };
}

test('an interrupted ready rollback must restore the draft before discarding the round', async () => {
  const { platform, controller } = await beforeFeedbackReady();
  const setDraft = platform.setDraft.bind(platform);
  platform.setDraft = async (pull, draft) => {
    assert.equal(draft, false);
    await setDraft(pull, draft);
    platform.head = 'd'.repeat(40);
    throw new RetryablePlatformError('Draft rollback unavailable');
  };
  await assert.rejects(controller.tick(123), /Draft rollback unavailable/);
  assert.equal(platform.draft, false);
  const restart = new Controller(platform, controller.policy, controller.clock);
  platform.patch(state => { state.prFeedback!.pendingReady!.pullId = 'PR_other'; });
  await assert.rejects(restart.tick(123), /does not match the repaired PR/);
  platform.patch(state => { state.prFeedback!.pendingReady!.pullId = 'PR_126'; });
  platform.setDraft = async () => { throw new RetryablePlatformError('Still unavailable'); };
  await assert.rejects(restart.tick(123), /Still unavailable/);
  assert.equal(platform.stored!.state.prFeedback!.status, 'replying');
  assert.equal(platform.stored!.state.prFeedback!.findings.length, 1);
  platform.setDraft = async () => {};
  await assert.rejects(restart.tick(123), /draft rollback was not confirmed/);
  platform.setDraft = setDraft;
  await restart.tick(123);
  await restart.tick(123);
  assert.equal(platform.draft, true);
  assert.deepEqual(platform.feedbackEvents, ['draft', 'push', 'publish', 'ready', 'draft']);
  assert.equal(platform.stored!.state.prFeedback!.status, 'done');
  assert.deepEqual(platform.stored!.state.prFeedback!.findings, []);
  assert.match(platform.outputs.get('status')!, /head changed.+discarded/);
});

test('an outside push after confirmed readiness does not roll back a completed transition', async () => {
  const { platform, controller } = await beforeFeedbackReady();
  platform.loseReply = true;
  await assert.rejects(controller.tick(123), /Lost feedback reply/);
  platform.head = 'd'.repeat(40);
  await controller.tick(123);
  assert.deepEqual(platform.feedbackEvents, ['draft', 'push', 'publish', 'ready', 'reply:T1']);
  assert.equal(platform.stored!.state.prFeedback!.status, 'done');
});

test('a lost ready response on the gated commit does not repeat the transition', async () => {
  const { platform, controller } = await beforeFeedbackReady();
  const setDraft = platform.setDraft.bind(platform);
  platform.setDraft = async (pull, draft) => {
    await setDraft(pull, draft);
    throw new RetryablePlatformError('Lost ready response');
  };
  await assert.rejects(controller.tick(123), /Lost ready response/);
  await controller.tick(123);
  assert.deepEqual(platform.feedbackEvents, ['draft', 'push', 'publish', 'ready', 'reply:T1', 'resolve:T1']);
  assert.equal(platform.stored!.state.prFeedback!.pendingReady, undefined);
});

test('a failed reopen after a push during resolution is retried before discard, without another reply', async () => {
  const { platform, controller } = await beforeFeedbackReady();
  const respond = platform.respondToThread.bind(platform);
  platform.respondToThread = async (state, thread, body, resolve, beforeReopen) => {
    await respond(state, thread, body, resolve, beforeReopen);
    platform.head = 'd'.repeat(40);
    await beforeReopen();
    throw new RetryablePlatformError('Reopen unavailable');
  };
  await assert.rejects(controller.tick(123), /Reopen unavailable/);
  assert.ok(platform.resolutions.has('T1'));
  platform.patch(state => { state.prFeedback!.pendingReopen!.commentId = 2; });
  await assert.rejects(controller.tick(123), /does not belong to this feedback round/);
  platform.patch(state => { state.prFeedback!.pendingReopen!.commentId = 1; });
  await controller.tick(123);
  await controller.tick(123);
  assert.equal(platform.resolutions.size, 0);
  assert.deepEqual(platform.feedbackEvents, ['draft', 'push', 'publish', 'ready', 'reply:T1', 'resolve:T1', 'reopen:T1']);
  assert.equal(platform.stored!.state.prFeedback!.status, 'done');
  assert.equal(platform.stored!.state.prFeedback!.pendingReopen, undefined);
});

test('a lost push and reply acknowledgement resume the same gated round without repeating mutations', async () => {
  const { platform, controller, triage } = await beforePublication();
  platform.threads = [thread(1), thread(2)];
  await controller.tick(123);
  triage([verdict('F1', 'fix'), verdict('F2', 'decline')]);
  await controller.tick(123);
  platform.finish({ changes: [{ path: 'apps/feature.ts', content: 'Fixed' }] });
  platform.losePush = true;
  await assert.rejects(controller.tick(123), /Lost feedback push/);
  assert.equal(platform.stored!.state.prFeedback!.pendingPush!.sha, platform.head);
  await controller.tick(123);
  assert.equal(platform.stored!.state.prFeedback!.pendingPush, undefined);
  for (const stage of gates) {
    platform.finish();
    if (stage !== 'review') await controller.tick(123);
  }
  platform.loseReply = true;
  await assert.rejects(controller.tick(123), /Lost feedback reply/);
  assert.equal(platform.stored!.state.prFeedback!.status, 'replying');
  platform.loseReply = false;
  await controller.tick(123);
  await controller.tick(123);
  assert.deepEqual(platform.feedbackEvents, ['draft', 'push', 'publish', 'ready', 'reply:T1', 'resolve:T1', 'reply:T2']);
  assert.equal(platform.stored!.state.prFeedback!.status, 'done');
  assert.equal(platform.stored!.state.prFeedback!.fingerprints.length, 2);
});

test('a structured gate repair uses the remaining repair budget, then requires a writer and all six gates again', async () => {
  const { platform, controller, triage } = await beforePublication({ resolveFixedBotThreads: false });
  controller.policy.maxRepairs = 1;
  platform.threads = [thread(1), thread(2)];
  await controller.tick(123);
  triage([verdict('F1', 'fix'), verdict('F2', 'duplicate', 'F1')]);
  await controller.tick(123);
  const repair = async (content: string) => {
    assert.equal(platform.stored!.state.job!.stage, 'code');
    platform.finish({ changes: [{ path: 'apps/feature.ts', content }] });
    await controller.tick(123);
  };
  const reject = async () => {
    assert.equal(platform.stored!.state.job!.stage, 'scan');
    platform.finish({ outcome: 'changes_requested', summary: 'Repair the candidate', blocker: {
      category: 'candidate_defect', scope: 'repository', paths: ['apps/feature.ts'], constraint: 'Scan failed',
      diagnostics: [{ tool: 'codeql', message: 'Line 12' }], remedies: ['Correct the feature'] } }, 'failure');
    await controller.tick(123);
  };
  await repair('Triage repair');
  await reject();
  assert.equal(platform.stored!.state.repairs, 1);
  await repair('Gate repair');
  await reject();
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.stored!.state.resumePhase, 'coding');
  assert.ok(platform.draft);
  assert.equal(platform.published, 1);
  assert.equal(platform.responses.size, 0);
  assert.match(platform.outputs.get('status')!, /retry/);
  platform.reply('/sdlc retry');
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
  platform.reply('/sdlc retry', 'maintainer');
  await controller.tick(123);
  assert.match(platform.stored!.state.job!.feedback, /Line 12/);
  await repair('Writer-authorized repair');
  for (const stage of gates) {
    assert.equal(platform.stored!.state.job!.stage, stage);
    platform.finish();
    await controller.tick(123);
  }
  assert.equal(platform.stored!.state.recoveries!.at(-1)!.status, 'resolved');
  assert.equal(platform.stored!.state.phase, 'pr_open');
  assert.equal(platform.published, 2);
  assert.equal(platform.responses.size, 2);
  assert.equal(platform.resolutions.size, 0);
  assert.equal(platform.feedbackEvents.filter(event => event === 'draft').length, 1);
});

test('a structured blocker cannot start baseline maintenance or amend the approved plan during a round', async () => {
  for (const category of ['candidate_defect', 'approval_conflict', 'capability_gap'] as const) {
    const { platform, controller, triage } = await beforePublication();
    platform.threads = [thread(1)];
    await controller.tick(123);
    triage([verdict('F1', 'fix')]);
    await controller.tick(123);
    platform.finish({ changes: [{ path: 'apps/feature.ts', content: 'Repair' }] });
    await controller.tick(123);
    platform.finish({ outcome: 'changes_requested', blocker: { category, scope: 'repository',
      paths: ['package-lock.json'], constraint: 'Cannot change a protected dependency',
      diagnostics: [], remedies: ['Handle separately'] } }, 'failure');
    await controller.tick(123);
    platform.reply('/sdlc retry', 'maintainer');
    await controller.tick(123);
    assert.match(platform.outputs.get('comment:2')!, /cannot change its authority/);
    assert.equal(platform.stored!.state.phase, 'blocked');
    assert.equal(platform.stored!.state.amendment, undefined);
    assert.equal(platform.stored!.state.job, undefined);
    assert.deepEqual(platform.feedbackEvents, ['draft', 'push']);
  }
});

test('an empty repair and exhausted job or gate budgets cannot complete feedback or send replies', async () => {
  for (const budget of ['empty', 'jobs', 'repairs']) {
    const { platform, controller, triage } = await beforePublication();
    platform.threads = [thread(1)];
    if (budget === 'jobs') controller.policy.maxJobs = platform.stored!.state.sequence;
    await controller.tick(123);
    if (budget !== 'jobs') {
      triage([verdict('F1', 'fix')]);
      await controller.tick(123);
      platform.finish({ changes: budget === 'empty' ? [] : [{ path: 'apps/feature.ts', content: 'Proposed fix' }] });
      await controller.tick(123);
      if (budget === 'repairs') {
        controller.policy.maxRepairs = 0;
        platform.finish({ outcome: 'changes_requested', summary: 'Needs another repair' });
        await controller.tick(123);
        assert.equal(platform.stored!.state.resumePhase, 'coding');
        assert.equal(platform.stored!.state.repairs, 1);
      }
      assert.ok(platform.draft);
    }
    assert.equal(platform.stored!.state.phase, 'blocked');
    assert.equal(platform.published, 1);
    assert.equal(platform.responses.size, 0);
    if (budget === 'repairs') {
      platform.reply('/sdlc retry', 'maintainer');
      await controller.tick(123);
      assert.equal(platform.stored!.state.job!.feedback, 'Needs another repair');
    }
  }
});

test('a PR that loses controller ownership refuses address while idle and blocks an active round until a writer retries', async () => {
  const { platform, controller, triage } = await beforePublication({ autoRound: false });
  await controller.tick(123);
  platform.owned = false;
  await controller.tick(123);
  assert.match(platform.outputs.get('status')!, /original controller-owned feature PR/);
  assert.doesNotMatch(platform.outputs.get('status')!, /address r1/);
  platform.reply('/sdlc address r1');
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:2')!, /original controller-owned feature PR/);
  assert.equal(platform.stored!.state.prFeedback, undefined);
  assert.equal(platform.polls, 0);
  platform.owned = true;
  platform.threads = [thread(1)];
  platform.reply('/sdlc address r1');
  await controller.tick(123);
  const job = platform.stored!.state.job!;
  const run = { id: 99, status: 'in_progress', conclusion: null, url: 'run' };
  platform.runs.set(job.id, run);
  platform.owned = false;
  await controller.tick(123);
  const blocked = platform.stored!.state;
  assert.deepEqual([blocked.phase, blocked.resumePhase, blocked.job], ['blocked', 'triaging', undefined]);
  assert.equal(blocked.prFeedback!.findings.length, 1);
  assert.deepEqual(platform.cancelled, [run.id]);
  assert.match(platform.outputs.get('status')!, /controller-owned[\s\S]+\/sdlc retry/);
  platform.runs.set(job.id, { ...run, status: 'completed', conclusion: 'cancelled' });
  await controller.tick(123);
  const version = platform.version;
  await controller.tick(123);
  assert.equal(platform.version, version);
  platform.owned = true;
  platform.reply('/sdlc retry', 'maintainer');
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.purpose, 'pr_feedback');
  triage([verdict('F1', 'decline')]);
  await controller.tick(123);
  assert.equal(platform.stored!.state.prFeedback!.status, 'done');
  assert.deepEqual(platform.feedbackEvents, ['reply:T1']);
});

test('a pending Copilot review request keeps an earlier review of the same head from completing the round', async () => {
  for (const settles of [true, false]) {
    const { platform, controller, advance } = await beforePublication({ sources: ['copilot_review'] });
    platform.reviewPending = true;
    platform.threads = [thread(1)];
    await controller.tick(123);
    assert.equal(platform.stored!.state.prFeedback!.status, 'waiting');
    assert.equal(platform.reviewRequests, 0);
    if (settles) platform.reviewPending = false;
    else advance(60);
    await controller.tick(123);
    const round = platform.stored!.state.prFeedback!;
    assert.equal(round.findings.length, settles ? 1 : 0);
    assert.deepEqual(round.missingSources, settles ? [] : ['copilot_review']);
    assert.equal(round.status, settles ? 'triaging' : 'done');
  }
});

test('a Copilot polling failure waits for the deadline, then leaves only that source incomplete', async () => {
  const { platform, controller, advance } = await beforePublication({}, [advisory]);
  platform.reviewFailure = Object.assign(new Error('Service unavailable'), { status: 503 });
  await assert.rejects(controller.tick(123), /Service unavailable/);
  assert.equal(platform.stored!.state.prFeedback!.status, 'waiting');
  advance(60);
  platform.reviewFailure = new TypeError('Unexpected defect');
  await assert.rejects(controller.tick(123), /Unexpected defect/);
  platform.reviewFailure = Object.assign(new Error('Service unavailable'), { status: 503 });
  await controller.tick(123);
  const round = platform.stored!.state.prFeedback!;
  assert.deepEqual(round.missingSources, ['copilot_review']);
  assert.deepEqual(round.findings.map(item => item.source), ['pipeline_codeql']);
  assert.equal(platform.stored!.state.phase, 'triaging');
});

test('a deleted or changed Copilot thread is skipped so the other replies finish the round', async () => {
  const { platform, controller, triage } = await beforePublication();
  platform.threads = [thread(1), thread(2)];
  await controller.tick(123);
  platform.deletedThreads.add('T1');
  triage([verdict('F1', 'decline'), verdict('F2', 'decline')]);
  await controller.tick(123);
  const round = platform.stored!.state.prFeedback!;
  assert.equal(round.status, 'done');
  assert.deepEqual([round.skippedThreadIds, round.repliedThreadIds], [['T1'], ['T2']]);
  assert.deepEqual(platform.feedbackEvents, ['reply:T2']);
  assert.match(platform.outputs.get('status')!, /1 Copilot thread\(s\) that were deleted or changed/);
});

test('a feedback gate repair exhausted by the attempt limit is still a writer-retryable coding step', async () => {
  const { platform, controller, triage } = await beforePublication();
  controller.policy.maxRepairs = 3;
  platform.threads = [thread(1)];
  await controller.tick(123);
  triage([verdict('F1', 'fix')]);
  await controller.tick(123);
  for (const content of ['Triage repair', 'First gate repair', 'Second gate repair']) {
    assert.equal(platform.stored!.state.job!.stage, 'code');
    platform.finish({ changes: [{ path: 'apps/feature.ts', content }] });
    await controller.tick(123);
    platform.finish({ outcome: 'changes_requested', summary: 'Repair the candidate', blocker: {
      category: 'candidate_defect', scope: 'repository', paths: ['apps/feature.ts'], constraint: 'Scan failed',
      diagnostics: [{ tool: 'codeql', message: 'Line 12' }], remedies: ['Correct the feature'] } }, 'failure');
    await controller.tick(123);
  }
  const blocked = platform.stored!.state;
  assert.equal(blocked.recoveries!.at(-1)!.status, 'exhausted');
  assert.ok(blocked.repairs < controller.policy.maxRepairs);
  assert.deepEqual([blocked.phase, blocked.resumePhase], ['blocked', 'coding']);
  assert.match(platform.outputs.get('status')!, /\/sdlc retry/);
  platform.reply('/sdlc retry', 'maintainer');
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.stage, 'code');
  assert.equal(platform.published, 1);
});

test('processed command events do not accumulate beyond the surviving comments', async () => {
  const { platform, controller } = await planned();
  platform.reply('/sdlc pause');
  await controller.tick(123);
  assert.deepEqual(platform.stored!.state.processedEvents, ['comment:1']);
  platform.messages = [{ id: 7, body: '/sdlc resume', actor: 'maintainer', human: true, createdAt: '2026-09-08T12:00:00Z' }];
  await controller.tick(123);
  assert.deepEqual(platform.stored!.state.processedEvents, ['comment:7']);
  assert.equal(platform.stored!.state.phase, 'awaiting_approval');
});

test('task issues are linked once rather than on every reconciliation', async () => {
  const { platform, controller } = await coding();
  assert.equal(platform.linked, 1);
  assert.equal(platform.stored!.state.tasksLinked, true);
  platform.finish({ changes: [{ path: 'feature.txt', content: 'First' }] });
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.taskId, 'second');
  assert.equal(platform.linked, 1);
});

const specPolicy = policySchema.parse({ ...policy, spec: {} });
const specPreflightPolicy = policySchema.parse({ ...policy, spec: {}, preflight: true });
const { preflight: _off, ...specSettings } = specPolicy;
const specOmittedPolicy = policySchema.parse(specSettings);
// A spec change checks the default branch under each of these settings of policy.preflight.
const specSwitches = [['false', specPolicy], ['omitted', specOmittedPolicy], ['true', specPreflightPolicy]] as const;
const constitution = '.specify/memory/constitution.md';

function buildLabel(platform: FakePlatform, present: boolean): void {
  platform.issue = async (_number, kind) => ({ ...platform.input, labeled: kind === 'build' ? present : platform.input.labeled,
    buildLabeled: present });
}

function planComment(platform: FakePlatform): string {
  return [...platform.outputs].find(([key]) => key.startsWith('plan:'))![1];
}

test('intake starts the lifecycle kind that the spec switch selects and names a spec change in the plan and status', async () => {
  const delivery = new FakePlatform();
  const deliveryController = new Controller(delivery, policy);
  await deliveryController.tick(123, intake(delivery));
  assert.equal(delivery.stored!.state.kind, undefined);
  assert.equal(delivery.stored!.state.branch, 'agentic/epic-123-v1');
  delivery.finish({ plan: 'Implement the feature with regression coverage.' });
  await deliveryController.tick(123);
  assert.doesNotMatch(delivery.outputs.get('status')!, /Kind:/);
  assert.doesNotMatch(planComment(delivery), /Kind:/);

  const spec = new FakePlatform();
  const specController = new Controller(spec, specPolicy);
  await specController.tick(123, intake(spec));
  assert.equal(spec.stored!.state.kind, 'spec_change');
  assert.equal(spec.stored!.state.branch, 'agentic/spec-123-v1');
  // A spec change checks the default branch first even though this policy leaves the switch off.
  assert.equal(spec.stored!.state.phase, 'preflighting');
  assert.equal(spec.dispatched[0]!.stage, 'validate');
  spec.finish({ kind: 'spec_change' });
  await specController.tick(123);
  assert.equal(spec.stored!.state.phase, 'researching');
  assert.equal(spec.dispatched[1]!.stage, 'research');
  spec.finish(specResearch());
  await specController.tick(123);
  assert.match(planComment(spec), /## Proposed plan v1\n\nKind: \*\*spec_change\*\*\n\nUpdate the specification\./);
  assert.match(spec.outputs.get('status')!, /State: \*\*awaiting_approval\*\*\n\nKind: \*\*spec_change\*\*/);
});

test('a policy change never changes the kind of a stored lifecycle in either direction', async () => {
  const delivery = new FakePlatform();
  await new Controller(delivery, policy).tick(123, intake(delivery));
  await new Controller(delivery, specPolicy).tick(123, intake(delivery));
  assert.equal(delivery.stored!.state.kind, undefined);
  assert.equal(delivery.stored!.state.branch, 'agentic/epic-123-v1');
  assert.equal(delivery.dispatched.length, 1);

  const spec = new FakePlatform();
  await new Controller(spec, specPolicy).tick(123, intake(spec));
  await new Controller(spec, policy).tick(123, intake(spec));
  assert.equal(spec.stored!.state.kind, 'spec_change');
  assert.equal(spec.stored!.state.branch, 'agentic/spec-123-v1');
  assert.equal(spec.dispatched.length, 1);
});

test('a target starts a spec change only when its own flag is on while policy.spec is set', async () => {
  for (const [specRepository, kind] of [[undefined, undefined], [false, undefined], [true, 'spec_change']] as const) {
    const platform = new ForeignPlatform();
    await new Controller(platform, specPolicy, undefined, specRepository).tick(123, intake(platform));
    assert.equal(platform.stored!.state.kind, kind);
    assert.deepEqual(platform.stored!.state.target, platform.target);
  }
  const absent = new ForeignPlatform();
  await new Controller(absent, policy, undefined, true).tick(123, intake(absent));
  assert.equal(absent.stored!.state.kind, undefined);
});

test('both labels get one refusal comment from an authorized intake and start no lifecycle', async () => {
  const platform = new FakePlatform();
  buildLabel(platform, true);
  const controller = new Controller(platform, specPolicy);
  await controller.tick(123, intake(platform));
  assert.equal(platform.stored, undefined);
  assert.equal(platform.dispatched.length, 0);
  assert.deepEqual([...platform.outputs.keys()], ['intake-refused']);
  const refusal = platform.outputs.get('intake-refused')!;
  assert.match(refusal, /`agentic-SDLC`.*`agentic-SDLC-build`/);
  await controller.tick(123, intake(platform));
  assert.deepEqual([...platform.outputs], [['intake-refused', refusal]]);
  buildLabel(platform, false);
  await controller.tick(123, intake(platform));
  assert.equal(platform.stored!.state.kind, 'spec_change');
});

test('the refusal does not depend on the target flag', async () => {
  for (const specRepository of [false, true]) {
    const platform = new ForeignPlatform();
    buildLabel(platform, true);
    await new Controller(platform, specPolicy, undefined, specRepository).tick(123, intake(platform));
    assert.equal(platform.stored, undefined);
    assert.deepEqual([...platform.outputs.keys()], ['intake-refused']);
  }
});

test('an unauthorized, mismatched, closed or missing intake gets no refusal and creates no state', async () => {
  const cases: [string, (platform: FakePlatform) => Intake | undefined][] = [
    ['an actor without write access', platform => intake(platform, 'outsider')],
    ['a requester that is not the issue author', platform => {
      const event = intake(platform);
      platform.input.author = 'someone-else';
      return event;
    }],
    ['a closed issue', platform => {
      platform.input.open = false;
      return intake(platform);
    }],
    ['reconciliation without an intake event', () => undefined],
  ];
  for (const [name, start] of cases) {
    const platform = new FakePlatform();
    buildLabel(platform, true);
    await new Controller(platform, specPolicy).tick(123, start(platform));
    assert.equal(platform.stored, undefined, name);
    assert.equal(platform.outputs.size, 0, name);
  }
});

test('a delivery event cannot authorize a build, and a missing spec policy ignores the build label', async () => {
  for (const [controllerPolicy, specRepository] of [[specPolicy, true], [specPolicy, false]] as const) {
    const platform = new FakePlatform();
    buildLabel(platform, true);
    platform.input.labeled = false;
    await new Controller(platform, controllerPolicy, undefined, specRepository).tick(123, intake(platform));
    assert.equal(platform.stored, undefined);
    assert.equal(platform.outputs.size, 0);
    assert.equal(platform.dispatched.length, 0);
  }
  const legacy = new FakePlatform();
  buildLabel(legacy, true);
  await new Controller(legacy, policy).tick(123, intake(legacy));
  assert.equal(legacy.stored!.state.kind, undefined);
  assert.equal(legacy.outputs.has('intake-refused'), false);
});

function buildEvent(platform: FakePlatform): Intake {
  platform.input.labeled = false;
  buildLabel(platform, true);
  return { ...intake(platform), label: specPolicy.spec!.build.label };
}

function buildCommentEvent(platform: FakePlatform, body = '/sdlc build Release-1', actor = 'maintainer') {
  platform.reply(body, actor);
  const comment = platform.messages.at(-1)!;
  const command = parseCommand(body);
  assert.ok(command?.kind === 'build' || command?.kind === 'invalid');
  return { issueNumber: 123, open: platform.input.open, title: platform.input.title, body: platform.input.body,
    actor, commentId: comment.id, commentBody: body, createdAt: comment.createdAt, command };
}

test('comment intake persists the initiating writer, progresses without a label and never restarts', async () => {
  const platform = new FakePlatform();
  platform.input.labeled = false;
  const controller = new Controller(platform, specPolicy);
  const event = buildCommentEvent(platform);
  await controller.tick(123);
  assert.equal(platform.stored, undefined);
  await controller.tick(123, undefined, event);
  await controller.tick(123, undefined, event);
  assert.equal(platform.stored!.state.requester, 'maintainer');
  assert.equal(platform.stored!.state.build?.name, 'Release-1');
  assert.equal(platform.stored!.state.intake, 'comment');
  assert.deepEqual(platform.stored!.state.processedEvents, [`comment:${event.commentId}`]);
  assert.deepEqual(platform.locks.get('locks/build.json')?.owner, { kind: 'build', issueNumber: 123, intake: 'comment' });
  assert.deepEqual(platform.dispatched.map(job => job.stage), ['research']);
  platform.finish({ plan: 'Implement the approved spec.' });
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_approval');
  assert.doesNotMatch(platform.outputs.get('status')!, /\/sdlc build/);
  platform.input.open = false;
  await controller.tick(123);
  await controller.tick(123);
  assert.equal(platform.stored!.state.quiescent, true);
  assert.equal(platform.locks.size, 0);
  platform.input.open = true;
  const again = buildCommentEvent(platform, '/sdlc build Another');
  await controller.tick(123, undefined, again);
  assert.equal(platform.outputs.get(`comment:${again.commentId}`), 'Command rejected: Command not valid in this phase.');
  assert.equal(platform.stored!.state.phase, 'cancelled');
  assert.equal(platform.stored!.state.build?.name, 'Release-1');
  assert.equal(platform.dispatched.length, 1);
});

test('a target comment build resumes after interruption and a target writer\'s refused command gets a reply', async () => {
  const platform = new ForeignPlatform();
  platform.input.labeled = false;
  const controller = new Controller(platform, specPolicy, undefined, true);
  const event = buildCommentEvent(platform);
  const create = platform.createLock.bind(platform);
  platform.createLock = async () => { throw new Error('Interrupted before lock create'); };
  await assert.rejects(controller.tick(123, undefined, event), /Interrupted before lock create/);
  assert.equal(platform.stored!.state.intake, 'comment');
  assert.deepEqual(platform.stored!.state.target, platform.target);
  platform.createLock = create;
  await controller.tick(123, undefined, event);
  assert.equal(platform.locks.get('targets/42/locks/build.json')?.owner.issueNumber, 123);
  assert.deepEqual(platform.dispatched.map(job => job.stage), ['research']);
  platform.finish({ plan: 'Implement the approved spec.' });
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_approval');
  const second = buildCommentEvent(platform, '/sdlc build Another');
  await controller.tick(123, undefined, second);
  assert.match(platform.outputs.get(`comment:${second.commentId}`)!, /^Command rejected: /);
  assert.equal(platform.stored!.state.build?.name, 'Release-1');
  const fresh = new ForeignPlatform();
  fresh.input.labeled = false;
  const invalid = buildCommentEvent(fresh, '/sdlc build bad name');
  await new Controller(fresh, specPolicy, undefined, true).tick(123, undefined, invalid);
  assert.match(fresh.outputs.get(`comment:${invalid.commentId}`)!, /^Command rejected: .*post the corrected command in a new comment\.$/);
  assert.equal(fresh.stored, undefined);
});

test('comment intake ignores non-writers, edited or deleted comments, closed issues and disabled spec mode', async () => {
  for (const reason of ['permission', 'edited', 'deleted', 'closed event', 'closed now', 'disabled']) {
    const platform = new FakePlatform();
    platform.input.open = reason !== 'closed event';
    const event = buildCommentEvent(platform, '/sdlc build', reason === 'permission' ? 'requester' : 'maintainer');
    platform.input.open = reason !== 'closed now';
    if (reason === 'edited') platform.messages[0]!.human = false;
    if (reason === 'deleted') platform.messages.pop();
    await new Controller(platform, reason === 'disabled' ? policy : specPolicy).tick(123, undefined, event);
    assert.equal(platform.stored, undefined, reason);
    assert.equal(platform.outputs.size, 0, reason);
    assert.equal(platform.locks.size, 0, reason);
  }
  const platform = new FakePlatform();
  const invalid = buildCommentEvent(platform, '/sdlc build bad name');
  await new Controller(platform, specPolicy).tick(123, undefined, invalid);
  assert.equal(platform.stored, undefined);
  assert.match(platform.outputs.get('comment:1')!, /accepts one optional name/);
  assert.doesNotMatch(platform.outputs.get('comment:1')!, /bad name/);
});

test('comment and label intake refuse release names that are not valid Git tags before the lock', async () => {
  const usage = parseCommand('/sdlc build a!');
  assert.ok(usage?.kind === 'invalid');
  const commandReason = usage.reason;
  assert.match(commandReason, /no `\.lock` suffix/);
  for (const name of ['..', 'x.lock', '.hidden', 'trailing.']) {
    const commented = new FakePlatform();
    const command = buildCommentEvent(commented, `/sdlc build ${name}`);
    assert.equal(command.command.kind, 'invalid');
    await new Controller(commented, specPolicy).tick(123, undefined, command);
    assert.equal(commented.stored, undefined, name);
    assert.equal(commented.locks.size, 0, name);
    assert.deepEqual(commented.dispatched, [], name);
    assert.equal(commented.outputs.get(`comment:${command.commentId}`), `Command rejected: ${commandReason} Edited comments are not read, so post the corrected command in a new comment.`, name);

    const labeled = new FakePlatform();
    const event = buildEvent(labeled);
    await new Controller(labeled, specPolicy).tick(123, { ...event, body: `### Release name\n\n${name}` });
    assert.equal(labeled.stored, undefined, name);
    assert.equal(labeled.locks.size, 0, name);
    assert.deepEqual(labeled.dispatched, [], name);
    assert.match(labeled.outputs.get('build-refused')!, /release name must be .*no `\.lock` suffix/, name);
  }
});

test('a stored build saves a command rejection before returning in disabled spec mode', async () => {
  const { platform } = await registeredPlan('build');
  const before = platform.stored!.state;
  const jobs = platform.dispatched.length;
  const event = buildCommentEvent(platform, '/sdlc build Another');
  const key = `comment:${event.commentId}`;
  const save = platform.save.bind(platform);
  platform.save = async record => {
    await save(record);
    throw new Error('Lost state response');
  };
  await assert.rejects(new Controller(platform, policy).tick(123, undefined, event), /Lost state response/);
  platform.save = save;
  const calls = platform.calls.comment;
  await new Controller(platform, policy).tick(123, undefined, event);
  assert.equal(platform.outputs.get(key), 'Command rejected: Command not valid in this phase.');
  assert.equal(platform.calls.comment, calls);
  assert.deepEqual(platform.stored!.state, { ...before, processedEvents: [...before.processedEvents, key] });
  assert.equal(platform.dispatched.length, jobs);
});

test('an interrupted comment build keeps its original snapshot and the lock owner on replay', async () => {
  const platform = new FakePlatform();
  platform.input.labeled = false;
  const event = buildCommentEvent(platform);
  const create = platform.createLock.bind(platform);
  platform.createLock = async (path, owner) => {
    assert.equal(platform.stored!.state.intake, 'comment');
    assert.deepEqual(platform.stored!.state.processedEvents, ['comment:1']);
    await create(path, owner);
    throw new Error('Lost lock response');
  };
  await assert.rejects(new Controller(platform, specPolicy).tick(123, undefined, event), /Lost lock response/);
  platform.createLock = create;
  platform.input.body = 'Changed after intake';
  const controller = new Controller(platform, specPolicy);
  await controller.tick(123, undefined, event);
  assert.equal(platform.stored!.state.request, `${event.title}\n\n${event.body}`.trim());
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.match(platform.outputs.get('status')!, /Issue text changed/);
  assert.equal(platform.dispatched.length, 0);
  assert.deepEqual(platform.stored!.state.locks?.acquired, ['locks/build.json']);
});

test('a concurrent label or comment build cannot erase or replace a stored comment intent', async () => {
  const platform = new FakePlatform();
  const event = buildCommentEvent(platform);
  const create = platform.createLock.bind(platform);
  platform.createLock = async (path, owner) => {
    await create(path, { ...owner, issueNumber: 999, intake: 'label' });
    throw Object.assign(new Error('Exists'), { status: 422 });
  };
  const controller = new Controller(platform, specPolicy);
  await controller.tick(123, undefined, event);
  assert.equal(platform.stored!.state.phase, 'cancelled');
  assert.equal(platform.stored!.state.intake, 'comment');
  assert.deepEqual(platform.stored!.state.processedEvents, ['comment:1']);
  assert.deepEqual(platform.stored!.state.locks?.desired, []);
  await controller.tick(123, undefined, event);
  await controller.tick(123, buildEvent(platform));
  assert.equal(platform.stored!.state.phase, 'cancelled');
  assert.equal(platform.locks.get('locks/build.json')?.owner.issueNumber, 999);
  assert.equal(platform.dispatched.length, 0);
});

test('closing an interrupted comment build does not reacquire its provisional lock', async () => {
  const platform = new FakePlatform();
  const event = buildCommentEvent(platform, '/sdlc build');
  platform.createLock = async () => { throw new Error('Interrupted before lock create'); };
  const controller = new Controller(platform, specPolicy);
  await assert.rejects(controller.tick(123, undefined, event), /Interrupted before lock create/);
  platform.input.open = false;
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'cancelled');
  assert.deepEqual(platform.stored!.state.locks?.desired, []);
  assert.equal(platform.dispatched.length, 0);
});

const buildPermissions = { allowTaskSplits: false, vendorSecurityPatches: [], dependencies: [] };
const readerRecord = requirementsSchema.parse(JSON.parse(readNote('requirements.json')));
const manifest: BuildManifest = { built: readerRecord.active,
  features: { '012': { bodyHash: readerRecord.bodyHash, planHash: readerRecord.planHash } },
  planHash: 'b'.repeat(64), scope: { added: [], modified: [], retired: [], rework: [] },
  specHash: 'c'.repeat(64), specSha: 'c'.repeat(40), toolVersions: {}, trace: {} };
const mixedPath = 'test/reader.test.ts';
const mixed = `// @req REQ-012-002
test('REQ-012-002 old text', () => {});
test('unrelated', () => {});`;
const retirement = JSON.stringify({ ...manifest, built: { ...readerRecord.active, ...readerRecord.retired } });

async function buildInput(platform: FakePlatform, sha = baseSha) {
  const inputs = await platform.buildBaseline({ branch: 'main', sha });
  const files = new Map(inputs.files);
  const tests = new Map(inputs.tests);
  const baseline = { ...inputs, files, tests };
  platform.builds.set(sha, baseline);
  return baseline;
}

test('every build validates the whole snapshot before any job; only a writer can retry a repaired baseline', async () => {
  for (const [, enabled] of specSwitches) {
    const platform = new FakePlatform();
    const controller = new Controller(platform, enabled);
    const input = await buildInput(platform);
    input.files.set('specs/013-unselected/spec.md', 'Invalid');
    platform.input.body = '### Feature list\n12';
    await controller.tick(123, buildEvent(platform));
    assert.match(platform.outputs.get('status')!, /spec_baseline_defect.*human must repair/);
    assert.equal(platform.stored!.state.phase, 'blocked');
    platform.baselineSha = 'b'.repeat(40);
    platform.reply('/sdlc retry');
    await controller.tick(123);
    assert.equal(platform.dispatched.length, 0);
    platform.reply('/sdlc retry', 'maintainer');
    await controller.tick(123);
    assert.equal(frozenBuild(platform.stored!.state).specSha, platform.baselineSha);
    assert.equal(platform.dispatched[0]!.stage, enabled.preflight ? 'scan' : 'research');
    assert.equal(platform.locks.size, 1);
    assert.equal(platform.maintenancePublished, 0);
  }
});

test('invalid provenance, no debt, and impossible or oversized test grants stop before dispatch', async () => {
  for (const [reason, message] of [
    ['malformed', /manifest-schema/], ['unrelated', /manifest-ancestry/], ['empty', /scope is empty/],
    ['protected', /split the protected test/], ['oversized', /restrict the scope by feature/],
  ] as const) {
    const platform = new FakePlatform();
    const input = await buildInput(platform);
    input.files.set(buildManifestPath, reason === 'malformed' ? '{}' : reason === 'protected' || reason === 'oversized' ?
      retirement : JSON.stringify(manifest));
    if (reason === 'unrelated') input.isAncestor = async () => false;
    if (reason === 'protected') input.tests.set('test/../reader.test.ts', mixed);
    if (reason === 'oversized') {
      for (let n = 0; n < 60; n++) input.tests.set(`test/${'a'.repeat(220)}${n}.test.ts`, mixed);
      const markdown = input.files.get('specs/012-read-note/spec.md')!;
      const block = markdown.slice(markdown.indexOf('#### REQ'), markdown.indexOf('## Success'));
      const extra = Array.from({ length: 25 }, (_, n) => block.replace('REQ-012-001', `REQ-012-${n + 100}`)).join('');
      input.files.set('specs/012-read-note/spec.md', markdown.replace(block, block + extra));
      const derived = checkSpecSnapshot(input.files, specPolicy.spec!, { base: input.files, derive: true });
      assert.deepEqual(derived.issues, []);
      for (const [path, value] of derived.derived) input.files.set(path, value);
    }
    const controller = new Controller(platform, specPolicy);
    await controller.tick(123, buildEvent(platform));
    await controller.tick(123);
    assert.match(platform.outputs.get('status')!, message);
    assert.equal(platform.dispatched.length, 0);
    assert.equal(platform.stored!.state.phase, 'blocked');
  }
});

test('mixed retirements require an exact writer-approved grant; a revision retires the first plan and its authority', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, specPolicy);
  const input = await buildInput(platform);
  input.files.set(buildManifestPath, retirement);
  input.tests.set(mixedPath, mixed);
  input.tests.set('test/clean.test.ts', mixed.split('\ntest(\'unrelated')[0]!);
  await controller.tick(123, buildEvent(platform));
  assert.deepEqual(frozenBuild(platform.stored!.state).conflicts, [mixedPath]);
  platform.finish({ plan: 'Remove the old behavior.' });
  await controller.tick(123);
  assert.match(planComment(platform), /REQ-012-002 \| retired/);
  assert.match(planComment(platform), /Test conflicts: test\/reader.test.ts/);
  assert.doesNotMatch(platform.outputs.get('status')!, /\/sdlc approve/);
  platform.reply('/sdlc approve v1', 'maintainer');
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:1')!, /Grant each mixed test/);
  assert.equal(platform.stored!.state.approval, undefined);
  platform.reply('/sdlc revise Grant the mixed file', 'maintainer');
  await controller.tick(123);
  assert.equal(platform.stored!.state.plan, undefined);
  platform.finish({ plan: 'Remove the old behavior.', planPolicy: { ...buildPermissions, mutableTests: [mixedPath] } });
  await controller.tick(123);
  const proposed = platform.stored!.state;
  assert.equal(proposed.plan!.version, 2);
  assert.deepEqual(proposed.build!.grants, []);
  assert.deepEqual(proposed.plan!.policy!.requirements, [{ id: 'REQ-012-002', hash: readerRecord.retired['REQ-012-002'] }]);
  platform.reply('/sdlc approve v1', 'maintainer');
  platform.reply('/sdlc approve v2');
  await controller.tick(123);
  assert.equal(platform.stored!.state.approval, undefined);
  platform.reply('/sdlc approve v2', 'maintainer');
  await controller.tick(123);
  assert.equal(platform.stored!.state.approval!.planHash, proposed.plan!.hash);
  assert.deepEqual(platform.stored!.state.build!.grants, [mixedPath]);
  assert.equal(platform.stored!.state.job!.stage, 'decompose');
});

test('a failed freeze read and an interrupted build approval replay with one lock and one job per stage', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, specPolicy);
  const read = platform.buildBaseline.bind(platform);
  platform.buildBaseline = async () => { throw new RetryablePlatformError('Tree unavailable'); };
  await assert.rejects(controller.tick(123, buildEvent(platform)), /Tree unavailable/);
  assert.deepEqual(platform.stored!.state.build, { requestedBy: 'maintainer', grants: [] });
  const lock = [...platform.locks.values()];
  platform.buildBaseline = read;
  await controller.tick(123);
  platform.finish({ plan: 'Use the snapshot.' });
  await controller.tick(123);
  platform.reply('/sdlc approve v1', 'maintainer');
  platform.saveFailure = new Error('Interrupted approval');
  await assert.rejects(controller.tick(123), /Interrupted approval/);
  assert.equal(platform.stored!.state.approval, undefined);
  assert.deepEqual(platform.stored!.state.processedEvents, []);
  platform.saveFailure = undefined;
  await controller.tick(123);
  await controller.tick(123);
  assert.deepEqual(platform.dispatched.map(job => job.stage), ['research', 'decompose']);
  assert.deepEqual([...platform.locks.values()], lock);
  assert.deepEqual(platform.stored!.state.processedEvents, ['comment:1']);
});

test('a code-only merge cannot introduce an unapproved mixed file or silently remove a proposed grant', async () => {
  for (const removed of [true, false]) {
    const platform = new FakePlatform();
    const controller = new Controller(platform, specPolicy);
    const before = await buildInput(platform);
    before.files.set(buildManifestPath, retirement);
    if (removed) before.tests.set(mixedPath, mixed);
    await controller.tick(123, buildEvent(platform));
    platform.finish({ plan: 'Retire the test.', planPolicy: { ...buildPermissions, mutableTests: removed ? [mixedPath] : [] } });
    await controller.tick(123);
    platform.baselineSha = 'b'.repeat(40);
    const after = await buildInput(platform, platform.baselineSha);
    after.files.set(buildManifestPath, retirement);
    if (!removed) after.tests.set(mixedPath, mixed);
    platform.reply('/sdlc approve v1', 'maintainer');
    await controller.tick(123);
    assert.match(platform.outputs.get('comment:1')!, removed ? /editable baseline test/ : /Grant each mixed test/);
    const state = platform.stored!.state;
    assert.equal(state.approval, undefined);
    assert.equal(state.baseSha, baseSha);
    assert.deepEqual(state.build!.grants, []);
  }
});

test('a build rejects agent replacement references, unregistered grants, and changes after the plan was hashed', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, specPolicy);
  await controller.tick(123, buildEvent(platform));
  for (const proposal of [{ requirements: [] }, { mutableTests: ['test/missing.test.ts'] }]) {
    platform.finish({ plan: 'Invalid', planPolicy: { ...buildPermissions, ...proposal } });
    await controller.tick(123);
    assert.equal(platform.stored!.state.plan, undefined);
  }
  assert.match(platform.stored!.state.error!, /editable baseline test/);
  const planned = await registeredPlan('build');
  planned.platform.patch(state => { state.plan!.policy!.mutableTests = [mixedPath]; });
  planned.platform.reply('/sdlc approve v1', 'maintainer');
  await planned.controller.tick(123);
  assert.match(planned.platform.outputs.get('comment:1')!, /integrity/);
  assert.equal(planned.platform.stored!.state.approval, undefined);
});

test('approval compares all frozen inputs before adopting the base, and a revision freezes again', async () => {
  for (const change of ['spec', 'control', 'source', 'manifest', 'code'] as const) {
    const { platform, controller } = await registeredPlan('build');
    const before = platform.stored!.state;
    assert.ok(planComment(platform).includes(baseSha));
    assert.ok(planComment(platform).includes(before.plan!.hash));
    assert.match(planComment(platform), /REQ-012-001 \| added \| The reader must show the saved note/);
    platform.baselineSha = 'b'.repeat(40);
    const inputs = await buildInput(platform, platform.baselineSha);
    if (change === 'spec') {
      const path = 'specs/012-read-note/plan.md';
      inputs.files.set(path, inputs.files.get(path)! + '\nNew design.\n');
      const result = checkSpecSnapshot(inputs.files, specPolicy.spec!, { base: inputs.files, derive: true });
      assert.deepEqual(result.issues, []);
      for (const [path, value] of result.derived) inputs.files.set(path, value);
    } else if (change === 'manifest') inputs.files.set(buildManifestPath, retirement);
    else if (change !== 'code') {
      inputs[change] = new Map([[constitutionPath, { type: 'blob', sha: platform.baselineSha, mode: '100644' }]]);
      platform.trustedChange = true;
    }
    platform.reply('/sdlc approve v1', 'maintainer');
    await controller.tick(123);
    const after = platform.stored!.state;
    assert.equal(frozenBuild(after).specSha, baseSha);
    if (change === 'code') {
      assert.equal(after.approval!.planHash, before.plan!.hash);
      assert.equal(after.baseSha, platform.baselineSha);
      assert.equal(after.headSha, platform.baselineSha);
      assert.equal(after.job!.specSha, baseSha);
    } else {
      assert.deepEqual([after.phase, after.error, after.approval, after.baseSha, after.headSha],
        ['blocked', staleBuild, undefined, baseSha, baseSha]);
      platform.reply('/sdlc revise Use the new snapshot', 'maintainer');
      await controller.tick(123);
      assert.equal(frozenBuild(platform.stored!.state).specSha, platform.baselineSha);
      assert.equal(platform.stored!.state.job!.stage, 'research');
    }
  }
});

test('build preflight keeps coverage, rejects stale jobs, and stops if the snapshot changes before result acceptance', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, specPreflightPolicy);
  await controller.tick(123, buildEvent(platform));
  const state = platform.stored!.state;
  assert.equal(state.job!.purpose, 'baseline_preflight');
  assert.equal(state.job!.specHash, frozenBuild(state).specHash);
  for (const stale of [{ specSha: 'e'.repeat(40) }, { specHash: 'f'.repeat(64) }, { specHash: undefined }, { executionHash: undefined }]) {
    const job = { ...state.job!, runId: 1, ...stale };
    assert.throws(() => assertJobAuthorization(state, job), /Stale/);
    assert.throws(() => assertCurrentResult({ ...state, job }, job.id, baseSha, 1), /Stale/);
  }
  platform.finish({ kind: 'build', baselineCoverage: { lines: 91, branches: 82 } });
  await controller.tick(123);
  assert.equal(platform.stored!.state.baselineCoverage!.lines, 91);
  assert.equal(platform.stored!.state.job!.stage, 'research');
  platform.finish({ plan: 'Obsolete' });
  platform.baselineSha = 'd'.repeat(40);
  (await buildInput(platform, platform.baselineSha)).files.set(buildManifestPath, retirement);
  await controller.tick(123);
  assert.equal(platform.stored!.state.error, staleBuild);
  assert.equal(platform.stored!.state.plan, undefined);
  assert.equal(platform.stored!.state.resumePhase, undefined);
});

test('only a matching, authorized build event can acquire the lock in spec mode', async () => {
  for (const actor of ['requester', 'outsider', 'maintainer']) {
    const platform = new FakePlatform();
    const event = { ...buildEvent(platform), actor };
    const controller = new Controller(platform, specPolicy);
    await controller.tick(123);
    await new Controller(platform, specPolicy, undefined, false).tick(123, event);
    await controller.tick(123, { ...event, label: 'unknown' });
    await controller.tick(123, { ...event, requester: 'someone-else' });
    platform.input.open = false;
    await controller.tick(123, event);
    platform.input.open = true;
    buildLabel(platform, false);
    platform.input.labeled = true;
    await controller.tick(123, event);
    assert.equal(platform.stored, undefined);
    assert.equal(platform.outputs.size, 0);
    assert.equal(platform.locks.size, 0);
    await controller.tick(123, { ...buildEvent(platform), actor });
    assert.equal((await platform.load())?.state.kind, actor === 'maintainer' ? 'build' : undefined);
    assert.equal(platform.locks.size, actor === 'maintainer' ? 1 : 0);
    assert.deepEqual(platform.dispatched.map(job => job.stage), actor === 'maintainer' ? ['research'] : []);
  }
});

test('a build uses the original issue snapshot and requires writer revision after an edit', async () => {
  const platform = new FakePlatform();
  platform.input.body = '### Release name\n\nv1.0\n\n### Feature list\n\n12';
  const event = buildEvent(platform);
  platform.input.body = 'Changed after labeling';
  const controller = new Controller(platform, specPreflightPolicy);
  await controller.tick(123, event);
  const state = platform.stored!.state;
  assert.equal(state.intake, 'label');
  assert.equal(state.requester, 'maintainer');
  assert.equal(state.branch, 'agentic/build-123-v1');
  assert.equal(state.request, `${event.title}\n\n${event.body}`);
  assert.deepEqual(frozenBuild(state).features, ['012']);
  assert.equal(state.build!.name, 'v1.0');
  assert.equal(state.phase, 'blocked');
  assert.match(platform.outputs.get('status')!, /Issue text changed/);
  platform.reply('/sdlc cancel', 'requester');
  platform.reply('/sdlc revise New scope', 'requester');
  platform.reply('/sdlc retry', 'maintainer');
  await controller.tick(123, event);
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.locks.size, 1);
  assert.deepEqual(platform.dispatched, []);
  platform.reply('/sdlc cancel', 'maintainer');
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'cancelled');
  assert.equal(platform.locks.size, 0);
});

test('a label build survives later ticks until closure or removal of the build label', async () => {
  for (const close of [true, false]) {
    const platform = new FakePlatform();
    const controller = new Controller(platform, specPolicy);
    const event = buildEvent(platform);
    await controller.tick(123, event);
    await controller.tick(123);
    assert.equal(platform.stored!.state.phase, 'researching');
    if (close) platform.input.open = false;
    else {
      platform.input.labeled = true;
      buildLabel(platform, false);
    }
    await controller.tick(123);
    assert.equal(platform.stored!.state.phase, 'cancelled');
    assert.equal(platform.locks.size, 0);
    await controller.tick(123, event);
    assert.equal(platform.stored!.state.phase, 'cancelled');
  }
});

test('invalid and busy build requests leave no state and retries reuse one refusal per cause', async () => {
  const platform = new FakePlatform();
  const event = buildEvent(platform);
  const controller = new Controller(platform, specPolicy);
  for (let i = 0; i < 2; i++) await controller.tick(123, { ...event, body: '### Feature list\n12-15' });
  assert.equal(platform.locks.size, 0);
  assert.match(platform.outputs.get('build-refused')!, /feature numbers/);
  platform.locks.set('locks/build.json', { owner: { kind: 'build', intake: 'comment', issueNumber: 9999 }, sha: 'lock' });
  for (let i = 0; i < 2; i++) await controller.tick(123, event);
  assert.match(platform.outputs.get('build-busy')!, /build #9999 \(comment intake\)/);
  assert.equal(platform.outputs.size, 2);
  assert.equal(platform.version, undefined);
  assert.equal(platform.stored, undefined);
});

test('an interrupted lock create reuses the recorded writer and request on a later tick', async () => {
  const platform = new FakePlatform();
  const event = buildEvent(platform);
  const create = platform.createLock.bind(platform);
  platform.createLock = async (path, owner) => {
    assert.deepEqual(platform.stored!.state.locks, { desired: [path], acquired: [] });
    await create(path, owner);
    throw new Error('Lost response');
  };
  await assert.rejects(new Controller(platform, specPolicy).tick(123, event), /Lost response/);
  platform.createLock = create;
  const restart = new Controller(platform, specPolicy);
  await restart.tick(123, { ...event, actor: 'other', body: '### Release name\nchanged' });
  await restart.tick(123);
  assert.equal(frozenBuild(platform.stored!.state).requestedBy, 'maintainer');
  assert.equal(platform.stored!.state.build!.name, undefined);
  assert.deepEqual(platform.stored!.state.locks?.acquired, ['locks/build.json']);
  assert.deepEqual([...platform.outputs.keys()], ['status']);
  assert.deepEqual(platform.dispatched.map(job => job.stage), ['research']);
});

for (const [setting, controllerPolicy] of specSwitches) {
  test(`a spec change preflights the default branch with the spec check and resumes research on a pass when policy.preflight is ${setting}`,
    async () => {
      const platform = new FakePlatform();
      const controller = new Controller(platform, controllerPolicy);
      await controller.tick(123, intake(platform));
      let state = platform.stored!.state;
      assert.deepEqual([state.kind, state.phase], ['spec_change', 'preflighting']);
      assert.deepEqual([state.job!.purpose, state.job!.stage, state.job!.probeSha], ['baseline_preflight', 'validate', baseSha]);
      assert.deepEqual(platform.dispatched.map(job => job.stage), ['validate']);
      assert.equal(state.approval, undefined);
      platform.finish({ kind: 'spec_change' });
      await controller.tick(123);
      state = platform.stored!.state;
      assert.equal(state.job!.stage, 'research');
      assert.deepEqual(state.evidence, []);
      assert.equal(state.preflight, undefined);
    });
}

test('policy.preflight still decides the delivery baseline and dependency preflights', async () => {
  const { preflight: _delivery, ...deliverySettings } = policy;
  const dependency = { id: 'library', package: 'library', license: 'MIT', variants: [{ version: '1.0.0', files: [
    { path: 'apps/vendor/lib.js', archivePath: 'package/lib.js', role: 'runtime' as const, sha256: fileDigest('upstream') },
    { path: 'apps/vendor/LICENSE', archivePath: 'package/LICENSE', role: 'license' as const, sha256: fileDigest('license') },
  ] }] };
  for (const [setting, controllerPolicy, enabled] of [
    ['false', policy, false],
    ['omitted', policySchema.parse(deliverySettings), false],
    ['true', { ...policy, preflight: true }, true],
  ] as const) {
    const platform = new FakePlatform();
    const controller = new Controller(platform, controllerPolicy);
    await controller.tick(123, intake(platform));
    let state = platform.stored!.state;
    assert.deepEqual([state.kind, state.phase, state.job!.stage],
      [undefined, enabled ? 'preflighting' : 'researching', enabled ? 'scan' : 'research'], setting);
    if (enabled) {
      platform.finish();
      await controller.tick(123);
    }
    platform.finish({ plan: 'Use the pinned dependency', planPolicy: { allowTaskSplits: false, vendorSecurityPatches: [], dependencies: [dependency] } });
    await controller.tick(123);
    state = platform.stored!.state;
    assert.deepEqual([state.phase, state.job?.purpose], enabled ? ['preflighting', 'dependency_preflight'] : ['awaiting_approval', undefined], setting);
  }
});

async function plannedSpecChange(controllerPolicy: Policy, research = specResearch(), number = 123) {
  const platform = new FakePlatform();
  platform.input.number = number;
  const controller = new Controller(platform, controllerPolicy);
  await controller.tick(number, intake(platform));
  platform.finish({ kind: 'spec_change' });
  await controller.tick(number);
  platform.finish(research);
  await controller.tick(number);
  return { platform, controller };
}

test('spec research has one bounded repair, even after restart, and no invalid plan comment', async () => {
  const controllerPolicy = { ...specPolicy, maxJobAttempts: 3 };
  const malformed = { ...addNote, contentHash: 'a'.repeat(64), baseHash: null };
  const { platform } = await plannedSpecChange(controllerPolicy, { ...specResearch(), specDelta: [malformed] });
  const current = () => platform.stored!.state;
  assert.match(current().job!.feedback, /^Spec proposal rejected: invalid-report\./);
  assert.equal(current().plan, undefined);
  const controller = new Controller(platform, controllerPolicy);
  platform.reply('/sdlc pause');
  await controller.tick(123);
  platform.reply('/sdlc resume', 'maintainer');
  await controller.tick(123);
  platform.finish({ ...specResearch(), specDelta: [{ ...addNote, text: '[NEEDS CLARIFICATION: @untrusted]' }] });
  await controller.tick(123);
  assert.equal(current().phase, 'blocked');
  assert.match(current().error!, /clarification specs\/012-preview\/spec.md:\d+.*revise/);
  assert.doesNotMatch(current().error!, /untrusted/);
  assert.equal([...platform.outputs.keys()].some(key => key.startsWith('plan:')), false);
  platform.reply('/sdlc retry', 'maintainer');
  await controller.tick(123);
  assert.equal(current().job, undefined);
  platform.reply('/sdlc revise Add the title.');
  await controller.tick(123);
  platform.finish({ kind: 'spec_change' });
  await controller.tick(123);
  platform.finish({ ...specResearch(), changeType: undefined });
  await controller.tick(123);
  assert.match(current().job!.feedback, /missing-request-or-delta/);
  platform.finish(specResearch());
  await controller.tick(123);
  assert.equal(current().phase, 'awaiting_approval');
  assert.equal(current().plan?.version, 1);
});

test('a fix approval binds immutable text and classification, resolved grants, tasks, and execution inputs', async () => {
  const fix = { classification: 'spec_gap' as const, symptom: 'No title', requirementIds: ['NEW-1'] };
  const grant = { id: 'DEC-001', question: 'Which title?', selectionCriteria: ['Use existing'],
    options: [{ id: 'a', description: 'First' }, { id: 'b', description: 'Second' }], requirementIds: ['NEW-1'] };
  const { platform, controller } = await plannedSpecChange(specPolicy, { ...specResearch(), changeType: 'fix', fix,
    planPolicy: { requirements: [{ id: 'NEW-1' }], allowTaskSplits: false, dependencies: [], vendorSecurityPatches: [],
      decisionGrants: [grant] } });
  const plan = platform.stored!.state.plan!;
  const comment = planComment(platform);
  assert.match(comment, /Request type: \*\*fix\*\*/);
  assert.match(comment, /Fix classification: \*\*spec_gap\*\*/);
  assert.ok(comment.includes(fix.symptom) && comment.includes(requirementHash(addNote.text, addNote.scenarios)));
  assert.notEqual(plan.hash, planHash({ ...plan, changeType: 'feature', fix: undefined }));
  assert.notEqual(plan.hash, planHash({ ...plan, fix: { ...fix, classification: 'spec_defect' } }));
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  const state = platform.stored!.state;
  assert.deepEqual(state.plan, plan);
  assert.equal(state.approval!.planHash, plan.hash);
  assert.match(platform.outputs.get('status')!, /NEW-1.*REQ-012-003/);
  assertApproved(state);
  assert.deepEqual(state.tasks[0]!.requirementIds, ['REQ-012-003']);
  validateRequirementCoverage(state.tasks, state);
  assert.throws(() => validateRequirementCoverage([{ ...state.tasks[0]!, requirementIds: ['NEW-1'] }], state), /exactly/);
  assert.throws(() => resolvedRequirements(state, ['NEW-2']), /Unmapped/);
  const job = state.job!;
  job.runId = 444;
  for (const edit of [(s: Lifecycle) => { s.spec!.allocation['NEW-1'] = 'REQ-012-004'; },
    (s: Lifecycle) => { s.spec!.features = ['013']; }, (s: Lifecycle) => { s.baseSha = 'b'.repeat(40); },
    (s: Lifecycle) => { s.spec!.fix!.classification = 'implementation_defect'; }]) {
    const changed = structuredClone(state);
    edit(changed);
    assert.throws(() => assertApproved(changed), /intact/);
    assert.throws(() => assertCurrentResult(changed, job.id, job.inputSha, 444), /Execution breakdown/);
  }
  assert.deepEqual(acceptDelegatedDecision(state, job, 444, { grantId: grant.id, optionId: 'a',
    rationale: 'Existing', evidence: ['Plan'] }, job.createdAt), { accepted: true });
});

test('spec approval checks the source inside the lock, rejects stale hashes and releases only new locks', async () => {
  const change = { ...addNote, op: 'modify' as const, id: 'REQ-012-001' };
  const { platform, controller } = await plannedSpecChange(specPolicy, { ...specResearch(), specDelta: [change] });
  const plan = platform.stored!.state.plan!;
  assert.ok(planComment(platform).includes(plan.specProposal![0]!.baseHash!));
  const load = platform.proposalBase.bind(platform);
  platform.baselineSha = 'c'.repeat(40);
  platform.proposalBase = async (sha, features, frozen) => {
    assert.equal(platform.locks.size, 1);
    assert.deepEqual([sha, features, frozen], [platform.baselineSha, ['012'], baseSha]);
    const base = await load(sha, features);
    base.requirements['012']!.active[change.id] = 'f'.repeat(64);
    return base;
  };
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:1')!, /the spec changed since the plan; use \/sdlc revise/);
  assert.equal(platform.locks.size, 0);
  assert.equal(platform.stored!.state.approval, undefined);
  platform.proposalBase = async () => { throw new SourceConstitutionChanged('The source constitution changed; use /sdlc revise'); };
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:2')!, /constitution changed/);
  assert.equal(platform.locks.size, 0);
  platform.proposalBase = async () => { throw Object.assign(new Error('Unavailable'), { status: 503 }); };
  platform.reply('/sdlc approve v1');
  await assert.rejects(controller.tick(123), /Unavailable/);
  assert.equal(platform.locks.size, 0);
  assert.deepEqual(platform.stored!.state.processedEvents, ['comment:1', 'comment:2']);
  platform.proposalBase = load;
  await controller.tick(123);
  assert.equal(platform.stored!.state.approval!.commentId, 3);
});

test('a competing owner prevents allocation and a feature created after preview cannot be claimed', async () => {
  const { platform, controller } = await specPlan();
  await platform.createLock('locks/feature/012.json', { issueNumber: 99, kind: 'spec_change', intake: 'label' });
  platform.proposalBase = async () => assert.fail('No allocation read while busy');
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:1')!, /busy: spec_change #99/);
  assert.deepEqual(platform.stored!.state.spec!.allocation, {});
  const other = await plannedSpecChange(specPolicy, specResearch('123'));
  const base = await other.platform.proposalBase(baseSha, ['012']);
  base.requirements['123'] = { ...base.requirements['012']!, active: {}, retired: {} };
  other.platform.proposalBase = async () => base;
  other.platform.reply('/sdlc approve v1');
  await other.controller.tick(123);
  assert.match(other.platform.outputs.get('comment:1')!, /spec changed/);
  assert.equal(other.platform.stored!.state.approval, undefined);
});

test('a rejected revision keeps the original lock but not the previous allocation or the newly acquired lock', async () => {
  const { platform, controller } = await specPlan();
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  const retained = platform.locks.get('locks/feature/012.json');
  platform.reply('/sdlc revise Add another feature.');
  await controller.tick(123);
  platform.finish({ kind: 'spec_change' });
  await controller.tick(123);
  platform.finish({ ...specResearch(), specDelta: [addNote, { ...addNote, id: 'NEW-2', feature: '013' }] });
  await controller.tick(123);
  platform.proposalBase = async () => {
    assert.equal(platform.locks.size, 2);
    return { requirements: {}, specs: {}, featureCount: 0, documents: new Map() };
  };
  platform.reply('/sdlc approve v2');
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:3')!, /spec changed/);
  assert.deepEqual([...platform.locks], [['locks/feature/012.json', retained]]);
  assert.deepEqual(platform.stored!.state.spec!.allocation, {});
  assert.equal(platform.stored!.state.approval, undefined);
});

test('one extra space in an approved block prevents the controller from writing the change', async () => {
  const { platform, controller } = await specPlan();
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  const path = 'specs/012-read-note/spec.md';
  const content = readNote('spec.md').replace('## Success Criteria',
    '#### REQ-012-003\n\nThe reader must show a title.\n\n- Given a note, When I read it, Then I see a title\n\n## Success Criteria');
  platform.finish({ changes: [{ path, content: content.replace('show a title', 'show  a title') }] });
  await controller.tick(123);
  assert.equal(platform.changed, 0);
  assert.match(platform.stored!.state.error!, /block differs from approval/);
  platform.finish({ changes: [{ path, content }] });
  await controller.tick(123);
  assert.equal(platform.changed, 1);
  assert.equal(platform.stored!.state.phase, 'scanning');
});

const reviewPath = 'specs/012-read-note/spec.md';
const proseFinding = { path: reviewPath, line: 11, target: 'prose' as const, requirementIds: [], text: 'Define empty notes.' };

async function analyzeSpec() {
  const { platform, controller } = await specPlan();
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  const state = platform.stored!.state;
  const block = renderProposal(state.plan!.specProposal!, state.spec!.allocation)[0]!.block!;
  const content = readNote('spec.md').replace('## Success Criteria', block + '## Success Criteria');
  platform.finish({ changes: [{ path: reviewPath, content }] });
  await controller.tick(123);
  for (const expected of ['scan', 'validate']) {
    assert.equal(platform.stored!.state.job!.stage, expected);
    platform.finish();
    await controller.tick(123);
  }
  assert.equal(platform.stored!.state.job!.stage, 'review');
  return { platform, controller, content, block };
}

async function openSpec() {
  const fixture = await analyzeSpec();
  fixture.platform.finish();
  await fixture.controller.tick(123);
  assert.equal(fixture.platform.stored!.state.phase, 'pr_open');
  return fixture;
}

test('two published changes to different features have no shared changed path', async () => {
  const { platform: first } = await openSpec();
  const { platform, controller } = await plannedSpecChange(specPolicy, specResearch('013'), 124);
  platform.reply('/sdlc approve v1');
  await controller.tick(124);
  const state = platform.stored!.state;
  const block = renderProposal(state.plan!.specProposal!, state.spec!.allocation)[0]!.block!;
  const content = readNote('spec.md').replaceAll('REQ-012-', 'REQ-013-').replace('## Success Criteria', block + '## Success Criteria');
  platform.finish({ changes: [{ path: 'specs/013-read-note/spec.md', content }] });
  await controller.tick(124);
  for (const stage of ['scan', 'validate', 'review']) {
    assert.equal(platform.stored!.state.job!.stage, stage);
    platform.finish();
    await controller.tick(124);
  }
  assert.equal(platform.stored!.state.phase, 'pr_open');
  assert.ok(platform.specFiles.has('specs/changes/issue-124.md'));
  assert.deepEqual([...platform.specFiles.keys()].filter(path => first.specFiles.has(path)), []);
});

test('an authorized spec revision survives a lost closure receipt and retains the same locks through v2', async () => {
  const { platform, controller } = await openSpec();
  const locks = [...platform.locks];
  const current = () => platform.stored!.state;
  platform.reply('/sdlc revise Ignore the proposal', 'visitor');
  await controller.tick(123);
  for (const [owned, head] of [[false, undefined], [true, baseSha]] as const) {
    platform.owned = owned;
    platform.head = head;
    platform.reply('/sdlc revise Stale PR');
    await controller.tick(123);
    assert.equal(platform.disposition, 'open');
    assert.equal(current().revisions, undefined);
  }
  platform.head = undefined;
  platform.reply('/sdlc revise Show the heading instead.');
  const save = platform.save.bind(platform);
  platform.save = async record => {
    if (record.state.spec?.superseding) throw new Error('State write conflict');
    await save(record);
  };
  await assert.rejects(controller.tick(123), /State write conflict/);
  assert.equal(platform.disposition, 'open');
  platform.save = save;
  const close = platform.supersedeSpec.bind(platform);
  platform.supersedeSpec = async state => {
    await close(state);
    throw new Error('Lost closure receipt');
  };
  await assert.rejects(controller.tick(123), /Lost closure receipt/);
  assert.equal(current().spec!.superseding, 126);
  platform.supersedeSpec = close;
  const restart = new Controller(platform, specPolicy);
  await restart.tick(123);
  const revised = current();
  assert.equal(revised.branch, 'agentic/spec-123-v2');
  assert.deepEqual([revised.approval, revised.prNumber, revised.prFeedback, revised.spec!.allocation, revised.evidence],
    [undefined, undefined, undefined, {}, []]);
  assert.deepEqual(revised.revisions?.map(item => [item.version, item.feedback]), [[2, 'Show the heading instead.']]);
  assert.equal(revised.job!.purpose, 'baseline_preflight');
  platform.finish({ kind: 'spec_change' });
  await restart.tick(123);
  assert.equal(current().job!.feedback, 'Show the heading instead.');
  platform.finish(specResearch());
  await restart.tick(123);
  assert.equal(current().plan!.version, 2);
  platform.reply('/sdlc approve v2');
  await restart.tick(123);
  assert.deepEqual([...platform.locks], locks);
  assert.equal(current().job!.stage, 'code');
});

test('spec PR feedback can repair prose and plan but cannot change a requirement', async () => {
  for (const bound of [false, true]) {
    const { platform, content, block } = await openSpec();
    const controller = new Controller(platform, policySchema.parse({ ...specPolicy, prFeedback: { autoRound: false,
      sources: ['copilot_review'], maxRounds: 2, resolveFixedBotThreads: false } }));
    const current = () => platform.stored!.state;
    const original = current().headSha;
    const plan = 'specs/012-read-note/plan.md';
    platform.threads = [{ ...thread(1), path: reviewPath }, { ...thread(2), path: plan }];
    platform.reply('/sdlc address r1');
    await controller.tick(123);
    assert.equal(current().job?.purpose, 'pr_feedback');
    platform.finish({ verdicts: [verdict('F1', 'fix'), verdict('F2', 'fix')], findingsHash: current().job!.findingsHash });
    await controller.tick(123);
    assert.equal(current().job?.stage, 'code');
    platform.finish({ changes: [
      { path: reviewPath, content: bound ? content.replace(block, block.replace('show', 'hide')) :
        content.replace('A note can be empty.', 'A note can have no text.') },
      { path: plan, content: readNote('plan.md') + '\nShow the title.\n' },
    ] });
    await controller.tick(123);
    if (bound) {
      assert.equal(current().headSha, original);
      assert.match(current().error!, /block differs from approval/);
      platform.reply('/sdlc revise Change the title requirement', 'maintainer');
      await controller.tick(123);
      assert.equal(current().prFeedback, undefined);
      assert.equal(current().branch, 'agentic/spec-123-v2');
      assert.equal(platform.locks.size, 1);
    } else {
      assert.notEqual(current().headSha, original);
      for (const stage of ['scan', 'validate', 'review']) {
        assert.equal(current().job?.stage, stage);
        platform.finish();
        await controller.tick(123);
      }
      assert.equal(current().prFeedback?.status, 'done');
      assert.equal(current().prNumber, 126);
      assert.equal(platform.draft, false);
    }
  }
});

test('movement during spec review blocks overlap or trusted drift, and integrates unrelated changes before all gates', async () => {
  for (const movement of ['trusted', 'overlap', 'other']) {
    const { platform, controller } = await analyzeSpec();
    const current = () => platform.stored!.state;
    const original = current();
    platform.baselineSha = 'c'.repeat(40);
    platform.trustedChange = movement === 'trusted';
    if (movement === 'overlap') platform.integrateSpec = async () => { throw new SpecGateError('spec_conflict', reviewPath); };
    platform.finish();
    await controller.tick(123);
    assert.equal(platform.published, 0);
    if (movement !== 'other') {
      assert.equal(current().phase, 'blocked');
      assert.match(current().error!, /\/sdlc revise/);
      assert.equal(current().headSha, original.headSha);
      continue;
    }
    assert.equal(current().baseSha, baseSha);
    assert.equal(current().spec?.integratedSha, platform.baselineSha);
    assert.notEqual(current().headSha, original.headSha);
    assert.deepEqual(current().evidence, []);
    assertApproved(current());
    for (const stage of ['scan', 'validate', 'review']) {
      assert.equal(current().job!.stage, stage);
      assert.equal(current().job!.specSha, current().headSha);
      platform.finish();
      await controller.tick(123);
    }
    assert.equal(platform.integrations, 1);
    assert.equal(platform.published, 1);
  }
});

test('a lost spec integration state write resumes from the exact saved target before checking a newer base', async () => {
  const { platform, controller } = await analyzeSpec();
  const target = 'c'.repeat(40);
  const head = 'f'.repeat(40);
  platform.baselineSha = target;
  platform.finish();
  const save = platform.save.bind(platform);
  platform.save = async record => {
    if (record.state.spec?.integratedSha) throw new Error('State write conflict');
    await save(record);
  };
  await assert.rejects(controller.tick(123), /State write conflict/);
  assert.deepEqual(platform.stored!.state.spec!.pendingIntegration, { targetSha: target, headSha: head });
  platform.save = save;
  platform.baselineSha = 'e'.repeat(40);
  platform.integrateSpec = async (state, sha) => {
    assert.equal(sha, target);
    return state.spec!.pendingIntegration!.headSha;
  };
  await new Controller(platform, specPolicy).tick(123);
  const state = platform.stored!.state;
  assert.equal(state.spec!.integratedSha, target);
  assert.equal(state.spec!.pendingIntegration, undefined);
  assert.equal(state.job!.stage, 'scan');
  assert.equal(state.job!.inputSha, head);
  assert.deepEqual(state.evidence, []);
});

test('a closed spec PR releases locks but only an owned, gated merge receives credit', async () => {
  for (const outcome of ['closed', 'outside', 'unowned', 'missing-sha', 'stale-evidence', 'cancelled-then-merged']) {
    const { platform, controller } = await openSpec();
    if (outcome === 'cancelled-then-merged') {
      platform.input.open = false;
      await controller.tick(123);
      assert.equal(platform.locks.size, 1);
    }
    platform.disposition = outcome === 'closed' ? 'closed' : 'merged';
    if (outcome === 'outside') platform.head = baseSha;
    if (outcome === 'unowned') platform.owned = false;
    if (outcome === 'missing-sha') platform.mergeSha = undefined;
    if (outcome === 'stale-evidence') platform.patch(state => { state.evidence[0]!.specHash = '0'.repeat(64); });
    await controller.tick(123);
    const verified = outcome === 'cancelled-then-merged';
    assert.equal(platform.stored!.state.phase, verified ? 'merged' : 'cancelled', outcome);
    assert.equal(platform.stored!.state.spec!.mergeSha, verified ? platform.mergeSha : undefined);
    assert.equal(platform.outputs.get('status')!.includes('Spec merged. Not yet built.'), verified);
    assert.equal(platform.locks.size, 0);
    const version = platform.version;
    await controller.tick(123);
    assert.equal(platform.version, version);
  }
});

test('spec analyze blocks bound regions and approved IDs even when the reviewer calls them editable', async () => {
  for (const finding of [
    { ...proseFinding, line: 17 },
    { ...proseFinding, line: 21, target: 'plan' as const },
    { ...proseFinding, line: 23 },
    { ...proseFinding, path: 'specs/012-read-note/plan.md', requirementIds: ['REQ-012-003'] },
    { ...proseFinding, text: 'Define empty notes for REQ-012-003.' },
    { ...proseFinding, target: 'bound_text' as const },
  ]) {
    const { platform, controller } = await analyzeSpec();
    platform.finish({ outcome: 'changes_requested', findings: [proseFinding, finding] });
    await controller.tick(123);
    const state = platform.stored!.state;
    assert.deepEqual([state.phase, state.repairs, state.job, state.resumePhase, state.evidence], ['blocked', 0, undefined, undefined, []]);
    assert.match(platform.outputs.get('status')!, /Define empty notes.*\/sdlc revise/);
    platform.reply('/sdlc retry', 'maintainer');
    platform.reply('/sdlc revise Ignore review', 'visitor');
    await new Controller(platform, specPolicy).tick(123);
    assert.equal(platform.stored!.state.phase, 'blocked');
    assert.equal(platform.dispatched.length, 6);
    platform.reply('/sdlc revise Define empty notes');
    await controller.tick(123);
    assert.equal(platform.stored!.state.job?.purpose, 'baseline_preflight');
    assert.equal(platform.stored!.state.spec?.specHash, undefined);
  }
});

test('spec review cannot exceed the repair budget or publish after qualification fails', async () => {
  for (const exhausted of [true, false]) {
    const { platform } = await analyzeSpec();
    const controller = new Controller(platform, { ...specPolicy, maxRepairs: 0 });
    platform.publish = async () => { throw new SpecGateError('candidate-hash'); };
    platform.finish(exhausted ? { outcome: 'changes_requested', findings: [proseFinding] } : {});
    await controller.tick(123);
    await new Controller(platform, specPolicy).tick(123);
    const state = platform.stored!.state;
    assert.equal(state.phase, 'blocked');
    assert.match(state.error!, exhausted ? /repair budget exhausted/ : /candidate-hash specs\/:1/);
    assert.deepEqual([state.evidence, state.job, state.repairs, state.publishIntent, platform.published], [[], undefined, 0, undefined, 0]);
  }
});

test('spec analyze replays a prose repair once, rejects block drift, and gates the repaired head in order', async () => {
  const { platform, controller, content, block } = await analyzeSpec();
  const reviewed = platform.stored!.state;
  const snapshot = reviewed.spec!.specHash;
  const planFinding = { ...proseFinding, path: 'specs/012-read-note/plan.md', line: 5 };
  platform.finish({ outcome: 'changes_requested', findings: [{ ...proseFinding, target: 'plan' }, planFinding] });
  const save = platform.save.bind(platform);
  platform.save = async record => {
    if (record.state.phase === 'coding') throw new Error('Interrupted repair');
    await save(record);
  };
  await assert.rejects(controller.tick(123), /Interrupted repair/);
  platform.save = save;
  const restart = new Controller(platform, specPolicy);
  await restart.tick(123);
  const current = () => platform.stored!.state;
  assert.equal(current().repairs, 1);
  assert.equal(current().job!.stage, 'code');
  assert.deepEqual(JSON.parse(current().job!.feedback), [proseFinding, { ...planFinding, target: 'plan' }]);
  assert.deepEqual(current().evidence, []);
  platform.finish({ changes: [{ path: reviewPath, content: content.replace(block, block.replace('show', 'hide')) }] });
  await restart.tick(123);
  assert.equal(current().headSha, reviewed.headSha);
  assert.match(current().error!, /block differs from approval/);
  platform.finish({ changes: [{ path: reviewPath, content: content.replace('A note can be empty.', 'An empty note has no text.') }] });
  await restart.tick(123);
  assert.notEqual(current().headSha, reviewed.headSha);
  assert.notEqual(current().spec!.specHash, snapshot);
  assert.deepEqual(current().evidence, []);
  platform.finish({ specHash: snapshot });
  await restart.tick(123);
  assert.deepEqual(current().evidence, []);
  for (const gate of ['scan', 'validate', 'review']) {
    assert.equal(current().job!.stage, gate);
    assert.equal(current().job!.specSha, current().headSha);
    platform.finish();
    await restart.tick(123);
  }
  assert.equal(platform.published, 1);
  assert.deepEqual(current().evidence.map(item => item.stage), ['scan', 'validate', 'review']);
  assert.ok(current().evidence.every(item => item.specHash === current().spec!.specHash && item.sha === current().headSha));
});

test('spec review rejects stale and incomplete receipts, unauthorized edits and unlocated requests', async () => {
  for (const result of [
    { kind: undefined }, { kind: 'build' }, { specHash: undefined }, { specHash: 'd'.repeat(64) }, { inputSha: baseSha },
    { changes: [{ path: reviewPath, content: 'replacement' }] }, { findings: [proseFinding] }, { outcome: 'changes_requested' },
    { outcome: 'changes_requested', findings: [{ ...proseFinding, line: 999 }] },
    { outcome: 'changes_requested', findings: [{ ...proseFinding, path: 'specs/013-read-note/spec.md' }] },
  ] satisfies Partial<Report>[]) {
    const { platform, controller } = await analyzeSpec();
    platform.finish(result);
    await controller.tick(123);
    const state = platform.stored!.state;
    assert.equal(state.job?.stage, 'review');
    assert.equal(state.repairs, 0);
    assert.equal(platform.published, 0);
    assert.equal(platform.changed, 1);
    assert.match(state.error!, /Worker output rejected/);
  }
});

test('an incomplete analyze review repeats missing gates before another review', async () => {
  const { platform, controller } = await analyzeSpec();
  const state = platform.stored!.state;
  for (const stale of [{ specSha: state.baseSha }, { specHash: undefined }, { specHash: 'f'.repeat(64) }, { executionHash: undefined }]) {
    assert.throws(() => assertJobAuthorization(state, { ...state.job!, ...stale }), /spec candidate binding/);
  }
  platform.finish({ outcome: 'blocked', blocker: { category: 'incomplete_work', scope: 'repository', paths: [],
    constraint: 'Review unfinished', diagnostics: [], remedies: ['Repeat review'] } });
  await controller.tick(123);
  assert.deepEqual(platform.stored!.state.evidence, []);
  for (const gate of ['scan', 'validate', 'review']) {
    assert.equal(platform.stored!.state.job!.stage, gate);
    platform.finish();
    await controller.tick(123);
  }
  assert.equal(platform.published, 1);
});

test('a rejected cumulative spec diff stops dispatch with a bounded, replayable diagnostic', async () => {
  const { platform, controller } = await specPlan();
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  const state = platform.stored!.state;
  const block = renderProposal(state.plan!.specProposal!, state.spec!.allocation)[0]!.block!;
  platform.specCandidate = async () => { throw new SpecGateError('candidate-diff', 'app.js\n@untrusted'); };
  platform.finish({ changes: [{ path: reviewPath, content: readNote('spec.md').replace('## Success Criteria', block + '## Success Criteria') }] });
  await controller.tick(123);
  await new Controller(platform, specPolicy).tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.stored!.state.error, 'Spec gate rejected: candidate-diff app.js??untrusted:1. Use /sdlc revise <feedback>.');
  assert.deepEqual(platform.dispatched.map(item => item.stage), ['validate', 'research', 'code']);
});

test('a fix synthesizes one authorized task and derives the complete delta again after a plan-only repair', async () => {
  const specPath = 'specs/012-read-note/spec.md';
  const existing = parseSpec(readNote('spec.md')).requirements[0]!;
  const retired = { feature: '012', op: 'retire' as const, id: existing.id, text: existing.text, scenarios: existing.scenarios };
  const modified = { ...retired, feature: '013', op: 'modify' as const, id: 'REQ-013-001',
    scenarios: [...existing.scenarios, { given: 'a title', when: 'I open the note', then: 'I see the title' }] };
  const fix = { symptom: 'Missing title', classification: 'implementation_defect' as const, requirementIds: [modified.id] };
  const { platform, controller } = await plannedSpecChange(specPolicy, { ...specResearch(), changeType: 'fix', fix,
    specDelta: [retired, modified, addNote] });
  const approved = platform.stored!.state.plan!;
  platform.reply('/sdlc approve v1', 'visitor');
  await controller.tick(123);
  assert.equal(platform.stored!.state.approval, undefined);
  assert.equal(platform.locks.size, 0);
  platform.task = async () => assert.fail('No task issue for a spec change');
  platform.reply('/sdlc approve v1', 'maintainer');
  const save = platform.save.bind(platform);
  platform.save = async record => {
    if (record.state.phase === 'coding') throw new Error('Interrupted task save');
    await save(record);
  };
  await assert.rejects(controller.tick(123), /Interrupted task save/);
  assert.equal(platform.stored!.state.phase, 'decomposing');
  platform.save = save;
  const restart = new Controller(platform, specPolicy);
  await restart.tick(123);
  const state = platform.stored!.state;
  assert.deepEqual(platform.dispatched.map(job => job.stage), ['validate', 'research', 'code']);
  assert.equal(platform.linked, 0);
  assert.equal(state.tasks.length, 1);
  assert.equal(state.job!.taskId, 'update-specs');
  assert.deepEqual(state.tasks[0]!.requirementIds, [existing.id, modified.id, 'REQ-012-003']);
  const blocks = renderProposal(approved.specProposal!, state.spec!.allocation);
  assert.equal(blocks[0]!.block, null);
  const old = requirementBlocks(readNote('spec.md')).get(existing.id)!;
  const prose = readNote('spec.md').replace(old, blocks[2]!.block!).replace('A note can be empty.', 'A title can be empty.');
  platform.finish({ changes: [
    { path: specPath, content: prose },
    { path: 'specs/012-read-note/plan.md', content: readNote('plan.md').replace(existing.id, 'REQ-012-003') },
    { path: 'specs/013-read-note/spec.md', content: readNote('spec.md').replace(old, blocks[1]!.block!) },
  ] });
  await restart.tick(123);
  assert.equal(platform.stored!.state.job?.stage, 'scan');
  assert.equal(platform.stored!.state.tasks[0]!.completed, true);
  const base = await platform.proposalBase(baseSha, ['012', '013']);
  const record = (feature: string) => requirementsSchema.parse(JSON.parse(platform.specFiles.get(`specs/${feature}-read-note/requirements.json`)!));
  const first = record('012');
  assert.equal(first.bodyHash, parseSpec(prose).bodyHash);
  assert.notEqual(first.bodyHash, base.requirements['012']!.bodyHash);
  assert.deepEqual(first.retired, { ...base.requirements['012']!.retired, [existing.id]: existing.contentHash });
  assert.deepEqual(first.active, { 'REQ-012-003': approved.specProposal![2]!.contentHash });
  const second = record('013');
  assert.deepEqual(second.active, { [modified.id]: approved.specProposal![1]!.contentHash });
  const change = platform.specFiles.get('specs/changes/issue-123.md')!;
  assert.ok(change.includes(`issue: "https://github.com/owner/repo/issues/123"\nchangeType: fix\nplanHash: "${approved.hash}"\n` +
    'approver: "maintainer"\nfix: implementation_defect\n---'));
  assert.ok(change.includes(`## Rationale\n\n${approved.body}\n\n## Delta`));
  assert.deepEqual(change.split('\n').filter(row => row.startsWith('| REQ-')), [
    `| REQ-012-001 | retire | ${existing.contentHash} | - |`,
    `| REQ-012-003 | add | - | ${first.active['REQ-012-003']} |`,
    `| REQ-013-001 | modify | ${existing.contentHash} | ${second.active[modified.id]} |`,
  ]);
  platform.finish({ kind: 'spec_change', outcome: 'changes_requested', summary: 'Clarify the plan.' });
  await restart.tick(123);
  assert.equal(platform.stored!.state.job?.stage, 'code');
  platform.finish({ changes: [{ path: 'specs/013-read-note/plan.md', content: readNote('plan.md').replace(existing.id, modified.id) + '\nClarified.\n' }] });
  await restart.tick(123);
  assert.equal(platform.changed, 2);
  assert.equal(platform.specFiles.get('specs/changes/issue-123.md'), change);
  assert.deepEqual(record('012'), first);
  assert.notEqual(record('013').planHash, second.planHash);
  const current = await platform.proposalBase(platform.stored!.state.headSha, ['012', '013']);
  const delta = computeDelta(base.requirements, current.documents);
  assert.deepEqual([delta.added, delta.modified, delta.retired], [first.active, second.active, { [existing.id]: existing.contentHash }]);
  assert.deepEqual(platform.stored!.state.plan, approved);
});

test('the writer cannot add, omit, retire, or rewrite requirements outside the approved operation', async () => {
  const path = 'specs/012-read-note/spec.md';
  const block = '#### REQ-012-003\n\nThe reader must show a title.\n\n- Given a note, When I read it, Then I see a title\n\n';
  const content = readNote('spec.md').replace('## Success Criteria', block + '## Success Criteria');
  const previous = requirementBlocks(content).get('REQ-012-001')!;
  for (const [reason, changes] of [
    ['extra ID', [{ path, content: content.replace(block, block + block.replace('003', '004')) }]],
    ['missing ID', [{ path, content: readNote('spec.md') }]],
    ['no changes', []],
    ['modify instead of add', [{ path, content: content.replace(previous, '').replace('003', '001') }]],
    ['unapproved modification', [{ path, content: content.replace('saved note.', 'private note.') }]],
    ['changed text', [{ path, content: content.replace('show a title', 'hide a title') }]],
    ['changed scenario', [{ path, content: content.replace('I see a title', 'I see no title') }]],
    ['application', [{ path, content }, { path: 'apps/reader.js', content: 'code' }]],
    ['other feature', [{ path, content }, { path: 'specs/013-read-note/spec.md', content }]],
    ['second directory', [{ path: 'specs/012-other/spec.md', content }]],
    ['deleted plan', [{ path, content }, { path: 'specs/012-read-note/plan.md', content: null }]],
    ['derived file', [{ path, content }, { path: 'specs/012-read-note/requirements.json', content: '{}' }]],
  ] as const) {
    const { platform, controller } = await specPlan();
    platform.reply('/sdlc approve v1');
    await controller.tick(123);
    platform.finish({ changes: [...changes] });
    await controller.tick(123);
    assert.equal(platform.changed, 0, reason);
    assert.match(platform.stored!.state.error!, /Worker output rejected/, reason);
    assert.equal(platform.stored!.state.tasks[0]!.completed, false, reason);
  }
});

test('a new feature rejects a stale plan and paused result before accepting a fresh writer', async () => {
  const { platform, controller } = await plannedSpecChange(specPolicy, specResearch('123'));
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  const state = platform.stored!.state;
  const block = renderProposal(state.plan!.specProposal!, state.spec!.allocation)[0]!.block!;
  const changes = [{ path: 'specs/123-read-note/spec.md',
    content: readNote('spec.md').replace(requirementBlocks(readNote('spec.md')).get('REQ-012-001')!, block) },
  { path: 'specs/123-read-note/plan.md', content: readNote('plan.md').replace('REQ-012-001', 'REQ-123-001') }];
  platform.patch(value => { value.job!.planHash = '0'.repeat(64); });
  platform.finish({ changes });
  await controller.tick(123);
  assert.match(platform.stored!.state.error!, /Stale or unrecognized/);
  assert.equal(platform.changed, 0);
  const paused = platform.stored!.state.job!;
  platform.finish({ changes });
  platform.reply('/sdlc pause');
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'paused');
  assert.equal(platform.changed, 0);
  platform.reply('/sdlc resume');
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'paused');
  platform.reply('/sdlc resume', 'maintainer');
  await controller.tick(123);
  assert.notEqual(platform.stored!.state.job!.id, paused.id);
  assert.equal(platform.changed, 0);
  platform.finish({ changes });
  await controller.tick(123);
  assert.equal(platform.changed, 1);
  assert.equal(platform.stored!.state.phase, 'scanning');
  assert.deepEqual(JSON.parse(platform.specFiles.get('specs/123-read-note/requirements.json')!).active,
    { 'REQ-123-001': state.plan!.specProposal![0]!.contentHash });
});

for (const [setting, controllerPolicy] of specSwitches) {
  test(`a full revision of a spec change checks the current default branch before research when policy.preflight is ${setting}`, async () => {
    const { platform, controller } = await plannedSpecChange(controllerPolicy);
    assert.equal(platform.stored!.state.phase, 'awaiting_approval');
    const moved = 'e'.repeat(40);
    platform.baselineSha = moved;
    platform.reply('/sdlc revise Cover the edge case.');
    await controller.tick(123);
    let state = platform.stored!.state;
    assert.deepEqual([state.phase, state.baseSha, state.preflight], ['preflighting', moved, { kind: 'baseline', sourceSha: moved, resumePhase: 'researching' }]);
    assert.deepEqual([state.job!.purpose, state.job!.stage, state.job!.probeSha], ['baseline_preflight', 'validate', moved]);
    platform.finish({ kind: 'spec_change' });
    await controller.tick(123);
    state = platform.stored!.state;
    assert.deepEqual([state.phase, state.job!.stage, state.preflight], ['researching', 'research', undefined]);
  });

  test(`approval of a spec change against a moved base checks the new base first when policy.preflight is ${setting}`, async () => {
    const unchanged = await plannedSpecChange(controllerPolicy);
    unchanged.platform.reply('/sdlc approve v1');
    await unchanged.controller.tick(123);
    assert.deepEqual([unchanged.platform.stored!.state.phase, unchanged.platform.stored!.state.preflight], ['coding', undefined]);

    const { platform, controller } = await plannedSpecChange(controllerPolicy);
    const moved = 'e'.repeat(40);
    platform.baselineSha = moved;
    platform.reply('/sdlc approve v1');
    await controller.tick(123);
    let state = platform.stored!.state;
    assert.deepEqual([state.phase, state.baseSha, state.preflight], ['preflighting', moved, { kind: 'baseline', sourceSha: moved, resumePhase: 'decomposing' }]);
    assert.ok(state.approval);
    assert.deepEqual([state.job!.purpose, state.job!.stage, state.job!.probeSha], ['baseline_preflight', 'validate', moved]);
    platform.finish({ kind: 'spec_change' });
    await controller.tick(123);
    state = platform.stored!.state;
    assert.deepEqual([state.phase, state.preflight, state.job?.stage], ['coding', undefined, 'code']);
  });
}

async function blockedSpecBaseline() {
  const platform = new FakePlatform();
  // The switch is off here, so the check that finds the defect is the one that a spec change always runs.
  const controller = new Controller(platform, specPolicy);
  await controller.tick(123, intake(platform));
  platform.finish({ kind: 'spec_change', outcome: 'changes_requested',
    summary: `The spec baseline check failed on the default branch: missing-constitution ${constitution}:1. ` +
      'Inspect https://github.com/owner/repo/actions/runs/1.',
    blocker: { category: 'spec_baseline_defect', scope: 'repository', paths: [constitution],
      constraint: 'The default branch must pass the spec check before a spec change can start',
      diagnostics: [{ tool: 'policy', path: constitution, ruleId: 'missing-constitution', line: 1, message: 'The constitution is missing' }],
      remedies: ['Repair the default branch'] } }, 'failure');
  await controller.tick(123);
  return { platform, controller };
}

test('a spec baseline defect blocks the lifecycle, names the rule and path, and is not rerun automatically', async () => {
  const { platform } = await blockedSpecBaseline();
  const state = platform.stored!.state;
  assert.deepEqual([state.phase, state.resumePhase, state.job], ['blocked', 'preflighting', undefined]);
  const recovery = state.recoveries![0]!;
  assert.deepEqual([recovery.blocker.category, recovery.action, recovery.status, recovery.resumePhase],
    ['spec_baseline_defect', 'reject', 'rejected', 'preflighting']);
  assert.equal(platform.dispatched.length, 1);
  assert.match(platform.outputs.get('status')!, new RegExp(`missing-constitution ${constitution.replaceAll('.', '\\.')}:1`));
});

test('a full revision after a spec baseline defect checks the repaired default branch with the spec check again', async () => {
  const { platform, controller } = await blockedSpecBaseline();
  platform.reply('/sdlc revise The constitution is on the default branch now.');
  await controller.tick(123);
  let state = platform.stored!.state;
  assert.deepEqual([state.kind, state.phase], ['spec_change', 'preflighting']);
  assert.deepEqual([state.job!.purpose, state.job!.stage, state.job!.probeSha], ['baseline_preflight', 'validate', baseSha]);
  assert.equal(platform.dispatched.length, 2);
  platform.finish({ kind: 'spec_change' });
  await controller.tick(123);
  state = platform.stored!.state;
  assert.deepEqual([state.phase, state.job!.stage, state.preflight], ['researching', 'research', undefined]);
});

test('a writer retry after a spec baseline defect checks the repaired default branch with the spec check', async () => {
  const { platform, controller } = await blockedSpecBaseline();
  platform.reply('/sdlc retry');
  await controller.tick(123);
  assert.deepEqual([platform.stored!.state.phase, platform.dispatched.length], ['blocked', 1]);
  const repaired = 'e'.repeat(40);
  platform.baselineSha = repaired;
  platform.reply('/sdlc retry', 'maintainer');
  await controller.tick(123);
  let state = platform.stored!.state;
  assert.deepEqual([state.phase, state.baseSha, state.headSha, state.preflight],
    ['preflighting', repaired, repaired, { kind: 'baseline', sourceSha: repaired, resumePhase: 'researching' }]);
  assert.deepEqual([state.job!.purpose, state.job!.stage, state.job!.probeSha], ['baseline_preflight', 'validate', repaired]);
  assert.equal(platform.dispatched.length, 2);
  platform.finish({ kind: 'spec_change' });
  await controller.tick(123);
  state = platform.stored!.state;
  assert.deepEqual([state.phase, state.job!.stage, state.preflight, state.recoveries![0]!.status], ['researching', 'research', undefined, 'resolved']);
});

// The build execution tests start from a writer-approved build and drive its jobs one stage at a time.
const annotation = (...ids: string[]) => `// ${ids.map(id => `@req ${id}`).join(' ')}\ntest('${ids.join(' ')}', () => {});`;
// REQ-012-001 changed since the last build and REQ-012-002 is retired, so a build has a live and a retired requirement.
const changedManifest = JSON.stringify({ ...manifest, built: { 'REQ-012-001': 'd'.repeat(64), ...readerRecord.retired } });
type BuildSetup = (input: Awaited<ReturnType<typeof buildInput>>) => void;
const scopeOfChanged = { added: [], modified: ['REQ-012-001'], retired: ['REQ-012-002'], rework: [] };
const bothIds = ['REQ-012-001', 'REQ-012-002'];

function buildTask(id: string, requirementIds: string[], dependsOn: string[] = []) {
  return { id, title: id, description: `Do ${id}`, acceptance: ['Works'], dependsOn, requirementIds };
}

// The breakdown of the changed manifest: the live requirement, then the removal of the retired one.
const modifyAndRemove = [buildTask('modify', ['REQ-012-001']), buildTask('remove', ['REQ-012-002'], ['modify'])];

// A build that a writer approved. Its decomposition job runs next.
async function approvedBuild(setup?: BuildSetup, plan: Partial<Report> = {}, controllerPolicy: Policy = specPolicy, sha = baseSha,
  intake: 'label' | 'comment' = 'label') {
  const platform = new FakePlatform();
  platform.baselineSha = sha;
  const controller = new Controller(platform, controllerPolicy);
  const input = await buildInput(platform, sha);
  setup?.(input);
  platform.immutableTests = [...input.tests.keys()].sort();
  if (intake === 'comment') {
    platform.input.labeled = false;
    await controller.tick(123, undefined, buildCommentEvent(platform, '/sdlc build release-1'));
  } else await controller.tick(123, buildEvent(platform));
  platform.finish({ plan: 'Implement the frozen build.', ...plan });
  await controller.tick(123);
  platform.reply('/sdlc approve v1', 'maintainer');
  await controller.tick(123);
  return { platform, controller };
}

async function buildCoding(setup?: BuildSetup, plan?: Partial<Report>, controllerPolicy?: Policy,
  tasks = [buildTask('implement', ['REQ-012-001'])], sha?: string, intake?: 'label' | 'comment') {
  const context = await approvedBuild(setup, plan, controllerPolicy, sha, intake);
  context.platform.finish({ tasks });
  await context.controller.tick(123);
  assert.equal(context.platform.stored!.state.job!.stage, 'code');
  return context;
}

test('build validation binds traceability to the job, candidate, freeze, and approved plan', async () => {
  const { platform, controller } = await buildCoding();
  platform.patch(state => {
    state.job = undefined;
    state.phase = 'validating';
    for (const task of state.tasks) task.completed = true;
  });
  await controller.tick(123);
  const state = platform.stored!.state;
  const job = state.job!;
  const path = 'test/reader.test.ts';
  const traceability = { buildHash: buildHash(frozenBuild(state)), planHash: job.planHash!,
    tests: { 'REQ-012-001': [{ path, name: ['REQ-012-001 reads the note'] }] } };
  platform.finish({ kind: 'build', traceability: { ...traceability, planHash: 'a'.repeat(64) } });
  await controller.tick(123);
  assert.match(platform.stored!.state.error!, /Missing or mismatched build traceability evidence/);
  assert.equal(platform.stored!.state.evidence.length, 0);
  const retry = platform.stored!.state.job!;
  assert.notEqual(retry.id, job.id);
  platform.finish({ kind: 'build', traceability });
  platform.reply('/sdlc pause', 'maintainer');
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'paused');
  assert.equal(platform.stored!.state.evidence.length, 0);
  platform.reply('/sdlc resume', 'maintainer');
  await controller.tick(123);
  const resumed = platform.stored!.state.job!;
  assert.notEqual(resumed.id, retry.id);
  platform.finish({ kind: 'build', jobId: retry.id, traceability });
  await controller.tick(123);
  assert.match(platform.stored!.state.error!, /Stale or unrecognized worker result/);
  assert.equal(platform.stored!.state.evidence.length, 0);
  const current = platform.stored!.state.job!;
  platform.finish({ kind: 'build', traceability });
  await controller.tick(123);
  assert.deepEqual(platform.stored!.state.evidence[0]?.traceability, traceability);
  assert.equal(platform.stored!.state.evidence[0]?.jobId, current.id);
  assert.equal(platform.stored!.state.evidence[0]?.sha, current.inputSha);
});

test('build convergence rejects fake paths and incomplete traces and bounds the repair loop', async () => {
  const id = 'REQ-012-001';
  const path = 'test/reader.test.ts';
  const code = 'apps/notes/main.js';
  const complete = { [id]: { code: [code], tests: [path] } };
  for (const variant of ['fake path', 'missing trace', 'empty active trace', 'outside scope', 'repair', 'converged'] as const) {
    const { platform, controller } = await buildCoding(undefined, undefined, { ...specPolicy, maxRepairs: 1 });
    const enter = async () => {
      platform.patch(state => {
        state.job = undefined;
        state.phase = 'reviewing';
        state.headSha = 'b'.repeat(40);
        state.buildOutput = { headSha: state.headSha, manifestHash: 'b'.repeat(64) };
        for (const task of state.tasks) task.completed = true;
        const build = frozenBuild(state);
        state.evidence = [{ stage: 'validate', kind: 'build', sha: state.headSha, jobId: 'validation', runId: 7,
          summary: 'Build validation passed', specHash: build.specHash, traceability: {
            buildHash: buildHash(build), planHash: state.plan!.hash, tests: { [id]: [{ path, name: [id] }] },
          } }];
        for (const stage of ['scan', 'security', 'test', 'document'] as const) {
          state.evidence.push({ stage, kind: 'build', sha: state.headSha, jobId: stage, runId: 7,
            summary: 'Passed', specHash: build.specHash });
        }
      });
      await controller.tick(123);
      platform.trees.set(platform.stored!.state.headSha, new Map([code, path].map(name => [name, { type: 'blob', mode: '100644' }])));
    };
    await enter();
    if (variant === 'converged') {
      platform.finish({ convergence: 'converged', trace: complete });
      await controller.tick(123);
      assert.deepEqual(platform.stored!.state.evidence.find(item => item.stage === 'review')?.trace, complete);
      assert.equal(platform.stored!.state.phase, 'pr_open');
      assert.equal(platform.published, 1);
      assert.equal(platform.stored!.state.publishIntent, undefined);
    } else if (variant !== 'repair') {
      if (variant === 'outside scope') platform.finish({ outcome: 'changes_requested', convergence: [{ id: 'REQ-013-001', gap: 'Add a test' }] });
      else platform.finish({ convergence: 'converged', trace: variant === 'missing trace' ? {} :
        { [id]: { ...complete[id], code: variant === 'empty active trace' ? [] : ['apps/notes/missing.js'] } } });
      await controller.tick(123);
      assert.match(platform.stored!.state.error!, /Trace path is not a file|complete build trace|Active trace requires|in-scope convergence gaps/);
      assert.equal(platform.stored!.state.repairs, 0);
    } else {
      const gap: Partial<Report> = { outcome: 'changes_requested', trace: complete, convergence: [{ id, gap: 'Check the blank note case' }] };
      platform.finish(gap);
      await controller.tick(123);
      assert.equal(platform.stored!.state.phase, 'coding');
      assert.equal(platform.stored!.state.repairs, 1);
      assert.match(platform.stored!.state.feedback, /REQ-012-001/);
      await enter();
      platform.finish(gap);
      await controller.tick(123);
      assert.equal(platform.stored!.state.phase, 'blocked');
      assert.match(platform.stored!.state.error!, /Repair budget exhausted/);
    }
    assert.equal(platform.stored!.state.evidence.some(item => item.stage === 'review'), variant === 'converged');
    assert.equal(platform.published, variant === 'converged' ? 1 : 0);
  }
});

test('manifest-only rework passes current-head gates and reconciles verified release effects', async () => {
  for (const mode of ['off', 'tag', 'wrong head', 'wrong manifest', 'disabled'] as const) {
    const policy = policySchema.parse({ ...specPolicy, spec: { build: { tag: mode === 'tag' } } });
    const setup: BuildSetup = baseline => baseline.files.set(buildManifestPath, JSON.stringify({
      ...manifest, features: { '012': { ...manifest.features['012'], bodyHash: 'e'.repeat(64) } },
    }));
    const { platform, controller } = await buildCoding(setup, undefined, policy, undefined, undefined, mode === 'tag' ? 'comment' : 'label');
    platform.finish({});
    await controller.tick(123);
    const state = platform.stored!.state;
    const id = 'REQ-012-001';
    const gate = state.headSha;
    assert.notEqual(gate, state.baseSha);
    assert.equal(state.buildOutput?.headSha, gate);
    assert.equal(platform.changed, 1);
    const code = 'apps/reader.js';
    const path = 'test/reader.test.ts';
    platform.trees.set(gate, new Map([code, path].map(name => [name, { type: 'blob', mode: '100644' }])));
    for (const stage of ['scan', 'security', 'test', 'validate', 'document', 'review'] as const) {
      assert.equal(platform.stored!.state.job?.stage, stage);
      platform.finish(stage === 'scan' ? { kind: 'build' } : stage === 'validate' ? { kind: 'build', traceability: { buildHash: buildHash(frozenBuild(state)),
        planHash: state.plan!.hash, tests: { [id]: [{ path, name: [id] }] } } } :
        stage === 'review' ? { convergence: 'converged', trace: { [id]: { code: [code], tests: [path] } } } : {});
      await controller.tick(123);
    }
    assert.equal(platform.stored!.state.phase, 'pr_open');
    assert.equal(platform.locks.get('locks/build.json')?.owner.intake, mode === 'tag' ? 'comment' : 'label');
    let tagCalls = 0;
    platform.releaseBuildTag = async (name, sha) => {
      assert.deepEqual(platform.stored!.state.buildRelease, { tag: name, mergeSha: sha, tasksClosed: true });
      assert.equal(name, 'release-1');
      if (++tagCalls === 1) throw new Error('Tag acknowledgement lost');
      return tagCalls === 2 ? 'conflict' : 'complete';
    };
    platform.disposition = 'merged';
    if (mode === 'wrong head') platform.head = 'e'.repeat(40);
    if (mode === 'wrong manifest') platform.buildManifestMatches = false;
    if (mode === 'disabled') {
      const before = platform.raw;
      await new Controller(platform, policy, undefined, false).tick(123);
      assert.equal(platform.raw, before);
      assert.equal(platform.closedTasks, 0);
      assert.equal(tagCalls, 0);
      continue;
    }
    if (mode === 'tag') {
      await assert.rejects(controller.tick(123), /Tag acknowledgement lost/);
      assert.equal(platform.stored!.state.phase, 'merged');
      assert.equal(platform.stored!.state.quiescent, undefined);
      await controller.tick(123);
      assert.match(platform.outputs.get('status')!, /conflicts with the verified merge/);
      assert.equal(platform.stored!.state.quiescent, undefined);
    }
    await controller.tick(123);
    const finished = platform.stored!.state;
    const verified = mode === 'off' || mode === 'tag';
    assert.equal(finished.phase, verified ? 'merged' : 'cancelled');
    assert.equal(platform.closedTasks, verified ? 1 : 0);
    assert.equal(platform.locks.size, 0);
    assert.equal(finished.quiescent, true);
    assert.equal(finished.buildRelease?.mergeSha, verified ? platform.mergeSha : undefined);
    assert.match(platform.outputs.get('status')!, verified ? /Built from spec/ : /Build merge not credited/);
    await controller.tick(123);
    assert.equal(tagCalls, mode === 'tag' ? 3 : 0);
    assert.equal(platform.closedTasks, verified ? 1 : 0);
  }
});

test('build decomposition accepts exactly the frozen scope and gives every retired requirement a removal task of its own', async () => {
  const setup: BuildSetup = input => { input.files.set(buildManifestPath, changedManifest); };
  const exact = /Worker output rejected: Task breakdown must cover the approved requirement identifiers exactly$/;
  const removal = /Worker output rejected: Task breakdown must give each retired requirement a removal task that names retired requirements only: REQ-012-002$/;
  const generic = { ...buildTask('both', bothIds), title: 'Implement both requirements', acceptance: ['Both features are active.'] };
  const rejected: [string, ReturnType<typeof buildTask>[], RegExp][] = [
    ['no requirement', [buildTask('first', [])], exact],
    ['the retired requirement has no task', [buildTask('modify', ['REQ-012-001'])], exact],
    ['the live requirement has no task', [buildTask('remove', ['REQ-012-002'])], exact],
    ['a requirement outside the scope', [buildTask('all', [...bothIds, 'REQ-012-003'])], exact],
    // The identifiers are exact in each of these, yet no task stands for the removal of the retired requirement.
    ['one generic task for the live and the retired requirement', [generic], removal],
    ['a removal task next to a task that still names the retired requirement',
      [buildTask('both', bothIds), buildTask('remove', ['REQ-012-002'], ['both'])], removal],
  ];
  for (const [name, tasks, message] of rejected) {
    const { platform, controller } = await approvedBuild(setup);
    assert.deepEqual(frozenBuild(platform.stored!.state).scope, scopeOfChanged);
    const created: Task[] = [];
    const create = platform.task.bind(platform);
    platform.task = async (state, task) => { created.push(task); return create(state, task); };
    const before = platform.dispatched.length;
    platform.finish({ tasks });
    await controller.tick(123);
    const state = platform.stored!.state;
    assert.match(state.error!, message, name);
    // A rejected breakdown reaches neither the lifecycle nor GitHub, and no coding job starts.
    assert.deepEqual([state.phase, state.tasks.length, state.tasksLinked, state.failures, created.length, platform.linked],
      ['decomposing', 0, undefined, 1, 0, 0], name);
    assert.deepEqual(platform.dispatched.slice(before).map(job => job.stage), ['decompose'], name);
  }
  // A removal task stands for the retired requirement alone, in either order, and the live requirement keeps its own task.
  for (const tasks of [modifyAndRemove, [buildTask('remove', ['REQ-012-002']), buildTask('modify', ['REQ-012-001'], ['remove'])]]) {
    const { platform, controller } = await approvedBuild(setup);
    platform.finish({ tasks });
    await controller.tick(123);
    const state = platform.stored!.state;
    assert.deepEqual([state.phase, state.job!.stage, state.tasks.map(task => task.requirementIds), platform.linked],
      ['coding', 'code', tasks.map(task => task.requirementIds), 1]);
  }
});

test('an approved build edits only automatic tests and granted files, and deletes only files whose requirements are retired', async () => {
  const tests = { 'test/modified.test.ts': annotation('REQ-012-001'), 'test/retired.test.ts': annotation('REQ-012-002'),
    'test/mixed.test.ts': `${annotation('REQ-012-001')}\n${annotation('REQ-012-003')}`, 'test/regression.test.ts': annotation('REQ-012-003') };
  const setup: BuildSetup = input => {
    input.files.set(buildManifestPath, changedManifest);
    for (const [path, text] of Object.entries(tests)) input.tests.set(path, text);
  };
  const grant = { planPolicy: { ...buildPermissions, mutableTests: ['test/mixed.test.ts'] } };
  const results: [string, string | null, RegExp | undefined][] = [
    ['test/modified.test.ts', 'changed', undefined], ['test/retired.test.ts', 'changed', undefined],
    ['test/retired.test.ts', null, undefined], ['test/mixed.test.ts', 'changed', undefined],
    ['test/new.test.ts', 'new', undefined], ['test/new.test.ts', null, undefined],
    ['test/modified.test.ts', null, /deleted only when all its requirements are retired/],
    ['test/mixed.test.ts', null, /deleted only when all its requirements are retired/],
    ['test/regression.test.ts', 'changed', /baseline tests are immutable/], ['test/regression.test.ts', null, /baseline tests are immutable/],
  ];
  for (const [path, content, refusal] of results) {
    const { platform, controller } = await buildCoding(setup, grant, undefined, modifyAndRemove);
    const state = platform.stored!.state;
    assert.deepEqual([state.build!.grants, frozenBuild(state).automatic, frozenBuild(state).removable],
      [['test/mixed.test.ts'], ['test/modified.test.ts', 'test/retired.test.ts'], ['test/retired.test.ts']]);
    platform.finish({ changes: [{ path, content }] });
    await controller.tick(123);
    assert.equal(platform.changed, refusal ? 0 : 1, `${path} ${content}`);
    if (refusal) assert.match(platform.stored!.state.error!, refusal, `${path} ${content}`);
    else {
      // The result completes the first task, and the task that removes the retired requirement starts next.
      const next = platform.stored!.state;
      assert.deepEqual([next.phase, next.tasks.map(task => task.completed), next.job?.stage, next.job?.taskId],
        ['coding', [true, false], 'code', 'remove'], `${path} ${content}`);
    }
  }
});

test('a fully annotated test file with an out-of-scope requirement needs a grant before the build is approved', async () => {
  const setup: BuildSetup = input => {
    input.files.set(buildManifestPath, changedManifest);
    input.tests.set('test/mixed.test.ts', `${annotation('REQ-012-001')}\n${annotation('REQ-012-003')}`);
  };
  for (const [grants, approved] of [[[], false], [['test/mixed.test.ts'], true]] as const) {
    const { platform } = await approvedBuild(setup, { planPolicy: { ...buildPermissions, mutableTests: [...grants] } });
    assert.equal(platform.stored!.state.phase === 'decomposing', approved);
    assert.equal(platform.stored!.state.approval !== undefined, approved);
  }
});

test('no build stage can write a spec, the constitution or the manifest, even when the worker result is otherwise valid', async () => {
  const paths = ['specs/012-read-note/spec.md', 'specs/012-read-note/requirements.json', 'specs/012-read-note/contracts/api.json',
    '.specify/memory/constitution.md', buildManifestPath];
  const stages = ['research', 'decompose', 'code', 'scan', 'security', 'test', 'validate', 'document', 'review'] as const;
  for (const stage of stages) {
    for (const path of paths) {
      const { platform, controller } = stage === 'research' ? await (async () => {
        const platform = new FakePlatform();
        const controller = new Controller(platform, specPolicy);
        await controller.tick(123, buildEvent(platform));
        return { platform, controller };
      })() : await buildCoding();
      if (stage !== 'research' && stage !== 'code') {
        platform.patch(state => {
          state.job = undefined;
          state.phase = stagePhases[stage as Stage];
          for (const task of state.tasks) task.completed = true;
        });
        await controller.tick(123);
      }
      const job = platform.stored!.state.job!;
      assert.equal(job.stage, stage);
      platform.finish({ ...(isCheck(stage) ? { kind: 'build' as const } : {}), changes: [{ path, content: 'edited' }] });
      await controller.tick(123);
      assert.equal(platform.changed, 0, `${stage} ${path}`);
      assert.match(platform.stored!.state.error!, new RegExp('Worker output rejected: (Read-only stage proposed changes|Build cannot change spec files|' +
        'Protected file|Testing agent may only change tests|Documentation agent may only change documentation)'), `${stage} ${path}`);
      // The rejected result is never accepted: no evidence and no completed task, and only a new job can follow.
      assert.notEqual(platform.stored!.state.job?.id, job.id, `${stage} ${path}`);
      assert.deepEqual(platform.stored!.state.evidence, [], `${stage} ${path}`);
    }
  }
});

test('the result of a build job that a pause interrupted is never accepted after the build resumes', async () => {
  const { platform, controller } = await buildCoding();
  const interrupted = platform.stored!.state.job!;
  platform.finish({ changes: [{ path: 'apps/notes/main.js', content: 'feature' }] });
  const late = [...platform.reports.values()].at(-1)!;
  platform.reply('/sdlc pause', 'maintainer');
  await controller.tick(123);
  assert.deepEqual([platform.stored!.state.phase, platform.stored!.state.job, platform.changed], ['paused', undefined, 0]);
  platform.reply('/sdlc resume', 'maintainer');
  await controller.tick(123);
  const fresh = platform.stored!.state.job!;
  assert.notEqual(fresh.id, interrupted.id);
  assert.equal(platform.changed, 0);
  // The result of the interrupted job arrives as the result of the new run.
  platform.runs.set(fresh.id, { id: 99, status: 'completed', conclusion: 'success', url: 'https://github.com/owner/repo/actions/runs/99' });
  platform.reports.set(99, late);
  await controller.tick(123);
  assert.match(platform.stored!.state.error!, /Worker output rejected: Stale or unrecognized worker result/);
  assert.equal(platform.changed, 0);
});

test('a moved manifest rejects every build result: accepted, interrupted checkpoint, budget stop and failed run', async () => {
  const changes = [{ path: 'apps/notes/main.js', content: 'feature' }];
  const checkpoint = { outcome: 'blocked' as const, summary: 'Time limit', changes, blocker: { category: 'incomplete_work' as const,
    scope: 'task' as const, paths: [], constraint: 'Time limit', diagnostics: [], remedies: ['Continue'] } };
  const stop = { outcome: 'blocked' as const, summary: 'Build stopped', changes: [], budget: { limit: 'files' as const, observed: 99 } };
  for (const [mode, report, conclusion] of [['accepted', { changes }, 'success'], ['checkpoint', checkpoint, 'failure'],
    ['budget stop', stop, 'success'], ['failed budget stop', stop, 'failure'], ['failed', undefined, 'failure']] as const) {
    const { platform, controller } = await buildCoding();
    const job = platform.stored!.state.job!;
    if (report) platform.finish(report, conclusion);
    else platform.runs.set(job.id, { id: 7, status: 'completed', conclusion, url: 'https://github.com/owner/repo/actions/runs/7' });
    platform.baselineSha = 'd'.repeat(40);
    (await buildInput(platform, platform.baselineSha)).files.set(buildManifestPath, retirement);
    await controller.tick(123);
    const state = platform.stored!.state;
    assert.deepEqual([state.phase, state.error, state.resumePhase, state.job, platform.changed], ['blocked', staleBuild, undefined, undefined, 0], mode);
    assert.equal(state.recoveries, undefined, mode);
    assert.equal(state.failures, 0, mode);
    platform.reply('/sdlc retry', 'maintainer');
    await controller.tick(123);
    assert.equal(platform.stored!.state.phase, 'blocked', mode);
    assert.equal(platform.dispatched.at(-1)!.id, job.id, mode);
  }
});

test('spec and constitution changes reject a completed build result before any write', async () => {
  for (const change of ['spec', 'source constitution', 'control .specify'] as const) {
    const { platform, controller } = await buildCoding();
    const jobs = platform.dispatched.length;
    platform.finish({ changes: [{ path: 'apps/notes/main.js', content: 'feature' }] });
    platform.baselineSha = 'd'.repeat(40);
    const inputs = await buildInput(platform, platform.baselineSha);
    if (change === 'spec') {
      const path = 'specs/012-read-note/plan.md';
      inputs.files.set(path, inputs.files.get(path)! + '\nNew design.\n');
      const result = checkSpecSnapshot(inputs.files, specPolicy.spec!, { base: inputs.files, derive: true });
      assert.deepEqual(result.issues, []);
      for (const [file, value] of result.derived) inputs.files.set(file, value);
    } else {
      const tree = change === 'source constitution' ? 'source' : 'control';
      inputs[tree] = new Map(inputs[tree]).set(constitutionPath, { mode: '100644', type: 'blob', sha: platform.baselineSha });
    }
    await controller.tick(123);
    const state = platform.stored!.state;
    assert.deepEqual([state.phase, state.error, state.job, state.evidence], ['blocked', staleBuild, undefined, []], change);
    assert.deepEqual([platform.changed, platform.published, platform.dispatched.length], [0, 0, jobs], change);
  }
});

test('a replaced build lock stops result acceptance and is not deleted by the old owner', async () => {
  const { platform, controller } = await buildCoding();
  const path = 'locks/build.json';
  const current = platform.stored!.state;
  const replacement = { ...platform.locks.get(path)!, owner: { kind: 'build', issueNumber: 124, intake: 'label' } } as const;
  platform.locks.set(path, replacement);
  platform.finish({ changes: [{ path: 'apps/notes/main.js', content: 'feature' }] });
  await assert.rejects(controller.tick(123), /locks\/build\.json is busy: build #124/);
  assert.deepEqual(platform.stored!.state, current);
  assert.equal(platform.locks.get(path), replacement);
  assert.deepEqual([platform.changed, platform.published], [0, 0]);
});

const budgeted = (build: Partial<Record<'maxTasks' | 'maxJobs' | 'maxFiles' | 'maxChangeBytes', number>>) =>
  policySchema.parse({ ...policy, spec: { build } });
const featureChanges = (count: number, content = 'feature') =>
  Array.from({ length: count }, (_, n) => ({ path: `apps/notes/f${n}.js`, content }));

test('an exhausted build budget stops the lifecycle without truncating the scope, and a revision under a raised limit continues', async () => {
  const one = [buildTask('implement', ['REQ-012-001'])];
  type Reach = (platform: FakePlatform, controller: Controller) => Promise<void>;
  const decompose = (tasks: ReturnType<typeof buildTask>[]): Reach => async (platform, controller) => {
    platform.finish({ tasks });
    await controller.tick(123);
  };
  const code = (changes: Change[]): Reach => async (platform, controller) => {
    await decompose(one)(platform, controller);
    platform.finish({ changes });
    await controller.tick(123);
  };
  // Each case reaches the step that breaches one limit of policy.spec.build.
  const cases: [string, Parameters<typeof budgeted>[0], Reach, RegExp, number][] = [
    ['tasks', { maxTasks: 1 }, decompose([buildTask('first', ['REQ-012-001']), buildTask('second', [])]),
      /Task count exceeds policy \(build limits: 1 tasks, 80 jobs, 60 files, 1000000 bytes\)/, 0],
    ['jobs', { maxJobs: 2 }, decompose(one), /The job budget of 2 is exhausted, and jobs of earlier plan versions count\./, 1],
    ['files', { maxFiles: 2 }, code(featureChanges(3)),
      /Changed-file budget exceeded \(build limits: 12 tasks, 80 jobs, 2 files, 1000000 bytes\)/, 1],
    ['bytes', { maxChangeBytes: 10 }, code(featureChanges(1, 'x'.repeat(11))),
      /Change-size budget exceeded \(build limits: 12 tasks, 80 jobs, 60 files, 10 bytes\)/, 1],
  ];
  for (const [name, limits, reach, message, tasks] of cases) {
    const { platform, controller } = await approvedBuild(undefined, undefined, budgeted(limits));
    await reach(platform, controller);
    const state = platform.stored!.state;
    assert.deepEqual([state.phase, state.resumePhase, state.job, state.failures, state.tasks.length],
      ['blocked', undefined, undefined, 0, tasks], name);
    assert.match(state.error!, message, name);
    assert.match(state.error!, /^Build stopped: .* The controller never truncates the scope\. Restrict the scope by feature/, name);
    assert.match(platform.outputs.get('status')!, /never truncates the scope/, name);
    // Only an accepted decomposition links its tasks. A rejected one links none of them.
    assert.deepEqual([platform.changed, platform.published, platform.linked], [0, 0, tasks], name);
    // A retry cannot continue under the same budget. Only a revision continues, after a maintainer raises the limit.
    platform.reply('/sdlc retry', 'maintainer');
    await controller.tick(123);
    assert.equal(platform.stored!.state.phase, 'blocked', name);
    platform.reply('/sdlc revise Restrict the scope to one feature', 'maintainer');
    await new Controller(platform, specPolicy).tick(123);
    const revised = platform.stored!.state;
    assert.deepEqual([revised.phase, revised.error, revised.job?.stage, revised.tasks.length], ['researching', undefined, 'research', 0], name);
  }
});

// The real worker runs against a git checkout of the frozen baseline. Prepare writes the checkpoint, the agent edits the checkout
// and reports, and collect packages the result. GitHub is mocked, and the controller reads exactly the file that collect wrote.
function workerCheckout(extra: Record<string, string> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-build-worker-'));
  const source = join(directory, 'source');
  const files = new Map([[constitutionPath, 'Constitution']]);
  for (const name of ['spec.md', 'plan.md', 'requirements.json']) files.set(`specs/012-read-note/${name}`, readNote(name));
  for (const [path, text] of Object.entries(extra)) files.set(path, text);
  for (const [path, text] of files) {
    mkdirSync(dirname(join(source, path)), { recursive: true });
    writeFileSync(join(source, path), text);
  }
  const git = (...args: string[]) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim();
  git('init', '--quiet');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('add', '.');
  git('commit', '--quiet', '-m', 'baseline');
  const tree = [...files.keys()].map((path, index) => ({ path, mode: '100644', type: 'blob', sha: String(index).repeat(40) }));
  return { directory, source, sha: git('rev-parse', 'HEAD'), tree };
}

const workerMock = `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const read = fs.readFileSync;
fs.readFileSync = (path, ...args) => {
  const result = read(path, ...args);
  return String(path).endsWith('/.github/sdlc/policy.json') ? JSON.stringify({ ...JSON.parse(result), spec: JSON.parse(process.env.MOCK_SPEC) }) : result;
};
syncBuiltinESMExports();
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if ((input instanceof Request ? input.method : init?.method || 'GET') !== 'GET') throw new Error('Unexpected method');
  const path = decodeURIComponent(url.pathname);
  if (path.endsWith('/git/ref/heads/main')) return Response.json({ object: { sha: process.env.MOCK_BASE } });
  if (path.includes('/git/commits/')) return Response.json({ tree: { sha: 'c'.repeat(40) } });
  if (path.includes('/git/trees/')) return Response.json({ truncated: false, tree: JSON.parse(process.env.MOCK_TREE) });
  if (!path.endsWith('/repos/owner/repo/contents/issues/123.json') || url.searchParams.get('ref') !== 'sdlc-state') {
    throw new Error('Unexpected request: ' + url);
  }
  const raw = process.env.MOCK_STATE;
  return new Response(JSON.stringify({ type: 'file', sha: 'c'.repeat(40), size: Buffer.byteLength(raw),
    content: Buffer.from(raw).toString('base64') }), { status: 200, headers: { 'content-type': 'application/json' } });
};
`;

function runWorker(checkout: ReturnType<typeof workerCheckout>, state: Lifecycle, limits: object, edits: Record<string, string>,
  report: Partial<Report> = { outcome: 'pass', summary: 'Implemented the task.' }) {
  const { directory, source } = checkout;
  const job = state.job!;
  const preload = join(directory, 'mock-github.mjs');
  writeFileSync(preload, workerMock);
  const run = (operation: string) => spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, resolve('src/worker.ts'), operation], {
    cwd: directory, encoding: 'utf8', env: { ...process.env, MOCK_STATE: JSON.stringify(state), MOCK_SPEC: JSON.stringify({ build: limits }),
      MOCK_TREE: JSON.stringify(checkout.tree), MOCK_BASE: state.baseSha, GITHUB_WORKSPACE: directory,
      GITHUB_OUTPUT: join(directory, 'github-output.txt'), GITHUB_REPOSITORY: 'owner/repo', GH_TOKEN: 'unused', SDLC_BOT_LOGIN: 'sdlc[bot]',
      SDLC_ISSUE: String(state.issueNumber), SDLC_JOB: job.id, SDLC_SOURCE_SHA: job.inputSha, SDLC_CONTROL_SHA: job.controlSha,
      SDLC_STAGE: job.stage, GITHUB_SHA: job.controlSha, GITHUB_ACTOR: 'sdlc[bot]', SDLC_AIC_CREDIT_LIMIT: '', SDLC_KIND: 'build' },
  });
  const prepared = run('prepare');
  assert.equal(prepared.status, 0, prepared.stderr);
  const result = join(directory, '.sdlc-output/result.json');
  // Prepare leaves an incomplete-work checkpoint as the result until the agent collects a real one.
  const checkpoint = ['code', 'security'].includes(job.stage) ? JSON.parse(readFileSync(result, 'utf8')) as Report : undefined;
  for (const [path, text] of Object.entries(edits)) {
    mkdirSync(dirname(join(source, path)), { recursive: true });
    writeFileSync(join(source, path), text);
  }
  writeFileSync(join(directory, '.sdlc-output/report.json'), JSON.stringify(report));
  const collected = run('collect');
  return { checkpoint, collected, result: JSON.parse(readFileSync(result, 'utf8')) as Report };
}

test('a retirement-only convergence trace with no paths survives collection, acceptance, and state decoding', async () => {
  const id = 'REQ-012-002';
  const trace = { [id]: { code: [], tests: [] } };
  const checkout = workerCheckout({ [buildManifestPath]: retirement });
  try {
    const { platform, controller } = await buildCoding(input => { input.files.set(buildManifestPath, retirement); },
      undefined, specPolicy, [buildTask('remove', [id])], checkout.sha);
    platform.patch(state => {
      state.job = undefined;
      state.phase = 'reviewing';
      for (const task of state.tasks) task.completed = true;
      const build = frozenBuild(state);
      assert.deepEqual(build.requirements.map(({ id }) => id), ['REQ-012-002']);
      state.evidence = [{ stage: 'validate', kind: 'build', sha: state.headSha, jobId: 'validation', runId: 7,
        summary: 'No retired annotations remain.', specHash: build.specHash,
        traceability: { buildHash: buildHash(build), planHash: state.plan!.hash, tests: {} } }];
    });
    await controller.tick(123);
    const { collected, result } = runWorker(checkout, platform.stored!.state, {}, {},
      { outcome: 'pass', summary: 'Retired behavior and tests are absent.', convergence: 'converged', trace });
    assert.equal(collected.status, 0, collected.stderr);
    assert.deepEqual(result.trace, trace);
    platform.finish(result);
    await controller.tick(123);
    const stored = lifecycleSchema.parse(JSON.parse(JSON.stringify(platform.stored!.state)));
    assert.deepEqual(stored.evidence.find(item => item.stage === 'review')?.trace, trace);
    assert.equal(platform.published, 0);
  } finally { rmSync(checkout.directory, { recursive: true, force: true }); }
});

// Spawns the real worker against the mocked control plane in an existing checkout and returns the process result.
function workerProcess(checkout: ReturnType<typeof workerCheckout>, state: Lifecycle, operation: string, env: Record<string, string> = {}) {
  const job = state.job!;
  const preload = join(checkout.directory, 'mock-github.mjs');
  writeFileSync(preload, workerMock);
  return spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, resolve('src/worker.ts'), operation], {
    cwd: checkout.directory, encoding: 'utf8', env: { ...process.env, MOCK_STATE: JSON.stringify(state), MOCK_SPEC: JSON.stringify({ build: {} }),
      MOCK_TREE: JSON.stringify(checkout.tree), MOCK_BASE: state.baseSha, GITHUB_WORKSPACE: checkout.directory,
      GITHUB_OUTPUT: join(checkout.directory, 'github-output.txt'), GITHUB_REPOSITORY: 'owner/repo', GH_TOKEN: 'unused',
      SDLC_BOT_LOGIN: 'sdlc[bot]', SDLC_ISSUE: String(state.issueNumber), SDLC_JOB: job.id, SDLC_SOURCE_SHA: job.inputSha,
      SDLC_CONTROL_SHA: job.controlSha, SDLC_STAGE: job.stage, GITHUB_SHA: job.controlSha, GITHUB_ACTOR: 'sdlc[bot]',
      SDLC_AIC_CREDIT_LIMIT: '', SDLC_KIND: 'build', ...env },
  });
}

test('an empty first coding result of a retirement-only or modified-only build commits the manifest before every gate', async () => {
  const modified = JSON.stringify({ ...manifest, built: { 'REQ-012-001': 'd'.repeat(64) } });
  const code = 'apps/reader.js';
  const path = 'test/reader.test.ts';
  const cases = [['retirement', retirement, 'REQ-012-002', 'retired'], ['modified', modified, 'REQ-012-001', 'modified']] as const;
  for (const [name, previous, id, kind] of cases) {
    const checkout = workerCheckout({ [buildManifestPath]: previous, ...kind === 'modified' ? { [code]: 'existing', [path]: annotation(id) } : {} });
    try {
      const { platform, controller } = await buildCoding(input => { input.files.set(buildManifestPath, previous); },
        undefined, specPolicy, [buildTask(kind === 'retired' ? 'remove' : 'confirm', [id])], checkout.sha);
      const state = platform.stored!.state;
      assert.deepEqual(frozenBuild(state).scope, { added: [], modified: [], retired: [], rework: [], [kind]: [id] }, name);
      const { collected, result } = runWorker(checkout, state, {}, {}, { outcome: 'pass', summary: 'The existing code already meets the scope.' });
      assert.equal(collected.status, 0, collected.stderr);
      assert.deepEqual(result.changes, [], name);
      platform.finish(result);
      await controller.tick(123);
      const gate = platform.stored!.state;
      assert.equal(platform.changed, 1, name);
      assert.notEqual(gate.headSha, gate.baseSha, name);
      assert.equal(gate.buildOutput?.headSha, gate.headSha, name);
      const written = JSON.parse(platform.builds.get(gate.headSha)!.files.get(buildManifestPath)!);
      assert.equal(written.built[id], kind === 'retired' ? undefined : readerRecord.active[id], name);
      assert.deepEqual(written.scope, frozenBuild(gate).scope, name);
      platform.trees.set(gate.headSha, new Map([code, path].map(file => [file, { type: 'blob', mode: '100644' }])));
      const tests: Record<string, { path: string; name: string[] }[]> = kind === 'retired' ? {} : { [id]: [{ path, name: [id] }] };
      const trace = { [id]: kind === 'retired' ? { code: [], tests: [] } : { code: [code], tests: [path] } };
      for (const stage of ['scan', 'security', 'test', 'validate', 'document', 'review'] as const) {
        assert.equal(platform.stored!.state.job?.stage, stage, name);
        assert.equal(platform.stored!.state.job?.inputSha, gate.headSha, name);
        platform.finish(stage === 'scan' ? { kind: 'build' } : stage === 'validate' ? { kind: 'build', traceability: {
          buildHash: buildHash(frozenBuild(gate)), planHash: gate.plan!.hash, tests } } :
          stage === 'review' ? { convergence: 'converged', trace } : {});
        await controller.tick(123);
      }
      const finished = platform.stored!.state;
      assert.deepEqual([finished.phase, finished.error, platform.published, platform.changed], ['pr_open', undefined, 1, 1], name);
    } finally { rmSync(checkout.directory, { recursive: true, force: true }); }
  }
});

test('a writer-requested build PR repair regenerates the manifest on the original draft and repeats every gate', async () => {
  const feedback = policySchema.parse({ ...specPolicy, prFeedback: { autoRound: false, sources: ['copilot_review'], maxRounds: 2,
    resolveFixedBotThreads: false } });
  const id = 'REQ-012-001';
  const code = 'apps/reader.js';
  const path = 'test/reader.test.ts';
  const checkout = workerCheckout({ [path]: annotation(id) });
  try {
    const { platform, controller } = await buildCoding(undefined, undefined, feedback);
    const current = () => platform.stored!.state;
    const gates = async (validate?: () => Partial<Report>) => {
      platform.trees.set(current().headSha, new Map([code, path].map(file => [file, { type: 'blob', mode: '100644' }])));
      for (const stage of ['scan', 'security', 'test', 'validate', 'document', 'review'] as const) {
        assert.equal(current().job?.stage, stage);
        const state = current();
        platform.finish(stage === 'scan' ? { kind: 'build' } : stage === 'validate' ? validate?.() ?? { kind: 'build', traceability: {
          buildHash: buildHash(frozenBuild(state)), planHash: state.plan!.hash, tests: { [id]: [{ path, name: [id] }] } } } :
          stage === 'review' ? { convergence: 'converged', trace: { [id]: { code: [code], tests: [path] } } } : {});
        await controller.tick(123);
      }
    };
    platform.finish({ changes: [{ path: code, content: 'first' }] });
    await controller.tick(123);
    await gates();
    const published = current().headSha;
    assert.deepEqual([current().phase, current().prNumber, current().prFeedback, platform.published], ['pr_open', 126, undefined, 1]);
    platform.threads = [{ ...thread(1), path: code }];
    platform.reply('/sdlc address r1', 'maintainer');
    await controller.tick(123);
    assert.equal(current().job?.purpose, 'pr_feedback');
    platform.finish({ verdicts: [verdict('F1', 'fix')], findingsHash: current().job!.findingsHash });
    await controller.tick(123);
    assert.deepEqual([current().job?.stage, current().job?.taskId, platform.draft, current().evidence], ['code', null, true, []]);
    platform.finish({ changes: [{ path: code, content: 'fixed' }] });
    await controller.tick(123);
    const repaired = current().headSha;
    assert.notEqual(repaired, published);
    assert.equal(current().buildOutput?.headSha, repaired);
    assert.equal(platform.changed, 2);
    assert.ok(platform.builds.get(repaired)!.files.has(buildManifestPath));
    assert.deepEqual(platform.feedbackEvents, ['draft', 'push']);
    // The real worker prepares the repair's validation job and its traceability job checks the round binding.
    const validate = () => {
      const state = current();
      const prepared = workerProcess(checkout, state, 'prepare');
      assert.equal(prepared.status, 0, prepared.stderr);
      const contextPath = join(checkout.directory, '.sdlc-context.json');
      const context = JSON.parse(readFileSync(contextPath, 'utf8'));
      assert.equal(context.state.prFeedback, undefined);
      assert.equal(context.prFeedback.round, 1);
      for (const [file, text] of platform.builds.get(state.baseSha)!.files) {
        mkdirSync(dirname(join(checkout.directory, 'baseline', file)), { recursive: true });
        writeFileSync(join(checkout.directory, 'baseline', file), text);
      }
      const results = join(checkout.directory, 'trace-results.jsonl');
      writeFileSync(results, [['test:start', 0, path, id, null, false, false], ['test:pass', 0, path, id, 'test', false, false],
        ['summary', true, 1]].map(row => JSON.stringify(row)).join('\n') + '\n');
      const output = join(checkout.directory, 'github-output.txt');
      const trace = (env: Record<string, string> = {}) => {
        writeFileSync(output, '');
        return workerProcess(checkout, state, 'traceability', { SDLC_TRACE_RESULTS: results, ...env });
      };
      const { prFeedback, ...rest } = context;
      writeFileSync(contextPath, JSON.stringify({ ...rest, state: { ...context.state, prFeedback } }));
      assert.match(trace().stderr, /Unexpected PR feedback in the ordinary state/);
      writeFileSync(contextPath, JSON.stringify(rest));
      assert.match(trace().stderr, /Execution breakdown changed/);
      writeFileSync(contextPath, JSON.stringify(context));
      const traced = trace();
      assert.equal(traced.status, 0, traced.stderr);
      const traceability = JSON.parse(readFileSync(output, 'utf8').trim().slice('traceability='.length));
      assert.deepEqual(traceability.tests, { [id]: [{ path, name: [id] }] });
      return { kind: 'build' as const, traceability };
    };
    await gates(validate);
    const finished = current();
    assert.deepEqual([finished.phase, finished.prNumber, finished.headSha, finished.prFeedback?.status, finished.prFeedback?.repairedSha],
      ['pr_open', 126, repaired, 'done', repaired]);
    assert.deepEqual([platform.published, platform.draft, platform.changed], [2, false, 2]);
    assert.deepEqual(platform.feedbackEvents, ['draft', 'push', 'publish', 'ready', 'reply:T1']);
    assert.deepEqual(new Set(finished.evidence.map(item => item.sha)), new Set([repaired]));
    assert.equal(finished.evidence.length, 6);
  } finally { rmSync(checkout.directory, { recursive: true, force: true }); }
});

test('a build over its file or byte budget returns a stop-only result from the real collector, and the controller blocks without a retry', async () => {
  const sameBytes = /Change-size budget exceeded \(build limits: 12 tasks, 80 jobs, 60 files, 10 bytes\)/;
  const breaches: [string, Parameters<typeof budgeted>[0], Record<string, string>, { limit: string; observed: number }, RegExp][] = [
    ['two files and a limit of one', { maxFiles: 1 }, { 'apps/notes/a.js': 'a', 'apps/notes/b.js': 'b' }, { limit: 'files', observed: 2 },
      /Changed-file budget exceeded \(build limits: 12 tasks, 80 jobs, 1 files, 1000000 bytes\)/],
    ['one file of 11 bytes and a limit of 10', { maxChangeBytes: 10 }, { 'apps/notes/a.js': 'x'.repeat(11) }, { limit: 'bytes', observed: 11 }, sameBytes],
    ['two files of 6 bytes and a limit of 10', { maxChangeBytes: 10 }, { 'apps/notes/a.js': 'x'.repeat(6), 'apps/notes/b.js': 'y'.repeat(6) },
      { limit: 'bytes', observed: 12 }, sameBytes],
  ];
  for (const conclusion of ['success', 'failure']) {
    for (const [name, limits, edits, budget, message] of breaches) {
      const label = `${name}, ${conclusion} run`;
      const checkout = workerCheckout();
      try {
        const { platform, controller } = await buildCoding(undefined, undefined, budgeted(limits), undefined, checkout.sha);
        const before = platform.stored!.state;
        const dispatched = platform.dispatched.length;
        const { checkpoint, collected, result } = runWorker(checkout, before, limits, edits);
        assert.equal(checkpoint?.blocker?.category, 'incomplete_work', label);
        // The collector replaces the checkpoint with a stop: bound to the job, no changes, and nothing else to retry.
        assert.equal(collected.status, 0, collected.stderr);
        assert.match(collected.stderr, /^Build stopped: .*Do not shorten, split or retry the work/, label);
        assert.deepEqual(result, { jobId: before.job!.id, inputSha: before.job!.inputSha, outcome: 'blocked', budget, changes: [],
          summary: result.summary }, label);
        assert.ok(result.summary.length < 200, label);
        platform.finish(result, conclusion);
        await controller.tick(123);
        const state = platform.stored!.state;
        assert.deepEqual([state.phase, state.resumePhase, state.job, state.failures, state.recoveries], ['blocked', undefined, undefined, 0, undefined], label);
        assert.match(state.error!, message, label);
        assert.match(state.error!, /^Build stopped: .* The controller never truncates the scope\. Restrict the scope by feature/, label);
        // Nothing was applied, truncated or retried: no follow-on job, no completed task, no change.
        assert.deepEqual([platform.dispatched.length, platform.changed, state.tasks], [dispatched, 0, before.tasks], label);
        platform.reply('/sdlc retry', 'maintainer');
        await controller.tick(123);
        assert.deepEqual([platform.stored!.state.phase, platform.dispatched.length], ['blocked', dispatched], label);
      } finally { rmSync(checkout.directory, { recursive: true, force: true }); }
    }
  }
});

test('a build exactly at its file or byte limit is collected whole, and an unrelated collection failure keeps the checkpoint path', async () => {
  const exact: [string, Parameters<typeof budgeted>[0], Record<string, string>][] = [
    ['two files and a limit of two', { maxFiles: 2 }, { 'apps/notes/a.js': 'a', 'apps/notes/b.js': 'b' }],
    ['one file of 10 bytes and a limit of 10', { maxChangeBytes: 10 }, { 'apps/notes/a.js': 'x'.repeat(10) }],
    ['two files of 5 bytes and a limit of 10', { maxChangeBytes: 10 }, { 'apps/notes/a.js': 'x'.repeat(5), 'apps/notes/b.js': 'y'.repeat(5) }],
  ];
  for (const [name, limits, edits] of exact) {
    const checkout = workerCheckout();
    try {
      const { platform, controller } = await buildCoding(undefined, undefined, budgeted(limits), undefined, checkout.sha);
      const { collected, result } = runWorker(checkout, platform.stored!.state, limits, edits);
      assert.equal(collected.status, 0, collected.stderr);
      assert.equal(result.budget, undefined, name);
      assert.deepEqual(result.changes, Object.entries(edits).map(([path, content]) => ({ path, content })), name);
      platform.finish(result);
      await controller.tick(123);
      const state = platform.stored!.state;
      assert.deepEqual([state.phase, state.error, platform.changed], ['scanning', undefined, 1], name);
    } finally { rmSync(checkout.directory, { recursive: true, force: true }); }
  }
  // A change that no result may carry fails collection. The checkpoint stays, and the controller keeps it for the next attempt.
  const checkout = workerCheckout();
  try {
    const { platform, controller } = await buildCoding(undefined, undefined, budgeted({ maxFiles: 1 }), undefined, checkout.sha);
    const { checkpoint, collected, result } = runWorker(checkout, platform.stored!.state, { maxFiles: 1 },
      { 'apps/notes/a.js': 'a', '.github/workflows/ci.yml': 'name: ci' });
    assert.notEqual(collected.status, 0);
    assert.match(collected.stderr, /Protected file/);
    assert.deepEqual(result, checkpoint);
    platform.finish(result, 'failure');
    await controller.tick(123);
    const state = platform.stored!.state;
    assert.deepEqual([state.phase, state.failures, state.recoveries?.map(item => item.blocker.category)], ['coding', 1, ['incomplete_work']]);
  } finally { rmSync(checkout.directory, { recursive: true, force: true }); }
});

test('a budget stop that is stale, inconsistent or outside a build stage is an ordinary failure', async () => {
  const stop = (budget: { limit: 'files' | 'bytes'; observed: number }, extra: Partial<Report> = {}): Partial<Report> =>
    ({ outcome: 'blocked', summary: 'Build stopped', budget, changes: [], ...extra });
  const over = { limit: 'files' as const, observed: 61 };
  const cases: [string, Partial<Report>, RegExp][] = [
    ['a result of another job', stop(over, { jobId: '123-99' }), /Stale or unrecognized worker result/],
    ['a result of another source commit', stop(over, { inputSha: 'e'.repeat(40) }), /Stale or unrecognized worker result/],
    ['a file count within the limit', stop({ limit: 'files', observed: 60 }), /Budget stop does not match a build stage/],
    ['a byte count within the limit', stop({ limit: 'bytes', observed: 1_000_000 }), /Budget stop does not match a build stage/],
  ];
  for (const conclusion of ['success', 'failure']) {
    for (const [name, report, rejection] of cases) {
      const label = `${name}, ${conclusion} run`;
      const { platform, controller } = await buildCoding();
      const first = platform.stored!.state.job!.id;
      platform.finish(report, conclusion);
      await controller.tick(123);
      const state = platform.stored!.state;
      // A failed run has no accepted result to name, so it takes the failure rule of any failed run.
      assert.match(state.error!, conclusion === 'success' ? rejection : /^Worker failure: .* The code stage is incomplete/, label);
      // The ordinary rules count one failure and retry the task with a new job.
      assert.deepEqual([state.phase, state.failures, state.job?.stage, state.job?.id !== first, platform.changed], ['coding', 1, 'code', true, 0], label);
      assert.equal(state.tasks.some(task => task.completed), false, label);
    }
  }
  // A stage that cannot change files has no budget to breach, and a stop inside it is not a stop.
  const { platform, controller } = await approvedBuild();
  platform.finish(stop(over));
  await controller.tick(123);
  assert.match(platform.stored!.state.error!, /Budget stop does not match a build stage/);
  assert.deepEqual([platform.stored!.state.phase, platform.stored!.state.failures], ['decomposing', 1]);
  // Delivery and spec-change results never carry a build budget.
  const delivery = (await planned()).platform;
  const deliveryController = new Controller(delivery, policy);
  delivery.reply('/sdlc approve v1');
  await deliveryController.tick(123);
  delivery.finish({ tasks: [{ id: 'first', title: 'First task', description: 'Independent', acceptance: ['Works'], dependsOn: [] }] });
  await deliveryController.tick(123);
  assert.equal(delivery.stored!.state.job!.stage, 'code');
  delivery.finish(stop({ limit: 'files', observed: 99 }));
  await deliveryController.tick(123);
  assert.match(delivery.stored!.state.error!, /Worker output rejected: Budget stop does not match a build stage/);
  assert.deepEqual([delivery.stored!.state.phase, delivery.stored!.state.failures, delivery.changed], ['coding', 1, 0]);
});

test('the build budgets leave a delivery under the same policy on its own limits', async () => {
  const tight = budgeted({ maxTasks: 1, maxJobs: 1, maxFiles: 1, maxChangeBytes: 1 });
  const { platform } = await planned();
  const controller = new Controller(platform, tight);
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  platform.finish({ tasks: [
    { id: 'second', title: 'Second task', description: 'Depends on first', acceptance: ['Works'], dependsOn: ['first'] },
    { id: 'first', title: 'First task', description: 'Independent', acceptance: ['Works'], dependsOn: [] },
  ] });
  await controller.tick(123);
  const stored = platform.stored!.state;
  assert.deepEqual([stored.kind, stored.phase, stored.tasks.length, stored.job!.stage, stored.sequence > tight.spec!.build.maxJobs],
    [undefined, 'coding', 2, 'code', true]);
  platform.finish({ changes: featureChanges(3, 'a larger change than the build limit') });
  await controller.tick(123);
  const coded = platform.stored!.state;
  assert.deepEqual([coded.phase, coded.error, platform.changed, coded.tasks.filter(item => item.completed).length], ['coding', undefined, 1, 1]);
  assert.match(platform.outputs.get('status')!, /Jobs: \d+\/40\./);
});

test('a build spec defect blocks with suggested issue text, and the controller creates no issue and no task', async () => {
  const { platform, controller } = await buildCoding();
  const job = platform.stored!.state.job!;
  const linked = platform.linked;
  const created = { task: 0, publish: 0 };
  const task = platform.task.bind(platform);
  platform.task = async (...args) => { created.task += 1; return task(...args); };
  const publish = platform.publish.bind(platform);
  platform.publish = async state => { created.publish += 1; return publish(state); };
  // The fence in the blocker text cannot close the suggested issue block.
  const constraint = 'REQ-012-001 contradicts REQ-012-003\n```\nclosing fence';
  platform.finish({ outcome: 'blocked', blocker: { category: 'spec_defect', scope: 'repository', paths: ['specs/012-read-note/spec.md'],
    constraint, diagnostics: [], remedies: ['Clarify the requirement in a spec change'] } });
  await controller.tick(123);
  const state = platform.stored!.state;
  assert.deepEqual([state.phase, state.job, state.amendment, state.maintenanceRecovery], ['blocked', undefined, undefined, undefined]);
  const comment = platform.outputs.get(`recovery:${job.id}`)!;
  assert.match(comment, /Category: \*\*spec_defect\*\*/);
  assert.match(comment, /Suggested text for a new spec change issue\. The controller did not create it:\n\n````text\nTitle: Spec defect found by the build of issue #123/);
  assert.match(comment, new RegExp(`Spec snapshot: ${frozenBuild(state).specSha}\\. Spec hash: ${frozenBuild(state).specHash}\\.`));
  assert.match(comment, /Stage: code\. Job: 123-3\. Task: implement\. Requirements: REQ-012-001\./);
  assert.match(comment, /Defect: REQ-012-001 contradicts REQ-012-003\n```\nclosing fence/);
  assert.match(comment, /After this spec change merges, a writer can use `\/sdlc revise <feedback>` on issue #123\.\n````$/);
  assert.deepEqual([created.task, created.publish, platform.linked, platform.published, platform.changed], [0, 0, linked, 0, 0]);
  assert.equal(platform.dispatched.at(-1)!.id, job.id);
  // The same report from any other stage blocks the same way.
  assert.match(platform.outputs.get('status')!, /\/sdlc revise/);
});
