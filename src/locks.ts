import { z } from 'zod';
import { featureSchema } from './contracts.ts';
import type { RecordState } from './controller.ts';
import type { Phase } from './domain.ts';
import type { Lifecycle, TargetRef } from './lifecycle.ts';

const ownerSchema = z.object({
  kind: z.enum(['spec_change', 'build']), issueNumber: z.number().int().positive(), intake: z.enum(['label', 'comment']),
}).strict().refine(owner => owner.kind === 'build' || owner.intake === 'label');
export const lockFileSchema = z.object({ owner: ownerSchema }).strict();
export type LockOwner = z.infer<typeof ownerSchema>;
export type PublicationState = 'none' | 'uncertain' | 'open' | 'merged' | 'closed';

export function shouldRelease(phase: Phase, publication: PublicationState): boolean {
  return publication === 'closed' || publication === 'merged' ||
    publication === 'none' && (phase === 'merged' || phase === 'cancelled');
}

export interface LockStore {
  readonly target?: TargetRef;
  load(number: number): Promise<RecordState | undefined>;
  save(record: RecordState): Promise<void>;
  comment(number: number, key: string, body: string): Promise<void>;
  readLock(path: string): Promise<{ owner: LockOwner; sha: string } | undefined>;
  createLock(path: string, owner: LockOwner): Promise<void>;
  deleteLock(path: string, sha: string): Promise<void>;
  featureLockPaths(): Promise<string[]>;
  discardBuildIntent(record: RecordState): Promise<void>;
}

export function lockRoot(target?: TargetRef): string {
  return target ? `targets/${target.id}/locks` : 'locks';
}

export function checkLockPath(path: string, target?: TargetRef): LockOwner['kind'] {
  const root = lockRoot(target);
  if (path === `${root}/build.json`) return 'build';
  const feature = path.split('/').at(-1)!.split('.')[0];
  if (featureSchema.safeParse(feature).success && path === `${root}/feature/${feature}.json`) return 'spec_change';
  throw new Error('Invalid lock path or target');
}

function identity(store: LockStore, state: Lifecycle): LockOwner {
  if (store.target?.id !== state.target?.id) throw new Error('Lock target mismatch');
  const owner = ownerSchema.parse({ kind: state.kind, issueNumber: state.issueNumber, intake: state.intake ?? 'label' });
  const locks = state.locks;
  if (locks && [...locks.desired, ...locks.acquired, ...(locks.retained ?? [])]
    .some(path => checkLockPath(path, store.target) !== owner.kind)) throw new Error('Lock kind mismatch');
  return owner;
}

function same(a: LockOwner, b: LockOwner): boolean {
  return a.kind === b.kind && a.issueNumber === b.issueNumber && a.intake === b.intake;
}

function busy(path: string, holder: LockOwner): string {
  return `${path} is busy: ${holder.kind} #${holder.issueNumber} (${holder.intake} intake) holds the lock.`;
}

async function take(store: LockStore, path: string, owner: LockOwner): Promise<string | undefined> {
  try {
    await store.createLock(path, owner);
  } catch (error) {
    if (!(error instanceof Error && 'status' in error && (error.status === 409 || error.status === 422))) throw error;
    const file = await store.readLock(path);
    if (!file) throw error;
    if (!same(file.owner, owner)) return busy(path, file.owner);
  }
}

export async function releaseLock(store: LockStore, state: Lifecycle, path: string): Promise<void> {
  const owner = identity(store, state);
  if (checkLockPath(path, store.target) !== owner.kind) throw new Error('Lock kind mismatch');
  const file = await store.readLock(path);
  if (!file) return;
  if (!same(file.owner, owner)) throw new Error(busy(path, file.owner));
  await store.deleteLock(path, file.sha);
}

// A path can have been created before its receipt, or deleted and taken by a different owner before cleanup was saved.
async function keepOnly(store: LockStore, record: RecordState, keep: string[]): Promise<void> {
  const { state } = record;
  const owner = identity(store, state);
  const locks = state.locks!;
  // The file owner is stable across plans. A stale rollback must not delete a later approval's lock.
  if (!record.version || (await store.load(state.issueNumber))?.version !== record.version) {
    throw new Error('Stale lifecycle during lock cleanup');
  }
  for (const path of new Set([...locks.acquired, ...locks.desired])) {
    if (keep.includes(path)) continue;
    const file = await store.readLock(path);
    if (file && same(file.owner, owner)) await store.deleteLock(path, file.sha);
  }
  state.locks = { desired: keep, acquired: locks.acquired.filter(path => keep.includes(path)) };
  await store.save(record);
}

