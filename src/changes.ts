import { posix } from 'node:path';
import { createHash } from 'node:crypto';
import type { Change, IntegrationResolution, Policy } from './contracts.ts';
import { digest } from './domain.ts';
import { BudgetExceeded, hasApprovedPlan, type BudgetBreach, type Lifecycle, type LifecycleKind, type Stage } from './lifecycle.ts';
import { isSpecArtifact, specArtifactPatterns, specFeature, specIssue } from './spec.ts';

export function isTestPath(path: string, policy: Policy): boolean {
  return policy.testPaths.some(pattern => posix.matchesGlob(path, pattern));
}

export function isDocsPath(path: string, policy: Policy): boolean {
  return policy.docsPaths.some(pattern => posix.matchesGlob(path, pattern));
}

function matches(path: string, patterns: readonly string[]): boolean {
  return patterns.some(pattern => posix.matchesGlob(path.toLowerCase(), pattern.toLowerCase()));
}

export function isConstitutionPath(path: string, policy: Policy): boolean {
  return /^\.specify(?:\/|$)/i.test(path) || matches(path, policy.spec?.constitutionPaths ?? []);
}

export function isProtectedPath(path: string, policy: Policy): boolean {
  const normalized = path.toLowerCase();
  return normalized.startsWith('.github/') || normalized.startsWith('.sdlc') ||
    isConstitutionPath(path, policy) || /(^|\/)agents\.md$/.test(normalized) || matches(path, policy.protectedPaths);
}

export function isBuildManifest(path: string, policy: Policy): boolean {
  return path === '.sdlc/build-manifest.json' && !!policy.spec?.derivedPaths.includes(path);
}

export function isReservedForSpec(path: string, policy: Policy): boolean {
  return /^(?:specs|\.sdlc)(?:\/|$)/i.test(path) || isConstitutionPath(path, policy) ||
    matches(path, policy.spec?.specPaths ?? []) || matches(path, policy.spec?.derivedPaths ?? []);
}

export function maintenanceForbidden(path: string, policy: Policy, kind: Lifecycle['kind']): boolean {
  return kind !== undefined || isReservedForSpec(path, policy);
}

export function isSafePath(path: string): boolean {
  return /^[a-zA-Z0-9_./-]+$/.test(path) && !path.startsWith('/') &&
    !path.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git');
}

// Test-check diagnostics name only paths a coding repair may edit, so a candidate failure never routes to baseline maintenance.
export function isRepairableSourcePath(path: string, policy: Policy): boolean {
  return path.length <= 240 && isSafePath(path) && !isTestPath(path, policy) && !isProtectedPath(path, policy);
}

export interface BaselineCoverage { lines: number; branches: number; sha: string }

export interface ChangeContext {
  baselineTests?: readonly string[];
  mutableBaselineTests?: readonly string[];
  // The part of the mutable files that a build may delete, because every requirement of the file is retired.
  removableBaselineTests?: readonly string[];
  features?: readonly string[];
  issueNumber?: number;
}

// A build runs under its own task, job, file and byte budgets. Every other kind keeps the global limits.
export function changeLimits(policy: Policy, kind: LifecycleKind | undefined) {
  const { maxTasks, maxJobs, maxFiles, maxChangeBytes } = kind === 'build' && policy.spec ? policy.spec.build : policy;
  return { maxTasks, maxJobs, maxFiles, maxChangeBytes };
}

const budgetMessages = { files: 'Changed-file budget exceeded', bytes: 'Change-size budget exceeded' } as const;

// The collector reports a build that outgrew its file or byte budget as a stop-only result. The controller accepts it only for a
// stage that may change files, and only while the observed value is still over the policy limit. It words the stop itself, so
// nothing from the worker reaches the status text.
export function acceptBudgetStop(kind: LifecycleKind | undefined, stage: Stage, budget: BudgetBreach, policy: Policy): BudgetExceeded {
  const limits = changeLimits(policy, kind);
  const limit = budget.limit === 'files' ? limits.maxFiles : limits.maxChangeBytes;
  if (kind !== 'build' || !permissions.build.agents[stage] || budget.observed <= limit) {
    throw new Error('Budget stop does not match a build stage that may change files');
  }
  return new BudgetExceeded(budgetMessages[budget.limit], budget);
}

