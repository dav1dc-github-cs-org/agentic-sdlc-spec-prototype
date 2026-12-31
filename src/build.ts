import { createHash } from 'node:crypto';
import { assertSourceConstitution, SourceConstitutionChanged, constitutionHash, isProtectedPath, isReservedForSpec, isSafePath, isTestPath,
  type SnapshotEntry } from './changes.ts';
import { buildStateSchema, planPolicySchema, type BuildRequest, type FrozenBuild, type PlanPolicy, type Policy } from './contracts.ts';
import { buildHash, digest, matchesBuildPlan, planHash, type Plan } from './domain.ts';
import type { Lifecycle } from './lifecycle.ts';
import { buildManifestPath, buildManifestSchema, checkSpecSnapshot, constitutionPath, parseSpec, requirementsSchema,
  scanAnnotations, specFeature, specHash, type BuildManifest, type RequirementsByFeature } from './spec.ts';

export interface BuildBaseline {
  sha: string;
  policy: Policy;
  source: ReadonlyMap<string, SnapshotEntry>;
  control: ReadonlyMap<string, SnapshotEntry>;
  files: ReadonlyMap<string, string>;
  tests: ReadonlyMap<string, string>;
  isAncestor(sha: string): Promise<boolean>;
}

export const staleBuild = 'the spec changed since the freeze; use /sdlc revise';
const restrict = 'Build refused: restrict the scope by feature.';
export class BuildRefusal extends Error {}
export class SpecBaselineDefect extends BuildRefusal {
  constructor(rule: string) {
    super(`spec_baseline_defect: ${rule}. A human must repair the default branch. Then a writer can use /sdlc retry.`);
  }
}

async function snapshot({ files, policy, source, control, isAncestor }: BuildBaseline) {
  if (!policy.spec) throw new BuildRefusal('Build refused: spec mode is not enabled.');
  for (const tree of [source, control]) {
    const entry = tree.get(constitutionPath);
    if (entry?.type !== 'blob' || entry.mode !== '100644' || !entry.sha) throw new SpecBaselineDefect('missing-constitution');
  }
  // This is the published tree itself. Its checked records preserve prior retirements, not candidate edits.
  const { issues } = checkSpecSnapshot(files, policy.spec, { base: files });
  if (issues.length) throw new SpecBaselineDefect(issues[0]!.rule);
  const records: RequirementsByFeature = {};
  for (const [path, text] of files) {
    const feature = specFeature(path);
    if (feature && path.endsWith('/requirements.json') && path.split('/').length === 3) {
      records[feature] = requirementsSchema.parse(JSON.parse(text));
    }
  }
  const raw = files.get(buildManifestPath);
  const manifest = raw === undefined ? undefined : buildManifestSchema.parse(JSON.parse(raw));
  if (manifest && !await isAncestor(manifest.specSha)) throw new SpecBaselineDefect('manifest-ancestry');
  return { records, manifest, specHash: specHash(records),
    manifestHash: raw === undefined ? null : createHash('sha256').update(raw).digest('hex'),
    constitutionHash: constitutionHash(source, policy), controlConstitutionHash: constitutionHash(control, policy) };
}

export function buildScope(records: RequirementsByFeature, manifest: BuildManifest | undefined,
  features: string[] | undefined, limit: number) {
  const scope: FrozenBuild['scope'] = { added: [], modified: [], retired: [], rework: [] };
  const requirements: { id: string; hash: string }[] = [];
  const planChanges: string[] = [];
  if (features?.some(feature => !records[feature])) throw new BuildRefusal('Build refused: unknown feature.');
  for (const feature of Object.keys(records).sort()) {
    if (features && !features.includes(feature)) continue;
    const { active, retired, bodyHash, planHash } = records[feature]!;
    const previous = manifest?.features[feature];
    const start = requirements.length;
    if (previous?.planHash !== planHash) planChanges.push(feature);
    const rework = !!previous && (previous.bodyHash !== bodyHash || previous.planHash !== planHash);
    if (rework) scope.rework.push(feature);
    for (const [id, hash] of Object.entries(active)) {
      const built = manifest?.built[id];
      if (!built) scope.added.push(id);
      else if (built !== hash) scope.modified.push(id);
      if (built !== hash || rework) requirements.push({ id, hash });
    }
    for (const [id, hash] of Object.entries(retired)) if (manifest?.built[id]) {
      scope.retired.push(id);
      requirements.push({ id, hash });
    }
    if (requirements.length - start > limit) throw new BuildRefusal('Build refused: split the feature.');
  }
  if (!requirements.length && !scope.rework.length) throw new BuildRefusal('Build refused: the scope is empty.');
  if (requirements.length > limit) throw new BuildRefusal(restrict);
  for (const ids of Object.values(scope)) ids.sort();
  requirements.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return { scope, requirements, planChanges };
}

