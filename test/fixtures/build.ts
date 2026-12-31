import { readFileSync } from 'node:fs';
import { approvedGrants, bindBuildPlan, buildPolicy, freezeBuild, frozenBuild, type BuildBaseline } from '../../src/build.ts';
import { policySchema } from '../../src/contracts.ts';
import { approvePlan, buildHash, digest, makePlan, planHash } from '../../src/domain.ts';
import { createLifecycle, type Lifecycle } from '../../src/lifecycle.ts';
import { buildManifestPath, constitutionPath, requirementsSchema } from '../../src/spec.ts';

export const enabledPolicy = policySchema.parse({ ...JSON.parse(readFileSync('.github/sdlc/policy.json', 'utf8')), spec: {} });
export const readNote = (name: string) => readFileSync(`test/fixtures/spec/012-read-note/${name}`, 'utf8');
export const readerRecord = requirementsSchema.parse(JSON.parse(readNote('requirements.json')));

// The manifest of an earlier build. `built` names the requirement hashes that build covered.
export function manifestText(built: Record<string, string>, bodyHash = readerRecord.bodyHash) {
  return JSON.stringify({ built, features: { '012': { bodyHash, planHash: readerRecord.planHash } }, planHash: 'b'.repeat(64),
    scope: { added: [], modified: [], retired: [], rework: [] }, specHash: 'c'.repeat(64), specSha: 'c'.repeat(40),
    toolVersions: {}, trace: {} });
}

export type FixtureBaseline = Omit<BuildBaseline, 'files' | 'tests'> & { files: Map<string, string>; tests: Map<string, string> };

export function fixtureBaseline(tests: Record<string, string> = {}, built?: Record<string, string>, bodyHash?: string): FixtureBaseline {
  const files = new Map([[constitutionPath, 'Constitution']]);
  for (const name of ['spec.md', 'plan.md', 'requirements.json']) files.set(`specs/012-read-note/${name}`, readNote(name));
  if (built) files.set(buildManifestPath, manifestText(built, bodyHash));
  const source = new Map([[constitutionPath, { mode: '100644', type: 'blob', sha: 'a'.repeat(40) }]]);
  return { sha: 'a'.repeat(40), policy: enabledPolicy, source, control: new Map(source), files,
    tests: new Map(Object.entries(tests)), isAncestor: async () => true };
}

export function registerFrozenBuild(state: Lifecycle, grants: string[] = [], lists: { automatic?: string[]; removable?: string[] } = {}) {
  const requirements = [{ id: 'REQ-012-001', hash: digest('requirement') }];
  state.kind = 'build';
  state.build = { requestedBy: state.requester, grants, specSha: state.baseSha, specHash: digest('spec'),
    constitutionHash: digest('constitution'), controlConstitutionHash: digest('control'), manifestHash: null,
    requirements, conflicts: [], automatic: lists.automatic ?? [], removable: lists.removable ?? [], planChanges: [],
    scope: { added: [], modified: ['REQ-012-001'], retired: [], rework: [] } };
  if (state.plan) {
    state.plan.policy = { requirements, mutableTests: grants, allowTaskSplits: false, dependencies: [], vendorSecurityPatches: [] };
    state.plan.buildHash = buildHash(state.build);
    state.plan.hash = planHash(state.plan);
    if (state.approval) state.approval.planHash = state.plan.hash;
  }
  return state.build;
}

const permissions = { allowTaskSplits: false, vendorSecurityPatches: [], dependencies: [] };
export const buildRequest = { requestedBy: 'maintainer', grants: [] as [] };

// A registered build in the coding phase whose approved plan proposes these grants. The approval does not copy them to
// the build yet.
export async function plannedBuild(input: BuildBaseline, grants: string[] = [], features?: string[]) {
  const state = createLifecycle(7, 'maintainer', 'Build', input.sha, 'main', input.sha, undefined, buildRequest);
  state.build = await freezeBuild({ ...buildRequest, features }, input);
  const plan = makePlan('Build the scope.', 0, buildPolicy(state, input, { ...permissions, mutableTests: grants }));
  bindBuildPlan(state, plan, input);
  state.plan = plan;
  state.approval = approvePlan({ phase: 'awaiting_approval', plan, version: 1, authorized: true, actor: 'maintainer',
    commentId: 1, at: '2026-09-08T12:00:00Z' });
  state.phase = 'coding';
  return state;
}

export async function approvedBuild(input: BuildBaseline, grants: string[], features?: string[]) {
  const state = await plannedBuild(input, grants, features);
  frozenBuild(state).grants = approvedGrants(state, input);
  return state;
}
