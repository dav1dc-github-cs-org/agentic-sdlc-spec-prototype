import assert from 'node:assert/strict';
import test from 'node:test';
import { phaseSchema } from '../src/contracts.ts';
import type { RecordState } from '../src/controller.ts';
import { branchFor, createLifecycle, type TargetRef } from '../src/lifecycle.ts';
import { acquireBuildLock, reconcileLocks, releaseLock, shouldRelease, withFeatureLocks,
  type LockOwner, type LockStore } from '../src/locks.ts';

const a = 'locks/feature/001.json';
const b = 'locks/feature/002.json';
const c = 'locks/feature/003.json';
const build = 'locks/build.json';
const valid = async () => undefined;
const conflict = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

function change(number: number, target?: TargetRef): RecordState {
  const state = createLifecycle(number, 'writer', 'request', 'a'.repeat(40));
  return { state: { ...state, kind: 'spec_change', target, branch: branchFor('spec_change', number, 1),
    spec: { changeType: 'feature', features: [], allocation: {} }, phase: 'awaiting_approval' } };
}

function start(number: number, intake: 'comment' | 'label'): RecordState {
  const state = createLifecycle(number, 'writer', 'build', 'a'.repeat(40));
  return { state: { ...state, kind: 'build', intake, branch: branchFor('build', number, 1),
    build: { specSha: state.baseSha, specHash: 'b'.repeat(64), manifestHash: null, constitutionHash: 'c'.repeat(64),
      scope: { added: [], modified: [], retired: [], rework: [] }, requestedBy: 'writer', grants: [] } } };
}

class Store implements LockStore {
  target?: TargetRef;
  files = new Map<string, { owner: LockOwner; sha: string }>();
  records = new Map<number, RecordState>();
  async load(number: number) { return structuredClone(this.records.get(number)); }
  comments = new Map<string, string>();
  async comment(number: number, key: string, body: string) { this.comments.set(`${number}:${key}`, body); }
  status = 409;
  creates: string[] = [];
  async save(record: RecordState) {
    const number = record.state.issueNumber;
    assert.equal(this.records.get(number)?.version, record.version, 'State conflict');
    record.version = String(Number(record.version ?? 0) + 1);
    this.records.set(number, structuredClone(record));
  }
  async discardBuildIntent(record: RecordState) {
    assert.equal(this.records.get(record.state.issueNumber)?.version, record.version);
    this.records.delete(record.state.issueNumber);
  }
  async featureLockPaths() {
    return [...this.files.keys()].filter(path => path.startsWith(this.target ? `targets/${this.target.id}/locks/feature/` : 'locks/feature/'));
  }
  async readLock(path: string) { return this.files.get(path); }
  async createLock(path: string, owner: LockOwner) {
    assert.ok(this.records.get(owner.issueNumber)?.state.locks?.desired.includes(path));
    this.creates.push(path);
    if (this.files.has(path)) throw conflict(this.status);
    this.files.set(path, { owner, sha: `v${this.creates.length}` });
  }
  async deleteLock(path: string, sha: string) {
    assert.equal(this.files.get(path)?.sha, sha);
    this.files.delete(path);
  }
}

test('publication disposition controls release in every phase', () => {
  for (const phase of phaseSchema.options) {
    const terminal = ['merged', 'cancelled'].includes(phase);
    const expected = { none: terminal, uncertain: false, open: false, merged: true, closed: true };
    for (const name of ['none', 'uncertain', 'open', 'merged', 'closed'] as const) {
      assert.equal(shouldRelease(phase, name), expected[name], `${phase} / ${name}`);
    }
  }
});