function grantable(path: string, baseline: BuildBaseline) {
  const { tests, policy } = baseline;
  return tests.has(path) && isTestPath(path, policy) && path.length <= 240 && isSafePath(path) &&
    !isProtectedPath(path, policy) && !isReservedForSpec(path, policy);
}

function conflicts(scope: FrozenBuild['scope'], baseline: BuildBaseline) {
  const changed = new Set([...scope.modified, ...scope.retired]);
  const paths: string[] = [];
  for (const [path, scan] of scanAnnotations(baseline.tests)) {
    const ids = scan.tests.flatMap(test => test.ids);
    // An unsupported construct can hide a leaf. Never infer whole-file authority from a partial parse.
    const uncertain = !scan.supported || scan.ambiguous || scan.orphanAnnotations > 0;
    const mentions = (id: string) => ids.includes(id) || uncertain && baseline.tests.get(path)!.includes(id);
    if (![...changed].some(mentions)) continue;
    if (!grantable(path, baseline)) throw new BuildRefusal('Build refused: split the protected test file first.');
    if (!scan.fullyAnnotated || ids.some(id => !changed.has(id))) paths.push(path);
  }
  if (paths.length > 60) throw new BuildRefusal(restrict);
  return paths;
}

function checkedPolicy(proposal: PlanPolicy | undefined, requirements: NonNullable<FrozenBuild['requirements']>) {
  const policy = proposal ?? { allowTaskSplits: false, vendorSecurityPatches: [], dependencies: [] };
  if (policy.requirements && digest(policy.requirements) !== digest(requirements)) {
    throw new Error('Build requirements must match the frozen scope');
  }
  const result = planPolicySchema.safeParse({ ...policy, requirements });
  if (!result.success) throw new BuildRefusal(restrict);
  return result.data;
}

export async function freezeBuild(request: BuildRequest, baseline: BuildBaseline): Promise<FrozenBuild> {
  const { records, manifest, ...hashes } = await snapshot(baseline);
  const scope = buildScope(records, manifest, request.features, baseline.policy.spec!.build.maxScopeRequirements);
  const paths = conflicts(scope.scope, baseline);
  const minimum = checkedPolicy({ allowTaskSplits: false, dependencies: [], vendorSecurityPatches: [], mutableTests: paths },
    scope.requirements);
  const build = buildStateSchema.parse({ requestedBy: request.requestedBy, name: request.name, features: request.features,
    specSha: baseline.sha, ...hashes, ...scope, conflicts: paths, grants: [] });
  checkSize(buildDetails(build, baseline.files) + JSON.stringify(minimum));
  return build;
}

export function frozenBuild(state: Lifecycle): FrozenBuild {
  if (state.kind !== 'build' || !state.build || !('scope' in state.build) || !state.build.controlConstitutionHash ||
      !state.build.requirements || !state.build.conflicts || !state.build.planChanges) throw new BuildRefusal(staleBuild);
  return state.build;
}

export async function assertFrozen(state: Lifecycle, baseline: BuildBaseline): Promise<void> {
  const build = frozenBuild(state);
  try {
    const current = await snapshot(baseline);
    if (build.specHash !== current.specHash || build.manifestHash !== current.manifestHash ||
        build.controlConstitutionHash !== current.controlConstitutionHash) throw new BuildRefusal(staleBuild);
    assertSourceConstitution(build.constitutionHash, baseline.source, baseline.policy);
  } catch (error) {
    if (error instanceof BuildRefusal || error instanceof SourceConstitutionChanged) {
      throw new BuildRefusal(staleBuild);
    }
    throw error;
  }
}

