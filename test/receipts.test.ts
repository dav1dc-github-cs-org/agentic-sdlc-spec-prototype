import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Octokit } from '@octokit/rest';
import { strToU8, zipSync } from 'fflate';
import { parse } from 'yaml';
import { policySchema, type BuildCommentIntake, type Intake, type Policy } from '../src/contracts.ts';
import { GitHub } from '../src/github.ts';
import {
  decodeReceiptArchive, maxInspectedRuns, pollReceipts, receiptArtifact, receiptSchema, renderIntakeWorkflow,
} from '../src/receipts.ts';
import { intakeTemplate, intakeWorkflow, receiptWorkflow, type Target } from '../src/targets.ts';

const policy = policySchema.parse(JSON.parse(readFileSync('.github/sdlc/policy.json', 'utf8')));
const receiptRef = 'd'.repeat(40);
const controlSha = 'c'.repeat(40);
const callerSha = 'e'.repeat(40);
const forgedSha = 'f'.repeat(40);
const now = new Date('2026-09-10T12:00:00Z');
const template = readFileSync(intakeTemplate, 'utf8');
const rendered = renderIntakeWorkflow(template, 'owner/control', receiptRef, policy.label);
const commentCaller = renderIntakeWorkflow(template, 'owner/control', receiptRef, policy.label, undefined, true);
const specPolicy = policySchema.parse({ ...policy, spec: {} });
const commentAt = '2026-09-10T11:29:00Z';
const issueUrl = 'https://api.github.com/repos/octo/app/issues/7';
const liveComment = { id: 17, node_id: 'node17', issue_url: issueUrl, user: { login: 'maintainer', type: 'User' },
  created_at: commentAt, updated_at: commentAt, body: '/sdlc build Live-1' };
const bodyHash = createHash('sha256').update(liveComment.body).digest('hex');

function commentReceipt(overrides: Record<string, unknown> = {}) {
  const { label: _label, ...base } = receipt();
  return { ...base, schemaVersion: 2, kind: 'comment', action: 'created',
    comment: { id: 17, author: 'maintainer', createdAt: commentAt, bodyHash, body: '/sdlc build Forged-1' }, ...overrides };
}

type Handler = (method: string, path: string, body: Record<string, unknown>, query: URLSearchParams) => unknown;

function api(handler: Handler) {
  return new Octokit({ log: { debug() {}, info() {}, warn() {}, error() {} }, request: { fetch: async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const result = handler(init?.method ?? 'GET', decodeURIComponent(url.pathname),
      init?.body ? JSON.parse(String(init.body)) : {}, url.searchParams);
    const response = result instanceof Response ? result :
      new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } });
    Object.defineProperty(response, 'url', { value: url.href });
    return response;
  } } });
}

const notFound = () => new Response('{"message":"Not Found"}', { status: 404 });
const zip = (bytes: Uint8Array) => new Response(Buffer.from(bytes), { status: 200, headers: { 'content-type': 'application/zip' } });

function target(overrides: Partial<Target> = {}): Target {
  return { id: 42, repository: 'octo/app', enabled: true, activatedAt: '2026-09-01T00:00:00Z',
    intake: { workflow: intakeWorkflow, receiptRef }, ...overrides };
}

function run(id: number, overrides: Record<string, unknown> = {}) {
  return { id, event: 'issues', path: intakeWorkflow, status: 'completed', conclusion: 'success', run_attempt: 1,
    created_at: '2026-09-10T11:30:00Z', updated_at: '2026-09-10T11:31:00Z', head_sha: callerSha,
    repository: { id: 42 }, actor: { login: 'maintainer' }, triggering_actor: { login: 'maintainer' },
    referenced_workflows: [{ path: `owner/control/${receiptWorkflow}@${receiptRef}`, sha: receiptRef, ref: receiptRef }],
    ...overrides };
}

function receipt(overrides: Record<string, unknown> = {}) {
  return { schemaVersion: 1, action: 'labeled', label: policy.label, repository: { id: 42, fullName: 'octo/app' },
    issue: { number: 7, title: 'Feature', body: 'Requested behavior', author: 'requester' },
    sender: { login: 'maintainer', type: 'User' }, ...overrides };
}

const archive = (content: unknown) => zipSync({ 'receipt.json': strToU8(JSON.stringify(content)) });
const artifact = (id: number, overrides: Record<string, unknown> = {}) =>
  ({ id, name: receiptArtifact, expired: false, size_in_bytes: 500, ...overrides });

interface Fixture {
  runs: ReturnType<typeof run>[];
  caller?: string;
  artifacts?: Record<number, ReturnType<typeof artifact>[]>;
  archives?: Record<number, Uint8Array>;
  cursor?: unknown;
  compare?: string | 404;
  boundTo?: number;
  policy?: Policy;
  comment?: Record<string, unknown> | 404;
  permission?: string;
  editedAt?: string;
  failArtifacts?: number[];
  failSave?: boolean;
}

