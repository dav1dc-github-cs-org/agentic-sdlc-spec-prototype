import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Octokit } from '@octokit/rest';
import { strToU8, zipSync } from 'fflate';
import { policySchema } from '../src/contracts.ts';
import { createLifecycle } from '../src/lifecycle.ts';
import { digest } from '../src/domain.ts';
import { reconcile, type ReconcileOptions } from '../src/reconcile.ts';
import { receiptArtifact, renderIntakeWorkflow } from '../src/receipts.ts';
import { intakeTemplate, intakeWorkflow, receiptWorkflow, runTitle, type Target } from '../src/targets.ts';
import { fixtureBaseline } from './fixtures/build.ts';

const policy = policySchema.parse(JSON.parse(readFileSync('.github/sdlc/policy.json', 'utf8')));
const controlSha = 'c'.repeat(40);
const receiptRef = 'd'.repeat(40);
const template = readFileSync(intakeTemplate, 'utf8');
const now = new Date('2026-09-10T12:00:00Z');
const writer = { login: 'maintainer', type: 'User' };
const commentEvent = {
  action: 'created', repository: { full_name: 'owner/control' }, sender: writer, issue: issueSnapshot(),
  comment: { id: 21, user: writer, body: '/sdlc build release-1', created_at: now.toISOString(), updated_at: now.toISOString() },
};

function issueSnapshot() {
  return { number: 7, state: 'open', title: 'Build', body: 'Original scope', user: { login: 'requester' }, labels: [] };
}

const entry = (id: number, repository: string, enabled = true): Target =>
  ({ id, repository, enabled, activatedAt: '2026-09-01T00:00:00Z', intake: { workflow: intakeWorkflow, receiptRef } });
const registry = { schemaVersion: 1 as const, targets: [entry(42, 'octo/app'), entry(43, 'octo/web', false), entry(44, 'octo/api')] };

type Handler = (method: string, path: string, query: URLSearchParams, body: Record<string, unknown>) => unknown;
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

function api(scope: string, requests: string[], handler: Handler) {
  return new Octokit({ log: quiet, request: { fetch: async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const method = init?.method ?? 'GET';
    const path = decodeURIComponent(url.pathname);
    requests.push(`${scope} ${method} ${path}`);
    const result = handler(method, path, url.searchParams, init?.body ? JSON.parse(String(init.body)) : {});
    if (result === undefined) throw new Error(`Unexpected ${scope} request: ${method} ${path}`);
    const response = result instanceof Response ? result :
      new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } });
    Object.defineProperty(response, 'url', { value: url.href });
    return response;
  } } });
}

const status = (code: number) => new Response(JSON.stringify({ message: `HTTP ${code}` }), { status: code });
const issue = (number: number, state = 'open') =>
  ({ number, title: 'Feature', body: '', state, user: { login: 'requester' }, labels: [{ name: policy.label }] });

interface Fixture {
  selfActive?: number[];
  targetActive?: Record<number, number[]>;
  runs?: Record<number, unknown[] | Response>;
  issueFailures?: string[];
  brokenTargets?: number[];
  controlVisibility?: string;
  targetIdentity?: Record<number, Record<string, unknown>>;
  openTargetIssues?: boolean;
  buildLabel?: string;
  receiptLabel?: string;
  liveLabel?: string;
  targetPermission?: string;
  buildDebt?: boolean;
  commentIntake?: boolean;
}