function checkGrants(paths: string[], baseline: BuildBaseline) {
  if (paths.some(path => !grantable(path, baseline))) throw new Error('Each mutableTests grant must name an editable baseline test');
}

export function buildPolicy(state: Lifecycle, baseline: BuildBaseline, proposal?: PlanPolicy) {
  const build = frozenBuild(state);
  checkGrants(proposal?.mutableTests ?? [], baseline);
  return checkedPolicy(proposal, build.requirements!);
}

export function bindBuildPlan(state: Lifecycle, plan: Plan, baseline: BuildBaseline): void {
  plan.buildHash = buildHash(frozenBuild(state));
  plan.hash = planHash(plan);
  buildComment(state, plan, baseline.files);
}

export function approvedGrants(state: Lifecycle, baseline: BuildBaseline): string[] {
  const build = frozenBuild(state);
  const plan = state.plan!;
  if (!matchesBuildPlan(build, plan)) throw new Error('Plan does not match the frozen build');
  const paths = plan.policy?.mutableTests ?? [];
  checkGrants(paths, baseline);
  if ([...build.conflicts!, ...conflicts(build.scope, baseline)].some(path => !paths.includes(path))) {
    throw new Error('Grant each mixed test in mutableTests or split the file first. Use /sdlc revise.');
  }
  return [...paths];
}

function buildDetails(build: FrozenBuild, files: ReadonlyMap<string, string>) {
  const text = new Map<string, string>();
  for (const [path, source] of files) if (/^specs\/[^/]+\/spec\.md$/.test(path)) {
    for (const item of parseSpec(source).requirements) text.set(item.id, item.text);
  }
  const { added, modified, retired, rework } = build.scope;
  const rows = build.requirements!.map(({ id }) => {
    const operation = added.includes(id) ? 'added' : modified.includes(id) ? 'modified' : retired.includes(id) ? 'retired' : 'rework';
    const value = operation === 'retired' ? 'Retired (hash only)' : text.get(id);
    if (!value) throw new BuildRefusal(staleBuild);
    return `| ${id} | ${operation} | ${value.replaceAll(/[\\|`<>\[\]*_]/g, '\\$&').replaceAll(/\s+/g, ' ')} |`;
  });
  return `Spec snapshot: \`${build.specSha}\`. Release: ${build.name ?? 'unnamed'}.\n\n` +
    `| ID | Operation | Requirement at the snapshot |\n| --- | --- | --- |\n${rows.join('\n')}\n\n` +
    `New or changed plan.md (features): ${build.planChanges!.join(', ') || 'none'}.\n\n` +
    `Feature rework: ${rework.join(', ') || 'none'}.\n\nTest conflicts: ${build.conflicts!.join(', ') || 'none'}.`;
}

function checkSize(comment: string) {
  // Leave room for the idempotency marker in a GitHub issue comment.
  if (comment.length > 65_000) throw new BuildRefusal(restrict);
  return comment;
}

export function buildComment(state: Lifecycle, plan: Plan, files: ReadonlyMap<string, string>) {
  const build = frozenBuild(state);
  const grants = plan.policy?.mutableTests ?? [];
  return checkSize(`## Proposed plan v${plan.version}\n\nKind: **build**\n\n${buildDetails(build, files)}\n\n` +
    `Proposed mutableTests grants: ${grants.join(', ') || 'none'}.\n\n${plan.body}\n\n` +
    `Permissions and pins:\n\n\`\`\`json\n${JSON.stringify(plan.policy)}\n\`\`\`\n\nPlan hash: \`${plan.hash}\`\n\n` +
    `Repository writers (requested by @${build.requestedBy}): ` +
    (build.conflicts!.some(path => !grants.includes(path)) ? 'Grant each conflict or split the file before approval. ' :
      `Approve this release and its grants with \`/sdlc approve v${plan.version}\`. `) +
    'Use `/sdlc revise <feedback>` to freeze again.');
}