function fixture(options: Fixture) {
  const requests: string[] = [];
  const saved: { content: Record<string, unknown>; sha?: string }[] = [];
  let cursor = options.cursor === undefined ? undefined : { content: options.cursor, sha: 'v1' };
  const control = api((method, path, body, query) => {
    requests.push(`control ${method} ${path}`);
    if (method === 'GET' && path === '/repos/owner/control') return { id: 1, full_name: 'owner/control', default_branch: 'main' };
    if (method === 'GET' && path === '/repos/owner/control/git/ref/heads/main') return { object: { sha: controlSha } };
    if (method === 'GET' && path === `/repos/owner/control/git/ref/heads/${policy.stateBranch}`) return { object: { sha: 'state' } };
    if (method === 'GET' && path === `/repos/owner/control/compare/${receiptRef}...${controlSha}`) {
      return options.compare === 404 ? notFound() : { status: options.compare ?? 'ahead' };
    }
    if (path === '/repos/owner/control/contents/targets/42/intake.json') {
      if (method === 'GET') {
        assert.equal(query.get('ref'), policy.stateBranch);
        if (!cursor) return notFound();
        const content = Buffer.from(JSON.stringify(cursor.content)).toString('base64');
        return { type: 'file', sha: cursor.sha, size: content.length, content };
      }
      if (method === 'PUT') {
        if (options.failSave) throw new Error('cursor conflict');
        const content = JSON.parse(Buffer.from(String(body.content), 'base64').toString('utf8'));
        saved.push({ content, ...(body.sha ? { sha: String(body.sha) } : {}) });
        cursor = { content, sha: `v${saved.length + 1}` };
        return { content: { sha: cursor.sha } };
      }
    }
    throw new Error(`Unexpected control request: ${method} ${path}`);
  });
  const targetApi = api((method, path, body, query) => {
    requests.push(`target ${method} ${path}`);
    if (method === 'GET' && path === '/repos/octo/app/actions/workflows/sdlc-intake.yml/runs') {
      const runs = options.runs.filter(run => (run.event === 'issue_comment') === (query.get('event') === 'issue_comment'));
      requests.push(`created ${query.get('created')}`);
      return { total_count: runs.length, workflow_runs: runs };
    }
    if (method === 'GET' && path === '/repos/octo/app/issues/7') return {
      url: issueUrl, number: 7, state: 'open', title: 'Live title', body: 'Live issue body', user: { login: 'requester' },
    };
    if (method === 'GET' && /^\/repos\/octo\/app\/issues\/comments\/(?!17$)\d+$/.test(path)) return notFound();
    if (method === 'GET' && path === '/repos/octo/app/issues/comments/17') return options.comment === 404 ? notFound() : options.comment ?? liveComment;
    if (method === 'POST' && path === '/graphql') {
      assert.deepEqual(body.variables, { id: liveComment.node_id });
      return { data: { node: { id: liveComment.node_id, lastEditedAt: options.editedAt ?? null } } };
    }
    if (method === 'GET' && path === '/repos/octo/app/collaborators/maintainer/permission') return { permission: options.permission ?? 'write' };
    if (method === 'GET' && path === `/repos/octo/app/contents/${intakeWorkflow}`) {
      const content = query.get('ref') === forgedSha ? rendered.replace('permissions: {}', 'permissions: write-all') : options.caller ?? rendered;
      return { type: 'file', sha: 'blob', size: content.length, content: Buffer.from(content).toString('base64') };
    }
    const listing = /^\/repos\/octo\/app\/actions\/runs\/(\d+)\/artifacts$/.exec(path);
    if (method === 'GET' && listing) {
      const id = Number(listing[1]);
      if (options.failArtifacts?.includes(id)) throw new Error('transient artifact listing failure');
      const artifacts = options.artifacts?.[id] ?? [artifact(id)];
      return { total_count: artifacts.length, artifacts };
    }
    const download = /^\/repos\/octo\/app\/actions\/artifacts\/(\d+)\/zip$/.exec(path);
    if (method === 'GET' && download) return zip(options.archives?.[Number(download[1])] ?? archive(receipt()));
    throw new Error(`Unexpected target request: ${method} ${path}`);
  });
  const github = new GitHub('owner/control', options.policy ?? policy, 'sdlc[bot]', control, 'auto',
    { id: options.boundTo ?? 42, repository: 'octo/app', api: targetApi });
  const ticks: { number: number; intake?: Intake; comment?: BuildCommentIntake }[] = [];
  const failing = new Set<number>();
  const controller = { tick: async (number: number, intake?: Intake, comment?: BuildCommentIntake) => {
    ticks.push({ number, ...(intake ? { intake } : {}), ...(comment ? { comment } : {}) });
    if (failing.has(number)) throw new Error('transient platform failure');
  } };
  return { github, controller, requests, saved, ticks, failing };
}