function fixture(options: Fixture = {}) {
  const requests: string[] = [];
  const logs: string[] = [];
  const errors: string[] = [];
  const minted: number[] = [];
  const states: Record<string, unknown>[] = [];
  const comments: string[] = [];
  const debtComments = new Map<string, { id: number; body: string; user: { login: string } }>();
  const blobs = options.buildDebt ? [...fixtureBaseline().files].map(([path, text]) => ({
    path, text, sha: digest(path).slice(0, 40), mode: '100644', type: 'blob', size: Buffer.byteLength(text),
  })) : [];
  const debt = (repo: string, method: string, path: string, body: Record<string, unknown>) => {
    if (!options.buildDebt) return undefined;
    if (path === `/repos/${repo}/issues/205`) return issue(205);
    if (path === `/repos/${repo}/issues/205/comments` && method === 'GET') {
      return debtComments.has(repo) ? [debtComments.get(repo)] : [];
    }
    if (path === `/repos/${repo}/issues/205/comments` && method === 'POST' ||
        path === `/repos/${repo}/issues/comments/206` && method === 'PATCH') {
      const comment = { id: 206, body: String(body.body), user: { login: 'sdlc[bot]' } };
      debtComments.set(repo, comment);
      return comment;
    }
    if (path.startsWith(`/repos/${repo}/git/blobs/`)) {
      const blob = blobs.find(entry => entry.sha === path.split('/').at(-1))!;
      return { sha: blob.sha, encoding: 'base64', content: Buffer.from(blob.text).toString('base64') };
    }
    return undefined;
  };
  const listing = (numbers: number[]) => numbers.length ? numbers.map(number => ({ name: `${number}.json`, type: 'file' })) : status(404);
  const control = api('control', requests, (method, path, _query, body) => {
    if (path === '/repos/owner/control') {
      return { id: 1, full_name: 'owner/control', default_branch: 'main', visibility: options.controlVisibility ?? 'private' };
    }
    if (path === '/repos/owner/control/git/ref/heads/main') return { object: { sha: controlSha } };
    if (path === `/repos/owner/control/git/commits/${controlSha}`) return { tree: { sha: controlSha } };
    if (path === `/repos/owner/control/git/trees/${controlSha}`) return { tree: blobs, truncated: false };
    if (path === `/repos/owner/control/git/ref/heads/${policy.stateBranch}`) return { object: { sha: 'state' } };
    if (path === `/repos/owner/control/compare/${receiptRef}...${controlSha}`) return { status: 'ahead' };
    if (path === '/repos/owner/control/contents/issues') return listing(options.selfActive ?? []);
    if (path === '/repos/owner/control/issues') return [];
    if (options.commentIntake) {
      if (path === '/repos/owner/control/issues/7') return issueSnapshot();
      if (path === '/repos/owner/control/issues/7/comments') {
        if (method === 'POST') comments.push(String(body.body));
        return [commentEvent.comment];
      }
      if (path === '/repos/owner/control/contents/locks/build.json') {
        if (method === 'GET') return status(404);
        assert.equal(method, 'PUT');
        assert.deepEqual(JSON.parse(Buffer.from(String(body.content), 'base64').toString('utf8')),
          { owner: { kind: 'build', issueNumber: 7, intake: 'comment' } });
        return { content: { sha: 'lock-version' } };
      }
    }
    const active = /^\/repos\/owner\/control\/contents\/targets\/(\d+)\/issues$/.exec(path);
    if (active) return listing(options.targetActive?.[Number(active[1])] ?? []);
    if (path === '/repos/owner/control/contents/targets/42/locks/build.json') {
      if (method === 'GET') return status(404);
      assert.equal(method, 'PUT');
      assert.equal(body.sha, undefined);
      assert.deepEqual(JSON.parse(Buffer.from(String(body.content), 'base64').toString('utf8')),
        { owner: { kind: 'build', issueNumber: 7, intake: 'label' } });
      return { content: { sha: 'lock-version' } };
    }
    if (/^\/repos\/owner\/control\/contents\/(targets\/\d+\/)?issues\/\d+\.json$/.test(path)) {
      if (method !== 'PUT') return status(404);
      states.push(JSON.parse(Buffer.from(String(body.content), 'base64').toString('utf8')));
      return { content: { sha: 'state-version' } };
    }
    if (/^\/repos\/owner\/control\/contents\/targets\/\d+\/intake\.json$/.test(path)) {
      return method === 'PUT' ? { content: { sha: 'cursor' } } : status(404);
    }
    if (/^\/repos\/owner\/control\/collaborators\/[^/]+\/permission$/.test(path)) return { permission: 'write' };
    const report = debt('owner/control', method, path, body);
    if (report !== undefined) return report;
    const self = /^\/repos\/owner\/control\/issues\/(\d+)$/.exec(path);
    if (self) return issue(Number(self[1]));
    return undefined;
  });
  const targetApi = async (target: Target) => {
    minted.push(target.id);
    if (options.brokenTargets?.includes(target.id)) throw new Error('The target installation did not grant contents: write');
    const repository = target.repository;
    return api(repository, requests, (method, path, _query, body) => {
      if (path === `/repos/${repository}`) {
        return { id: target.id, full_name: repository, default_branch: 'main', visibility: 'private', ...options.targetIdentity?.[target.id] };
      }
      const report = debt(repository, method, path, body);
      if (report !== undefined) return report;
      const found = new RegExp(`^/repos/${repository}/issues/(\\d+)$`).exec(path);
      if (found) {
        if (options.issueFailures?.includes(`${repository}#${found[1]}`)) return status(502);
        return { ...issue(Number(found[1]), options.openTargetIssues ? 'open' : 'closed'),
          labels: [{ name: options.liveLabel ?? policy.label }] };
      }
      if (path === `/repos/${repository}/issues/7/comments` && options.buildLabel) {
        if (method === 'POST') comments.push(String(body.body));
        return [];
      }
      if (new RegExp(`^/repos/${repository}/collaborators/[^/]+/permission$`).test(path)) {
        return { permission: options.targetPermission ?? 'write' };
      }
      if (path === `/repos/${repository}/git/ref/heads/main`) return { object: { sha: 'a'.repeat(40) } };
      if (path === `/repos/${repository}/git/commits/${'a'.repeat(40)}`) return { tree: { sha: 'source' } };
      if (path === `/repos/${repository}/git/trees/source`) return { tree: blobs, truncated: false };
      if (path === `/repos/${repository}/actions/workflows/sdlc-intake.yml/runs`) {
        const runs = options.runs?.[target.id] ?? [];
        if (_query.get('event') === 'issue_comment') return { total_count: 0, workflow_runs: [] };
        return runs instanceof Response ? runs : { total_count: runs.length, workflow_runs: runs };
      }
      if (path === `/repos/${repository}/contents/${intakeWorkflow}`) {
        const content = renderIntakeWorkflow(template, 'owner/control', receiptRef, policy.label, options.buildLabel);
        return { type: 'file', sha: 'blob', size: content.length, content: Buffer.from(content).toString('base64') };
      }
      const artifacts = new RegExp(`^/repos/${repository}/actions/runs/(\\d+)/artifacts$`).exec(path);
      if (artifacts) return { total_count: 1, artifacts: [{ id: Number(artifacts[1]), name: receiptArtifact, expired: false, size_in_bytes: 400 }] };
      const download = new RegExp(`^/repos/${repository}/actions/artifacts/(\\d+)/zip$`).exec(path);
      if (download) {
        const number = Number(download[1]) % 100;
        const receipt = { schemaVersion: 1, action: 'labeled', label: options.receiptLabel ?? policy.label, repository: { id: target.id, fullName: repository },
          issue: { number, title: 'Feature', body: '', author: 'requester' }, sender: { login: 'maintainer', type: 'User' } };
        return new Response(Buffer.from(zipSync({ 'receipt.json': strToU8(JSON.stringify(receipt)) })),
          { status: 200, headers: { 'content-type': 'application/zip' } });
      }
      return undefined;
    });
  };
  const run = (options: Partial<ReconcileOptions>) => reconcile({
    repository: 'owner/control', sha: controlSha, policy, botLogin: 'sdlc[bot]', controlApi: control, registry,
    event: {}, targetApi, template: () => template, clock: () => now,
    log: line => logs.push(line), error: line => errors.push(line), ...options,
  });
  return { run, requests, logs, errors, minted, states, comments, debtComments };
}