// Frozen automatic files and approved grants make the whole-file mutable list. A grant never adds a deletion right.
export function changeAuthority(state: Lifecycle, baselineTests: readonly string[] = []): [LifecycleKind, ChangeContext] {
  const approved = state.kind && hasApprovedPlan(state);
  const proposal = state.plan?.specProposal;
  const features = state.spec?.features.filter(feature => proposal?.some(entry => entry.feature === feature));
  const build = approved && state.build && 'scope' in state.build ? state.build : undefined;
  return [state.kind ?? 'delivery', { baselineTests, issueNumber: approved ? state.issueNumber : undefined,
    features: approved ? features : [],
    mutableBaselineTests: build ? [...new Set([...build.automatic ?? [], ...build.grants])].sort() : [],
    removableBaselineTests: build?.removable ?? [] }];
}

type AgentPermission = 'unprotected' | 'application' | 'tests' | 'docs' | 'artifacts';
type DerivedPermission = 'records' | 'manifest';
type Permission = AgentPermission | DerivedPermission | 'candidate';
const permissions: Record<LifecycleKind, { agents: Partial<Record<Stage, AgentPermission>>; controller?: DerivedPermission }> = {
  delivery: { agents: { code: 'unprotected', test: 'tests', document: 'docs' } },
  spec_change: { agents: { code: 'artifacts' }, controller: 'records' },
  build: { agents: { code: 'application', test: 'tests', document: 'docs' }, controller: 'manifest' },
};

export function isImmutableTest(path: string, policy: Policy, kind: LifecycleKind, context: ChangeContext): boolean {
  return isTestPath(path, policy) && !!context.baselineTests?.includes(path) &&
    !(kind === 'build' && context.mutableBaselineTests?.includes(path));
}

export interface Capabilities {
  kind: LifecycleKind;
  stage: Stage;
  canProposeChanges: boolean;
  writablePaths: string[];
  specPaths: string[];
  derivedPaths: string[];
  mutableBaselineTests: string[];
  removableTests: string[];
  protectedPaths: string[];
  immutableTests: string[];
  testPaths: string[];
  docsPaths: string[];
  maxFiles: number;
  maxChangeBytes: number;
  // The trusted test gate. The baseline is present only while it describes the current base under the trusted harness.
  coverage: { sourcePaths: string[]; minimum: { lines: number; branches: number }; maxDrop: number; baseline?: BaselineCoverage };
}

export function describeCapabilities(stage: Stage, policy: Policy, kind: LifecycleKind, context: ChangeContext,
  baselineCoverage?: BaselineCoverage): Capabilities {
  const permission = kind === 'delivery' || policy.spec ? permissions[kind].agents[stage] : undefined;
  const specPaths = kind === 'delivery' ? [] : policy.spec?.specPaths ?? [];
  const derivedPaths = kind === 'delivery' ? [] : policy.spec?.derivedPaths ?? [];
  const baseline = [...new Set(context.baselineTests)].sort();
  const mutableBaselineTests = baseline.filter(path => kind === 'build' && context.mutableBaselineTests?.includes(path) &&
    isTestPath(path, policy) && !isProtectedPath(path, policy) && !isReservedForSpec(path, policy));
  const limits = changeLimits(policy, kind);
  const writablePaths = permission === 'artifacts' ? (context.features ?? []).flatMap(feature =>
    specArtifactPatterns.map(file => `specs/${feature}-*/${file}`)) :
    permission === 'tests' ? policy.testPaths : permission === 'docs' ? policy.docsPaths : permission ? ['**'] : [];
  return {
    kind, stage, canProposeChanges: writablePaths.length > 0, writablePaths, specPaths, derivedPaths, mutableBaselineTests,
    removableTests: mutableBaselineTests.filter(path => context.removableBaselineTests?.includes(path)),
    protectedPaths: [...new Set(['.github/**', '.sdlc*', '.specify/**', '**/AGENTS.md', ...policy.protectedPaths,
      ...(policy.spec?.constitutionPaths ?? []), ...derivedPaths, ...(kind === 'build' ? ['specs/**', ...specPaths] : [])])],
    immutableTests: baseline.filter(path => !mutableBaselineTests.includes(path)), testPaths: policy.testPaths, docsPaths: policy.docsPaths,
    maxFiles: limits.maxFiles, maxChangeBytes: limits.maxChangeBytes,
    coverage: { sourcePaths: policy.sourcePaths, minimum: { lines: policy.coverage.lines, branches: policy.coverage.branches },
      maxDrop: policy.coverage.maxDrop, ...(baselineCoverage ? { baseline: { ...baselineCoverage } } : {}) },
  };
}

type ProposedChange = Change & { mode?: string };

export function assessChanges(changes: ProposedChange[], stage: Stage, policy: Policy, kind: LifecycleKind, context: ChangeContext) {
  try {
    validateChanges(changes, stage, policy, kind, context);
    return { allowed: true as const, reason: 'permitted' as const };
  } catch (error) {
    return { allowed: false as const, reason: error instanceof Error ? error.message : 'Changes are not permitted' };
  }
}