test('the intake template renders a pinned, label-filtered, secret-free caller', () => {
  const workflow = parse(rendered);
  assert.deepEqual(workflow.on, { issues: { types: ['labeled'] } });
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(Object.keys(workflow.jobs), ['receipt']);
  assert.deepEqual(workflow.jobs.receipt, {
    if: `github.event.label.name == '${policy.label}' || github.event.label.name == 'agentic-SDLC-build'`,
    uses: `owner/control/${receiptWorkflow}@${receiptRef}`,
  });
  assert.equal(rendered.includes('__'), false);
  assert.equal(/secrets|inherit|concurrency/.test(rendered), false);
  const commentWorkflow = parse(commentCaller);
  assert.deepEqual(commentWorkflow.on.issue_comment, { types: ['created'] });
  assert.match(commentWorkflow.jobs.receipt.if, /!github\.event\.issue\.pull_request.*startsWith.*\/sdlc build.*OWNER.*MEMBER.*COLLABORATOR/);
  for (const label of ["x' || true || '", 'line\nbreak', '', ' padded', 'a'.repeat(51), 'dollar${{']) {
    assert.throws(() => renderIntakeWorkflow(template, 'owner/control', receiptRef, label), /rendered safely/);
    assert.throws(() => renderIntakeWorkflow(template, 'owner/control', receiptRef, policy.label, label), /rendered safely/);
  }
  assert.throws(() => renderIntakeWorkflow(template, 'owner/control', 'main', policy.label));
  assert.throws(() => renderIntakeWorkflow(template, 'owner', receiptRef, policy.label));
  assert.throws(() => renderIntakeWorkflow('name: x', 'owner/control', receiptRef, policy.label), /placeholder/);
});

test('the unmodified single-label caller authenticates only the original label', async () => {
  const caller = rendered.replace(" || github.event.label.name == 'agentic-SDLC-build'", '');
  const context = fixture({ caller, policy: policySchema.parse({ ...policy, spec: {} }), runs: [run(101), run(102)], archives: {
    102: archive(receipt({ label: 'agentic-SDLC-build' })),
  } });
  const outcomes = await pollReceipts(context.github, context.controller, target({ spec: true }), template, now);
  assert.deepEqual(outcomes.map(item => item.outcome), ['accepted', 'rejected']);
  assert.match(outcomes[1]!.reason, /legacy caller/);
  assert.equal(context.ticks.length, 1);
  const edited = fixture({ caller: `${caller}# edit\n`, runs: [run(101)] });
  assert.equal((await pollReceipts(edited.github, edited.controller, target(), template, now))[0]!.outcome, 'rejected');
});