test('reconciliation takes only control-repository build comments as intake', async () => {
  const spec = policySchema.parse({ ...policy, spec: {} });
  const context = fixture({ commentIntake: true });
  const foreign = { ...commentEvent, repository: { full_name: 'octo/app' } };
  assert.equal(await context.run({ event: foreign, policy: spec }), true);
  assert.deepEqual(context.minted, []);
  assert.equal(context.states.length, 0);
  assert.deepEqual(context.comments, []);
  assert.ok(!context.requests.some(request => request.includes('/issues/7')));
  assert.equal(await context.run({ event: commentEvent, policy: spec }), true);
  assert.deepEqual(context.errors, []);
  assert.deepEqual(context.minted, []);
  const first = context.states[0]!;
  assert.equal(first.intake, 'comment');
  assert.equal(first.request, 'Build\n\nOriginal scope');
  assert.equal(first.requester, 'maintainer');
  assert.deepEqual(first.processedEvents, ['comment:21']);
  const writes = context.requests.filter(request => request.includes(' PUT '));
  assert.ok(writes[0]?.endsWith('/issues/7.json'));
  assert.ok(writes[1]?.endsWith('/locks/build.json'));
});

const receiptRun = (id: number, overrides: Record<string, unknown> = {}) => ({
  id, event: 'issues', path: intakeWorkflow, status: 'completed', conclusion: 'success', run_attempt: 1,
  created_at: '2026-09-10T11:30:00Z', updated_at: '2026-09-10T11:31:00Z', head_sha: 'e'.repeat(40),
  repository: { id: 42 }, actor: { login: 'maintainer' }, triggering_actor: { login: 'maintainer' },
  referenced_workflows: [{ path: `owner/control/${receiptWorkflow}@${receiptRef}`, sha: receiptRef }], ...overrides,
});