export interface SnapshotEntry { sha?: string; mode?: string; type?: string; size?: number }
type Snapshot = ReadonlyMap<string, SnapshotEntry>;

export function baselineTestPaths(files: Snapshot, policy: Policy): string[] {
  return [...files.keys()].filter(path => isTestPath(path, policy)).sort();
}

export function constitutionHash(files: Snapshot, policy: Policy): string {
  const entries = [...files.keys()].filter(path => isConstitutionPath(path, policy)).sort().map(path => {
    const { sha, type, mode } = files.get(path)!;
    if (!sha || !type || !mode) throw new Error('Incomplete constitution tree entry');
    return [path, type, mode, sha];
  });
  return digest(entries);
}

export class SourceConstitutionChanged extends Error {}

export function assertSourceConstitution(frozen: Snapshot | string, base: Snapshot, policy: Policy): void {
  if ((typeof frozen === 'string' ? frozen : constitutionHash(frozen, policy)) !== constitutionHash(base, policy)) {
    throw new SourceConstitutionChanged('The source constitution changed; use /sdlc revise');
  }
}

function same(first?: SnapshotEntry, second?: SnapshotEntry): boolean {
  return first?.sha === second?.sha && first?.mode === second?.mode && first?.type === second?.type;
}

export function mergeSnapshots(base: Map<string, SnapshotEntry>, source: Map<string, SnapshotEntry>, target: Map<string, SnapshotEntry>,
  resolutions: IntegrationResolution[] = []) {
  const result: { path: string; sha: string; mode: string; type: string }[] = [];
  const used = new Set<string>();
  const paths = [...new Set([...base.keys(), ...source.keys(), ...target.keys()])].sort();
  for (const path of paths) {
    const leaf = (snapshot: Map<string, SnapshotEntry>) => snapshot.get(path)?.type === 'tree' ? undefined : snapshot.get(path);
    const before = leaf(base), feature = leaf(source), baseline = leaf(target);
    let selected: SnapshotEntry | undefined;
    if (same(feature, before)) selected = baseline;
    else if (same(baseline, before) || same(feature, baseline)) selected = feature;
    else {
      const resolution = resolutions.find(item => item.path === path);
      if (!resolution) throw new Error(`Integration conflict at ${path}`);
      if (resolution.baseSha !== (before?.sha ?? null) || resolution.sourceSha !== (feature?.sha ?? null) ||
          resolution.targetSha !== (baseline?.sha ?? null) || [before, feature, baseline].some(entry => entry &&
            (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode ?? '')))) {
        throw new Error(`Stale or unsupported integration resolution at ${path}`);
      }
      used.add(path);
      if (resolution.content !== null) selected = { mode: feature?.mode ?? baseline?.mode ?? '100644', type: 'blob',
        sha: createHash('sha1').update(`blob ${Buffer.byteLength(resolution.content)}\0${resolution.content}`).digest('hex') };
    }
    if (selected) {
      if (!selected.sha || !selected.mode || !selected.type) throw new Error('Incomplete integration tree entry');
      result.push({ path, sha: selected.sha, mode: selected.mode, type: selected.type });
    }
  }
  if (used.size !== resolutions.length) throw new Error('Integration resolutions must target distinct current conflicts');
  if (result.some(entry => result.some(other => other !== entry && entry.path.startsWith(`${other.path}/`)))) {
    throw new Error('Integration conflict between a file and directory');
  }
  return result;
}

export function validateChanges(changes: ProposedChange[], stage: Stage, policy: Policy, kind: LifecycleKind, context: ChangeContext): void {
  const permission = permissions[kind].agents[stage];
  if (!permission && changes.length) throw new Error('Read-only stage proposed changes');
  if (permission) validateBatch(changes, permission, policy, kind, context);
}

export function validateControllerChanges(changes: ProposedChange[], policy: Policy, kind: LifecycleKind, context: ChangeContext): void {
  const permission = permissions[kind].controller;
  if (!permission) throw new Error('Delivery has no controller-derived files');
  validateBatch(changes, permission, policy, kind, context);
}

export class SpecGateError extends Error {
  constructor(rule: string, path = 'specs/', line = 1) {
    const issue = specIssue(rule, path, line);
    super(`${issue.rule} ${issue.path}:${issue.line}`);
  }
}