for (const status of [409, 422]) {
  test(`concurrent feature requests resolve HTTP ${status} by the actual owner, not the status`, async () => {
    const store = new Store();
    store.status = status;
    const records = [change(11), change(12)];
    const results = await Promise.all(records.map(record => withFeatureLocks(store, record, ['001'], 1, valid)));
    assert.equal(results.filter(result => !result).length, 1);
    const winner = records[results.indexOf(undefined)]!;
    const loser = records.find(record => record !== winner)!;
    assert.match(results.find(Boolean)!, new RegExp(`spec_change #${winner.state.issueNumber}`));
    assert.deepEqual(loser.state.locks, { desired: [], acquired: [] });
    await assert.rejects(releaseLock(store, loser.state, a), /busy/);
    await releaseLock(store, winner.state, a);
    await releaseLock(store, winner.state, a);
    assert.equal(store.files.size, 0);
    store.createLock = async () => { throw conflict(status); };
    await assert.rejects(withFeatureLocks(store, change(13), ['001'], 1, valid), { status });
  });
}

test('a busy path rolls back this sorted attempt and leaves both prior owners intact', async () => {
  const store = new Store();
  const record = change(11);
  await withFeatureLocks(store, record, ['001'], 3, valid);
  await withFeatureLocks(store, change(12), ['003'], 3, valid);
  const refusal = await withFeatureLocks(store, record, ['003', '002', '001', '002'], 3, valid);
  assert.match(refusal!, /003.json is busy: spec_change #12/);
  assert.deepEqual(store.creates, [a, c, b, c]);
  assert.deepEqual([...store.files.keys()], [a, c]);
  assert.deepEqual(record.state.locks, { desired: [a], acquired: [a] });
  record.state.locks.desired = [a, b, c];
  await store.save(record);
  await assert.rejects(reconcileLocks(store, record, 'none', 3), /busy/);
  assert.deepEqual([...store.files.keys()], [a, c]);
  assert.deepEqual(record.state.locks.acquired, [a]);
});

test('competing disjoint requests cannot both claim the last available feature slot', async () => {
  const store = new Store();
  const results = await Promise.all(['001', '002'].map((id, index) =>
    withFeatureLocks(store, change(11 + index), [id], 1, valid)));
  assert.ok(results.some(reason => reason?.includes('limit')));
  assert.ok(store.files.size <= 1);
  assert.equal(store.files.size, results.filter(result => !result).length);
});

test('a revised plan releases dropped paths, keeps the overlap and unwinds failed validation', async () => {
  const store = new Store();
  const record = change(11);
  await withFeatureLocks(store, record, ['001', '002'], 2, valid);
  await store.save(record);
  const original = store.files.get(b);
  record.state.branch = branchFor('spec_change', 11, 2);
  const reject = async () => {
    assert.deepEqual([...store.files.keys()], [b, c]);
    return 'the spec changed since the plan; use /sdlc revise';
  };
  assert.match((await withFeatureLocks(store, record, ['002', '003'], 2, reject))!, /revise/);
  assert.deepEqual([...store.files.keys()], [b]);
  assert.equal(store.files.get(b), original);
  await assert.rejects(withFeatureLocks(store, record, ['002', '003'], 2, async () => { throw conflict(503); }), { status: 503 });
  assert.deepEqual([...store.files.keys()], [b]);
  assert.equal(await withFeatureLocks(store, record, ['003', '002'], 2, valid), undefined);
  assert.deepEqual(record.state.locks, { desired: [b, c], acquired: [b, c] });
  assert.equal(store.files.get(b), original);
});

test('a lost build create response resumes the same intake and a refused intake can finish its cleanup', async () => {
  const store = new Store();
  const create = store.createLock.bind(store);
  store.createLock = async (path, owner) => {
    await create(path, owner);
    throw new Error('Lost build response');
  };
  await assert.rejects(acquireBuildLock(store, start(11, 'comment')), /Lost build response/);
  const pending = structuredClone(store.records.get(11)!);
  store.createLock = create;
  assert.equal(await acquireBuildLock(store, pending), undefined);
  assert.deepEqual(store.records.get(11)!.state.locks, { desired: [build], acquired: [build] });
  await assert.rejects(acquireBuildLock(store, pending), /new build/);
  const other = start(12, 'label');
  other.state.locks = { desired: [build], acquired: [] };
  await store.save(other);
  assert.match((await acquireBuildLock(store, other))!, /build #11/);
  assert.equal(store.records.has(12), false);
  assert.equal(store.files.get(build)?.owner.issueNumber, 11);
});

test('interrupted approval receipts roll back only new paths; reconciliation restores missing files', async () => {
  const store = new Store();
  const record = change(11);
  await withFeatureLocks(store, record, ['001'], 3, valid);
  await store.save(record);
  const stale = structuredClone(record);
  await withFeatureLocks(store, record, ['001', '002'], 3, valid);
  await assert.rejects(withFeatureLocks(store, stale, ['003'], 3, valid), /State conflict/);
  const restart = structuredClone(store.records.get(11)!);
  const staleRollback = structuredClone(restart);
  assert.deepEqual(restart.state.locks?.acquired, [a, b]);
  await reconcileLocks(store, restart, 'none', 3);
  assert.deepEqual([...store.files.keys()], [a]);
  await withFeatureLocks(store, restart, ['001', '002'], 3, valid);
  await store.save(restart);
  await assert.rejects(reconcileLocks(store, staleRollback, 'none', 3), /Stale lifecycle/);
  assert.deepEqual([...store.files.keys()], [a, b]);
  store.files.delete(a);
  await reconcileLocks(store, restart, 'none', 3);
  assert.equal(store.files.get(a)?.owner.issueNumber, 11);
  restart.state.locks!.desired = [];
  await reconcileLocks(store, restart, 'none', 3);
  assert.equal(store.files.size, 0);
});

test('feature budgets and lock paths are local to each registered target', async () => {
  const store = new Store();
  store.target = { id: 42, repository: 'octo/one' };
  const first = change(11, store.target);
  assert.equal(await withFeatureLocks(store, first, ['001'], 1, valid), undefined);
  assert.match((await withFeatureLocks(store, change(12, store.target), ['002'], 1, valid))!, /limit/);
  store.target = { id: 43, repository: 'octo/two' };
  const second = change(13, store.target);
  assert.equal(await withFeatureLocks(store, second, ['001'], 1, valid), undefined);
  assert.deepEqual([...store.files.keys()], [`targets/42/${a}`, `targets/43/${a}`]);
  await assert.rejects(releaseLock(store, first.state, `targets/42/${a}`), /target/);
  await assert.rejects(releaseLock(store, second.state, `targets/42/${a}`), /target/);
  await assert.rejects(withFeatureLocks(store, second, ['0001'], 1, valid));
  assert.equal(store.files.size, 2);
});

test('concurrent label and comment build starts have one holder, independent of issue count and feature locks', async () => {
  const store = new Store();
  for (let i = 1; i <= 1001; i++) store.records.set(i, change(i));
  await withFeatureLocks(store, change(1002), ['001'], 1, valid);
  const requests = [start(1003, 'label'), start(1004, 'comment')];
  const results = await Promise.all(requests.map(record => acquireBuildLock(store, record)));
  assert.equal(results.filter(result => !result).length, 1);
  const winner = requests[results.indexOf(undefined)]!;
  const loser = requests.find(record => record !== winner)!;
  const holder = store.files.get(build)!.owner;
  assert.equal(holder.issueNumber, winner.state.issueNumber);
  assert.match(results.find(Boolean)!, new RegExp(`build #${holder.issueNumber} .${holder.intake}`));
  const refused = store.records.get(loser.state.issueNumber)?.state;
  assert.equal(refused?.phase, loser.state.intake === 'comment' ? 'cancelled' : undefined);
  if (refused) assert.deepEqual(refused.locks, { desired: [], acquired: [] });
  assert.equal(store.comments.size, 1);
  assert.match([...store.comments.values()][0]!, new RegExp(`build #${holder.issueNumber}`));
  winner.state.phase = 'cancelled';
  for (const publication of ['uncertain', 'open'] as const) {
    await reconcileLocks(store, winner, publication, 1);
    assert.match((await acquireBuildLock(store, start(1005, 'comment')))!, /busy/);
    assert.equal(store.records.has(1005), false);
  }
  await reconcileLocks(store, winner, 'closed', 1);
  assert.deepEqual([...store.files.keys()], [a]);
  assert.equal(await acquireBuildLock(store, start(1005, 'comment')), undefined);
});