test('a completed target worker reconciles only its own issue in its own repository', async () => {
  const context = fixture({ targetActive: { 42: [5, 6] } });
  const event = { workflow_run: { display_title: runTitle('5-3', { id: 42, repository: 'octo/app' }) } };
  assert.equal(await context.run({ event }), true);
  assert.deepEqual(context.logs, ['Reconciled octo/app#5']);
  assert.deepEqual(context.minted, [42]);
  assert.equal(context.requests.some(request => /actions\/workflows|control GET \/repos\/owner\/control\/issues/.test(request)), false);
  assert.ok(context.requests.includes('control GET /repos/owner/control/contents/targets/42/issues/5.json'));
});

test('unregistered or disabled targets are never minted a token', async () => {
  for (const id of [43, 99]) {
    const worker = fixture();
    const event = { workflow_run: { display_title: runTitle('5-3', { id, repository: 'octo/other' }) } };
    // A worker that finishes after its target is disabled is not a controller failure.
    assert.equal(await worker.run({ event }), true);
    assert.deepEqual(worker.errors, [`Target ${id} is not an enabled registered target`]);
    assert.deepEqual(worker.minted, []);
    // An operator who asks for one has made a mistake worth surfacing.
    const manual = fixture();
    assert.equal(await manual.run({ target: String(id), issue: '5' }), false);
    assert.deepEqual(manual.minted, []);
  }
});

test('a scheduled reconciliation covers the control repository and each enabled target in isolation', async () => {
  const context = fixture({ selfActive: [3], targetActive: { 42: [5] }, brokenTargets: [44] });
  assert.equal(await context.run({}), false);
  assert.deepEqual(context.minted, [42, 44]);
  assert.deepEqual(context.logs, ['Reconciled issue #3', 'Reconciled octo/app#5']);
  assert.deepEqual(context.errors, ['octo/api: The target installation did not grant contents: write']);
  assert.ok(context.requests.includes('octo/app GET /repos/octo/app/actions/workflows/sdlc-intake.yml/runs'));
  // Target state is namespaced, so target issue 5 never reads or writes control issue 5.
  assert.equal(context.requests.some(request => request.includes('/repos/owner/control/issues/5')), false);
});

test('a scheduled reconciliation succeeds when every target is healthy', async () => {
  const context = fixture({ selfActive: [3], targetActive: { 42: [5] } });
  assert.equal(await context.run({ registry: { schemaVersion: 1, targets: [entry(42, 'octo/app')] } }), true);
  assert.deepEqual(context.errors, []);
});