// Compare both complete trees, not the last report or a capped compare-commits response.
export function validateSpecCandidate(base: Snapshot, head: Snapshot, policy: Policy, context: ChangeContext): void {
  const changes: ProposedChange[] = [];
  for (const path of new Set([...base.keys(), ...head.keys()])) {
    const before = base.get(path), after = head.get(path);
    if (same(before, after)) continue;
    if ((!before || before.type === 'tree') && (!after || after.type === 'tree')) continue;
    for (const entry of [before, after]) {
      if (entry && (entry.type !== 'blob' || entry.mode !== '100644' || !entry.sha)) {
        throw new SpecGateError('candidate-mode', path);
      }
    }
    changes.push({ path, content: after ? '' : null });
  }
  validateBatch(changes, 'candidate', policy, 'spec_change', context);
}

function validateSpecWrite({ path, mode, content }: ProposedChange, permission: Permission, policy: Policy,
  context: ChangeContext): void {
  if (mode !== undefined && mode !== '100644') throw new Error(`Invalid spec file mode: ${path}`);
  if (permission === 'manifest' && content !== null && isBuildManifest(path, policy)) return;
  const feature = specFeature(path);
  const approved = feature !== undefined && context.features?.includes(feature);
  const derived = matches(path, policy.spec?.derivedPaths ?? []);
  if ((permission === 'artifacts' || permission === 'candidate') && approved && !derived && isSpecArtifact(path)) return;
  if ((permission === 'records' || permission === 'candidate') && derived && content !== null &&
      (context.issueNumber && path === `specs/changes/issue-${context.issueNumber}.md` ||
       approved && /^specs\/[^/]+\/requirements\.json$/.test(path))) return;
  if (permission === 'candidate') throw new SpecGateError('candidate-diff', path);
  throw new Error(`Not an approved spec change: ${path}`);
}

function validateBatch(changes: ProposedChange[], permission: Permission, policy: Policy,
  kind: LifecycleKind, context: ChangeContext): void {
  const limits = changeLimits(policy, kind);
  if (permission !== 'candidate' && changes.length > limits.maxFiles) {
    throw new BudgetExceeded(budgetMessages.files, { limit: 'files', observed: changes.length });
  }
  if (kind !== 'delivery' && !policy.spec && (changes.length || permission === 'candidate')) {
    if (permission === 'candidate') throw new SpecGateError('candidate-diff');
    throw new Error('Spec policy is required for spec and build changes');
  }
  const seen = new Set<string>();
  const prefixes = new Map<string, string>();
  let bytes = 0;
  for (const change of changes) {
    const path = change.path;
    const reject = (message: string) => {
      if (permission === 'candidate') throw new SpecGateError('candidate-diff', path);
      throw new Error(message);
    };
    if (!isSafePath(path)) reject(`Unsafe file path: ${path}`);
    const normalized = path.toLowerCase();
    if (seen.has(normalized)) reject('Duplicate or case-colliding file paths');
    if (prefixes.has(normalized)) reject('Conflicting file and directory changes');
    const segments = path.split('/');
    for (let depth = 1; depth <= segments.length; depth += 1) {
      const prefix = segments.slice(0, depth).join('/');
      const folded = prefix.toLowerCase();
      if (seen.has(folded)) reject('Conflicting file and directory changes');
      const previous = prefixes.get(folded);
      if (previous && previous !== prefix) reject('Case-colliding directory paths');
      prefixes.set(folded, prefix);
    }
    seen.add(normalized);
    if (permission !== 'manifest' && isProtectedPath(path, policy)) reject(`Protected file: ${path}`);
    if (isImmutableTest(path, policy, kind, context)) reject('Existing baseline tests are immutable');
    if (kind === 'build' && change.content === null && isTestPath(path, policy) && context.baselineTests?.includes(path) &&
        !context.removableBaselineTests?.includes(path)) {
      reject('A baseline test can be deleted only when all its requirements are retired');
    }
    if (permission === 'tests' && !isTestPath(path, policy)) throw new Error('Testing agent may only change tests');
    if (permission === 'docs' && !isDocsPath(path, policy)) {
      throw new Error('Documentation agent may only change documentation');
    }
    if (kind === 'spec_change' || permission === 'manifest') validateSpecWrite(change, permission, policy, context);
    else if (kind === 'build' && isReservedForSpec(path, policy)) {
      throw new Error(`Build cannot change spec files: ${path}`);
    }
    if (change.content?.includes('\0')) throw new Error('Binary files are not supported');
    bytes += Buffer.byteLength(change.content ?? '', 'utf8');
    if (bytes > limits.maxChangeBytes) throw new BudgetExceeded(budgetMessages.bytes, { limit: 'bytes', observed: bytes });
  }
}