test('the receipt callee holds no credentials and snapshots only allowlisted event fields', { skip: spawnSync('jq', ['--version']).status !== 0 }, () => {
  const source = readFileSync(`${receiptWorkflow}`, 'utf8');
  const workflow = parse(source);
  assert.deepEqual(workflow.on, { workflow_call: {} });
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(workflow.jobs.receipt.permissions, {});
  assert.equal(/\$\{\{\s*secrets|github\.token|GITHUB_TOKEN|actions\/checkout/.test(source), false);
  const steps = workflow.jobs.receipt.steps as { run?: string; uses?: string; with?: Record<string, unknown> }[];
  assert.match(steps[1]!.uses!, /^actions\/upload-artifact@[a-f0-9]{40}$/);
  assert.equal(steps[1]!.with!.name, receiptArtifact);
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-receipt-'));
  try {
    const event = join(directory, 'event.json');
    writeFileSync(event, JSON.stringify({
      action: 'labeled', label: { name: policy.label, color: 'fff' },
      repository: { id: 42, full_name: 'octo/app', private: true },
      issue: { number: 7, title: 'Feature', body: null, user: { login: 'requester', site_admin: false }, labels: [{ name: 'x' }] },
      sender: { login: 'maintainer', type: 'User', site_admin: true }, installation: { id: 9 },
    }));
    const result = spawnSync('bash', ['-euo', 'pipefail', '-c', steps[0]!.run!], {
      encoding: 'utf8', env: { PATH: process.env.PATH, RUNNER_TEMP: directory, GITHUB_EVENT_PATH: event, EVENT_NAME: 'issues' },
    });
    assert.equal(result.status, 0, result.stderr);
    const snapshot = JSON.parse(readFileSync(join(directory, 'sdlc-intake/receipt.json'), 'utf8'));
    assert.deepEqual(receiptSchema.parse(snapshot), receipt({ issue: { number: 7, title: 'Feature', body: '', author: 'requester' } }));
    writeFileSync(event, JSON.stringify({
      action: 'created', repository: { id: 42, full_name: 'octo/app' },
      issue: { number: 7, title: 'Feature', body: 'Requested behavior', user: { login: 'requester' } },
      sender: { login: 'maintainer', type: 'User' }, comment: liveComment,
    }));
    const commentResult = spawnSync('bash', ['-euo', 'pipefail', '-c', steps[0]!.run!], {
      encoding: 'utf8', env: { PATH: process.env.PATH, RUNNER_TEMP: directory, GITHUB_EVENT_PATH: event, EVENT_NAME: 'issue_comment' },
    });
    assert.equal(commentResult.status, 0, commentResult.stderr);
    const commentSnapshot = JSON.parse(readFileSync(join(directory, 'sdlc-intake/receipt.json'), 'utf8'));
    assert.deepEqual(receiptSchema.parse(commentSnapshot), commentReceipt({ comment: { id: 17, author: 'maintainer', createdAt: commentAt, bodyHash } }));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('receipt archives are bounded and schema-checked', () => {
  assert.deepEqual(decodeReceiptArchive(archive(receipt())), receipt());
  assert.throws(() => decodeReceiptArchive(zipSync({ 'other.json': strToU8('{}') })), /Missing/);
  assert.throws(() => decodeReceiptArchive(archive({ ...receipt(), extra: true })));
  assert.throws(() => decodeReceiptArchive(new Uint8Array(1_000_001)), /size limit/);
  assert.deepEqual(decodeReceiptArchive(archive(receipt({ schemaVersion: 2, kind: 'label' }))), receipt({ schemaVersion: 2, kind: 'label' }));
  assert.throws(() => decodeReceiptArchive(archive(commentReceipt({ comment: { id: 17, author: 'maintainer', createdAt: commentAt, bodyHash, body: 'x'.repeat(65537) } }))));
});

test('comment receipts read the live command and deduplicate across runs and cursor reloads', async () => {
  const selected = target({ spec: true });
  const runs = [run(601, { event: 'issue_comment' }), run(602, { event: 'issue_comment' })];
  const options = { runs, caller: commentCaller, policy: specPolicy,
    archives: { 601: archive(commentReceipt()), 602: archive(commentReceipt()), 603: archive(commentReceipt()) } };
  const first = fixture(options);
  assert.deepEqual((await pollReceipts(first.github, first.controller, selected, template, now)).map(item => item.outcome), ['accepted', 'ignored']);
  assert.deepEqual(first.ticks.map(item => [item.comment?.title, item.comment?.command]), [['Live title', { kind: 'build', name: 'Live-1' }]]);
  const replay = fixture({ ...options, runs: [...runs, run(603, { event: 'issue_comment' })], cursor: first.saved[0]!.content });
  assert.deepEqual((await pollReceipts(replay.github, replay.controller, selected, template, now)).map(item => item.outcome), ['ignored']);
  assert.deepEqual(replay.ticks, []);
});

test('a comment receipt cannot start a build for a mismatched live comment or caller', async () => {
  const selected = target({ spec: true });
  const options = { runs: [run(601, { event: 'issue_comment' })], caller: commentCaller, policy: specPolicy,
    archives: { 601: archive(commentReceipt()) } };
  for (const change of [
    { comment: 404 as const }, { comment: { ...liveComment, id: 18 } },
    { comment: { ...liveComment, user: { login: 'someone-else', type: 'User' } } },
    { comment: { ...liveComment, updated_at: now.toISOString() } }, { comment: { ...liveComment, issue_url: `${issueUrl}1` } },
    { comment: { ...liveComment, body: '/sdlc build Other-1' } }, { editedAt: commentAt },
    { permission: 'read' }, { caller: rendered },
    { runs: [run(601, { event: 'issue_comment', referenced_workflows: [] })] },
    { archives: { 601: archive(receipt()) } },
  ]) {
    const context = fixture({ ...options, ...change });
    assert.equal((await pollReceipts(context.github, context.controller, selected, template, now))[0]?.outcome, 'rejected');
    assert.deepEqual(context.ticks, []);
  }
});

test('comment decisions have their own cursor capacity and budget, so they never hold back label intake', async () => {
  const selected = target({ spec: true });
  const filler = Array.from({ length: 1000 }, (_, index) => ({ id: index + 1000, commentId: index + 100, createdAt: commentAt }));
  const cursor = { schemaVersion: 1, targetId: 42, since: '2026-09-10T11:00:00Z', processed: [], commentRuns: filler };
  const label = fixture({ runs: [run(800, { event: 'issue_comment' }), run(801)], caller: commentCaller, policy: specPolicy,
    archives: { 800: archive(commentReceipt()) }, permission: 'read', cursor });
  const outcomes = await pollReceipts(label.github, label.controller, selected, template, now);
  assert.deepEqual(outcomes.map(item => [item.runId, item.outcome]), [[800, 'deferred'], [801, 'accepted']]);
  assert.match(outcomes[0]!.reason, /cursor is full/);
  assert.equal(label.ticks.length, 1);
  assert.equal((label.saved[0]!.content.commentRuns as unknown[]).length, 1000);
  const flood = Array.from({ length: maxInspectedRuns + 1 }, (_, index) => run(900 + index, { event: 'issue_comment' }));
  const busy = fixture({ runs: [...flood, run(1000)], caller: commentCaller, policy: specPolicy });
  const results = await pollReceipts(busy.github, busy.controller, selected, template, now);
  assert.equal(results.find(item => item.runId === 1000)?.outcome, 'accepted');
  assert.match(results.find(item => item.runId === 900 + maxInspectedRuns)!.reason, /budget/);
});

test('a refused comment stays refused after a permission change, with one cursor entry per author', async () => {
  const selected = target({ spec: true });
  const options = { runs: [run(601, { event: 'issue_comment' }), run(602, { event: 'issue_comment' })], caller: commentCaller,
    policy: specPolicy, archives: { 601: archive(commentReceipt()), 602: archive(commentReceipt()) } };
  const rejected = fixture({ ...options, permission: 'read' });
  assert.deepEqual((await pollReceipts(rejected.github, rejected.controller, selected, template, now)).map(item => item.outcome),
    ['rejected', 'ignored']);
  assert.deepEqual(rejected.saved[0]!.content.refused, [{ author: 'maintainer', before: commentAt }]);
  // The run records leave the cursor with the scan window; only the per-author watermark remains.
  const later = new Date('2026-09-10T13:00:00Z');
  const moved = fixture({ ...options, runs: [], cursor: rejected.saved[0]!.content });
  await pollReceipts(moved.github, moved.controller, selected, template, later);
  assert.equal(moved.saved[0]!.content.commentRuns, undefined);
  assert.deepEqual(moved.saved[0]!.content.refused, [{ author: 'maintainer', before: commentAt }]);
  const granted = fixture({ ...options, runs: [run(603, { event: 'issue_comment', created_at: '2026-09-10T12:30:00Z' })],
    archives: { 603: archive(commentReceipt()) }, cursor: { ...moved.saved[0]!.content, since: '2026-09-10T12:00:00Z' } });
  const outcome = await pollReceipts(granted.github, granted.controller, selected, template, later);
  assert.deepEqual(outcome.map(item => [item.outcome, item.reason]), [['rejected', 'a command from this author at or after this comment was refused']]);
  assert.deepEqual(granted.ticks, []);
  assert.equal(granted.requests.some(request => request.includes('/permission')), false);
});

test('a failed pass saves its refusals, so a later permission grant cannot revive them', async () => {
  const selected = target({ spec: true });
  const runs = [run(601, { event: 'issue_comment' }), run(602)];
  const failed = fixture({ runs, caller: commentCaller, policy: specPolicy, archives: { 601: archive(commentReceipt()) },
    permission: 'read', failArtifacts: [602] });
  await assert.rejects(pollReceipts(failed.github, failed.controller, selected, template, now), /transient artifact listing failure/);
  assert.equal(failed.saved.length, 1);
  assert.deepEqual(failed.saved[0]!.content.refused, [{ author: 'maintainer', before: commentAt }]);
  assert.equal(failed.saved[0]!.content.since, '2026-09-09T12:00:00.000Z');
  // The refused run record can expire with the window; the author watermark must still refuse the command.
  const { commentRuns: _, ...watermark } = failed.saved[0]!.content;
  const granted = fixture({ runs, caller: commentCaller, policy: specPolicy, archives: { 601: archive(commentReceipt()) },
    permission: 'write', cursor: watermark });
  const outcomes = await pollReceipts(granted.github, granted.controller, selected, template, now);
  assert.deepEqual(outcomes.map(item => [item.runId, item.outcome]), [[601, 'rejected'], [602, 'accepted']]);
  assert.deepEqual(granted.ticks.map(tick => tick.comment === undefined), [true]);
  assert.equal(granted.saved.at(-1)!.sha, 'v1');
  const lost = fixture({ runs, caller: commentCaller, policy: specPolicy, archives: { 601: archive(commentReceipt()) },
    permission: 'read', failArtifacts: [602], failSave: true });
  await assert.rejects(pollReceipts(lost.github, lost.controller, selected, template, now),
    (error: unknown) => error instanceof AggregateError && /refusals were not saved/.test(error.message));
});

test('a pass of refused comments makes one cursor write, on success or failure', async () => {
  const selected = target({ spec: true });
  const runs = Array.from({ length: maxInspectedRuns }, (_, index) => run(900 + index, { event: 'issue_comment',
    created_at: new Date(Date.parse('2026-09-10T11:30:00Z') + index * 1000).toISOString() }));
  const archives = Object.fromEntries(runs.map((entry, index) => [entry.id, archive(commentReceipt({ comment: { id: 2000 + index,
    author: 'maintainer', createdAt: new Date(Date.parse(commentAt) + index * 1000).toISOString(), bodyHash } }))]));
  const passed = fixture({ runs, caller: commentCaller, policy: specPolicy, archives });
  const outcomes = await pollReceipts(passed.github, passed.controller, selected, template, now);
  assert.equal(outcomes.filter(item => item.outcome === 'rejected').length, maxInspectedRuns);
  assert.equal(passed.saved.length, 1);
  const failed = fixture({ runs: [...runs, run(1000)], caller: commentCaller, policy: specPolicy, archives, failArtifacts: [1000] });
  await assert.rejects(pollReceipts(failed.github, failed.controller, selected, template, now), /transient artifact listing failure/);
  assert.equal(failed.saved.length, 1);
  assert.equal((failed.saved[0]!.content.commentRuns as unknown[]).length, maxInspectedRuns);
});

test('comment receipts from one author are decided in order and the refused-author record fails closed', async () => {
  const selected = target({ spec: true });
  const pending = fixture({ runs: [run(601, { event: 'issue_comment', status: 'in_progress' }), run(602, { event: 'issue_comment' }), run(603)],
    caller: commentCaller, policy: specPolicy, archives: { 602: archive(commentReceipt()) }, permission: 'read' });
  const order = await pollReceipts(pending.github, pending.controller, selected, template, now);
  assert.deepEqual(order.map(item => [item.runId, item.outcome]), [[601, 'deferred'], [602, 'deferred'], [603, 'accepted']]);
  assert.match(order[1]!.reason, /earlier comment receipt from this author/);
  const refused = Array.from({ length: 1000 }, (_, index) => ({ author: `user${index}`, before: commentAt }));
  const full = fixture({ runs: [run(601, { event: 'issue_comment' }), run(602)], caller: commentCaller, policy: specPolicy,
    archives: { 601: archive(commentReceipt()) },
    cursor: { schemaVersion: 1, targetId: 42, since: '2026-09-10T11:00:00Z', processed: [], refused } });
  const outcomes = await pollReceipts(full.github, full.controller, selected, template, now);
  assert.deepEqual(outcomes.map(item => [item.runId, item.outcome]), [[601, 'deferred'], [602, 'accepted']]);
  assert.match(outcomes[0]!.reason, /refused-author record is full/);
  assert.equal(full.ticks.length, 1);
});

test('a writer\'s invalid build command reaches the controller for a reply and is not a refusal watermark', async () => {
  const selected = target({ spec: true });
  const body = '/sdlc build bad name';
  const hash = createHash('sha256').update(body).digest('hex');
  const context = fixture({ runs: [run(601, { event: 'issue_comment' })], caller: commentCaller, policy: specPolicy,
    archives: { 601: archive(commentReceipt({ comment: { id: 17, author: 'maintainer', createdAt: commentAt, bodyHash: hash } })) },
    comment: { ...liveComment, body } });
  const outcomes = await pollReceipts(context.github, context.controller, selected, template, now);
  assert.deepEqual(outcomes.map(item => [item.outcome, item.reason]), [['rejected', 'the build command is invalid']]);
  assert.equal(context.ticks[0]?.comment?.command.kind, 'invalid');
  assert.equal(context.saved[0]!.content.refused, undefined);
});

test('an authenticated receipt starts intake once and its replay is skipped', async () => {
  const first = fixture({ runs: [run(101)] });
  const outcomes = await pollReceipts(first.github, first.controller, target(), template, now);
  assert.deepEqual(outcomes, [{ runId: 101, issue: 7, outcome: 'accepted', reason: 'authenticated intake receipt' }]);
  assert.deepEqual(first.ticks, [{ number: 7, intake: { issueNumber: 7, actor: 'maintainer', requester: 'requester',
    title: 'Feature', body: 'Requested behavior' } }]);
  // The lookback bounds the scan even though the target was activated days earlier.
  assert.ok(first.requests.includes('created >=2026-09-09T12:00:00.000Z'));
  assert.deepEqual(first.saved, [{ content: { schemaVersion: 1, targetId: 42, since: '2026-09-10T11:00:00.000Z', processed: [101] } }]);

  const replay = fixture({ runs: [run(101)], cursor: first.saved[0]!.content });
  assert.deepEqual(await pollReceipts(replay.github, replay.controller, target(), template, now), []);
  assert.deepEqual(replay.ticks, []);
  assert.equal(replay.requests.some(request => /artifacts|contents\/\.github|compare/.test(request)), false);
  assert.deepEqual(replay.saved, []);
});

test('forged, re-run, misattributed, or malformed receipts never start work', async () => {
  const otherCallee = [{ path: `owner/control/${receiptWorkflow}@${'9'.repeat(40)}`, sha: '9'.repeat(40) }];
  const runs = [
    run(201, { event: 'workflow_dispatch' }),
    run(202, { path: '.github/workflows/other.yml' }),
    run(203, { repository: { id: 43 } }),
    run(204, { run_attempt: 2 }),
    run(205, { created_at: '2026-09-10T10:00:00Z' }),
    run(206, { conclusion: 'failure' }),
    run(207, { triggering_actor: { login: 'someone-else' } }),
    run(208, { actor: null }),
    run(209, { referenced_workflows: otherCallee }),
    run(210, { referenced_workflows: [...run(0).referenced_workflows, ...otherCallee] }),
    run(211, { referenced_workflows: [{ path: `evil/control/${receiptWorkflow}@${receiptRef}`, sha: receiptRef }] }),
    run(212, { head_sha: forgedSha }),
    run(213), run(214), run(215), run(216), run(217), run(218), run(219), run(220),
    run(221, { updated_at: '2026-09-10T11:00:00Z' }),
    run(222, { conclusion: 'skipped' }),
  ];
  const context = fixture({ runs, artifacts: {
    213: [artifact(213), artifact(1213)],
    214: [artifact(214, { size_in_bytes: 1_000_001 })],
    215: [artifact(215, { expired: true })],
    221: [],
  }, archives: {
    216: archive(receipt({ repository: { id: 43, fullName: 'octo/web' } })),
    217: archive(receipt({ label: 'other' })),
    218: archive(receipt({ sender: { login: 'maintainer', type: 'Bot' } })),
    219: archive(receipt({ sender: { login: 'someone-else', type: 'User' } })),
    220: zipSync({ 'receipt.json': strToU8('not json') }),
  } });
  const outcomes = await pollReceipts(context.github, context.controller, target({ activatedAt: '2026-09-10T10:30:00Z' }), template, now);
  assert.deepEqual(context.ticks, []);
  assert.deepEqual(outcomes.map(outcome => outcome.outcome), [...Array(runs.length - 2).fill('rejected'), 'ignored']);
  assert.deepEqual(outcomes.map(outcome => outcome.reason), [
    'not an intake run of this target',
    'not an intake run of this target',
    'not an intake run of this target',
    're-run attempts are not receipts',
    'the run concluded failure',
    'the triggering actor differs from the event actor',
    'the triggering actor differs from the event actor',
    'the run did not call the pinned receipt workflow',
    'the run did not call the pinned receipt workflow',
    'the run did not call the pinned receipt workflow',
    'the caller workflow differs from the rendered template',
    'duplicate, expired, or oversized receipt artifact',
    'duplicate, expired, or oversized receipt artifact',
    'duplicate, expired, or oversized receipt artifact',
    'the receipt is not for this target',
    'the receipt is not an intake-label event for this target',
    'the receipt sender is not the human who triggered the run',
    'the receipt sender is not the human who triggered the run',
    'the receipt artifact is malformed',
    'the run produced no receipt artifact',
    'the event did not pass the caller filter',
  ]);
  // Rejections are final, so a later permission grant cannot revive a receipt that was refused.
  assert.deepEqual(context.saved[0]!.content.processed, runs.filter(item => item.id !== 205).map(item => item.id));
  // The caller template is fetched once per commit rather than once per receipt.
  assert.equal(context.requests.filter(request => request.includes(`contents/${intakeWorkflow}`)).length, 2);
});

test('a receipt follows the label mapping: the build label needs spec mode in the policy and in the target entry', async () => {
  const specPolicy = policySchema.parse({ ...policy, spec: {} });
  const buildLabel = specPolicy.spec!.build.label;
  const accepted = 'authenticated intake receipt';
  const ignored = 'the build label needs spec mode, which this target has not enabled';
  const rejected = 'the receipt is not an intake-label event for this target';
  const rows: [string, Policy, Partial<Target>, string, string][] = [
    [policy.label, policy, {}, 'accepted', accepted],
    [policy.label, specPolicy, {}, 'accepted', accepted],
    [policy.label, specPolicy, { spec: true }, 'accepted', accepted],
    [buildLabel, specPolicy, { spec: true }, 'accepted', accepted],
    [buildLabel, specPolicy, {}, 'ignored', ignored],
    [buildLabel, specPolicy, { spec: false }, 'ignored', ignored],
    [buildLabel, policy, { spec: true }, 'rejected', rejected],
  ];
  for (const [label, configured, entry, outcome, reason] of rows) {
    const context = fixture({ runs: [run(401)], archives: { 401: archive(receipt({ label })) }, policy: configured });
    const outcomes = await pollReceipts(context.github, context.controller, target(entry), template, now);
    const name = `${label} with ${configured.spec ? 'spec policy' : 'no spec policy'} and ${JSON.stringify(entry)}`;
    assert.deepEqual(outcomes.map(item => [item.outcome, item.reason]), [[outcome, reason]], name);
    assert.equal(context.ticks.length, outcome === 'accepted' ? 1 : 0, name);
    if (outcome === 'accepted' && label === buildLabel) assert.equal(context.ticks[0]?.intake?.label, label);
  }
});

test('incomplete receipts and failed ticks hold the scan window for a retry', async () => {
  const context = fixture({ runs: [
    run(301, { status: 'in_progress', conclusion: null, created_at: '2026-09-10T11:40:00Z' }),
    run(302, { created_at: '2026-09-10T11:50:00Z', updated_at: '2026-09-10T11:55:00Z' }),
    run(303, { created_at: '2026-09-10T10:20:00Z' }),
    run(304, { created_at: '2026-09-10T11:45:00Z' }),
  ], artifacts: { 302: [] }, archives: { 303: archive(receipt({ issue: { number: 9, title: 'Feature', body: '', author: 'requester' } })) } });
  context.failing.add(9);
  const outcomes = await pollReceipts(context.github, context.controller, target(), template, now);
  assert.deepEqual(outcomes, [
    { runId: 301, outcome: 'deferred', reason: 'the receipt run has not completed' },
    { runId: 302, outcome: 'deferred', reason: 'the receipt artifact is not available yet' },
    { runId: 303, issue: 9, outcome: 'failed', reason: 'transient platform failure' },
    { runId: 304, issue: 7, outcome: 'accepted', reason: 'authenticated intake receipt' },
  ]);
  assert.deepEqual(context.saved, [{ content: { schemaVersion: 1, targetId: 42, since: '2026-09-10T10:20:00.000Z', processed: [304] } }]);

  const retry = fixture({ runs: [run(303, { created_at: '2026-09-10T10:20:00Z' }), run(304, { created_at: '2026-09-10T11:45:00Z' })],
    cursor: context.saved[0]!.content });
  await pollReceipts(retry.github, retry.controller, target(), template, now);
  assert.deepEqual(retry.ticks.map(item => item.number), [7]);
  assert.ok(retry.requests.includes('created >=2026-09-10T10:20:00.000Z'));
  // Run 303 now precedes the window start, so it is never listed again and need not be remembered.
  assert.deepEqual(retry.saved, [{ content: { schemaVersion: 1, targetId: 42, since: '2026-09-10T11:00:00.000Z',
    processed: [304] }, sha: 'v1' }]);
});

test('each reconciliation inspects a bounded number of receipts', async () => {
  const runs = Array.from({ length: maxInspectedRuns + 2 }, (_, index) => run(400 + index, { head_sha: forgedSha }));
  const context = fixture({ runs });
  const outcomes = await pollReceipts(context.github, context.controller, target(), template, now);
  assert.equal(outcomes.filter(outcome => outcome.outcome === 'rejected').length, maxInspectedRuns);
  assert.deepEqual(outcomes.slice(-2).map(outcome => outcome.reason), Array(2).fill('the receipt budget for this reconciliation is spent'));
  assert.equal(context.saved[0]!.content.since, '2026-09-10T11:00:00.000Z');
  assert.equal((context.saved[0]!.content.processed as number[]).length, maxInspectedRuns);
});

test('a receipt pin outside the control default branch fails closed', async () => {
  for (const compare of ['diverged', 'behind', 404] as const) {
    const context = fixture({ runs: [run(501)], compare });
    await assert.rejects(pollReceipts(context.github, context.controller, target(), template, now), /not on the control default branch main/);
    assert.deepEqual(context.ticks, []);
    assert.deepEqual(context.saved, []);
  }
  const identical = fixture({ runs: [run(502)], compare: 'identical' });
  await pollReceipts(identical.github, identical.controller, target(), template, now);
  assert.deepEqual(identical.ticks.map(item => item.number), [7]);
});

test('the intake cursor is bound to its target, written by compare-and-swap, and quiet when idle', async () => {
  const foreign = fixture({ runs: [], cursor: { schemaVersion: 1, targetId: 43, since: '2026-09-10T11:00:00Z', processed: [] } });
  await assert.rejects(pollReceipts(foreign.github, foreign.controller, target(), template, now), /another target/);
  const mismatched = fixture({ runs: [], boundTo: 43 });
  await assert.rejects(pollReceipts(mismatched.github, mismatched.controller, target(), template, now), /bound to this target/);
  const disabled = fixture({ runs: [run(601)] });
  assert.deepEqual(await pollReceipts(disabled.github, disabled.controller, target({ enabled: false }), template, now), []);
  assert.deepEqual(disabled.requests, []);

  const idle = fixture({ runs: [], cursor: { schemaVersion: 1, targetId: 42, since: '2026-09-10T10:30:00.000Z', processed: [] } });
  await pollReceipts(idle.github, idle.controller, target(), template, now);
  assert.deepEqual(idle.saved, []);
  const stale = fixture({ runs: [], cursor: { schemaVersion: 1, targetId: 42, since: '2026-09-10T09:00:00.000Z', processed: [] } });
  await pollReceipts(stale.github, stale.controller, target(), template, now);
  assert.deepEqual(stale.saved, [{ content: { schemaVersion: 1, targetId: 42, since: '2026-09-10T11:00:00.000Z', processed: [] }, sha: 'v1' }]);
});
