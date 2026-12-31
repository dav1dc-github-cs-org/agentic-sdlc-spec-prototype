import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Octokit } from '@octokit/rest';
import { strToU8, zipSync } from 'fflate';
import { GitHub, decodeCostArchive, decodeReportArchive, neutralizeClosingKeywords } from '../src/github.ts';
import { Controller, RetryablePlatformError } from '../src/controller.ts';
import { phaseSchema, policySchema, type Policy } from '../src/contracts.ts';
import { acceptTriage, beginFeedback, collectFindings } from '../src/feedback.ts';
import { branchFor, createLifecycle, recordChange, specBinding, startJob, type Lifecycle } from '../src/lifecycle.ts';
import { buildManifestPath, deriveRequirements, parseSpec, requirementBlocks, requirementsSchema, specHash } from '../src/spec.ts';
import { changeRecord } from '../src/spec-proposal.ts';
import { approvePlan, buildHash, digest, makePlan, planHash } from '../src/domain.ts';
import { reconcileLocks, releaseLock, withFeatureLocks } from '../src/locks.ts';
import { beginAmendment, decideAmendment, routeRecovery } from '../src/recovery.ts';
import { approvedBuild, fixtureBaseline, readerRecord, registerFrozenBuild } from './fixtures/build.ts';
import { buildManifest, frozenBuild, manifestHash } from '../src/build.ts';

const policy = policySchema.parse(JSON.parse(readFileSync('.github/sdlc/policy.json', 'utf8')));
const baseSha = 'a'.repeat(40);
const newSha = 'b'.repeat(40);

function api(handler: (method: string, path: string, body: Record<string, unknown>, query: URLSearchParams) => unknown) {
  return new Octokit({ request: { fetch: async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const result = handler(init?.method ?? 'GET', decodeURIComponent(url.pathname), init?.body ? JSON.parse(String(init.body)) : {}, url.searchParams);
    const response = result instanceof Response ? result :
      new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } });
    Object.defineProperty(response, 'url', { value: url.href });
    return response;
  } } });
}

function active() {
  const state = createLifecycle(123, 'requester', 'Feature', baseSha);
  state.plan = makePlan('Approved plan', 0);
  state.approval = approvePlan({ phase: 'awaiting_approval', plan: state.plan, version: 1,
    authorized: true, actor: 'requester', commentId: 1, at: '2026-09-08T12:00:00Z' });
  state.phase = 'coding';
  state.feedback = 'Implement the accepted repair';
  const job = startJob(state, 'code', '2026-09-08T12:00:00Z');
  return { state, job };
}

function publishable() {
  const { state } = active();
  state.phase = 'publishing';
  state.job = undefined;
  state.headSha = newSha;
  state.tasks = [{ id: 'feature', title: 'Feature', description: 'Feature', acceptance: ['Works'], dependsOn: [], completed: true }];
  state.evidence = ['scan', 'security', 'test', 'validate', 'document', 'review'].map(stage => ({
    stage: stage as 'scan' | 'security' | 'test' | 'validate' | 'review', sha: newSha,
    jobId: `123-${stage}`, runId: 1, summary: 'Verified',
  }));
  return state;
}

function recoveryRepository(state: Lifecycle, feature?: ReturnType<typeof featurePull>, settings = policy,
  readBlob?: (path: string) => unknown) {
  const targetSha = 'c'.repeat(40);
  const entry = (path: string, content: string) => ({ path, mode: '100644', type: 'blob',
    sha: createHash('sha1').update(`blob ${Buffer.byteLength(content)}\0${content}`).digest('hex') });
  const baselineFiles = [entry('test/existing.test.ts', 'before'), entry('src/feature.ts', 'existing')];
  const trees = new Map<string, typeof baselineFiles>();
  const commits = new Map<string, { message: string; tree: { sha: string }; parents: { sha: string }[] }>();
  for (const [sha, files] of [[baseSha, baselineFiles], [newSha, [...baselineFiles, entry('apps/new.js', 'feature')]],
    [targetSha, [entry('test/existing.test.ts', 'fixed baseline'), baselineFiles[1]!]]] as const) {
    const tree = digest(files).slice(0, 40);
    trees.set(tree, [...files]);
    commits.set(sha, { message: 'fixture', tree: { sha: tree }, parents: [{ sha: baseSha }] });
  }
  const refs = new Map([['heads/main', targetSha]]);
  const pulls: { number: number; user: { login: string }; head: { sha: string }; draft: boolean; body: string }[] = [];
  let commitWrites = 0;
  let loseReferenceAcknowledgement = false;
  let losePullAcknowledgement = false;
  let moveBeforePublication = false;
  const github = new GitHub('owner/repo', settings, 'sdlc[bot]', api((method, path, body) => {
    if (path === '/repos/owner/repo') return { default_branch: 'main' };
    if (path.includes('/git/ref/')) {
      const sha = refs.get(path.split('/git/ref/')[1]!);
      return sha ? { object: { sha } } : Response.json({ message: 'Missing ref' }, { status: 404 });
    }
    if (path.includes('/git/commits/') && method === 'GET') return commits.get(path.split('/git/commits/')[1]!)!;
    if (path.includes('/git/trees/') && method === 'GET') return { truncated: false, tree: trees.get(path.split('/git/trees/')[1]!)! };
    if (readBlob && path.includes('/git/blobs/')) return readBlob(path);
    if (path.endsWith('/git/trees') && method === 'POST') {
      const files = new Map((trees.get(String(body.base_tree)) ?? []).map(file => [file.path, file]));
      for (const file of body.tree as (typeof baselineFiles[number] & { content?: string })[]) {
        files.set(file.path, file.content === undefined ? file : entry(file.path, file.content));
      }
      const result = [...files.values()].sort((first, second) => first.path < second.path ? -1 : first.path > second.path ? 1 : 0);
      const sha = digest(result).slice(0, 40);
      trees.set(sha, result);
      return { sha };
    }
    if (path.endsWith('/git/commits') && method === 'POST') {
      commitWrites += 1;
      const sha = digest(body).slice(0, 40);
      commits.set(sha, { message: String(body.message), tree: { sha: String(body.tree) },
        parents: (body.parents as string[]).map(parent => ({ sha: parent })) });
      if (moveBeforePublication) refs.set(`heads/${state.branch}`, targetSha);
      return { sha };
    }
    if (path.endsWith('/git/refs') && method === 'POST') {
      refs.set(String(body.ref).slice('refs/'.length), String(body.sha));
      return { object: { sha: body.sha } };
    }
    if (path.includes('/git/refs/') && method === 'PATCH') {
      assert.equal(body.force, false);
      const ref = path.split('/git/refs/')[1]!;
      assert.notEqual(ref, 'heads/main');
      refs.set(ref, String(body.sha));
      if (loseReferenceAcknowledgement) {
        loseReferenceAcknowledgement = false;
        throw new Error('Lost reference acknowledgement');
      }
      return { object: { sha: body.sha } };
    }
    if (feature && path.endsWith(`/pulls/${feature.number}`)) return feature;
    if (path.endsWith('/pulls')) {
      if (method === 'GET') return pulls;
      assert.equal(body.draft, true);
      assert.equal(body.base, 'main');
      assert.notEqual(body.head, state.branch);
      const pull = { number: 456, user: { login: 'sdlc[bot]' }, head: { sha: refs.get(`heads/${body.head}`)! },
        draft: true, body: String(body.body) };
      pulls.push(pull);
      if (losePullAcknowledgement) {
        losePullAcknowledgement = false;
        throw new Error('Lost pull request acknowledgement');
      }
      return pull;
    }
    throw new Error(`Unexpected recovery request: ${method} ${path}`);
  }));
  return { github, targetSha, refs, pulls, commits, trees, commitWrites: () => commitWrites,
    loseReference: () => { loseReferenceAcknowledgement = true; }, losePull: () => { losePullAcknowledgement = true; },
    moveBranch: () => { moveBeforePublication = true; } };
}

test('integration publishing retries a lost acknowledgement without losing feature or baseline changes', async () => {
  const { state } = active();
  state.headSha = newSha;
  const fixture = recoveryRepository(state);
  beginAmendment(state, { sha: fixture.targetSha, branch: 'main' }, state.request, 'Keep feature and baseline fix', true, true);
  state.amendment!.plan = makePlan('Keep feature with baseline fix', 1);
  state.amendment!.status = 'awaiting_approval';
  state.phase = 'awaiting_amendment';
  decideAmendment(state, 2, 'maintainer', 2, '2026-09-17T12:00:00Z', true,
    { sha: fixture.targetSha, branch: 'main' }, state.request, true);
  const job = startJob(state, 'integrate', '2026-09-17T12:01:00Z');
  const hash = await fixture.github.integration(state);
  await assert.rejects(fixture.github.applyIntegration(state, job, 'f'.repeat(64)), /authority changed/);
  fixture.loseReference();
  await assert.rejects(fixture.github.applyIntegration(state, job, hash), /Lost reference/);
  assert.equal(fixture.commitWrites(), 1);
  const sha = await fixture.github.applyIntegration(state, job, hash);
  assert.equal(fixture.commitWrites(), 1);
  assert.deepEqual(fixture.commits.get(sha)!.parents.map(parent => parent.sha), [newSha, fixture.targetSha]);
  const files = fixture.trees.get(fixture.commits.get(sha)!.tree.sha)!;
  assert.ok(files.some(file => file.path === 'apps/new.js'));
  assert.equal(files.find(file => file.path === 'test/existing.test.ts')!.sha,
    fixture.trees.get(fixture.commits.get(fixture.targetSha)!.tree.sha)!.find(file => file.path === 'test/existing.test.ts')!.sha);
  assert.equal(fixture.refs.get('heads/main'), fixture.targetSha);
  fixture.refs.set('heads/main', baseSha);
  await assert.rejects(fixture.github.integration(state), /baseline moved/);
});

test('integration refuses a moved working branch instead of force-publishing over it', async () => {
  const { state } = active();
  state.headSha = newSha;
  const fixture = recoveryRepository(state);
  beginAmendment(state, { sha: fixture.targetSha, branch: 'main' }, state.request, 'Baseline repair', true, true);
  state.amendment!.plan = makePlan('Baseline repair', 1);
  state.amendment!.status = 'awaiting_approval';
  state.phase = 'awaiting_amendment';
  decideAmendment(state, 2, 'maintainer', 2, '2026-09-17T12:00:00Z', true,
    { sha: fixture.targetSha, branch: 'main' }, state.request, true);
  const job = startJob(state, 'integrate', '2026-09-17T12:01:00Z');
  const hash = await fixture.github.integration(state);
  fixture.moveBranch();
  await assert.rejects(fixture.github.applyIntegration(state, job, hash), /moved before publication/);
  assert.equal(fixture.refs.get(`heads/${state.branch}`), fixture.targetSha);
});

test('maintenance publication verifies authorization and reuses the exact draft PR after response loss', async () => {
  const { state, job } = active();
  state.headSha = newSha;
  state.controlSha = 'c'.repeat(40);
  const fixture = recoveryRepository(state);
  const recovery = routeRecovery(state, job, { jobId: job.id, inputSha: job.inputSha, outcome: 'blocked', summary: 'Baseline defect',
    changes: [], blocker: { category: 'baseline_defect', scope: 'repository', paths: ['test/existing.test.ts'],
      constraint: 'Immutable baseline', diagnostics: [], remedies: ['Propose a repair'] } }, policy, ['test/existing.test.ts'], '2026-09-17T12:00:00Z');
  const changes = [{ path: 'test/existing.test.ts', content: 'reviewed proposed repair' }];
  const hash = digest({ baseSha: recovery.maintenanceBase, recoveryId: recovery.id, changes });
  recovery.maintenance = { changes, hash, summary: 'Proposed repair; tests and scanner remain required' };
  await assert.rejects(fixture.github.publishMaintenance(state, recovery.id, hash), /integrity/);
  recovery.maintenanceAuthorization = { actor: 'maintainer', commentId: 2, hash, at: '2026-09-17T12:01:00Z' };
  fixture.losePull();
  await assert.rejects(fixture.github.publishMaintenance(state, recovery.id, hash), /Lost pull request/);
  assert.equal(await fixture.github.publishMaintenance(state, recovery.id, hash), 456);
  assert.equal(fixture.commitWrites(), 1);
  assert.equal(fixture.pulls.length, 1);
  assert.equal(fixture.refs.get('heads/main'), fixture.targetSha);
  assert.equal(state.headSha, newSha);
  assert.equal(fixture.refs.has(`heads/${state.branch}`), false);
  recovery.maintenance.changes[0]!.content = 'tampered';
  await assert.rejects(fixture.github.publishMaintenance(state, recovery.id, hash), /integrity/);
});

test('artifact decoding accepts only the bounded result file and a strict schema', () => {
  const report = { jobId: '123-1', inputSha: baseSha, outcome: 'pass', summary: 'Done', changes: [] };
  assert.deepEqual(decodeReportArchive(zipSync({ 'result.json': strToU8(JSON.stringify(report)) })), report);
  assert.throws(() => decodeReportArchive(zipSync({ '../result.json': strToU8('{}') })), /Missing/);
  assert.throws(() => decodeReportArchive(new Uint8Array(2_000_001)), /size/);
  assert.throws(() => decodeReportArchive(zipSync({ 'result.json': strToU8('{"outcome":"pass"}') })));
});

test('untrusted Markdown cannot preserve issue-closing directives', () => {
  const sanitized = neutralizeClosingKeywords([
    'Closes #1', '\\`Fixes owner/repo#2', '`Resolved` #3', '`Closes #4`',
    '`Closes #5', 'resolve https://github.com/owner/repo/issues/6', 'Fixed\n#7', 'Discusses #8',
  ].join('\n'));
  assert.equal(sanitized, [
    'Closes issue #1', '\\`Fixes issue owner/repo#2', '`Resolved` #3', '`Closes issue #4`',
    '`Closes issue #5', 'resolve issue https://github.com/owner/repo/issues/6', 'Fixed issue\n#7', 'Discusses #8',
  ].join('\n'));
});

test('state writes carry the prior content SHA for compare-and-swap', async () => {
  const { state } = active();
  let written: Record<string, unknown> | undefined;
  const github = new GitHub('owner/repo', policy, 'sdlc[bot]', api((method, path, body) => {
    if (path.includes('/git/ref/')) return { object: { sha: baseSha } };
    assert.equal(method, 'PUT');
    written = body;
    return { content: { sha: newSha } };
  }));
  const record = { state, version: baseSha };
  await github.save(record);
  assert.equal(written?.sha, baseSha);
  assert.equal(written?.branch, 'sdlc-state');
  assert.equal(record.version, newSha);
});

function stateStorage(state: Lifecycle) {
  let bytes = JSON.stringify(state, null, 2) + '\n';
  let version = baseSha;
  const github = new GitHub('owner/repo', policy, 'sdlc[bot]', api((method, path, body) => {
    if (path.includes('/git/ref/')) return { object: { sha: baseSha } };
    if (method === 'GET') return { type: 'file', sha: version, size: Buffer.byteLength(bytes),
      content: Buffer.from(bytes).toString('base64') };
    assert.equal(method, 'PUT');
    assert.equal(body.sha, version);
    bytes = Buffer.from(String(body.content), 'base64').toString('utf8');
    version = newSha;
    return { content: { sha: version } };
  }));
  return { github, bytes: () => bytes };
}

test('target lock creation omits sha, checks conflicts and deletes only the observed control file', async () => {
  const target = { id: 42, repository: 'octo/app' };
  const state = createLifecycle(123, 'writer', 'change', baseSha, 'main', baseSha, target);
  state.kind = 'spec_change';
  state.spec = { changeType: 'feature', features: ['012'], allocation: {} };
  state.branch = branchFor(state.kind, 123, 1);
  const path = 'targets/42/locks/feature/012.json';
  state.locks = { desired: [path], acquired: [] };
  const owner = { kind: 'spec_change', issueNumber: 123, intake: 'label' };
  let status = 409;
  let content = JSON.stringify({ owner });
  let readStatus = 200;
  let deleted = false;
  const control = api((method, url, body, query) => {
    if (url.endsWith('/git/ref/heads/sdlc-state')) return { object: { sha: baseSha } };
    if (url.endsWith('/contents/targets/42/issues/123.json')) return { content: { sha: newSha } };
    if (url.endsWith('/contents/targets/42/locks/feature')) return [{ name: '012.json' }];
    assert.equal(url, `/repos/owner/control/contents/${path}`);
    if (method === 'GET') {
      assert.equal(query.get('ref'), 'sdlc-state');
      if (readStatus !== 200) return Response.json({ message: 'read failed' }, { status: readStatus });
      return { type: 'file', size: content.length, content: Buffer.from(content).toString('base64'), sha: baseSha };
    }
    assert.equal(body.branch, 'sdlc-state');
    if (method === 'PUT') {
      assert.equal('sha' in body, false);
      assert.deepEqual(JSON.parse(Buffer.from(String(body.content), 'base64').toString()), { owner });
      return Response.json({ message: 'create failed' }, { status });
    }
    assert.equal(method, 'DELETE');
    assert.equal(body.sha, baseSha);
    deleted = true;
    return {};
  });
  const github = new GitHub('owner/control', policy, 'sdlc[bot]', control, 'auto',
    { ...target, api: api(() => assert.fail('No target token for lock operations')) });
  const record = { state, version: baseSha };
  for (status of [409, 422]) {
    state.locks.acquired = [];
    await reconcileLocks(github, record, 'none', 1);
    assert.deepEqual(state.locks.acquired, [path]);
  }
  state.locks.acquired = [];
  readStatus = 503;
  await assert.rejects(reconcileLocks(github, record, 'none', 1), { status: 503 });
  readStatus = 200;
  content = '{';
  await assert.rejects(reconcileLocks(github, record, 'none', 1), SyntaxError);
  content = JSON.stringify({ owner: { ...owner, issueNumber: 124 } });
  await assert.rejects(releaseLock(github, state, path), /busy/);
  assert.equal(deleted, false);
  content = JSON.stringify({ owner });
  await releaseLock(github, state, path);
  assert.equal(deleted, true);
  readStatus = 404;
  await assert.rejects(withFeatureLocks(github, record, ['012'], 1, async () => undefined), { status: 422 });
});