test('the scheduled scan reaps an interrupted merged owner before status settles, without requiring a labeled issue', async () => {
  const context = fixture();
  const path = 'locks/feature/012.json';
  let state = createLifecycle(7, 'requester', 'Update notes', controlSha, 'main', controlSha, undefined, 'spec_change');
  state.phase = 'merged';
  state.prNumber = 9;
  state.spec!.mergeSha = controlSha;
  state.locks = { acquired: [path], desired: [path] };
  let version = 1;
  let deletes = 0;
  let attempts = 0;
  const file = (value: unknown, sha: string) => ({ type: 'file', sha, size: 100, content: Buffer.from(JSON.stringify(value)).toString('base64') });
  const controlApi = api('control', context.requests, (method, url, _query, body) => {
    if (url.endsWith('/contents/issues')) return [{ name: '7.json' }];
    if (url.endsWith('/issues')) return [];
    if (url.endsWith('/contents/issues/7.json')) {
      if (method === 'GET') return file(state, String(version));
      assert.equal(body.sha, String(version));
      state = JSON.parse(Buffer.from(String(body.content), 'base64').toString());
      return { content: { sha: String(++version) } };
    }
    if (url.endsWith(`/contents/${path}`)) {
      if (method === 'GET') return file({ owner: { kind: 'spec_change', issueNumber: 7, intake: 'label' } }, 'lock-sha');
      assert.equal(method, 'DELETE');
      assert.equal(body.sha, 'lock-sha');
      deletes++;
      return {};
    }
    if (url.endsWith(`/git/ref/heads/${policy.stateBranch}`)) return { object: { sha: 'state' } };
    if (url.endsWith('/issues/7/comments')) {
      if (method === 'GET') return [];
      assert.match(String(body.body), /Spec merged\. Not yet built\./);
      return ++attempts === 1 ? status(500) : { id: 1 };
    }
  });
  const run = () => context.run({ sha: undefined, policy: policySchema.parse({ ...policy, spec: {} }), controlApi,
    registry: { schemaVersion: 1, targets: [] } });
  assert.equal(await run(), false);
  assert.deepEqual(state.locks, { acquired: [], desired: [] });
  assert.equal(state.quiescent, undefined);
  assert.equal(await run(), true);
  assert.equal(await run(), true);
  assert.deepEqual([deletes, attempts, state.quiescent], [1, 2, true]);
});

test('manual dispatch selects a target and optionally one of its issues', async () => {
  const single = fixture({ targetActive: { 42: [6] } });
  assert.equal(await single.run({ target: '42', issue: '5' }), true);
  assert.deepEqual(single.logs, ['Reconciled octo/app#5']);
  assert.equal(single.requests.some(request => request.includes('actions/workflows')), false);

  const all = fixture({ targetActive: { 42: [6] } });
  assert.equal(await all.run({ target: '42' }), true);
  assert.deepEqual(all.logs, ['Reconciled octo/app#6']);
  assert.ok(all.requests.includes('octo/app GET /repos/octo/app/actions/workflows/sdlc-intake.yml/runs'));
  // A target selection never falls back to the control repository's issues.
  assert.equal(all.requests.some(request => request.includes('control GET /repos/owner/control/contents/issues')), false);
});