async function acquire(store: LockStore, record: RecordState, maxFeatures: number): Promise<string | undefined> {
  const { state } = record;
  const locks = state.locks!;
  const owner = identity(store, state);
  const wanted = [...new Set(locks.desired)].sort();
  const dropped = locks.acquired.filter(path => !wanted.includes(path));
  if (dropped.length) {
    for (const path of dropped) await releaseLock(store, state, path);
    locks.acquired = locks.acquired.filter(path => wanted.includes(path));
    await store.save(record);
  }
  let checkedCapacity = false;
  for (const path of wanted) {
    const recorded = locks.acquired.includes(path);
    const file = recorded ? await store.readLock(path) : undefined;
    if (file) {
      if (!same(file.owner, owner)) return busy(path, file.owner);
      continue;
    }
    // The controller workflow serializes writes. Only a new feature file needs a namespace capacity check.
    if (owner.kind === 'spec_change' && !checkedCapacity) {
      if (new Set([...await store.featureLockPaths(), ...wanted]).size > maxFeatures) {
        return `Feature lock limit (${maxFeatures}) exceeded.`;
      }
      checkedCapacity = true;
    }
    const refusal = await take(store, path, owner);
    if (refusal) return refusal;
    if (!recorded) {
      locks.acquired.push(path);
      locks.acquired.sort();
      await store.save(record);
    }
  }
  // Do not accept a competing out-of-band create that used the last slot during this attempt.
  if (checkedCapacity && (await store.featureLockPaths()).length > maxFeatures) {
    return `Feature lock limit (${maxFeatures}) exceeded.`;
  }
}

// The caller commits the approval, its processed comment and the final lock set in one CAS.
export async function withFeatureLocks(store: LockStore, record: RecordState, features: string[], maxFeatures: number,
  validate: () => Promise<string | undefined>): Promise<string | undefined> {
  const { state } = record;
  if (identity(store, state).kind !== 'spec_change') throw new Error('Feature locks require a spec change');
  const desired = [...new Set(features.map(id => `${lockRoot(state.target)}/feature/${featureSchema.parse(id)}.json`))].sort();
  if (desired.length > maxFeatures) return `Feature lock limit (${maxFeatures}) exceeded.`;
  const acquired = state.locks?.acquired ?? [];
  // Preserve the overlap across a crash, even after every new acquisition has a receipt.
  const retained = acquired.filter(path => desired.includes(path));
  state.locks = { desired, acquired, retained };
  await store.save(record);
  let refusal = await acquire(store, record, maxFeatures);
  if (!refusal) {
    try { refusal = await validate(); }
    catch (error) {
      await keepOnly(store, record, retained);
      throw error;
    }
  }
  if (refusal) await keepOnly(store, record, retained);
  else delete state.locks.retained;
  return refusal;
}

export function provisionalBuild(state: Lifecycle): boolean {
  return state.kind === 'build' && state.sequence === 0 && !state.job && !state.approval && !state.prNumber &&
    !state.publishIntent && state.locks?.desired.length === 1 && state.locks.desired[0] === `${lockRoot(state.target)}/build.json` &&
    !state.locks.acquired.length;
}

// A lost acknowledgement can leave a provisional record. Reuse its CAS version, never a different intake.
export async function acquireBuildLock(store: LockStore, record: RecordState): Promise<string | undefined> {
  const { state } = record;
  const owner = identity(store, state);
  if (owner.kind !== 'build' || (record.version ? !provisionalBuild(state) : state.locks)) {
    throw new Error('Expected a new build intake');
  }
  const path = `${lockRoot(state.target)}/build.json`;
  const file = await store.readLock(path);
  let refusal = file && !same(file.owner, owner) ? busy(path, file.owner) : undefined;
  if (!refusal) {
    if (!record.version) {
      state.locks = { desired: [path], acquired: [] };
      await store.save(record);
    }
    refusal = await acquire(store, record, 0);
  }
  if (refusal) {
    await store.comment(state.issueNumber, 'build-busy', `Build refused: ${refusal}`);
    if (record.version) {
      if (state.intake !== 'comment') await store.discardBuildIntent(record);
      else {
        // A competing lock cannot erase a comment intake that already committed.
        state.phase = 'cancelled';
        state.error = `Build refused: ${refusal}`;
        await store.save(record);
        await keepOnly(store, record, []);
      }
    }
  }
  return refusal;
}

export async function reconcileLocks(store: LockStore, record: RecordState, publication: PublicationState,
  maxFeatures: number): Promise<void> {
  const { state } = record;
  const locks = state.locks;
  if (!locks) return;
  if (shouldRelease(state.phase, publication)) {
    if (locks.desired.length || locks.acquired.length || locks.retained) await keepOnly(store, record, []);
    return;
  }
  // An interrupted approval is not authority. Undo new locks and replay the still-unprocessed comment with fresh checks.
  if (locks.retained) {
    if (state.kind !== 'spec_change' || state.phase !== 'awaiting_approval' || publication !== 'none' ||
        locks.retained.some(path => !locks.acquired.includes(path) || !locks.desired.includes(path))) {
      throw new Error('Invalid pending approval lock set');
    }
    await keepOnly(store, record, locks.retained);
  }
  const previous = new Set(state.locks!.acquired);
  const refusal = await acquire(store, record, maxFeatures);
  if (refusal) {
    // Leave the durable intent intact, but never hold a partial set from this repair attempt.
    const added = state.locks!.acquired.filter(path => !previous.has(path));
    if (added.length) {
      for (const path of added) await releaseLock(store, state, path);
      state.locks!.acquired = state.locks!.acquired.filter(path => previous.has(path));
      await store.save(record);
    }
    throw new Error(refusal);
  }
}