test('scheduled recovery can select an unlabelled holder past the Contents directory limit', async () => {
  const first = Array.from({ length: 1000 }, (_, i) => ({ name: `${i + 1}.json` }));
  let truncated = false;
  const github = new GitHub('owner/repo', policy, 'sdlc[bot]', api((_method, path) => {
    if (path.endsWith('/contents/issues')) return first;
    if (path.endsWith('/git/ref/heads/sdlc-state')) return { object: { sha: baseSha } };
    if (path.endsWith(`/git/commits/${baseSha}`)) return { tree: { sha: 'root' } };
    if (path.endsWith('/git/trees/root')) return { tree: [{ type: 'tree', path: 'issues', sha: newSha }] };
    if (path.endsWith(`/git/trees/${newSha}`)) {
      return { truncated, tree: [...first.map(item => ({ path: item.name })), { path: '1001.json' }] };
    }
    assert.ok(path.endsWith('/issues'));
    return [];
  }));
  assert.equal((await github.activeIssues()).at(-1), 1001);
  truncated = true;
  await assert.rejects(github.activeIssues(), /Incomplete/);
});

const specPolicy = policySchema.parse({ ...policy, spec: {} });

test('build inputs isolate the control tree from target blobs and verify ancestry in the target', async () => {
  const constitution = '.specify/memory/constitution.md';
  const control = api((method, path) => {
    assert.equal(method, 'GET');
    if (path === `/repos/owner/control/git/commits/${baseSha}`) return { tree: { sha: 'control' } };
    assert.equal(path, '/repos/owner/control/git/trees/control');
    return { truncated: false, tree: [{ path: constitution, sha: baseSha, mode: '100644', type: 'blob' }] };
  });
  const files = [constitution, 'test/read.test.ts', 'specs/012-read-note/spec.md'].map((path, i) =>
    ({ path, mode: '100644', type: 'blob', sha: String(i + 1).repeat(40), size: 1 }));
  const blobs: string[] = [];
  let status = 200;
  let comparison = 'ahead';
  let content = Buffer.from('x');
  const target = api((method, path) => {
    assert.equal(method, 'GET');
    assert.ok(path.startsWith('/repos/owner/notes/'));
    if (path.endsWith(`/git/commits/${newSha}`)) return { tree: { sha: 'target' } };
    if (path.endsWith('/git/trees/target')) return { truncated: false, tree: files };
    if (path.endsWith(`/compare/${baseSha}...${newSha}`)) {
      return Response.json({ status: comparison, merge_base_commit: { sha: baseSha } }, { status });
    }
    const file = files.find(file => path.endsWith(`/git/blobs/${file.sha}`))!;
    blobs.push(file.path);
    return { sha: file.sha, content: content.toString('base64'), encoding: 'base64' };
  });
  const github = new GitHub('owner/control', specPolicy, 'sdlc[bot]', control, 'auto',
    { id: 42, repository: 'owner/notes', api: target });
  const base = { branch: 'main', sha: newSha, controlSha: baseSha };
  const inputs = await github.buildBaseline(base);
  assert.deepEqual([...inputs.tests], [['test/read.test.ts', 'x']]);
  assert.deepEqual([...inputs.files.keys()], [constitution, files[2]!.path]);
  assert.equal(inputs.control.get(constitution)?.sha, baseSha);
  assert.equal(inputs.source.get(constitution)?.sha, files[0]!.sha);
  assert.equal(await inputs.isAncestor(newSha), true);
  assert.equal(await inputs.isAncestor(baseSha), true);
  comparison = 'diverged';
  assert.equal(await inputs.isAncestor(baseSha), false);
  status = 404;
  assert.equal(await inputs.isAncestor(baseSha), false);
  status = 503;
  await assert.rejects(inputs.isAncestor(baseSha), { status: 503 });
  blobs.length = 0;
  await github.buildBaseline(base, 'snapshot');
  assert.deepEqual(blobs, [constitution, files[2]!.path]);
  files[2]!.mode = '120000';
  await assert.rejects(github.buildBaseline(base), /file-mode-or-size/);
  files[2]!.mode = '100644';
  files[2]!.size = specPolicy.spec!.maxSpecBytes + 1;
  await assert.rejects(github.buildBaseline(base), /spec-size/);
  content = Buffer.from([0xff]);
  await assert.rejects(github.buildBaseline(base), /invalid-utf8/);
});

test('proposal inputs use bounded regular blobs in the source repository and compare its constitution before allocation', async () => {
  const files = ['requirements.json', 'spec.md', 'plan.md'].map((name, i) => {
    const bytes = readFileSync(`test/fixtures/spec/012-read-note/${name}`);
    return { path: `specs/012-read-note/${name}`, sha: String(i + 1).repeat(40), type: 'blob', mode: '100644',
      size: bytes.length, bytes };
  });
  let changed = false;
  const client = api((method, path) => {
    assert.equal(method, 'GET');
    assert.ok(path.startsWith('/repos/owner/notes/git/'));
    if (path.includes('/commits/')) return { tree: { sha: path.split('/').at(-1) } };
    if (path.includes('/trees/')) return { truncated: false, tree: [...files.map(({ bytes, ...item }) => item),
      { path: '.specify/memory/constitution.md', type: 'blob', mode: '100644', sha: changed && path.endsWith(newSha) ? newSha : baseSha }] };
    const blob = files.find(file => path.endsWith(`/blobs/${file.sha}`))!;
    return { content: blob.bytes.toString('base64'), encoding: 'base64' };
  });
  const github = new GitHub('owner/control', specPolicy, 'sdlc[bot]', api(() => assert.fail('Control repository read')),
    'auto', { id: 42, repository: 'owner/notes', api: client });
  const read = () => github.proposalBase(newSha, ['012', '123'], baseSha);
  assert.deepEqual(await read(), { featureCount: 1, requirements: { '012': JSON.parse(files[0]!.bytes.toString()) },
    specs: { '012': files[1]!.bytes.toString() }, documents: new Map(files.slice(1).map(file => [file.path, file.bytes.toString()])) });
  changed = true;
  await assert.rejects(read(), /source constitution changed/);
  changed = false;
  files[0]!.mode = '120000';
  await assert.rejects(read(), /invalid-spec-source/);
  files[0]!.mode = '100644';
  files[0]!.size = specPolicy.spec!.maxSpecBytes + 1;
  await assert.rejects(read(), /invalid-spec-source/);
});

test('issue reports the build label only when the policy configures spec mode', async () => {
  const data = { number: 123, title: 'Feature', body: null, user: { login: 'requester' }, state: 'open',
    labels: ['agentic-SDLC', { name: 'agentic-SDLC-build' }, { name: 'bug' }] };
  const read = (configured: Policy, labels = data.labels) =>
    new GitHub('owner/repo', configured, 'sdlc[bot]', api(() => ({ ...data, labels }))).issue(123);
  assert.deepEqual(await read(policy), { number: 123, title: 'Feature', body: '', author: 'requester', open: true, labeled: true });
  assert.deepEqual(await read(specPolicy), { number: 123, title: 'Feature', body: '', author: 'requester', open: true,
    labeled: true, buildLabeled: true });
  assert.deepEqual((await read(specPolicy, ['bug'])), { number: 123, title: 'Feature', body: '', author: 'requester', open: true,
    labeled: false, buildLabeled: false });
  assert.equal((await read(specPolicy, ['agentic-sdlc'])).labeled, false);
  for (const label of [specPolicy.label, specPolicy.spec!.build.label]) {
    const github = new GitHub('owner/repo', specPolicy, 'sdlc[bot]', api(() => ({ ...data, labels: [label] })));
    assert.equal((await github.issue(123, 'build')).labeled, label === specPolicy.spec!.build.label);
    assert.equal((await github.issue(123, 'spec_change')).labeled, label === specPolicy.label);
    assert.equal((await github.issue(123)).labeled, label === specPolicy.label);
  }
});

test('discovery lists a labeled issue once for each row of the label mapping and queries the build label only in spec mode', async () => {
  const issues = [
    { number: 1, labels: [{ name: 'agentic-SDLC' }] },
    { number: 2, labels: [{ name: 'agentic-SDLC-build' }] },
    { number: 3, labels: [{ name: 'agentic-SDLC' }, { name: 'agentic-SDLC-build' }] },
    { number: 4, labels: [{ name: 'agentic-SDLC' }], pull_request: {} },
  ];
  const discover = async (configured: Policy) => {
    const queries: string[] = [];
    const github = new GitHub('owner/repo', configured, 'sdlc[bot]', api((_method, path, _body, query) => {
      if (path.endsWith('/contents/issues')) return [];
      assert.ok(path.endsWith('/issues'));
      const label = query.get('labels')!;
      queries.push(label);
      return issues.filter(issue => issue.labels.some(item => item.name === label));
    }));
    return { found: await github.activeIssues(), queries };
  };
  assert.deepEqual(await discover(policy), { found: [1, 3], queries: ['agentic-SDLC'] });
  assert.deepEqual(await discover(specPolicy), { found: [1, 2, 3], queries: ['agentic-SDLC', 'agentic-SDLC-build'] });
});

test('publication recovery requires one exact bot, kind, plan, branch, repository, base and head match', async () => {
  const state = publishable();
  state.kind = 'spec_change';
  state.branch = branchFor(state.kind, state.issueNumber, 1);
  state.publishIntent = { branch: state.branch, headSha: state.headSha };
  const expected = { number: 126, user: { login: 'sdlc[bot]' }, body: `<!-- sdlc:spec_change:123:${state.plan!.hash} -->\n`,
    head: { ref: state.branch, sha: newSha, repo: { full_name: 'owner/repo' } }, base: { ref: 'main' } };
  let results: unknown[] = [expected];
  const github = new GitHub('owner/repo', policy, 'sdlc[bot]', api((_method, path, _body, query) => {
    assert.ok(path.endsWith('/pulls'));
    assert.equal(query.get('state'), 'all');
    assert.equal(query.get('head'), `owner:${state.branch}`);
    return results;
  }));
  assert.equal(await github.findPublication(state), 126);
  for (const override of [{ user: { login: 'other' } }, { body: expected.body.replace('spec_change', 'build') },
    { body: expected.body.replace(state.plan!.hash, digest('old')) }, { base: { ref: 'other' } },
    { head: { ...expected.head, ref: 'other' } }, { head: { ...expected.head, sha: baseSha } },
    { head: { ...expected.head, repo: { full_name: 'owner/other' } } }]) {
    results = [{ ...expected, ...override }];
    await assert.rejects(github.findPublication(state), /Uncertain/);
  }
  results = [];
  assert.equal(await github.findPublication(state), undefined);
  state.headSha = baseSha;
  await assert.rejects(github.findPublication(state), /Stale/);
});

test('every delivery phase keeps the exact version-2 state bytes through load, migration and save', async () => {
  for (const phase of phaseSchema.options) {
    const { state } = active();
    state.phase = phase;
    const { github, bytes } = stateStorage(state);
    const original = bytes();
    const record = (await github.load(123))!;
    assert.equal(record.needsMigration, false);
    await github.save(record);
    assert.equal(bytes(), original, phase);
  }
});

test('version transitions keep the correct branch identity for each lifecycle, including interrupted revision', async () => {
  const at = '2026-09-08T12:00:00Z';
  for (const kind of [undefined, 'spec_change', 'build'] as const) {
    const { state } = active();
    state.kind = kind;
    state.branch = branchFor(kind, 123, 1);
    if (kind === 'spec_change') assert.equal(state.branch, 'agentic/spec-123-v1');
    if (kind === 'build') assert.equal(state.branch, 'agentic/build-123-v1');
    if (kind === 'spec_change') state.spec = { changeType: 'feature', features: ['123'], allocation: {} };
    if (kind === 'build') registerFrozenBuild(state);
    const { github } = stateStorage(state);
    const record = (await github.load(123))!;
    const roundTrip = async (expectedVersion: number) => {
      await github.save(record);
      const reloaded = (await github.load(123))!;
      assert.equal(reloaded.state.branch, branchFor(kind, 123, expectedVersion));
      assert.deepEqual(reloaded.state, JSON.parse(JSON.stringify(record.state)));
      record.state = reloaded.state;
    };
    const target = { sha: baseSha, branch: 'main' };
    beginAmendment(record.state, target, state.request, 'Adjust plan', true, false);
    await roundTrip(1);
    record.state.phase = 'awaiting_amendment';
    record.state.amendment!.status = 'awaiting_approval';
    record.state.amendment!.plan = makePlan('Updated plan', 1);
    await roundTrip(1);
    decideAmendment(record.state, 2, 'writer', 5, at, true, target, state.request, true);
    await roundTrip(2);
    record.state.amendment = undefined;
    record.state.approval = undefined;
    record.state.branch = branchFor(kind, 123, 3);
    for (const phase of ['researching', 'preflighting', 'paused', 'blocked', 'cancelled'] as const) {
      record.state.phase = phase;
      await roundTrip(3);
      for (const branch of [branchFor(kind === 'build' ? 'spec_change' : 'build', 123, 3),
        branchFor(kind, 124, 3), branchFor(kind, 123, 4)]) {
        const invalid = { ...record.state, branch };
        await assert.rejects(stateStorage(invalid).github.load(123), /State identity mismatch/);
        await assert.rejects(github.save({ ...record, state: invalid }), /State identity mismatch/);
      }
    }
    record.state.phase = 'awaiting_approval';
    await assert.rejects(github.save(record), /State identity mismatch/);
    record.state.plan = makePlan('Revised', 2);
    await roundTrip(3);
  }
});

test('legacy state loads read-only and round-trips with the original concurrency token', async () => {
  for (const spend of [undefined, { runs: 2, runnerMs: 120_000, credits: 21.5, nearLimit: 1, preempted: 0 }]) {
    const { state, job } = active();
    job.runId = 7;
    if (spend) job.costedRun = 7;
    let stored = JSON.stringify({ ...state, schemaVersion: 1, spend });
    const original = stored;
    let version = baseSha;
    let writes = 0;
    const github = new GitHub('owner/repo', policy, 'sdlc[bot]', api((method, path, body) => {
      if (path.includes('/git/ref/')) return { object: { sha: baseSha } };
      if (method === 'GET') return {
        type: 'file', sha: version, size: stored.length, content: Buffer.from(stored).toString('base64'),
      };
      assert.equal(method, 'PUT');
      if (body.sha !== version) return new Response('{"message":"State write conflict"}', { status: 409 });
      assert.equal(body.branch, 'sdlc-state');
      stored = Buffer.from(String(body.content), 'base64').toString('utf8');
      version = newSha;
      writes += 1;
      return { content: { sha: version } };
    }));
    const record = (await github.load(123))!;
    const stale = (await github.load(123))!;
    assert.equal(record.needsMigration, true);
    assert.equal(record.version, baseSha);
    assert.equal(record.state.spend.historyComplete, spend !== undefined);
    assert.deepEqual(record.state.job, state.job);
    assert.equal(stored, original);
    assert.equal(writes, 0);
    await github.save(record);
    assert.equal(record.needsMigration, undefined);
    assert.equal(record.version, newSha);
    assert.deepEqual(JSON.parse(stored), record.state);
    const reloaded = (await github.load(123))!;
    assert.equal(reloaded.needsMigration, false);
    assert.deepEqual(reloaded.state, record.state);
    await assert.rejects(github.save(stale), /State write conflict/);
    assert.equal(stale.needsMigration, true);
    assert.equal(writes, 1);
    assert.deepEqual((await github.load(123))!.state, record.state);
  }
});