test('accepted receipts are not ticked twice and failed receipts fail the reconciliation', async () => {
  const context = fixture({
    targetActive: { 42: [7, 8] }, issueFailures: ['octo/app#8'],
    runs: { 42: [receiptRun(907), receiptRun(908), receiptRun(909, { status: 'queued', conclusion: null })] },
  });
  assert.equal(await context.run({ target: '42' }), false);
  assert.equal(context.requests.filter(request => request === 'octo/app GET /repos/octo/app/issues/7').length, 1);
  assert.deepEqual(context.logs, ['octo/app receipt 907: accepted (authenticated intake receipt)',
    'octo/app receipt 909: deferred (the receipt run has not completed)']);
  assert.equal(context.errors.length, 2);
  assert.match(context.errors[0]!, /^octo\/app receipt 908: /);
  assert.match(context.errors[1]!, /^octo\/app#8: /);
});

test('a receipt scan failure still reconciles in-flight target lifecycles', async () => {
  const context = fixture({ targetActive: { 42: [5] }, runs: { 42: status(500) } });
  assert.equal(await context.run({ target: '42' }), false);
  assert.deepEqual(context.logs, ['Reconciled octo/app#5']);
  assert.equal(context.errors.length, 1);
  assert.match(context.errors[0]!, /^octo\/app intake: /);
});

test('selections are validated and a stale controller refuses to act', async () => {
  for (const target of ['abc', '0', '-1', '1.5', '99999999999999999']) {
    await assert.rejects(fixture().run({ target }), /Invalid target ID/);
  }
  await assert.rejects(fixture().run({ issue: 'x' }), /Invalid issue number/);
  await assert.rejects(fixture().run({ target: '42', issue: '0' }), /Invalid issue number/);
  const stale = fixture();
  await assert.rejects(stale.run({ sha: 'a'.repeat(40) }), /Controller revision is stale/);
  assert.deepEqual(stale.minted, []);
  const comment = fixture();
  assert.equal(await comment.run({ event: { issue: { number: 4, pull_request: {} } } }), true);
  assert.deepEqual(comment.logs, []);
});

test('a control-repository event reconciles only the selected control issue', async () => {
  const context = fixture({ selfActive: [3], targetActive: { 42: [5] } });
  assert.equal(await context.run({ event: { issue: { number: 3 } } }), true);
  assert.deepEqual(context.logs, ['Reconciled issue #3']);
  assert.deepEqual(context.minted, []);
});

test('scheduled debt updates only the configured standing issues and never starts a build', async () => {
  const context = fixture({ buildDebt: true });
  const event = { schedule: '*/10 * * * *' };
  const configured = policySchema.parse({ ...policy, spec: { build: { statusIssue: 205 } } });
  const targets = { schemaVersion: 1 as const, targets: registry.targets.map(target =>
    target.id === 42 || target.id === 43 ? { ...target, spec: true } : target) };
  for (const settings of [policy, policySchema.parse({ ...policy, spec: {} })]) {
    assert.equal(await context.run({ event, policy: settings, registry: targets }), true);
  }
  assert.equal(await context.run({ event: {}, policy: configured, registry: targets }), true);
  assert.equal(context.debtComments.size, 0);
  assert.equal(await context.run({ event, policy: configured, registry: targets }), true);
  assert.deepEqual([...context.debtComments.keys()], ['owner/control', 'octo/app']);
  const comment = context.debtComments.get('owner/control')!;
  assert.match(comment.body, /Unbuilt requirements: REQ-012-001/);
  assert.match(comment.body, /Unbuilt or changed features: 012/);
  assert.doesNotMatch(comment.body, /REQ-012-002/);
  context.debtComments.set('owner/control', { ...comment, body: '<!-- sdlc:build-debt -->\nOld report' });
  assert.equal(await context.run({ event, policy: configured, registry: targets }), true);
  assert.equal(await context.run({ event, policy: configured, registry: targets }), true);
  assert.equal(context.debtComments.get('owner/control')!.body, comment.body);
  assert.deepEqual(context.requests.filter(request => / (POST|PATCH|PUT) /.test(request) && !request.endsWith('/intake.json')), [
    'control POST /repos/owner/control/issues/205/comments',
    'octo/app POST /repos/octo/app/issues/205/comments',
    'control PATCH /repos/owner/control/issues/comments/206',
  ]);
  assert.deepEqual(context.states, []);
});

test('intake starts the kind that the policy and the target entry select', async () => {
  const specPolicy = policySchema.parse({ ...policy, spec: {} });
  const event = { action: 'labeled', label: { name: policy.label }, sender: { login: 'maintainer', type: 'User' },
    issue: { number: 3, title: 'Feature', body: '', user: { login: 'requester' }, labels: [{ name: policy.label }] } };
  for (const [configured, kind] of [[policy, undefined], [specPolicy, 'spec_change']] as const) {
    const context = fixture();
    await context.run({ policy: configured, event });
    assert.equal(context.states[0]?.kind, kind);
    assert.equal(context.states[0]?.issueNumber, 3);
  }
  // One policy serves every target, so only the entry's own flag changes a target's kind; a missing flag is off.
  for (const [flag, kind] of [[undefined, undefined], [false, undefined], [true, 'spec_change']] as const) {
    const context = fixture({ openTargetIssues: true, runs: { 42: [receiptRun(907)] } });
    const registered = { ...entry(42, 'octo/app'), ...flag === undefined ? {} : { spec: flag } };
    await context.run({ policy: specPolicy, target: '42', registry: { schemaVersion: 1, targets: [registered] } });
    assert.equal(context.states[0]?.kind, kind, `target flag ${flag}`);
    assert.deepEqual(context.states[0]?.target, { id: 42, repository: 'octo/app' });
  }
  const unconfigured = fixture({ openTargetIssues: true, runs: { 42: [receiptRun(907)] } });
  await unconfigured.run({ policy, target: '42', registry: { schemaVersion: 1, targets: [{ ...entry(42, 'octo/app'), spec: true }] } });
  assert.equal(unconfigured.states[0]?.kind, undefined);
});

test('a target build binds the authenticated label and current target writer before the first lock intent', async () => {
  const buildLabel = 'Build release';
  const configured = policySchema.parse({ ...policy, spec: { build: { label: buildLabel } } });
  const target = { ...entry(42, 'octo/app'), spec: true };
  const options = { policy: configured, target: '42', registry: { schemaVersion: 1 as const, targets: [target] } };
  const inputs = { buildLabel, liveLabel: buildLabel, receiptLabel: buildLabel, openTargetIssues: true, runs: { 42: [receiptRun(907)] } };
  for (const change of [{ targetPermission: 'read' }, { liveLabel: policy.label }, { receiptLabel: policy.label }]) {
    const denied = fixture({ ...inputs, ...change });
    assert.equal(await denied.run(options), true, denied.errors.join('\n'));
    assert.deepEqual(denied.states, []);
    assert.deepEqual(denied.comments, []);
    assert.equal(denied.requests.some(request => request.includes('/locks/')), false);
  }
  const allowed = fixture(inputs);
  assert.equal(await allowed.run(options), true, allowed.errors.join('\n'));
  assert.ok(allowed.requests.includes('octo/app GET /repos/octo/app/collaborators/maintainer/permission'));
  const path = 'targets/42/locks/build.json';
  assert.equal(allowed.requests.filter(request => request === `control PUT /repos/owner/control/contents/${path}`).length, 1);
  assert.deepEqual(allowed.states.map(state => state.locks), [
    { desired: [path], acquired: [] }, { desired: [path], acquired: [path] }, { desired: [path], acquired: [path] },
  ]);
  const state = allowed.states.at(-1)!;
  assert.deepEqual(allowed.states[1]!.build, { requestedBy: 'maintainer', grants: [] });
  assert.deepEqual(state.build, { requestedBy: 'maintainer', grants: [], failure: 'spec_baseline_defect' });
  assert.deepEqual(state.target, { id: 42, repository: 'octo/app' });
  assert.equal(state.controlSha, controlSha);
  assert.equal(state.phase, 'blocked');
  assert.equal(state.branch, 'agentic/build-7-v1');
  assert.match(allowed.comments[0]!, /spec_baseline_defect: missing-constitution/);
});

test('a target whose identity drifted or whose content would widen its audience is never read', async () => {
  for (const [options, reason] of [
    [{ controlVisibility: 'public' }, /public control repository cannot process a private target/],
    [{ targetIdentity: { 42: { id: 99 } } }, /identity changed/],
    [{ targetIdentity: { 42: { full_name: 'octo/renamed' } } }, /identity changed/],
  ] as const) {
    const context = fixture({ targetActive: { 42: [5] }, ...options });
    assert.equal(await context.run({ target: '42' }), false);
    assert.equal(context.errors.length, 1);
    assert.match(context.errors[0]!, reason);
    assert.deepEqual(context.logs, []);
    // Neither receipts nor issue bodies are read, so nothing from the target reaches control-plane state.
    assert.equal(context.requests.some(request => /actions\/workflows|\/issues\/5$|contents\/targets\/42\/issues/.test(request)), false);
  }
});