test('controller and real GitHub adapter migrate open PR state once without unrelated writes', async () => {
  for (const spend of [undefined, { runs: 4, runnerMs: 234_000, credits: 312.5, nearLimit: 1, preempted: 1 }]) {
    const state = publishable();
    state.phase = 'pr_open';
    state.prNumber = 126;
    let stored = JSON.stringify({ ...state, schemaVersion: 1, spend });
    let version = baseSha;
    const mutations: string[] = [];
    const comments = [{ id: 99, body: '<!-- sdlc:status -->\nOld status',
      user: { login: 'sdlc[bot]', type: 'Bot' }, created_at: '2026-09-08T12:00:00Z', updated_at: '2026-09-08T12:00:00Z' }];
    const client = api((method, path, body) => {
      if (method !== 'GET') mutations.push(`${method} ${path}`);
      if (method === 'GET' && path === '/repos/owner/repo/issues/123') return {
        title: 'Feature', body: '', user: { login: 'requester' }, state: 'open', labels: [policy.label],
      };
      if (method === 'GET' && path === '/repos/owner/repo/contents/issues/123.json') return {
        type: 'file', sha: version, size: Buffer.byteLength(stored), content: Buffer.from(stored).toString('base64'),
      };
      if (method === 'GET' && path === '/repos/owner/repo/git/ref/heads/sdlc-state') return { object: { sha: baseSha } };
      if (method === 'PUT' && path === '/repos/owner/repo/contents/issues/123.json') {
        assert.equal(body.sha, version);
        assert.equal(body.branch, 'sdlc-state');
        stored = Buffer.from(String(body.content), 'base64').toString('utf8');
        version = newSha;
        return { content: { sha: version } };
      }
      if (method === 'GET' && path === '/repos/owner/repo/pulls/126') {
        assert.equal(JSON.parse(stored).schemaVersion, 2);
        return { state: 'open', merged: false };
      }
      if (method === 'GET' && path === '/repos/owner/repo/issues/123/comments') return comments;
      if (method === 'PATCH' && path === '/repos/owner/repo/issues/comments/99') {
        comments[0]!.body = String(body.body);
        return comments[0];
      }
      throw new Error(`Unexpected migration side effect: ${method} ${path}`);
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await new Controller(new GitHub('owner/repo', policy, 'sdlc[bot]', client), policy).tick(123);
      assert.deepEqual(JSON.parse(stored), JSON.parse(JSON.stringify({ ...state,
        spend: spend ? { ...spend, historyComplete: true } : { ...state.spend, historyComplete: false },
      })));
      assert.deepEqual(mutations, [
        'PUT /repos/owner/repo/contents/issues/123.json', 'PATCH /repos/owner/repo/issues/comments/99',
      ]);
      assert.equal(comments[0]!.body.includes('earlier costs unavailable'), spend === undefined);
    }
  }
});

test('invalid or mismatched legacy records stop the real controller before any write', async () => {
  const state = { ...publishable(), phase: 'pr_open', prNumber: 126, schemaVersion: 1, spend: undefined };
  for (const stored of [
    { ...state, spend: null },
    { ...state, spend: {} },
    { ...state, schemaVersion: 3 },
    { ...state, bypass: true },
    { ...state, issueNumber: 124 },
    { ...state, branch: 'agentic/epic-124-v1' },
  ]) {
    const requests: string[] = [];
    const serialized = JSON.stringify(stored);
    const client = api((method, path) => {
      requests.push(`${method} ${path}`);
      if (method === 'GET' && path === '/repos/owner/repo/issues/123') return {
        title: 'Feature', body: '', user: { login: 'requester' }, state: 'open', labels: [policy.label],
      };
      if (method === 'GET' && path === '/repos/owner/repo/contents/issues/123.json') return {
        type: 'file', sha: baseSha, size: serialized.length, content: Buffer.from(serialized).toString('base64'),
      };
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    await assert.rejects(new Controller(new GitHub('owner/repo', policy, 'sdlc[bot]', client), policy).tick(123),
      /spend|schemaVersion|Unrecognized key|identity/);
    // State is read first, so an invalid record stops the tick before the issue read.
    assert.deepEqual(requests, ['GET /repos/owner/repo/contents/issues/123.json']);
    assert.equal(JSON.stringify(stored), serialized);
  }
});

test('denied or conflicting migration writes stop the real controller before PR or comment effects', async () => {
  for (const status of [403, 409]) {
    const state = { ...publishable(), phase: 'pr_open', prNumber: 126, schemaVersion: 1, spend: undefined };
    const serialized = JSON.stringify(state);
    const requests: string[] = [];
    const client = api((method, path, body) => {
      requests.push(`${method} ${path}`);
      if (method === 'GET' && path === '/repos/owner/repo/issues/123') return {
        title: 'Feature', body: '', user: { login: 'requester' }, state: 'open', labels: [policy.label],
      };
      if (method === 'GET' && path === '/repos/owner/repo/contents/issues/123.json') return {
        type: 'file', sha: baseSha, size: serialized.length, content: Buffer.from(serialized).toString('base64'),
      };
      if (method === 'GET' && path === '/repos/owner/repo/git/ref/heads/sdlc-state') return { object: { sha: baseSha } };
      if (method === 'PUT' && path === '/repos/owner/repo/contents/issues/123.json') {
        assert.equal(body.sha, baseSha);
        assert.equal(body.branch, 'sdlc-state');
        return new Response('{"message":"Migration write rejected"}', { status });
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    await assert.rejects(new Controller(new GitHub('owner/repo', policy, 'sdlc[bot]', client), policy).tick(123),
      error => error instanceof Error && 'status' in error && error.status === status);
    assert.deepEqual(requests, [
      'GET /repos/owner/repo/contents/issues/123.json',
      'GET /repos/owner/repo/git/ref/heads/sdlc-state', 'PUT /repos/owner/repo/contents/issues/123.json',
    ]);
    assert.equal(JSON.stringify(state), serialized);
  }
});

test('interrupted migration writes recover without losing state or remigrating committed data', async () => {
  for (const afterCommit of [false, true]) {
    const { state } = active();
    let stored = JSON.stringify({ ...state, schemaVersion: 1, spend: undefined });
    let version = baseSha;
    let interrupt = true;
    let writes = 0;
    const github = new GitHub('owner/repo', policy, 'sdlc[bot]', api((method, path, body) => {
      if (path.includes('/git/ref/')) return { object: { sha: baseSha } };
      if (method === 'GET') return {
        type: 'file', sha: version, size: stored.length, content: Buffer.from(stored).toString('base64'),
      };
      assert.equal(body.sha, version);
      if (interrupt && !afterCommit) { interrupt = false; throw new Error('Interrupted migration'); }
      stored = Buffer.from(String(body.content), 'base64').toString('utf8');
      version = newSha;
      writes += 1;
      if (interrupt) { interrupt = false; throw new Error('Interrupted migration'); }
      return { content: { sha: version } };
    }));
    const record = (await github.load(123))!;
    await assert.rejects(github.save(record), /Interrupted migration/);
    assert.equal(record.needsMigration, true);
    assert.equal(record.version, baseSha);
    const recovered = (await github.load(123))!;
    assert.equal(recovered.needsMigration, !afterCommit);
    assert.deepEqual(recovered.state, record.state);
    if (recovered.needsMigration) await github.save(recovered);
    assert.equal(writes, 1);
    assert.equal((await github.load(123))!.needsMigration, false);
  }
});

test('worker discovery rejects runs from other actors, commits, or reruns', async () => {
  const { job } = active();
  const valid = { id: 3, display_title: `SDLC ${job.id}`, head_sha: baseSha, actor: { login: 'sdlc[bot]' },
    run_attempt: 1, status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/3' };
  const github = new GitHub('owner/repo', policy, 'sdlc[bot]', api(() => ({ total_count: 4, workflow_runs: [
    { ...valid, id: 1, actor: { login: 'stranger' } },
    { ...valid, id: 2, head_sha: newSha }, valid, { ...valid, id: 4, run_attempt: 2 },
  ] })));
  assert.equal((await github.findRun(job))?.id, 3);
});

test('failed check workflows need a successful trusted result job before their artifacts are accepted', async () => {
  const { job } = active();
  job.stage = 'scan';
  const github = new GitHub('owner/repo', policy, 'sdlc[bot]', api(() => ({ total_count: 1,
    jobs: [{ name: 'SDLC Check Result', conclusion: 'failure' }],
  })));
  await assert.rejects(github.report({ id: 1, status: 'completed', conclusion: 'failure', url: 'https://github.com/run/1' }, job), /trusted check-result/);
});

test('only positive check jobs for the registered kind can authenticate a pass locally or in a target', async () => {
  const run = { id: 8, status: 'completed', conclusion: 'success', url: 'https://github.com/owner/repo/actions/runs/8' };
  const enabled = policySchema.parse({ ...policy, spec: {} });
  for (const target of [undefined, { id: 42, repository: 'octo/app' }]) {
    for (const [kind, stage, checks] of [
      [undefined, 'scan', ['codeql', 'audit', 'secrets']], ['spec_change', 'scan', ['secrets']],
      ['spec_change', 'validate', ['spec-check']], ['spec_change', 'review', ['agent']],
      ['build', 'validate', ['tests', 'traceability']],
    ] as const) {
      const state = kind === 'spec_change' ? publishableSpec() : publishable();
      state.kind = kind;
      state.target = target;
      state.phase = stage === 'scan' ? 'scanning' : stage === 'review' ? 'reviewing' : 'validating';
      state.evidence = [];
      if (kind === 'build') registerFrozenBuild(state);
      const job = startJob(state, stage, '2026-09-08T12:00:00Z');
      const names = [...stage === 'review' ? [] : ['SDLC Check Result', 'prepare'], ...target ? ['source / source'] : [], ...checks];
      let jobs = names.map(name => ({ name, conclusion: 'success' }));
      const report = { jobId: job.id, inputSha: job.inputSha, kind: kind ?? 'delivery', outcome: 'pass', summary: 'Done',
        specHash: kind === 'spec_change' ? job.specHash : undefined };
      const snapshots = gateTrees(publishableSpec(), target?.repository);
      const control = api((_method, path, body) => {
        if (path === '/repos/owner/repo') return { default_branch: 'main' };
        if (path.endsWith('/git/ref/heads/main')) return { object: { sha: job.controlSha } };
        const source = `/repos/${target?.repository ?? 'owner/repo'}/git`;
        if (path.startsWith(`${source}/commits/`)) return { tree: { sha: path.endsWith(baseSha) ? baseSha : newSha } };
        if (path.startsWith(`${source}/trees/`) || path.startsWith(`${source}/blobs/`)) return snapshots.read(path);
        if (stage === 'review' && path.endsWith('/sdlc-agent.lock.yml/dispatches')) return new Response(null, { status: 204 });
        if (path.endsWith('/sdlc-checks.yml/dispatches')) {
          assert.equal((body.inputs as Record<string, string>).kind, kind ?? 'delivery');
          return new Response(null, { status: 204 });
        }
        if (path.endsWith('/jobs')) return { total_count: jobs.length, jobs };
        if (path.endsWith('/artifacts')) return { total_count: 1, artifacts: [{ id: 9, name: 'sdlc-result', size_in_bytes: 300 }] };
        if (path.endsWith('/artifacts/9/zip')) {
          return new Response(Buffer.from(zipSync({ 'result.json': strToU8(JSON.stringify(report)) })),
            { headers: { 'content-type': 'application/zip' } });
        }
        throw new Error(`Unexpected request ${path}`);
      });
      const github = new GitHub('owner/repo', enabled, 'sdlc[bot]', control, 'auto', target && { ...target, api: control });
      await github.dispatch(job, state);
      assert.equal((await github.report(run, job, state.kind)).outcome, 'pass');
      for (const name of names.filter(name => name !== 'SDLC Check Result')) {
        const complete = jobs;
        jobs = jobs.filter(item => item.name !== name);
        await assert.rejects(github.report(run, job, state.kind), /Missing successful/);
        for (const conclusion of ['skipped', 'cancelled', 'failure']) {
          jobs = complete.map(item => item.name === name ? { name, conclusion } : item);
          await assert.rejects(github.report(run, job, state.kind), /Missing successful/);
        }
        jobs = complete;
      }
      report.kind = kind === 'build' ? 'spec_change' : 'build';
      await assert.rejects(github.report(run, job, state.kind), /kind/);
      Reflect.deleteProperty(report, 'kind');
      await assert.rejects(github.report(run, job, state.kind), /kind/);
    }
  }
});

test('completed runs remain retryable while their result artifact is not yet visible', async () => {
  const { job } = active();
  const github = new GitHub('owner/repo', policy, 'sdlc[bot]', api(() => ({ total_count: 0, artifacts: [] })));
  await assert.rejects(github.report({ id: 1, status: 'completed', conclusion: 'success', url: 'https://github.com/run/1' }, job),
    error => error instanceof RetryablePlatformError);
});

test('cost sums job durations and reads the workflow-written budget outcome', async () => {
  const { job } = active();
  const listJobs = () => undefined;
  const listArtifacts = () => undefined;
  const jobs = [
    { started_at: '2026-09-11T15:39:40Z', completed_at: '2026-09-11T15:40:24Z' },
    { started_at: '2026-09-11T15:40:28Z', completed_at: '2026-09-11T15:44:15Z' },
    { started_at: null, completed_at: '2026-09-11T15:44:19Z' },
    { started_at: '2026-09-11T15:46:23Z', completed_at: '2026-09-11T15:46:00Z' },
  ];
  const build = (artifacts: unknown[], archive: Uint8Array) => new GitHub('owner/repo', policy, 'sdlc[bot]', {
    actions: {
      listJobsForWorkflowRun: listJobs, listWorkflowRunArtifacts: listArtifacts,
      downloadArtifact: async () => ({ data: archive }),
    },
    paginate: async (route: unknown) => (route === listJobs ? jobs : artifacts),
  } as unknown as Octokit);
  const run = { id: 1, status: 'completed' as const, conclusion: 'success', url: 'https://github.com/run/1' };
  const archive = zipSync({ 'cost.json': strToU8('{"credits":50.8,"preempted":true}') });

  // 44s plus 227s; the unstarted and negative-duration jobs contribute nothing.
  assert.deepEqual(await build([{ id: 9, name: 'sdlc-cost', expired: false, size_in_bytes: 90 }], archive).cost(run, job),
    { runnerMs: 271_000, credits: 50.8, preempted: true });
  const configured = zipSync({ 'cost.json': strToU8('{"credits":50.8,"preempted":true,"creditLimit":500}') });
  assert.deepEqual(await build([{ id: 9, name: 'sdlc-cost', expired: false, size_in_bytes: 120 }], configured).cost(run, job),
    { runnerMs: 271_000, credits: 50.8, preempted: true, creditLimit: 500 });
  const measured = { credits: 50.8, preempted: true, creditLimit: 500, models: ['claude-sonnet-4.6', 'gpt-5.4'] };
  const modelArchive = zipSync({ 'cost.json': strToU8(JSON.stringify(measured)) });
  assert.deepEqual(await build([{ id: 9, name: 'sdlc-cost', expired: false, size_in_bytes: 200 }], modelArchive).cost(run, job),
    { runnerMs: 271_000, ...measured });
  for (const artifacts of [[], [{ id: 9, name: 'sdlc-cost', expired: true, size_in_bytes: 90 }],
    [{ id: 9, name: 'sdlc-cost', expired: false, size_in_bytes: 20_000 }]]) {
    assert.deepEqual(await build(artifacts, archive).cost(run, job), { runnerMs: 271_000, credits: null, preempted: null });
  }
  for (const stage of ['scan', 'validate'] as const) {
    assert.deepEqual(await build([], archive).cost(run, { ...job, stage }), { runnerMs: 271_000, credits: 0, preempted: false });
  }
  assert.throws(() => decodeCostArchive(zipSync({ 'other.json': strToU8('{}') })), /Missing/);
  assert.throws(() => decodeCostArchive(zipSync({ 'cost.json': strToU8('{"credits":-1,"preempted":false}') })));
});

test('artifact discovery consumes the complete paginated result set', async () => {
  const { job } = active();
  const listArtifacts = () => undefined;
  const report = { jobId: job.id, inputSha: job.inputSha, outcome: 'pass', summary: 'Done', changes: [] };
  let downloads = 0;
  let artifacts = [{ id: 9, name: 'sdlc-result', expired: false, size_in_bytes: 100 }];
  const github = new GitHub('owner/repo', policy, 'sdlc[bot]', {
    actions: {
      listWorkflowRunArtifacts: listArtifacts,
      downloadArtifact: async () => { downloads += 1; return { data: zipSync({ 'result.json': strToU8(JSON.stringify(report)) }) }; },
    },
    paginate: async (route: unknown) => {
      assert.equal(route, listArtifacts);
      return artifacts;
    },
  } as unknown as Octokit);
  assert.deepEqual(await github.report({ id: 1, status: 'completed', conclusion: 'success', url: 'https://github.com/run/1' }, job), report);
  assert.equal(downloads, 1);
  artifacts = [...artifacts, { id: 10, name: 'sdlc-result', expired: false, size_in_bytes: 100 }];
  await assert.rejects(github.report({ id: 1, status: 'completed', conclusion: 'success', url: 'https://github.com/run/1' }, job),
    /Duplicate/);
  assert.equal(downloads, 1);
});

test('a commit already published before a crash is recovered without writing again', async () => {
  const { state, job } = active();
  const changes = [{ path: 'feature.txt', content: 'Feature' }];
  const blob = createHash('sha1').update('blob 7\0Feature').digest('hex');
  const unchanged = { path: 'unchanged.txt', mode: '100644', type: 'blob', sha: 'f'.repeat(40) };
  let published = [{ path: 'feature.txt', mode: '100644', type: 'blob', sha: blob }, unchanged];
  const github = new GitHub('owner/repo', policy, 'sdlc[bot]', api((method, path) => {
    assert.equal(method, 'GET');
    if (path.includes('/git/ref/')) return { object: { sha: newSha } };
    if (path.includes('/git/commits/')) return {
      message: `SDLC ${job.id} ${digest(changes)}`, parents: [{ sha: baseSha }],
      tree: { sha: path.endsWith(newSha) ? 'd'.repeat(40) : 'c'.repeat(40) },
    };
    return { truncated: false, tree: path.endsWith('d'.repeat(40)) ? published : [unchanged] };
  }));
  assert.equal(await github.applyChanges(state, job, changes), newSha);
  for (const divergent of [
    [{ path: 'feature.txt', mode: '100644', type: 'blob', sha: 'e'.repeat(40) }, unchanged],
    [{ path: 'feature.txt', mode: '100644', type: 'blob', sha: blob },
      unchanged, { path: 'extra.txt', mode: '100644', type: 'blob', sha: 'e'.repeat(40) }],
    [{ path: 'feature.txt', mode: '100644', type: 'blob', sha: blob }],
    [{ path: 'feature.txt', mode: '100644', type: 'blob', sha: blob },
      { ...unchanged, sha: 'e'.repeat(40) }],
    [{ path: 'feature.txt', mode: '100755', type: 'blob', sha: blob }, unchanged],
  ]) {
    published = divergent;
    await assert.rejects(github.applyChanges(state, job, changes), /Published tree/);
  }
});

test('spec commit replay verifies controller-generated bytes in both the message and the tree', async () => {
  const state = publishableSpec();
  state.phase = 'coding';
  state.headSha = baseSha;
  state.feedback = 'Update notes';
  const job = startJob(state, 'code', '2026-09-08T12:00:00Z');
  const fixture = recoveryRepository(state, undefined, specPolicy);
  const change = (name: string) => ({ path: `specs/012-read-note/${name}`,
    content: readFileSync(`test/fixtures/spec/012-read-note/${name}`, 'utf8') });
  const changes = [change('spec.md'), change('plan.md')];
  const derived = [change('requirements.json'), changeRecord(state, fixture.github.repository)];
  const apply = () => fixture.github.applyChanges(state, job, changes, undefined, derived);
  await assert.rejects(fixture.github.applyChanges(state, job, [...changes, ...derived]), /Not an approved spec change/);
  await assert.rejects(fixture.github.applyChanges(state, job, changes, undefined, changes), /Not an approved spec change/);
  fixture.loseReference();
  await assert.rejects(apply(), /Lost reference acknowledgement/);
  const sha = await apply();
  const commit = fixture.commits.get(sha)!;
  assert.equal(commit.message, `SDLC ${job.id} ${digest([...changes, ...derived])}`);
  for (const item of derived) {
    const record = fixture.trees.get(commit.tree.sha)!.find(file => file.path === item.path)!;
    const original = record.sha;
    record.sha = '0'.repeat(40);
    await assert.rejects(apply(), /Published tree/);
    record.sha = original;
  }
  commit.message = `SDLC ${job.id} ${digest(changes)}`;
  await assert.rejects(apply(), /outside the active job/);
  assert.equal(fixture.commitWrites(), 1);
});

test('a manifest-only build commit replays the generated bytes and rejects a substituted tree', async () => {
  const baseline = fixtureBaseline({}, readerRecord.active, 'e'.repeat(64));
  const state = await approvedBuild(baseline, []);
  state.tasks = [{ id: 'rework', title: 'Rework', description: 'Recheck the design', requirementIds: ['REQ-012-001'],
    acceptance: ['Existing code implements the design'], completed: false, dependsOn: [] }];
  state.locks = { acquired: ['locks/build.json'], desired: ['locks/build.json'] };
  const job = startJob(state, 'code', '2026-09-08T12:00:00Z');
  const fixture = recoveryRepository(state, undefined, specPolicy);
  const { github } = fixture;
  github.buildBaseline = async () => baseline;
  github.readLock = async () => ({ owner: { kind: 'build', issueNumber: state.issueNumber, intake: 'label' }, sha: baseSha });
  const expected = buildManifest(state, baseline, baseline, []);
  const derived = { path: buildManifestPath, content: expected };
  await assert.rejects(github.applyChanges(state, job, [derived]), /protected|reserved/i);
  await assert.rejects(github.applyChanges(state, job, [], undefined, [derived]), /Invalid build manifest write/);
  fixture.loseReference();
  await assert.rejects(github.applyChanges(state, job, []), /Lost reference acknowledgement/);
  const sha = await github.applyChanges(state, job, []);
  assert.notEqual(sha, baseSha);
  assert.equal(fixture.commitWrites(), 1);
  const commit = fixture.commits.get(sha)!;
  assert.equal(commit.message, `SDLC ${job.id} ${digest([derived])}`);
  const tree = fixture.trees.get(commit.tree.sha)!;
  assert.equal(tree.length, fixture.trees.get(fixture.commits.get(baseSha)!.tree.sha)!.length + 1);
  tree.find(file => file.path === buildManifestPath)!.sha = '0'.repeat(40);
  await assert.rejects(github.applyChanges(state, job, []), /Published tree/);
});
test('publisher refuses to update a working branch that moves after commit creation', async () => {
  const { state, job } = active();
  let refReads = 0;
  let updates = 0;
  const github = new GitHub('owner/repo', policy, 'sdlc[bot]', api((method, path) => {
    if (path.includes('/git/ref/')) {
      refReads += 1;
      return { object: { sha: refReads === 1 ? baseSha : newSha } };
    }
    if (method === 'GET' && path.includes('/git/commits/')) return { tree: { sha: 'c'.repeat(40) } };
    if (method === 'GET' && path.includes('/git/trees/')) return { truncated: false, tree: [] };
    if (method === 'POST' && path.endsWith('/git/trees')) return { sha: 'd'.repeat(40) };
    if (method === 'POST' && path.endsWith('/git/commits')) return { sha: 'e'.repeat(40) };
    if (method === 'PATCH') updates += 1;
    return {};
  }));
  await assert.rejects(github.applyChanges(state, job, [{ path: 'feature.txt', content: 'Feature' }]),
    /Working branch moved/);
  assert.equal(refReads, 2);
  assert.equal(updates, 0);
});

test('publisher preserves baseline tests and refuses symlink ancestors', async () => {
  const { state, job } = active();
  for (const path of ['test/domain.test.ts', 'linked/file.ts']) {
    const github = new GitHub('owner/repo', policy, 'sdlc[bot]', api((method, route) => {
      assert.equal(method, 'GET');
      if (route.includes('/git/ref/')) return { object: { sha: baseSha } };
      if (route.includes('/git/commits/')) return { tree: { sha: 'c'.repeat(40) } };
      return { truncated: false, tree: [
        { path: 'test/domain.test.ts', type: 'blob', mode: '100644', sha: baseSha },
        { path: 'linked', type: 'blob', mode: '120000', sha: baseSha },
      ] };
    }));
    await assert.rejects(github.applyChanges(state, job, [{ path, content: 'Changed' }]), /immutable|ancestor/);
  }
});

test('publication revalidates a build against its frozen test lists, and deletes only a removable baseline test', async () => {
  const enabled = policySchema.parse({ ...policy, spec: {} });
  const tests = ['test/editable.test.ts', 'test/granted.test.ts', 'test/immutable.test.ts', 'test/retired.test.ts'];
  const tree = tests.map(path => ({ path, type: 'blob', mode: '100644', sha: digest(path).slice(0, 40) }));
  const publish = async (path: string, content: string | null) => {
    const leaf = (id: string) => `// @req ${id}\ntest('${id}', () => {});`;
    const inputs = fixtureBaseline({
      'test/editable.test.ts': leaf('REQ-012-001'),
      'test/granted.test.ts': `${leaf('REQ-012-001')}\ntest('regression', () => {});`,
      'test/immutable.test.ts': `test('regression', () => {});`,
      'test/retired.test.ts': leaf('REQ-012-002'),
    }, { 'REQ-012-001': 'd'.repeat(64), 'REQ-012-002': readerRecord.retired['REQ-012-002']! });
    const state = await approvedBuild(inputs, ['test/granted.test.ts']);
    state.locks = { acquired: ['locks/build.json'], desired: ['locks/build.json'] };
    state.tasks = [{ id: 'implement', title: 'Implement', description: 'Implement', requirementIds: ['REQ-012-001'], acceptance: ['Works'],
      completed: false, dependsOn: [] }];
    const job = startJob(state, 'code', '2026-09-08T12:00:00Z');
    const writes: { path: string; body: Record<string, unknown> }[] = [];
    const github = new GitHub('owner/repo', enabled, 'sdlc[bot]', api((method, route, body) => {
      if (method !== 'GET') writes.push({ path: route, body });
      if (route.includes('/git/ref/')) return { object: { sha: baseSha } };
      if (route.includes('/git/commits/') && method === 'GET') return { tree: { sha: 'c'.repeat(40) } };
      if (method === 'GET') return { truncated: false, tree };
      return { sha: newSha };
    }));
    github.buildBaseline = async () => inputs;
    github.readLock = async () => ({ owner: { kind: 'build', issueNumber: state.issueNumber, intake: 'label' }, sha: baseSha });
    const sha = await github.applyChanges(state, job, [{ path, content }]);
    const [agent, derived] = writes.find(write => write.path.endsWith('/git/trees'))!.body.tree as { path: string; content?: string }[];
    assert.equal(derived?.path, buildManifestPath);
    assert.equal(JSON.parse(derived!.content!).built['REQ-012-002'], undefined);
    return { sha, written: [agent] };
  };
  const deletion = /deleted only when all its requirements are retired/;
  // The automatic list, the grant and a new file make a test editable. Only a file with every requirement retired is deletable.
  for (const path of ['test/editable.test.ts', 'test/granted.test.ts', 'test/retired.test.ts', 'test/new.test.ts']) {
    assert.deepEqual(await publish(path, 'changed'), { sha: newSha, written: [{ path, mode: '100644', type: 'blob', content: 'changed' }] }, path);
  }
  assert.deepEqual(await publish('test/retired.test.ts', null),
    { sha: newSha, written: [{ path: 'test/retired.test.ts', mode: '100644', type: 'blob', sha: null }] });
  for (const path of ['test/editable.test.ts', 'test/granted.test.ts']) await assert.rejects(publish(path, null), deletion, path);
  for (const content of ['changed', null]) await assert.rejects(publish('test/immutable.test.ts', content), /immutable/, `${content}`);
});

test('publisher rejects additions whose ancestor casing differs from the source tree', async () => {
  const { state, job } = active();
  const github = new GitHub('owner/repo', policy, 'sdlc[bot]', api((method, route) => {
    assert.equal(method, 'GET');
    if (route.includes('/git/ref/')) return { object: { sha: baseSha } };
    if (route.includes('/git/commits/')) return { tree: { sha: 'c'.repeat(40) } };
    return { truncated: false, tree: [
      { path: 'lib', type: 'tree', mode: '040000', sha: baseSha },
      { path: 'lib/existing.txt', type: 'blob', mode: '100644', sha: baseSha },
    ] };
  }));
  await assert.rejects(github.applyChanges(state, job, [
    { path: 'Lib/new.txt', content: 'New' },
  ]), /different casing/);
});

test('publisher applies a validated tree to only the working branch without force', async () => {
  const { state, job } = active();
  const writes: { path: string; body: Record<string, unknown> }[] = [];
  const github = new GitHub('owner/repo', policy, 'sdlc[bot]', api((method, path, body) => {
    if (method !== 'GET') writes.push({ path, body });
    if (path.includes('/git/ref/')) return { object: { sha: baseSha } };
    if (path.includes('/git/commits/') && method === 'GET') return { tree: { sha: 'c'.repeat(40) } };
    if (method === 'GET') return { truncated: false, tree: [] };
    return { sha: newSha };
  }));
  assert.equal(await github.applyChanges(state, job, [{ path: 'feature.txt', content: 'Feature' }]), newSha);
  const update = writes.at(-1)!;
  assert.match(update.path, /refs\/heads\/agentic\/epic-123-v1$/);
  assert.equal(update.body.force, false);
  assert.equal(writes[0]!.body.base_tree, 'c'.repeat(40));
});

test('paginated comments, task markers, and links prevent duplicate side effects', async () => {
  const { state } = active();
  const dependency: typeof state.tasks[number] = {
    id: 'first', title: 'First', description: 'First', acceptance: ['Works'], dependsOn: [], issueNumber: 124, completed: false,
  };
  const dependent: typeof state.tasks[number] = {
    id: 'second', title: 'Second', description: 'Second', acceptance: ['Works'], dependsOn: ['first'], issueNumber: 125, completed: false,
  };
  state.tasks = [dependency, dependent];
  const taskMarker = `<!-- sdlc:task:${state.issueNumber}:${state.plan!.hash}:${dependency.id} -->`;
  const listComments = () => undefined;
  const listForRepo = () => undefined;
  let updates = 0;
  let creates = 0;
  let requests = 0;
  const github = new GitHub('owner/repo', policy, 'sdlc[bot]', {
    issues: {
      listComments,
      listForRepo,
      updateComment: async () => { updates += 1; return { data: {} }; },
      createComment: async () => { creates += 1; return { data: {} }; },
      create: async () => { creates += 1; throw new Error('Task should have been reused'); },
      get: async () => { throw new Error('Dependency should have been reused'); },
    },
    paginate: async (route: unknown) => {
      if (route === listComments) return [{ id: 1, body: '<!-- sdlc:status -->\nOld',
        user: { login: 'sdlc[bot]', type: 'Bot' }, created_at: '2026-09-08T12:00:00Z', updated_at: '2026-09-08T12:00:00Z' }];
      if (route === listForRepo) return [{ id: 99, number: 124, body: `${taskMarker}\nTask`, user: { login: 'sdlc[bot]' } }];
      if (String(route).endsWith('/sub_issues')) return [{ id: 99, number: 124 }];
      if (String(route).endsWith('/dependencies/blocked_by')) return [{ number: 124 }];
      throw new Error(`Unexpected pagination route: ${String(route)}`);
    },
    request: async () => { requests += 1; return { data: {} }; },
  } as unknown as Octokit);
  await github.comment(123, 'status', 'New');
  assert.equal(await github.task(state, dependency), 124);
  await github.linkTasks(state);
  assert.equal(updates, 1);
  assert.equal(creates, 0);
  assert.equal(requests, 0);
});

test('publication inspects every PR page and reuses later owned side effects', async () => {
  const state = publishable();
  const listPulls = () => { throw new Error('Direct one-page PR lookup is forbidden'); };
  const listReviews = () => undefined;
  const listChecks = () => undefined;
  let pullCreates = 0;
  let reviewCreates = 0;
  let checkCreates = 0;
  const marker = `<!-- sdlc:feature:${state.issueNumber}:${state.plan!.hash} -->`;
  const reviewMarker = `<!-- sdlc:review:${state.headSha} -->`;
  const github = new GitHub('owner/repo', policy, 'sdlc[bot]', {
    git: { getRef: async () => ({ data: { object: { sha: newSha } } }) },
    pulls: {
      list: listPulls,
      create: async () => { pullCreates += 1; throw new Error('PR should have been reused'); },
      listReviews,
      createReview: async () => { reviewCreates += 1; return { data: {} }; },
    },
    checks: { listForRef: listChecks, create: async () => { checkCreates += 1; return { data: {} }; } },
    paginate: async (route: unknown) => {
      if (route === listPulls) return [{ number: 126, state: 'open', body: `${marker}\nExisting`, user: { login: 'sdlc[bot]' } }];
      if (route === listReviews) return [{ body: `${reviewMarker}\nExisting`, user: { login: 'sdlc[bot]' } }];
      if (route === listChecks) return [{ conclusion: 'success', app: { slug: 'sdlc' } }];
      throw new Error('Unexpected pagination route');
    },
  } as unknown as Octokit);
  assert.equal(await github.publish(state), 126);
  assert.equal(pullCreates, 0);
  assert.equal(reviewCreates, 0);
  assert.equal(checkCreates, 0);
});

test('an unrelated pull request found by pagination blocks publication', async () => {
  const state = publishable();
  const listPulls = () => { throw new Error('Direct one-page PR lookup is forbidden'); };
  const github = new GitHub('owner/repo', policy, 'sdlc[bot]', {
    git: { getRef: async () => ({ data: { object: { sha: newSha } } }) },
    pulls: { list: listPulls },
    paginate: async (route: unknown) => {
      assert.equal(route, listPulls);
      return [{ number: 200, state: 'open', body: 'Unrelated', user: { login: 'someone' } }];
    },
  } as unknown as Octokit);
  await assert.rejects(github.publish(state), /unrelated pull request/);
});

const feedbackPolicy: Policy = { ...policy, prFeedback: { autoRound: true, sources: ['copilot_review', 'pipeline_codeql'],
  maxRounds: 3, settleMinutes: 60, resolveFixedBotThreads: true } };
const reviewer = 'copilot-pull-request-reviewer';
const copilot = { __typename: 'Bot', login: reviewer };
const rootComment = { author: copilot, body: 'Review text', fullDatabaseId: '4567890123', pullRequestReview: { commit: { oid: newSha } } };
const thread = { id: 'PRRT_1', commentId: 4567890123 };

function feedbackState() {
  const state = publishable();
  state.phase = 'pr_open';
  state.prNumber = 126;
  beginFeedback(state, feedbackPolicy, 1, 'auto', '2026-09-08T12:00:00Z');
  return state;
}

function featurePull(state: Lifecycle) {
  return { number: 126, node_id: 'PR_126', user: { login: 'sdlc[bot]' }, draft: false, state: 'open',
    body: `<!-- sdlc:feature:123:${state.plan!.hash} -->\nApproved`, base: { ref: state.baseBranch },
    head: { ref: state.branch, sha: state.headSha } };
}

test('the feedback push requires a persisted intent, an open draft and the exact registered commit on retry', async () => {
  const state = feedbackState();
  const pull = featurePull(state);
  const fixture = recoveryRepository(state, pull);
  const ref = `heads/${state.branch}`;
  fixture.refs.set(ref, newSha);
  const round = state.prFeedback!;
  await collectFindings(round, (async function* () {
    yield { thread, path: 'apps/new.js', text: 'Fix the feature' };
  })());
  state.phase = 'triaging';
  startJob(state, 'review', round.startedAt);
  state.job = undefined;
  acceptTriage(state, [{ id: 'F1', verdict: 'fix', rationale: 'Within scope', evidence: ['line 1'] }]);
  const job = startJob(state, 'code', round.startedAt);
  const changes = [{ path: 'apps/new.js', content: 'Fixed' }];
  const record = async (sha: string) => {
    assert.equal(fixture.refs.get(ref), newSha);
    round.pendingPush = { jobId: job.id, sha };
  };
  await assert.rejects(fixture.github.applyChanges(state, job, changes), /Missing feedback publication intent/);
  await assert.rejects(fixture.github.applyChanges(state, job, changes, record), /draft PR changed/);
  pull.draft = true;
  pull.body = 'Unrelated';
  await assert.rejects(fixture.github.applyChanges(state, job, changes, record), /draft PR changed/);
  assert.equal(fixture.refs.get(ref), newSha);
  pull.body = featurePull(state).body;
  await assert.rejects(fixture.github.applyChanges(state, job, changes, async () => { throw new Error('Conflict'); }), /Conflict/);
  assert.equal(fixture.refs.get(ref), newSha);
  fixture.loseReference();
  await assert.rejects(fixture.github.applyChanges(state, job, changes, record), /Lost reference/);
  const pushed = fixture.refs.get(ref)!;
  assert.equal(pushed, round.pendingPush!.sha);
  const writes = fixture.commitWrites();
  assert.equal(await fixture.github.applyChanges(state, job, changes, record), pushed);
  assert.equal(fixture.commitWrites(), writes);
  round.pendingPush!.jobId = '123-99';
  await assert.rejects(fixture.github.applyChanges(state, job, changes, record), /Feature PR head changed/);
  round.pendingPush = undefined;
  await assert.rejects(fixture.github.applyChanges(state, job, changes, record), /Feature PR head changed/);
});

test('Copilot polling needs both a bot review and a completed check on this head, and requests only when absent', async () => {
  const state = feedbackState();
  const user = { type: 'Bot', login: `${reviewer}[bot]` };
  const review = { user, commit_id: newSha, state: 'COMMENTED', body: 'Overview is not a finding' };
  const check = { name: reviewer, status: 'completed', head_sha: newSha };
  let reviews = [{ ...review, commit_id: baseSha }, { ...review, user: { ...user, type: 'User' } }];
  let checks = [{ ...check, head_sha: baseSha }];
  let status = 409;
  let headers: Record<string, string> = {};
  let requests = 0;
  const github = new GitHub('control/repo', feedbackPolicy, 'sdlc[bot]', api(() => assert.fail('Unexpected control API call')),
    'auto', { id: 11, repository: 'owner/repo', api: api((method, path, _body, query) => {
      if (path === '/repos/owner/repo/pulls/126/reviews') {
        if (query.has('page')) return reviews;
        return Response.json([{ ...review, user: { ...user, login: 'other[bot]' } }], {
          headers: { link: `<https://api.github.com${path}?page=2>; rel="next"` } });
      }
      if (path === `/repos/owner/repo/commits/${newSha}/check-runs`) {
        assert.equal(query.get('check_name'), reviewer);
        return { total_count: checks.length, check_runs: checks };
      }
      assert.equal(`${method} ${path}`, 'POST /repos/owner/repo/pulls/126/copilot-code-review');
      requests += 1;
      return Response.json({ message: 'Review request' }, { status, headers });
    }) });
  assert.equal(await github.copilotReview(state, false), 'waiting');
  assert.equal(requests, 0);
  assert.equal(await github.copilotReview(state, true), 'pending');
  status = 422;
  assert.equal(await github.copilotReview(state, true), 'unavailable');
  status = 202;
  assert.equal(await github.copilotReview(state, true), 'pending');
  // Permanent refusals fall back to a human request; a rate limit is retried on the next reconciliation.
  for (const refusal of [403, 404]) {
    status = refusal;
    assert.equal(await github.copilotReview(state, true), 'unavailable');
  }
  status = 403;
  headers = { 'retry-after': '60' };
  await assert.rejects(github.copilotReview(state, true), { status: 403 });
  status = 500;
  headers = {};
  await assert.rejects(github.copilotReview(state, true), { status: 500 });
  checks = [{ ...check, status: 'in_progress' }];
  assert.equal(await github.copilotReview(state, true), 'waiting');
  reviews = [{ ...review, state: 'PENDING' }];
  checks = [check];
  assert.equal(await github.copilotReview(state, true), 'waiting');
  reviews = [review];
  checks = [{ ...check, head_sha: baseSha }, { ...check, name: 'other' }];
  assert.equal(await github.copilotReview(state, true), 'waiting');
  checks = [check];
  assert.equal(await github.copilotReview(state, true), 'complete');
  assert.equal(requests, 7);
});

test('only current open Copilot roots across all thread pages reach the finding set', async () => {
  const state = feedbackState();
  const pull = { ...featurePull(state), requested_reviewers: [{ type: 'Bot', login: `${reviewer}[bot]` }] };
  const current = { id: thread.id, path: 'apps/client.ts', line: 4, isResolved: false, isOutdated: false,
    comments: { nodes: [rootComment] } };
  const invalid = [{ ...current, isResolved: true }, { ...current, isOutdated: true }, { ...current, comments: { nodes: [] } },
    ...[{ author: null }, { author: { ...copilot, __typename: 'User' } }, { author: { ...copilot, login: 'other' } },
      { pullRequestReview: { commit: { oid: baseSha } } }].map(fields => ({
      ...current, comments: { nodes: [{ ...rootComment, ...fields }, rootComment] },
    }))];
  let head = newSha;
  const github = new GitHub('owner/repo', feedbackPolicy, 'sdlc[bot]', api((method, path, body) => {
    if (path === '/repos/owner/repo/pulls/126') return pull;
    assert.equal(`${method} ${path}`, 'POST /graphql');
    assert.match(String(body.query), /reviewThreads\(first: 100, after: \$after\)[\s\S]*comments\(first: 1\)[\s\S]*fullDatabaseId/);
    const { id, after } = body.variables as { id: string; after: string | null };
    assert.equal(id, pull.node_id);
    assert.ok(after === null || after === 'next');
    return { data: { node: { state: 'OPEN', headRefOid: head, reviewThreads: { nodes: after ? [current] : invalid,
      pageInfo: { hasNextPage: !after, endCursor: after ? null : 'next' } } } } };
  }));
  const live = await github.feedbackPull(state);
  assert.ok(live.reviewPending);
  const threads = [];
  for await (const item of github.copilotThreads(state, live)) threads.push(item);
  assert.deepEqual(threads, [{
    thread, path: current.path, line: 4, text: rootComment.body,
  }]);
  head = baseSha;
  await assert.rejects(github.copilotThreads(state, live).next(), /PR changed/);
  assert.equal(live.owned, true);
  for (const change of [() => { pull.body = 'Unrelated'; }, () => { pull.base = { ref: 'other' }; }]) {
    const original = structuredClone(pull);
    change();
    assert.equal((await github.feedbackPull(state)).owned, false);
    Object.assign(pull, original);
  }
});

test('draft and ready transitions confirm the resulting head and skip completed mutations', async () => {
  const state = feedbackState();
  const pull = featurePull(state);
  const actions: string[] = [];
  let head = newSha;
  // Simulates an outside push that lands after the ready check but before the mutation.
  let pushDuringMutation = false;
  let refuseRollback = false;
  const github = new GitHub('owner/repo', feedbackPolicy, 'sdlc[bot]', api((_method, path, body) => {
    if (path.endsWith('/pulls/126')) return pull;
    assert.equal(path, '/graphql');
    assert.deepEqual(body.variables, { id: pull.node_id });
    const action = /(?:convertPullRequestToDraft|markPullRequestReadyForReview)/.exec(String(body.query))?.[0];
    if (!action) {
      actions.push('check');
      return { data: { node: { state: 'OPEN', headRefOid: head } } };
    }
    actions.push(action);
    if (pushDuringMutation) head = baseSha;
    pull.draft = action === 'convertPullRequestToDraft' && !refuseRollback;
    return { data: { [action]: { pullRequest: { isDraft: pull.draft, headRefOid: head } } } };
  }));
  for (const draft of [true, true, false, false]) await github.setDraft(await github.feedbackPull(state), draft);
  assert.deepEqual(actions, ['convertPullRequestToDraft', 'check', 'markPullRequestReadyForReview']);
  head = baseSha;
  await assert.rejects(github.setDraft(await github.feedbackPull(state), true), /not confirmed/);
  head = newSha;
  const gated = await github.feedbackPull(state);
  head = baseSha;
  actions.length = 0;
  await assert.rejects(github.setDraft(gated, false), /head changed before the ready transition/);
  assert.deepEqual(actions, ['check']);
  head = newSha;
  pushDuringMutation = true;
  actions.length = 0;
  await assert.rejects(github.setDraft(gated, false), /not confirmed/);
  assert.deepEqual(actions, ['check', 'markPullRequestReadyForReview', 'convertPullRequestToDraft']);
  assert.equal(pull.draft, true);
  head = newSha;
  refuseRollback = true;
  await assert.rejects(github.setDraft(gated, false), /draft rollback was not confirmed/);
  assert.equal(pull.draft, false);
});

test('replies use the original bot comment ID after the fix, and only the controller marker deduplicates a retry', async () => {
  const state = feedbackState();
  state.headSha = 'c'.repeat(40);
  const marker = '<!-- sdlc:feedback:r1:PRRT_1 -->';
  const root = structuredClone(rootComment);
  const pullRequest = { state: 'OPEN', number: 126, headRefOid: state.headSha };
  const replies = [{ author: { __typename: 'User', login: 'sdlc' }, body: marker },
    { author: { __typename: 'Bot', login: 'other' }, body: marker }];
  let resolved = false;
  let resolutions = 0;
  let unresolutions = 0;
  let refuseReopen = false;
  let resolvedBy: { login: string } | null = null;
  let missing: 'error' | 'null' | 'forbidden' | undefined;
  // Simulates an outside push that lands after the reply check but before the resolution.
  let resolutionHead: string | undefined;
  const github = new GitHub('owner/repo', feedbackPolicy, 'sdlc[bot]', api((method, path, body) => {
    assert.equal(method, 'POST');
    if (path === '/repos/owner/repo/pulls/126/comments/4567890123/replies') {
      assert.equal(body.body, `${marker}\nFixed`);
      replies.push({ author: { __typename: 'Bot', login: 'sdlc' }, body: String(body.body) });
      return Response.json({ message: 'Lost acknowledgement' }, { status: 502 });
    }
    assert.equal(path, '/graphql');
    if (String(body.query).includes('unresolveReviewThread')) {
      unresolutions += 1;
      resolved = refuseReopen;
      return { data: { unresolveReviewThread: { thread: { isResolved: resolved } } } };
    }
    if (String(body.query).includes('resolvedBy')) {
      return { data: { node: { isResolved: resolved, resolvedBy, pullRequest: { id: 'PR_126' }, comments: { nodes: [root] } } } };
    }
    if (String(body.query).includes('resolveReviewThread')) {
      assert.deepEqual(body.variables, { id: thread.id });
      resolutions += 1;
      resolved = true;
      return { data: { resolveReviewThread: { thread: { isResolved: true,
        pullRequest: { ...pullRequest, headRefOid: resolutionHead ?? pullRequest.headRefOid } } } } };
    }
    const { id, after } = body.variables as { id: string; after: string | null };
    assert.equal(id, thread.id);
    if (missing === 'null') return { data: { node: null } };
    if (missing) {
      const type = missing === 'error' ? 'NOT_FOUND' : 'FORBIDDEN';
      return { data: { node: null }, errors: [{ type, path: ['node'], message: 'Could not resolve to a node' }] };
    }
    return { data: { node: { repository: { nameWithOwner: 'owner/repo' }, pullRequest, isResolved: resolved, isOutdated: true,
      comments: { nodes: after ? replies : [root], pageInfo: { hasNextPage: !after, endCursor: after ? null : 'next' } } } } };
  }));
  await assert.rejects(github.respondToThread(state, thread, 'Fixed', true), { status: 502 });
  assert.equal(resolutions, 0);
  assert.deepEqual(await github.respondToThread(state, thread, 'Fixed', false), { replied: true, resolved: false });
  assert.equal(resolutions, 0);
  resolutionHead = baseSha;
  await assert.rejects(github.respondToThread(state, thread, 'Fixed', true), /head changed before thread resolution/);
  assert.deepEqual([resolutions, unresolutions, resolved], [1, 1, false]);
  refuseReopen = true;
  let recorded = false;
  await assert.rejects(github.respondToThread(state, thread, 'Fixed', true, async () => { recorded = true; }),
    /reopening was not confirmed/);
  assert.ok(recorded);
  refuseReopen = false;
  const pull = { id: 'PR_126', headSha: baseSha, disposition: 'open' as const, draft: false, reviewPending: false, owned: true };
  resolvedBy = { login: 'maintainer' };
  await github.retryReopen(pull, thread);
  assert.ok(resolved);
  resolvedBy = null;
  await github.retryReopen(pull, thread);
  await github.retryReopen(pull, thread);
  assert.deepEqual([unresolutions, resolved], [3, false]);
  resolutionHead = undefined;
  assert.deepEqual(await github.respondToThread(state, thread, 'Fixed', true), { replied: true, resolved: true });
  assert.deepEqual(await github.respondToThread(state, thread, 'Fixed', true), { replied: true, resolved: true });
  assert.equal(replies.length, 3);
  assert.equal(resolutions, 3);
  const skipped = { replied: false, resolved: false, skipped: true };
  root.author.__typename = 'User';
  assert.deepEqual(await github.respondToThread(state, thread, 'Fixed', true), skipped);
  root.author = copilot;
  root.fullDatabaseId = '1';
  assert.deepEqual(await github.respondToThread(state, thread, 'Fixed', true), skipped);
  root.fullDatabaseId = rootComment.fullDatabaseId;
  for (const mode of ['error', 'null'] as const) {
    missing = mode;
    assert.deepEqual(await github.respondToThread(state, thread, 'Fixed', true), skipped);
  }
  missing = 'forbidden';
  await assert.rejects(github.respondToThread(state, thread, 'Fixed', true), /Could not resolve/);
  missing = undefined;
  pullRequest.headRefOid = baseSha;
  await assert.rejects(github.respondToThread(state, thread, 'Fixed', true), /binding changed/);
  assert.equal(replies.length, 3);
});

test('publication keeps the original PR body and attaches the feedback summary and check only to the gated draft head', async () => {
  const state = publishable();
  const pull = featurePull(state);
  const reviews: Record<string, unknown>[] = [];
  const checks: Record<string, unknown>[] = [];
  let created = 0;
  const github = new GitHub('owner/repo', feedbackPolicy, 'sdlc[bot]', api((method, path, body) => {
    if (path.includes('/git/ref/')) return { object: { sha: state.headSha } };
    if (path.endsWith('/issues/123')) return { title: 'Feature', user: { login: 'requester' }, state: 'open', labels: [] };
    if (path.endsWith('/pulls')) {
      if (method === 'GET') return created ? [pull] : [];
      created += 1;
      pull.body = String(body.body);
      return pull;
    }
    if (path.endsWith('/pulls/126/reviews')) {
      if (method === 'GET') return reviews;
      reviews.push({ ...body, user: pull.user });
      return { id: reviews.length };
    }
    if (path.endsWith('/check-runs')) {
      const current = checks.filter(check => check.head_sha === state.headSha);
      if (method === 'GET') return { total_count: current.length, check_runs: current };
      checks.push({ ...body, app: { slug: 'sdlc' } });
      return { ...checks.at(-1), id: checks.length, status: 'in_progress' };
    }
    assert.fail(`${method} ${path}`);
  }));
  state.prNumber = await github.publish(state);
  const body = pull.body;
  assert.match(body, new RegExp(`Reviewed commit at PR creation: .${newSha}`));
  state.phase = 'pr_open';
  beginFeedback(state, feedbackPolicy, 1, 'auto', '2026-09-08T12:00:00Z');
  const scan = state.evidence[0]!;
  scan.jobId = '123-1';
  scan.advisories = { omitted: 0, diagnostics: [{ ruleId: 'js/rule', path: 'apps/file.ts', level: 'warning',
    securitySeverity: 3.1, message: 'Closes #456\n<!-- sdlc:review:forged -->' }] };
  await collectFindings(state.prFeedback!, undefined, scan);
  state.phase = 'triaging';
  startJob(state, 'review', '2026-09-08T12:01:00Z');
  state.job = undefined;
  const evidence = state.evidence;
  acceptTriage(state, [{ id: 'F1', verdict: 'fix', rationale: 'Within scope', evidence: ['line 1'] }]);
  state.phase = 'publishing';
  recordChange(state, 'c'.repeat(40));
  state.prFeedback!.repairJobId = '123-3';
  await assert.rejects(github.publish(state), /Missing current scan/);
  state.evidence = evidence.map(item => ({ ...item, sha: state.headSha }));
  await assert.rejects(github.publish(state), /original draft PR/);
  pull.draft = true;
  await assert.rejects(github.publish(state), /original draft PR/);
  pull.head.sha = state.headSha;
  pull.number = 127;
  await assert.rejects(github.publish(state), /original draft PR/);
  pull.number = 126;
  await assert.rejects(github.publish(state), /completion check was not confirmed/);
  assert.equal(await github.publish(state), 126);
  assert.equal(await github.publish(state), 126);
  assert.equal(created, 1);
  assert.equal(pull.body, body);
  assert.deepEqual(reviews.map(item => item.commit_id), [newSha, state.headSha]);
  assert.equal(reviews[1]!.event, 'COMMENT');
  assert.match(String(reviews[1]!.body), /PR feedback r1[\s\S]*F1 \(js\/rule, apps\/file.ts\).+fix.+123-3/);
  assert.doesNotMatch(String(reviews[1]!.body), /Closes #456|<!-- sdlc:review:forged/);
  assert.deepEqual(checks.map(item => [item.head_sha, item.name, item.conclusion]),
    [newSha, state.headSha].map(sha => [sha, 'SDLC / Complete', 'success']));
});

test('publication bounds the complete PR body and links full oversized records', async () => {
  const state = publishable();
  const decisionGrants = Array.from({ length: 100 }, (_, index) => ({
    id: `DEC-${String(index + 1).padStart(3, '0')}`,
    question: 'Select a compatible adapter',
    options: [{ id: 'adapter-a', description: 'Use the existing adapter' },
      { id: 'adapter-b', description: 'Use the fallback adapter' }],
    selectionCriteria: ['Prefer the adapter already used by adjacent code'],
  }));
  state.plan = makePlan('Fixes #455. '.repeat(2_000), 0, {
    allowTaskSplits: false, vendorSecurityPatches: [], dependencies: [], decisionGrants,
  });
  state.approval = approvePlan({ phase: 'awaiting_approval', plan: state.plan, version: 1,
    authorized: true, actor: 'requester', commentId: 1, at: '2026-09-08T12:00:00Z' });
  state.decisionHistory = decisionGrants.map((grant, index) => ({
    grantId: grant.id, optionId: 'adapter-a', rationale: 'Fixes #455. '.repeat(180),
    evidence: Array.from({ length: 6 }, () => 'Resolves #455. '.repeat(65)),
    job: { id: `123-${index + 1}`, stage: 'code', inputSha: baseSha, controlSha: baseSha,
      planHash: state.plan!.hash, createdAt: '2026-09-08T12:00:00Z', runId: index + 1,
      taskId: 'feature', attempt: 1 },
    decidedAt: '2026-09-08T12:05:00Z',
  }));
  state.evidence = ['scan', 'security', 'test', 'validate', 'document', 'review'].map((stage, index) => ({
    stage: stage as 'scan' | 'security' | 'test' | 'validate' | 'document' | 'review',
    sha: newSha, jobId: `123-${stage}`, runId: index + 20, summary: 'Closes #455. '.repeat(990),
  }));
  let pullBody = '';
  const github = new GitHub('owner/repo', policy, 'sdlc[bot]', api((method, path, body) => {
    if (path.includes('/git/ref/')) return { object: { sha: newSha } };
    if (path.endsWith('/issues/123')) return { title: 'Feature', body: 'Request', user: { login: 'requester' }, state: 'open', labels: [] };
    if (path.endsWith('/pulls')) {
      if (method === 'GET') return [];
      pullBody = String(body.body);
      return { number: 126 };
    }
    if (path.endsWith('/reviews')) return method === 'GET' ? [] : { id: 1 };
    if (path.endsWith('/check-runs')) return method === 'GET' ? { total_count: 0, check_runs: [] } : { id: 1 };
    throw new Error(`Unexpected request: ${method} ${path}`);
  }));

  assert.equal(await github.publish(state), 126);
  assert.ok(Buffer.byteLength(pullBody, 'utf8') <= 60_000);
  assert.match(pullBody, /Full approved plan and approval record/);
  assert.match(pullBody, /Full decision rationale and evidence in the issue timeline/);
  assert.match(pullBody, /Full report and evidence/);
  assert.ok(pullBody.includes('(https://github.com/owner/repo/issues/123)'));
  assert.match(pullBody, /Agent reviews are advisory/);
  assert.match(pullBody, /Fixes issue #455/);
});

test('final PR, advisory review, and commit check are idempotent and reference the reviewed SHA', async () => {
  const state = publishable();
  state.spend.models = ['claude-sonnet-4.6', 'gpt-5.4'];
  state.plan = makePlan('Approved plan. Fixes #455.', 0, { allowTaskSplits: false, vendorSecurityPatches: [], dependencies: [],
    decisionGrants: [{ id: 'DEC-001', question: 'Select an adapter',
      options: [{ id: 'adapter-a', description: 'Existing adapter' }, { id: 'adapter-b', description: 'Fallback adapter' }],
      selectionCriteria: ['Prefer existing use'] }] });
  state.approval = approvePlan({ phase: 'awaiting_approval', plan: state.plan, version: 1,
    authorized: true, actor: 'requester', commentId: 1, at: '2026-09-08T12:00:00Z' });
  state.decisionHistory = [{ grantId: 'DEC-001', optionId: 'adapter-a',
    rationale: 'Existing code already uses the adapter', evidence: ['src/client.ts imports adapter-a'],
    job: { id: '123-1', stage: 'code', inputSha: baseSha, controlSha: baseSha, planHash: state.plan.hash,
      createdAt: '2026-09-08T12:00:00Z', runId: 77, taskId: 'feature', attempt: 1 },
    decidedAt: '2026-09-08T12:05:00Z' }];
  state.evidence = ['scan', 'security', 'test', 'validate', 'document', 'review'].map(stage => ({
    stage: stage as 'scan' | 'security' | 'test' | 'validate' | 'review', sha: newSha,
    jobId: `123-${stage}`, runId: 1, summary: 'Verified. Closes owner/repo#456.',
  }));
  state.pendingCosts = [{ job: { id: '123-9', stage: 'code', inputSha: baseSha, controlSha: baseSha,
    planHash: state.plan.hash, createdAt: '2026-09-08T12:00:00Z' }, expiresAt: '2026-09-08T13:30:00Z' }];
  const pulls: Record<string, unknown>[] = [];
  const reviews: Record<string, unknown>[] = [];
  const checks: Record<string, unknown>[] = [];
  const github = new GitHub('owner/repo', policy, 'sdlc[bot]', api((method, path, body) => {
    if (path.includes('/git/ref/')) return { object: { sha: newSha } };
    if (path.endsWith('/issues/123')) return { title: 'Feature', body: 'Request', user: { login: 'requester' }, state: 'open', labels: [] };
    if (path.endsWith('/pulls')) {
      if (method === 'GET') return pulls;
      pulls.push({ ...body, number: 126, state: 'open', user: { login: 'sdlc[bot]' } });
      return { number: 126 };
    }
    if (path.endsWith('/reviews')) {
      if (method === 'GET') return reviews;
      reviews.push({ ...body, user: { login: 'sdlc[bot]' } });
      return { id: 1 };
    }
    if (path.endsWith('/check-runs')) {
      if (method === 'GET') return { total_count: checks.length, check_runs: checks };
      checks.push({ ...body, app: { slug: 'sdlc' } });
      return { id: 1 };
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  }));
  assert.equal(await github.publish(state), 126);
  const snapshot = String(pulls[0]!.body);
  assert.match(snapshot, /## Delegated decisions/);
  assert.match(snapshot, /DEC-001.*adapter-a/);
  assert.match(snapshot, /Select an adapter: Existing adapter/);
  assert.match(snapshot, /Existing code already uses the adapter/);
  assert.match(snapshot, /Decision run 77/);
  delete state.pendingCosts;
  state.spend.credits += 42;
  state.spend.models.push('later-observed-model');
  const changedConfiguration = new GitHub('owner/repo', { ...policy, maxJobCredits: 575 },
    'sdlc[bot]', github.api, 'later-model');
  assert.equal(await changedConfiguration.publish(state), 126);
  assert.equal(pulls.length, 1);
  assert.equal(pulls[0]!.head, state.branch);
  assert.equal(pulls[0]!.base, 'main');
  assert.equal(pulls[0]!.draft, false);
  assert.match(String(pulls[0]!.body), /Closes #123/);
  assert.match(String(pulls[0]!.body), /Fixes issue #455/);
  assert.match(String(pulls[0]!.body), /Closes issue owner\/repo#456/);
  assert.doesNotMatch(String(pulls[0]!.body), /earlier costs unavailable/);
  const cost = String(pulls[0]!.body).split('## Cost\n\n')[1]!.split('\n\n## Evidence')[0]!;
  assert.deepEqual(JSON.parse(/```json\n([\s\S]*?)\n```/.exec(cost)![1]!), {
    SDLC_MODEL: 'auto', SDLC_AIC_CREDIT_LIMIT: 250,
  });
  assert.match(cost, /Configuration at PR creation/);
  assert.match(cost, /not a resolved per-run model/);
  assert.match(cost, /each inference job, not each turn/);
  assert.match(cost, /earlier runs may have used different settings/);
  assert.match(cost, /Observed agent models:\*\* `claude-sonnet-4\.6`, `gpt-5\.4`/);
  assert.match(cost, /Multiple models may be observed, including with auto selection/);
  assert.match(cost, /Missing\/legacy runs and separate detection inference are not covered/);
  assert.match(cost, /not a billing breakdown/);
  assert.doesNotMatch(cost, /later-observed-model/);
  assert.match(cost, /Cost snapshot at PR creation/);
  assert.match(cost, /Pending cost collection:\*\* 1 job\(s\) are excluded from these totals/);
  const lifecycleLink = /\[Lifecycle status\]\(([^)]+)\)/.exec(cost)?.[1];
  assert.equal(lifecycleLink, 'https://github.com/owner/repo/issues/123');
  assert.equal(String(pulls[0]!.body), snapshot, 'Later costs and configuration cannot rewrite the original PR snapshot');
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0]!.event, 'COMMENT');
  assert.equal(reviews[0]!.commit_id, newSha);
  assert.match(String(reviews[0]!.body), /Closes issue owner\/repo#456/);
  assert.equal(checks.length, 1);
  assert.equal(checks[0]!.head_sha, newSha);
  pulls[0]!.state = 'closed';
  await assert.rejects(github.publish(state), /already closed/);
});

test('a build tag is annotated, refuses conflicts and reuses a tag after a lost ref response', async () => {
  const tagged = policySchema.parse({ ...policy, spec: { build: { tag: true } } });
  let object = newSha;
  let ref: string | undefined;
  let creates = 0;
  let references = 0;
  const mock = api((method, path, body) => {
    if (path.endsWith('/git/ref/tags/build/release_1')) return ref ?
      { object: { sha: ref, type: 'tag' } } : Response.json({ message: 'Not found' }, { status: 404 });
    if (path.endsWith('/git/tags') && method === 'POST') {
      assert.equal(body.tag, 'build/release_1');
      assert.equal(body.object, newSha);
      assert.equal(body.type, 'commit');
      assert.deepEqual(body.tagger, { name: 'sdlc[bot]', email: 'sdlc@users.noreply.github.com', date: '2026-09-10T12:00:00Z' });
      creates++;
      return { sha: baseSha };
    }
    if (path.endsWith(`/git/commits/${newSha}`)) return { sha: newSha, committer: { date: '2026-09-10T12:00:00Z' } };
    if (path.endsWith('/git/refs') && method === 'POST') {
      assert.equal(body.ref, 'refs/tags/build/release_1');
      ref = String(body.sha);
      references++;
      throw new Error('Tag ref response lost');
    }
    if (path.endsWith(`/git/tags/${baseSha}`)) return { tag: 'build/release_1', object: { sha: object, type: 'commit' } };
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  const github = new GitHub('owner/repo', tagged, 'sdlc[bot]', mock);
  for (const invalid of ['release/1', 'a'.repeat(41), 'a..b']) {
    await assert.rejects(github.releaseBuildTag(invalid, newSha), /Invalid or disabled/);
  }
  await assert.rejects(new GitHub('owner/repo', specPolicy, 'sdlc[bot]', mock).releaseBuildTag('release_1', newSha), /disabled/);
  await assert.rejects(github.releaseBuildTag('release_1', newSha), /Tag ref response lost/);
  assert.equal(await github.releaseBuildTag('release_1', newSha), 'complete');
  object = baseSha;
  assert.equal(await github.releaseBuildTag('release_1', newSha), 'conflict');
  assert.deepEqual([creates, references], [1, 1]);
});

test('a maximum-scope build reuses an interrupted publication and credits only the same gated manifest', async () => {
  const baseline = fixtureBaseline();
  const ids = Array.from({ length: 100 }, (_, i) => `REQ-012-${String(i + 1).padStart(3, '0')}`);
  const path = 'specs/012-read-note/spec.md';
  const spec = baseline.files.get(path)!;
  const block = spec.slice(spec.indexOf('#### REQ-012-001'), spec.indexOf('## Success Criteria'));
  baseline.files.set(path, spec.replace(block, ids.map(id => block.replace('REQ-012-001', id)).join('')));
  baseline.files.set('specs/012-read-note/requirements.json', JSON.stringify(deriveRequirements(baseline.files)['012'], null, 2) + '\n');
  const specChange = publishableSpec();
  const record = changeRecord(specChange, 'owner/repo');
  baseline.files.set(record.path, record.content);
  const mergeSha = 'f'.repeat(40);
  const included = { ...specChange, issueNumber: 124, phase: 'merged' as const, spec: { ...specChange.spec!, mergeSha } };
  const includedRecord = changeRecord(included, 'owner/repo');
  baseline.files.set(includedRecord.path, includedRecord.content);
  const state = await approvedBuild(baseline, []);
  state.plan!.body = 'Review the complete candidate. é🙂\n'.repeat(650);
  state.approval!.planHash = state.plan!.hash = planHash(state.plan!);
  state.locks = { acquired: ['locks/build.json'], desired: ['locks/build.json'] };
  const bytes = buildManifest(state, baseline, baseline, []);
  const code = 'apps/reader.js';
  const tests = 'test/reader.test.ts';
  baseline.source = new Map([...baseline.source, ...[code, tests].map(name =>
    [name, { type: 'blob', mode: '100644', size: 10, sha: baseSha }] as const)]);
  const candidate = { ...baseline, sha: newSha, files: new Map(baseline.files).set(buildManifestPath, bytes),
    source: new Map(baseline.source).set(buildManifestPath, { type: 'blob', mode: '100644', size: Buffer.byteLength(bytes), sha: newSha }) };
  state.headSha = newSha;
  state.phase = 'publishing';
  state.tasks = [{ id: 'implement', title: 'Implement', description: 'Implement the approved scope', requirementIds: ids,
    acceptance: ['Pass all tests'], completed: true, dependsOn: [] }];
  state.buildOutput = { headSha: newSha, manifestHash: manifestHash(bytes)! };
  state.publishIntent = { branch: state.branch, headSha: state.headSha };
  state.evidence = (['scan', 'security', 'test', 'validate', 'document', 'review'] as const).map((stage, i) => ({
    stage, kind: 'build', specHash: frozenBuild(state).specHash, sha: newSha, jobId: `7-${i + 1}`, runId: i + 1,
    summary: 'Complete. é🙂 '.repeat(350),
    ...(stage === 'validate' ? { traceability: { buildHash: buildHash(frozenBuild(state)), planHash: state.plan!.hash,
      tests: Object.fromEntries(ids.map(id => [id, [{ path: tests, name: [id] }]])) } } : {}),
    ...(stage === 'review' ? { trace: Object.fromEntries(ids.map(id => [id, { code: [code], tests: [tests] }])) } : {}),
  }));
  const pulls: Record<string, unknown>[] = [];
  const reviews: Record<string, unknown>[] = [];
  const checks: Record<string, unknown>[] = [];
  let mergedBytes = bytes;
  let interrupt = 'pull';
  let lockIssue = 7;
  const lost = (step: string) => {
    if (interrupt === step) throw new Error(`Lost ${step} acknowledgement`);
  };
  const repo = { full_name: 'owner/repo' };
  const github = new GitHub(repo.full_name, specPolicy, 'sdlc[bot]', api((method, path, body) => {
    if (path.endsWith(`/git/ref/heads/${state.branch}`)) return { object: { sha: newSha } };
    if (path.endsWith('/git/ref/heads/main')) return { object: { sha: baseSha } };
    if (path.endsWith('/issues/7')) return { title: 'Build', user: { login: 'maintainer' }, state: 'open', labels: [] };
    if (path.endsWith('/pulls')) {
      if (method === 'GET') return pulls;
      pulls.push({ ...body, number: 126, state: 'open', user: { login: 'sdlc[bot]' },
        head: { ref: state.branch, sha: newSha, repo }, base: { ref: 'main', repo } });
      lost('pull');
      return pulls[0];
    }
    if (path.endsWith('/reviews')) {
      if (method === 'GET') return reviews;
      reviews.push({ ...body, user: { login: 'sdlc[bot]' } });
      lost('review');
      return reviews[0];
    }
    if (path.endsWith('/check-runs')) {
      if (method === 'GET') return { total_count: checks.length, check_runs: checks };
      checks.push({ ...body, app: { slug: 'sdlc' } });
      lost('check');
      return checks[0];
    }
    if (path.endsWith('/pulls/126')) return pulls[0];
    if (path.endsWith(`/git/commits/${mergeSha}`)) return { sha: mergeSha };
    throw new Error(`Unexpected request: ${method} ${path}`);
  }));
  github.readLock = async () => ({ owner: { kind: 'build', issueNumber: lockIssue, intake: 'label' }, sha: baseSha });
  github.buildBaseline = async ({ sha }) => sha === baseSha ? baseline : sha === newSha ? candidate :
    { ...candidate, sha, files: new Map(candidate.files).set(buildManifestPath, mergedBytes) };
  github.load = async number => number === specChange.issueNumber ? { state: specChange } :
    number === included.issueNumber ? { state: included } : undefined;
  await assert.rejects(github.publish(state, baseSha), /Lost pull/);
  const body = String(pulls[0]!.body);
  assert.ok(Buffer.byteLength(body, 'utf8') < 60_000);
  assert.match(body, /REQ-012-100 \| Add/);
  assert.doesNotMatch(body, /#123/);
  assert.match(body, /#124/);
  const valid = { ...structuredClone(pulls[0]), body: body.replace('sdlc:build:', 'sdlc:spec_change:') };
  const original = pulls[0];
  pulls[0] = valid;
  await assert.rejects(github.findPublication(state), /Uncertain publication/);
  pulls[0] = original!;
  lockIssue = 8;
  await assert.rejects(github.publish(state, baseSha), /exclusive build lock/);
  lockIssue = 7;
  for (const step of ['review', 'check']) {
    interrupt = step;
    assert.equal(await github.findPublication(state), 126);
    await assert.rejects(github.publish(state, baseSha), new RegExp(`Lost ${step}`));
  }
  interrupt = '';
  assert.equal(await github.publish(state, baseSha), 126);
  assert.deepEqual([pulls.length, reviews.length, checks.length], [1, 1, 1]);
  assert.match(String((checks[0]!.output as { summary: string }).summary), /REQ-012-100 \| Add/);
  assert.equal(checks[0]!.head_sha, newSha);
  state.prNumber = 126;
  const merged = { ...pulls[0], merged: true, state: 'closed', merge_commit_sha: mergeSha };
  pulls[0] = merged;
  assert.equal((await github.feedbackPull(state)).buildManifestMatches, true);
  mergedBytes += '\n';
  assert.equal((await github.feedbackPull(state)).buildManifestMatches, false);
  pulls[0] = { ...merged, head: { ref: state.branch, sha: 'd'.repeat(40), repo } };
  assert.equal((await github.feedbackPull(state)).mergeSha, undefined);
});

test('the first empty coding result of a retirement-only or modified-only build commits only the manifest', async () => {
  const cases = [['retirement', { ...readerRecord.active, ...readerRecord.retired }, 'REQ-012-002', 'retired'],
    ['modified', { 'REQ-012-001': 'd'.repeat(64) }, 'REQ-012-001', 'modified']] as const;
  for (const [name, built, id, kind] of cases) {
    const baseline = fixtureBaseline({}, built);
    const state = await approvedBuild(baseline, []);
    assert.deepEqual(frozenBuild(state).scope, { added: [], modified: [], retired: [], rework: [], [kind]: [id] }, name);
    state.tasks = [{ id: 'task', title: 'Task', description: 'Confirm the existing code', requirementIds: [id],
      acceptance: ['The scope is met'], completed: false, dependsOn: [] }];
    state.locks = { acquired: ['locks/build.json'], desired: ['locks/build.json'] };
    const job = startJob(state, 'code', '2026-09-08T12:00:00Z');
    const fixture = recoveryRepository(state, undefined, specPolicy);
    fixture.github.buildBaseline = async () => baseline;
    fixture.github.readLock = async () => ({ owner: { kind: 'build', issueNumber: state.issueNumber, intake: 'label' }, sha: baseSha });
    const expected = buildManifest(state, baseline, baseline, []);
    assert.equal(JSON.parse(expected).built[id], kind === 'retired' ? undefined : readerRecord.active[id], name);
    const sha = await fixture.github.applyChanges(state, job, []);
    assert.notEqual(sha, baseSha, name);
    const commit = fixture.commits.get(sha)!;
    assert.equal(commit.message, `SDLC ${job.id} ${digest([{ path: buildManifestPath, content: expected }])}`, name);
    const written = fixture.trees.get(commit.tree.sha)!.find(file => file.path === buildManifestPath)!;
    assert.equal(written.sha, createHash('sha1').update(`blob ${Buffer.byteLength(expected)}\0${expected}`).digest('hex'), name);
    assert.equal(fixture.commitWrites(), 1, name);
    // A later empty result and an empty feedback repair never write.
    state.buildOutput = { headSha: baseSha, manifestHash: manifestHash(expected)! };
    await assert.rejects(fixture.github.applyChanges(state, job, []), /Invalid build manifest write/, name);
    state.buildOutput = undefined;
    state.prNumber = 126;
    await assert.rejects(fixture.github.applyChanges(state, job, []), /Invalid build manifest write/, name);
    assert.equal(fixture.commitWrites(), 1, name);
  }
});

test('a build PR feedback repair regenerates the manifest on the original draft and republishes it without a second PR', async () => {
  const settings = policySchema.parse({ ...specPolicy, prFeedback: { autoRound: false, sources: ['copilot_review'], maxRounds: 2,
    resolveFixedBotThreads: false } });
  const baseline = fixtureBaseline({}, { 'REQ-012-001': 'd'.repeat(64) });
  const state = await approvedBuild(baseline, []);
  const id = 'REQ-012-001';
  const code = 'apps/reader.js';
  const tests = 'test/reader.test.ts';
  state.tasks = [{ id: 'implement', title: 'Implement', description: 'Implement', requirementIds: [id], acceptance: ['Works'],
    completed: false, dependsOn: [] }];
  state.locks = { acquired: ['locks/build.json'], desired: ['locks/build.json'] };
  const repo = { full_name: 'owner/repo' };
  const pull = { number: 126, node_id: 'PR_126', user: { login: 'sdlc[bot]' }, draft: true, state: 'open',
    body: `<!-- sdlc:build:${state.issueNumber}:${state.plan!.hash} -->\nApproved`,
    base: { ref: 'main', repo }, head: { ref: state.branch, sha: '', repo } };
  const fixture = recoveryRepository(state, pull as unknown as ReturnType<typeof featurePull>, settings);
  const { github } = fixture;
  const files = new Map<string, Map<string, string>>([[baseSha, baseline.files]]);
  github.buildBaseline = async ({ sha }) => ({ ...baseline, sha, files: files.get(sha) ?? baseline.files });
  github.readLock = async () => ({ owner: { kind: 'build', issueNumber: state.issueNumber, intake: 'label' }, sha: baseSha });
  // The gated head of the open PR, with its controller-generated manifest.
  const first = startJob(state, 'code', '2026-09-08T12:00:00Z');
  const gated = await github.applyChanges(state, first, [{ path: code, content: 'first' }]);
  const gatedManifest = buildManifest(state, baseline, baseline, [{ path: code, content: 'first' }]);
  files.set(gated, new Map(baseline.files).set(buildManifestPath, gatedManifest));
  state.job = undefined;
  state.tasks[0]!.completed = true;
  recordChange(state, gated);
  state.buildOutput = { headSha: gated, manifestHash: manifestHash(gatedManifest)! };
  state.phase = 'pr_open';
  state.prNumber = 126;
  pull.head.sha = gated;
  beginFeedback(state, settings, 1, { actor: 'maintainer', commentId: 9, at: '2026-09-08T12:10:00Z' }, '2026-09-08T12:10:00Z');
  const round = state.prFeedback!;
  await collectFindings(round, (async function* () { yield { thread, path: code, text: 'Handle a blank note' }; })());
  state.phase = 'triaging';
  startJob(state, 'review', round.startedAt);
  state.job = undefined;
  acceptTriage(state, [{ id: 'F1', verdict: 'fix', rationale: 'Within scope', evidence: ['line 1'] }]);
  const job = startJob(state, 'code', round.startedAt);
  const changes = [{ path: code, content: 'fixed' }];
  const record = async (sha: string) => { round.pendingPush = { jobId: job.id, sha }; };
  for (const [change, refusal] of [
    [() => { round.status = 'replying'; }, () => { round.status = 'repairing'; }],
    [() => { state.publishIntent = { branch: state.branch, headSha: gated }; }, () => { delete state.publishIntent; }],
    [() => { state.buildOutput = undefined; }, () => { state.buildOutput = { headSha: gated, manifestHash: manifestHash(gatedManifest)! }; }],
  ] as const) {
    change();
    await assert.rejects(github.applyChanges(state, job, changes, record), /Invalid build manifest write/);
    refusal();
  }
  await assert.rejects(github.applyChanges(state, job, [], record), /Invalid build manifest write/);
  const writes = fixture.commitWrites();
  const repaired = await github.applyChanges(state, job, changes, record);
  assert.equal(fixture.commitWrites(), writes + 1);
  assert.equal(round.pendingPush?.sha, repaired);
  assert.equal(fixture.refs.get(`heads/${state.branch}`), repaired);
  const repairedManifest = buildManifest(state, baseline, { ...baseline, files: files.get(gated)! }, changes);
  const blob = (text: string) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex');
  const tree = fixture.trees.get(fixture.commits.get(repaired)!.tree.sha)!;
  assert.equal(tree.find(file => file.path === buildManifestPath)!.sha, blob(repairedManifest));
  assert.equal(tree.find(file => file.path === code)!.sha, blob('fixed'));
  // An interrupted push replays the registered commit without another write.
  assert.equal(await github.applyChanges(state, job, changes, record), repaired);
  assert.equal(fixture.commitWrites(), writes + 1);

  // The repaired head passes all six gates, and publication reuses the original draft PR.
  round.pendingPush = undefined;
  round.repairJobId = job.id;
  state.job = undefined;
  recordChange(state, repaired);
  state.buildOutput = { headSha: repaired, manifestHash: manifestHash(repairedManifest)! };
  state.phase = 'publishing';
  state.evidence = (['scan', 'security', 'test', 'validate', 'document', 'review'] as const).map((stage, i) => ({
    stage, kind: 'build', specHash: frozenBuild(state).specHash, sha: repaired, jobId: `7-${i + 20}`, runId: i + 20, summary: 'Passed',
    ...(stage === 'validate' ? { traceability: { buildHash: buildHash(frozenBuild(state)), planHash: state.plan!.hash,
      tests: { [id]: [{ path: tests, name: [id] }] } } } : {}),
    ...(stage === 'review' ? { trace: { [id]: { code: [code], tests: [tests] } } } : {}),
  }));
  const source = new Map([...baseline.source, ...[code, tests, buildManifestPath].map(name =>
    [name, { type: 'blob', mode: '100644', size: 10, sha: baseSha }] as const)]);
  const candidate = { ...baseline, sha: repaired, source, files: new Map(baseline.files).set(buildManifestPath, repairedManifest) };
  const created: string[] = [];
  const reviews: Record<string, unknown>[] = [];
  const checks: Record<string, unknown>[] = [];
  const published = { ...pull, head: { ...pull.head, sha: repaired } };
  const publisher = new GitHub(repo.full_name, settings, 'sdlc[bot]', api((method, path, body) => {
    if (path.endsWith(`/git/ref/heads/${state.branch}`)) return { object: { sha: repaired } };
    if (path.endsWith('/git/ref/heads/main')) return { object: { sha: baseSha } };
    if (path.endsWith('/pulls')) {
      if (method !== 'GET') created.push(String(body.head));
      return [published];
    }
    if (path.endsWith('/reviews')) {
      if (method === 'GET') return reviews;
      reviews.push({ ...body, user: { login: 'sdlc[bot]' } });
      return reviews.at(-1);
    }
    if (path.endsWith('/check-runs')) {
      if (method === 'GET') return { total_count: checks.length, check_runs: checks };
      checks.push({ ...body, app: { slug: 'sdlc' } });
      return checks.at(-1);
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  }));
  publisher.readLock = github.readLock;
  publisher.buildBaseline = async ({ sha }) => sha === repaired ? candidate : { ...baseline, sha };
  publisher.load = async () => undefined;
  state.publishIntent = { branch: state.branch, headSha: repaired };
  await assert.rejects(publisher.publish(state, baseSha), /Missing build publication authority/);
  delete state.publishIntent;
  published.draft = false;
  await assert.rejects(publisher.publish(state, baseSha), /original draft PR at the gated head/);
  published.draft = true;
  assert.equal(await publisher.publish(state, baseSha), 126);
  assert.equal(await publisher.publish(state, baseSha), 126);
  assert.deepEqual(created, []);
  assert.deepEqual([reviews.length, checks.length], [1, 1]);
  assert.equal(reviews[0]!.commit_id, repaired);
  assert.deepEqual([checks[0]!.name, checks[0]!.head_sha, checks[0]!.conclusion], ['SDLC / Complete', repaired, 'success']);
  assert.match(String((checks[0]!.output as { summary: string }).summary), /REQ-012-001 \| Modify/);
});

test('new PRs distinguish partial cost totals from the full lifecycle cost', async () => {
  const state = publishable();
  state.spend = { runs: 2, runnerMs: 120_000, credits: 12.5, nearLimit: 0, preempted: 0, historyComplete: false };
  let description = '';
  const github = new GitHub('owner/repo', { ...policy, maxJobCredits: 575 }, 'sdlc[bot]', api((method, path, body) => {
    if (path.includes('/git/ref/')) return { object: { sha: newSha } };
    if (path.endsWith('/issues/123')) return { title: 'Feature', body: 'Request', user: { login: 'requester' }, state: 'open', labels: [] };
    if (path.endsWith('/pulls')) {
      if (method === 'GET') return [];
      description = String(body.body);
      return { number: 126 };
    }
    if (path.endsWith('/reviews')) return method === 'GET' ? [] : { id: 1 };
    if (path.endsWith('/check-runs')) return method === 'GET' ? { total_count: 0, check_runs: [] } : { id: 1 };
    throw new Error(`Unexpected request: ${method} ${path}`);
  }), 'custom-model');
  await github.publish(state);
  assert.match(description, /earlier costs unavailable\. Totals cover recorded runs only/);
  assert.match(description, /2\.0 runner minutes and 12\.5 AI credits across 2 runs/);
  const cost = description.split('## Cost\n\n')[1]!.split('\n\n## Evidence')[0]!;
  assert.deepEqual(JSON.parse(/```json\n([\s\S]*?)\n```/.exec(cost)![1]!), {
    SDLC_MODEL: 'custom-model', SDLC_AIC_CREDIT_LIMIT: 575,
  });
  assert.match(cost, /Observed agent models:\*\* unavailable/);
  assert.doesNotMatch(cost, /Observed agent models:\*\* `custom-model`/);
});

test('the reporting model defaults to auto when unset or empty', () => {
  const client = api(() => { throw new Error('No API request expected'); });
  for (const model of [undefined, '']) {
    assert.equal(new GitHub('owner/repo', policy, 'sdlc[bot]', client, model).model, 'auto');
  }
});

test('state reads validate identity and reject corrupt or oversized data', async () => {
  const { state } = active();
  let stored = state;
  let size = 100;
  const github = new GitHub('owner/repo', policy, 'sdlc[bot]', api(() => ({
    type: 'file', sha: newSha, size, content: Buffer.from(JSON.stringify(stored)).toString('base64'),
  })));
  assert.equal((await github.load(123))!.version, newSha);
  stored = { ...state, issueNumber: 124 };
  await assert.rejects(github.load(123), /identity/);
  stored = state; size = 1_000_001;
  await assert.rejects(github.load(123), /Invalid state/);
});

test('repository write authorization checks live permission', async () => {
  let permission = 'write';
  const github = new GitHub('owner/repo', policy, 'sdlc[bot]', api(() => ({ permission })));
  assert.equal(await github.canWrite('maintainer'), true);
  permission = 'read';
  assert.equal(await github.canWrite('maintainer'), false);
});

test('only controller-owned comments are updated and edited commands are ignored', async () => {
  const comments: Record<string, unknown>[] = [{ id: 1, body: '<!-- sdlc:status -->\nForged', user: { login: 'stranger', type: 'User' },
    created_at: '2026-09-08T12:00:00Z', updated_at: '2026-09-08T13:00:00Z' }];
  let updates = 0;
  const github = new GitHub('owner/repo', policy, 'sdlc[bot]', api((method, _path, body) => {
    if (method === 'GET') return comments;
    if (method === 'POST') comments.push({ id: 2, body: body.body, user: { login: 'sdlc[bot]', type: 'Bot' } });
    if (method === 'PATCH') { updates += 1; comments[1]!.body = body.body; }
    return {};
  }));
  await github.comment(123, 'status', 'Running');
  await github.comment(123, 'status', 'Running');
  await github.comment(123, 'status', 'Done');
  assert.equal(comments.length, 2);
  assert.equal(updates, 1);
  assert.equal((await github.comments(123))[0]!.human, false);
});

test('only the exact configured build manifest is exempt from trusted .sdlc movement', async () => {
  const enabled = policySchema.parse({ ...policy, spec: {} });
  const manifest = '.sdlc/build-manifest.json';
  const compare = (filename: string, configured = enabled, previous_filename?: string) =>
    new GitHub('owner/repo', configured, 'sdlc[bot]', api(() => ({ status: 'ahead', files: [{ filename, previous_filename }] })))
      .trustedPathsChanged(baseSha, newSha);
  assert.equal(await compare(manifest), false);
  assert.equal(await compare('specs/012-notes/spec.md'), false);
  assert.equal(await compare('specs/012-notes/plan.md', { ...enabled, protectedPaths: ['specs/**'] }), false);
  assert.equal(await compare(manifest, policy), true);
  assert.equal(await compare(manifest, policySchema.parse({ ...policy, spec: { derivedPaths: ['.sdlc/**'] } })), true);
  for (const path of ['.sdlc/other.json', '.sdlc/.hidden', '.sdlc/BUILD-manifest.json', `${manifest}.bak`, '.Specify/.hidden']) {
    assert.equal(await compare(path), true);
    assert.equal(await compare(manifest, enabled, path), true);
  }
});

const specPath = 'specs/012-read-note/spec.md';
const note = (name: string) => readFileSync(`test/fixtures/spec/012-read-note/${name}`, 'utf8');
const candidateSpec = note('spec.md').replace('saved note.', 'saved note and title.');
const previous = requirementsSchema.parse(JSON.parse(note('requirements.json')));
const untouched = requirementsSchema.parse(JSON.parse(note('requirements.json').replaceAll('REQ-012-', 'REQ-013-')));
const records = deriveRequirements(new Map([[specPath, candidateSpec], ['specs/012-read-note/plan.md', note('plan.md')]]),
  { '012': previous });

function gateTrees(state = publishableSpec(), repository = 'owner/repo') {
  const blobs = new Map<string, Buffer>();
  function file(path: string, content: string) {
    const bytes = Buffer.from(content);
    const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    blobs.set(sha, bytes);
    return { path, sha, size: bytes.length, mode: '100644', type: 'blob' };
  }
  const shared = [file('specs/012-read-note/plan.md', note('plan.md')),
    ...['requirements.json', 'spec.md', 'plan.md'].map(name =>
      file(`specs/013-read-note/${name}`, note(name).replaceAll('REQ-012-', 'REQ-013-')))];
  const base = [file(specPath, note('spec.md')), file('specs/012-read-note/requirements.json', note('requirements.json')), ...shared];
  const record = changeRecord(state, repository);
  const head = [file(specPath, candidateSpec), file('specs/012-read-note/requirements.json',
    JSON.stringify(records['012'], null, 2) + '\n'), ...shared, file(record.path, record.content)];
  return { base, head, file, read(path: string) {
    if (path.includes('/trees/')) return { truncated: false, tree: path.endsWith(baseSha) ? base : head };
    const sha = path.split('/').at(-1)!;
    return { content: blobs.get(sha)!.toString('base64'), sha, encoding: 'base64' };
  } };
}

function publishableSpec() {
  const state = publishable();
  state.kind = 'spec_change';
  state.spec = { changeType: 'feature', features: ['012'], allocation: {}, specHash: specHash({ ...records, '013': untouched }) };
  const { id, text, scenarios, contentHash } = parseSpec(candidateSpec).requirements[0]!;
  state.plan = makePlan('Approved spec', 0, undefined, [{ feature: '012', op: 'modify', id, text, scenarios,
    baseHash: previous.active[id]!, contentHash }], state.spec);
  state.approval!.planHash = state.plan.hash;
  state.approval!.specBinding = specBinding(state);
  state.branch = branchFor(state.kind, 123, 1);
  state.evidence = (['scan', 'validate', 'review'] as const).map(stage =>
    ({ stage, kind: state.kind, jobId: `job-${stage}`, runId: 1, summary: 'Passed', sha: state.headSha, specHash: state.spec!.specHash }));
  return state;
}

test('spec gate dispatch and publication reject a cumulative change outside the approved feature', async () => {
  const state = publishableSpec();
  const enabled = policySchema.parse({ ...policy, spec: {} });
  let dispatches = 0;
  const snapshots = gateTrees();
  snapshots.head.push(snapshots.file('apps/earlier.js', 'earlier'));
  const github = new GitHub('owner/repo', enabled, 'sdlc[bot]', api((method, path) => {
    if (path.includes('/git/ref/')) return { object: { sha: newSha } };
    if (path.includes('/git/commits/')) return { tree: { sha: path.endsWith(baseSha) ? baseSha : newSha } };
    if (path.includes('/git/trees/') || path.includes('/git/blobs/')) return snapshots.read(path);
    if (method === 'POST' && path.endsWith('/dispatches')) {
      dispatches++;
      return {};
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  }));
  const job = { ...active().job, inputSha: newSha, stage: 'scan' as const, specHash: state.spec!.specHash };
  for (const stage of ['scan', 'validate', 'review'] as const) {
    await assert.rejects(github.dispatch({ ...job, stage }, state), /candidate-diff apps\/earlier\.js:1/);
  }
  assert.equal(dispatches, 0);
  snapshots.head.pop();
  assert.equal(await github.specCandidate(state), state.spec!.specHash);
  const record = snapshots.head.pop()!;
  await assert.rejects(github.publish(state), /candidate-derived specs\/changes\/issue-123.md/);
  snapshots.head.push({ ...record, sha: baseSha });
  await assert.rejects(github.publish(state), /candidate-derived specs\/changes\/issue-123.md/);
  snapshots.head.pop();
  snapshots.head.push(record);
  await github.dispatch(job, state);
  assert.equal(dispatches, 1);
  const stale = structuredClone(state);
  stale.plan!.specProposal![0]!.text = 'Not approved';
  await assert.rejects(github.dispatch(job, stale), /candidate-diff/);
  assert.equal(dispatches, 1);
  snapshots.head.push(snapshots.file('apps/earlier.js', 'earlier'));
  await assert.rejects(github.publish(state), /earlier\.js/);
  snapshots.head.pop();
  const original = snapshots.head[0]!;
  const derived = snapshots.head[1]!;
  snapshots.head[1] = snapshots.file(derived.path, JSON.stringify(records['012']));
  await assert.rejects(github.publish(state), /candidate-derived specs\/012-read-note\/requirements.json:1/);
  snapshots.head[1] = derived;
  snapshots.head[0] = { ...original, mode: '100755' };
  await assert.rejects(github.dispatch(job, state), /candidate-mode specs\/012-read-note\/spec.md:1/);
  const block = requirementBlocks(candidateSpec).get('REQ-012-001')!;
  for (const body of [candidateSpec.replace('saved note and title.', 'saved  note and title.'),
    candidateSpec.replace(block, block + block.replace('001', '003'))]) {
    snapshots.head[0] = snapshots.file(specPath, body);
    await assert.rejects(github.publish(state), /candidate-plan specs\/:1/);
  }
  snapshots.head[0] = original;
  await assert.rejects(github.dispatch({ ...job, specHash: digest('old') }, state), /candidate-hash/);
  assert.equal(dispatches, 1);
});

test('spec integration checks the entire feature and constitution and replays only the saved three-way tree', async () => {
  const state = publishableSpec();
  const snapshots = gateTrees();
  const fixture = recoveryRepository(state, undefined, specPolicy, snapshots.read);
  const { github, refs, commits, trees, targetSha } = fixture;
  const tree = (sha: string) => commits.get(sha)!.tree.sha;
  trees.set(tree(baseSha), snapshots.base);
  trees.set(tree(newSha), snapshots.head);
  refs.set(`heads/${state.branch}`, newSha);
  const integrate = () => github.integrateSpec(state, targetSha, async headSha => {
    state.spec!.pendingIntegration = { targetSha, headSha };
  });
  for (const [path, reason] of [
    ['specs/012-read-note/contracts/read.yaml', /spec_conflict/],
    ['specs/012-different/spec.md', /spec_conflict/],
    ['.specify/templates/spec-template.md', /trusted-revision-changed/],
    ['specs/changes/issue-123.md', /spec_conflict/],
  ] as const) {
    trees.set(tree(targetSha), [...snapshots.base, snapshots.file(path, 'changed')]);
    await assert.rejects(integrate(), reason);
  }
  assert.equal(fixture.commitWrites(), 0);
  const other = snapshots.file('specs/013-read-note/contracts/title.json', '{}');
  trees.set(tree(targetSha), [...snapshots.base, other]);
  fixture.loseReference();
  await assert.rejects(integrate(), /Lost reference acknowledgement/);
  const merged = (await integrate())!;
  assert.equal(merged, state.spec!.pendingIntegration!.headSha);
  assert.equal(fixture.commitWrites(), 1);
  assert.deepEqual(commits.get(merged)!.parents, [{ sha: newSha }, { sha: targetSha }]);
  assert.deepEqual(new Map(trees.get(tree(merged))!.map(entry => [entry.path, entry.sha])),
    new Map([...snapshots.head, other].map(entry => [entry.path, entry.sha])));
  trees.get(tree(merged))!.pop();
  await assert.rejects(integrate(), /outside the registered job/);
});

test('a recovered spec PR keeps the kind, approved delta, bounded body and exactly one review and check', async () => {
  const state = publishableSpec();
  state.plan = makePlan('Plan detail. 計画'.repeat(1500), 0, undefined, state.plan!.specProposal, state.spec);
  state.approval!.planHash = state.plan.hash;
  state.approval!.specBinding = specBinding(state);
  state.publishIntent = { branch: state.branch, headSha: state.headSha };
  for (const item of state.evidence) item.summary = 'Verified. '.repeat(1200);
  const snapshots = gateTrees(state);
  const pulls: Record<string, unknown>[] = [], reviews: Record<string, unknown>[] = [], checks: Record<string, unknown>[] = [];
  const github = new GitHub('owner/repo', specPolicy, 'sdlc[bot]', api((method, path, body) => {
    if (path.includes('/git/ref/')) return { object: { sha: path.endsWith('/main') ? baseSha : newSha } };
    if (path.includes('/git/commits/')) return { tree: { sha: path.endsWith(baseSha) ? baseSha : newSha } };
    if (path.includes('/git/trees/') || path.includes('/git/blobs/')) return snapshots.read(path);
    if (path.endsWith('/issues/123')) return { title: 'Notes', user: { login: 'requester' }, state: 'open', labels: [] };
    if (path.endsWith('/pulls')) {
      if (method === 'GET') return pulls;
      pulls.push({ ...featurePull(state), body: body.body, head: { ref: body.head, sha: newSha, repo: { full_name: 'owner/repo' } } });
      throw new Error('Lost PR response');
    }
    if (path.endsWith('/reviews')) {
      if (method === 'GET') return reviews;
      reviews.push({ ...body, user: { login: 'sdlc[bot]' } });
      throw new Error('Lost review response');
    }
    if (path.endsWith('/check-runs')) {
      if (method === 'GET') return { total_count: checks.length, check_runs: checks };
      checks.push({ ...body, app: { slug: 'sdlc' } });
      throw new Error('Lost check response');
    }
    throw new Error(`Unexpected request: ${path}`);
  }));
  await assert.rejects(github.publish(state, newSha), /intent or branch changed/);
  await assert.rejects(github.publish(state, baseSha), /Lost PR response/);
  assert.equal(await github.findPublication(state), 126);
  await assert.rejects(github.findPublication({ ...state, kind: 'build' }), /Uncertain/);
  await assert.rejects(github.publish(state), /Lost review response/);
  await assert.rejects(github.publish(state), /Lost check response/);
  assert.equal(await github.publish(state), 126);
  assert.deepEqual([pulls.length, reviews.length, checks.length], [1, 1, 1]);
  assert.equal(checks[0]!.name, 'SDLC / Complete');
  const body = String(pulls[0]!.body);
  assert.ok(Buffer.byteLength(body) < 60_000);
  assert.match(body, /^<!-- sdlc:spec_change:123:/);
  assert.match(body, /## Approved plan[\s\S]+## Delta[\s\S]+\| REQ-012-001 \| modify \|[\s\S]+## Cost[\s\S]+## Evidence/);
});

test('only the owned spec PR at the registered head can be superseded or verified as merged', async () => {
  const state = publishableSpec();
  state.phase = 'pr_open';
  state.prNumber = 126;
  state.spec!.superseding = 126;
  const pull = featurePull(state);
  const original = { ...pull, body: pull.body.replace('sdlc:feature:', 'sdlc:spec_change:'),
    head: { ...pull.head, repo: { full_name: 'owner/repo' } }, merged: false, merge_commit_sha: 'c'.repeat(40) };
  let current = structuredClone(original);
  const comments: Record<string, unknown>[] = [];
  let closes = 0;
  let sha = original.merge_commit_sha;
  const github = new GitHub('owner/repo', specPolicy, 'sdlc[bot]', api((method, path, body) => {
    if (path.endsWith('/pulls/126')) {
      if (method === 'PATCH') {
        assert.equal(body.state, 'closed');
        closes++;
        current.state = 'closed';
      }
      return current;
    }
    if (path.endsWith('/issues/126/comments')) {
      if (method === 'GET') return comments;
      comments.push({ ...body, user: current.user });
      return { id: 1 };
    }
    if (path.endsWith(`/git/commits/${original.merge_commit_sha}`)) return { sha };
    throw new Error(`Unexpected request: ${path}`);
  }));
  for (const edit of [{ number: 127 }, { user: { login: 'visitor' } }, { body: original.body.replace('spec_change', 'build') },
    { base: { ref: 'other' } }, { head: { ...original.head, sha: baseSha } },
    { head: { ...original.head, repo: { full_name: 'other/repo' } } }]) {
    current = { ...original, ...edit };
    await assert.rejects(github.supersedeSpec(state), /changed before supersession/);
    current = { ...current, state: 'closed', merged: true };
    assert.equal((await github.feedbackPull(state)).mergeSha, undefined);
  }
  current = { ...original };
  await github.supersedeSpec(state);
  await github.supersedeSpec(state);
  assert.deepEqual([closes, comments.length], [1, 1]);
  assert.match(String(comments[0]!.body), /Superseded by \/sdlc revise on #123/);
  current.merged = true;
  assert.equal((await github.feedbackPull(state)).mergeSha, original.merge_commit_sha);
  sha = baseSha;
  assert.equal((await github.feedbackPull(state)).mergeSha, undefined);
});

test('a spec baseline preflight dispatches the spec check without reading a candidate tree', async () => {
  const state = createLifecycle(123, 'requester', 'Spec change', baseSha, 'main', baseSha, undefined, 'spec_change');
  state.phase = 'preflighting';
  state.preflight = { kind: 'baseline', sourceSha: baseSha, resumePhase: 'researching' };
  const job = startJob(state, 'validate', '2026-09-08T12:00:00Z');
  assert.equal(job.purpose, 'baseline_preflight');
  const inputs: Record<string, unknown>[] = [];
  const github = new GitHub('owner/repo', specPolicy, 'sdlc[bot]', api((method, path, body) => {
    // A candidate gate reads two trees first; the preflight sends only the dispatch.
    assert.ok(method === 'POST' && path.endsWith('/dispatches'), `Unexpected request: ${method} ${path}`);
    inputs.push(body.inputs as Record<string, unknown>);
    return {};
  }));
  await github.dispatch(job, state);
  assert.equal(inputs.length, 1);
  assert.deepEqual([inputs[0]!.stage, inputs[0]!.kind, inputs[0]!.source_sha], ['validate', 'spec_change', baseSha]);
});

test('trusted path comparison fails closed on anything it cannot judge', async () => {
  const compare = (data: Record<string, unknown>) =>
    new GitHub('owner/repo', policy, 'sdlc[bot]', api(() => data)).trustedPathsChanged(baseSha, newSha);
  assert.equal(await compare({ status: 'ahead',
    files: [{ filename: 'docs/operations.md' }, { filename: 'src/clock/face.ts' }] }), false);
  assert.equal(await new GitHub('owner/repo', policy, 'sdlc[bot]', api(() => {
    throw new Error('an identical revision must not be compared');
  })).trustedPathsChanged(baseSha, baseSha), false);
  for (const data of [
    { status: 'ahead', files: [{ filename: 'src/worker.ts' }] },
    { status: 'ahead', files: [{ filename: '.github/workflows/ci.yml' }] },
    { status: 'ahead', files: [{ filename: 'docs/moved.md', previous_filename: 'tsconfig.json' }] },
    { status: 'diverged', files: [{ filename: 'README.md' }] },
    { status: 'ahead' },
    { status: 'ahead', files: Array.from({ length: 300 }, (_, index) => ({ filename: `app/file-${index}.ts` })) },
  ]) {
    assert.equal(await compare(data), true);
  }
});

test('state storage bootstraps an isolated branch and preserves compare-and-swap on creation', async () => {
  const { state } = active();
  const writes: { path: string; body: Record<string, unknown> }[] = [];
  const github = new GitHub('owner/repo', policy, 'sdlc[bot]', api((method, path, body) => {
    if (method === 'GET') return new Response('{"message":"Not Found"}', { status: 404 });
    writes.push({ path, body });
    if (method === 'PUT') return { content: { sha: newSha } };
    return { sha: baseSha };
  }));
  assert.equal(await github.load(123), undefined);
  await github.save({ state });
  assert.deepEqual(writes.find(write => write.path.endsWith('/commits'))!.body.parents, []);
  assert.equal(writes.find(write => write.path.endsWith('/refs'))!.body.ref, 'refs/heads/sdlc-state');
});