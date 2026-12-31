import { createHash } from 'node:crypto';
import typescript from 'typescript/package.json' with { type: 'json' };
import { assertSourceConstitution, SourceConstitutionChanged, constitutionHash, isProtectedPath, isReservedForSpec, isSafePath, isTestPath,
  type SnapshotEntry } from './changes.ts';
import { buildStateSchema, maxAutomaticTests, planPolicySchema, type BuildRequest, type FrozenBuild, type PlanPolicy, type Policy,
  type SpecPolicy, type Change } from './contracts.ts';
import { buildHash, digest, hasFrozenInputs, matchesBuildPlan, planHash, type Plan } from './domain.ts';
import type { Job, Lifecycle } from './lifecycle.ts';
import { buildManifestPath, buildManifestSchema, checkSpecSnapshot, constitutionPath, isSpecArtifact, parseSpec, requirementsSchema,
  scanAnnotations, specFeature, specHash, type BuildManifest, type RequirementsByFeature, type SpecFiles } from './spec.ts';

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
export const manifestHash = (raw?: string) => raw === undefined ? null : createHash('sha256').update(raw).digest('hex');
const restrict = 'Build refused: restrict the scope by feature.';
export class BuildRefusal extends Error {}
// Fixed text for an exhausted budget. The controller never drops, merges or truncates work to fit.
export const budgetStop = (reason: string) => `Build stopped: ${reason}. The controller never truncates the scope. ` +
  'Restrict the scope by feature and use `/sdlc revise <feedback>`. A maintainer can raise `policy.spec.build` first.';
export class SpecBaselineDefect extends BuildRefusal {
  constructor(rule: string) {
    super(`spec_baseline_defect: ${rule}. A human must repair the default branch. Then a writer can use /sdlc retry.`);
  }
}

// This is the published tree itself. Its checked records preserve prior retirements, not candidate edits.
function checkedRecords(files: ReadonlyMap<string, string>, limits: SpecPolicy) {
  const { issues } = checkSpecSnapshot(files, limits, { base: files });
  if (issues.length) throw new SpecBaselineDefect(issues[0]!.rule);
  const records: RequirementsByFeature = {};
  for (const [path, text] of files) {
    const feature = specFeature(path);
    if (feature && path.endsWith('/requirements.json') && path.split('/').length === 3) {
      records[feature] = requirementsSchema.parse(JSON.parse(text));
    }
  }
  return records;
}

async function snapshot({ files, policy, source, control, isAncestor }: BuildBaseline) {
  if (!policy.spec) throw new BuildRefusal('Build refused: spec mode is not enabled.');
  for (const tree of [source, control]) {
    const entry = tree.get(constitutionPath);
    if (entry?.type !== 'blob' || entry.mode !== '100644' || !entry.sha) throw new SpecBaselineDefect('missing-constitution');
  }
  const records = checkedRecords(files, policy.spec);
  const raw = files.get(buildManifestPath);
  const manifest = raw === undefined ? undefined : buildManifestSchema.parse(JSON.parse(raw));
  if (manifest && !await isAncestor(manifest.specSha)) throw new SpecBaselineDefect('manifest-ancestry');
  return { records, manifest, specHash: specHash(records),
    manifestHash: manifestHash(raw),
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

// Decision D7. One pure rule gives the whole-file test authority of a build, so the freeze, the approval, the workers
// and the publication check the same lists. A file that mentions no modified or retired ID keeps its regression role.
function testMutability(scope: FrozenBuild['scope'], baseline: BuildBaseline) {
  const changed = new Set([...scope.modified, ...scope.retired]);
  const retired = new Set(scope.retired);
  const result = { conflicts: [] as string[], automatic: [] as string[], removable: [] as string[] };
  for (const [path, scan] of scanAnnotations(baseline.tests)) {
    const ids = scan.tests.flatMap(test => test.ids);
    // An unsupported construct can hide a leaf. Never infer whole-file authority from a partial parse.
    const uncertain = !scan.supported || scan.ambiguous || scan.orphanAnnotations > 0;
    const mentions = (id: string) => ids.includes(id) || uncertain && baseline.tests.get(path)!.includes(id);
    if (![...changed].some(mentions)) continue;
    if (!grantable(path, baseline)) throw new BuildRefusal('Build refused: split the protected test file first.');
    if (scan.fullyAnnotated && ids.every(id => changed.has(id))) {
      result.automatic.push(path);
      if (ids.every(id => retired.has(id))) result.removable.push(path);
    } else result.conflicts.push(path);
  }
  return result;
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
  const { conflicts, automatic, removable } = testMutability(scope.scope, baseline);
  if (automatic.length > maxAutomaticTests) {
    throw new BuildRefusal('Build refused: too many baseline test files would become editable. Restrict the scope by feature.');
  }
  const minimum = checkedPolicy({ allowTaskSplits: false, dependencies: [], vendorSecurityPatches: [], mutableTests: conflicts },
    scope.requirements);
  const build = buildStateSchema.parse({ requestedBy: request.requestedBy, name: request.name, features: request.features,
    specSha: baseline.sha, ...hashes, ...scope, conflicts, automatic, removable, grants: [] });
  checkSize(buildDetails(build, baseline.files) + JSON.stringify(minimum));
  // Every agent job receives these inputs, so a build that cannot fit them is refused before any job runs.
  specInputs(build, baseline.files, baseline.policy.spec!);
  return build;
}

export function frozenBuild(state: Lifecycle) {
  if (state.kind !== 'build' || !hasFrozenInputs(state.build)) throw new BuildRefusal(staleBuild);
  return state.build;
}

// The first accepted coding result of an approved, nonempty build commits the controller-generated manifest, even when the
// existing code already meets the scope. A later empty result or an empty feedback repair never writes.
export function initialBuildWrite(state: Lifecycle, job: Pick<Job, 'stage'>): boolean {
  if (state.kind !== 'build' || job.stage !== 'code' || state.buildOutput || state.prNumber !== undefined || state.prFeedback) return false;
  const build = frozenBuild(state);
  return build.requirements.length > 0 || build.scope.rework.length > 0;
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
  return checkedPolicy(proposal, build.requirements);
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
  const current = testMutability(build.scope, baseline);
  if ([...build.conflicts, ...current.conflicts].some(path => !paths.includes(path))) {
    throw new Error('Grant each mixed test in mutableTests or split the file first. Use /sdlc revise.');
  }
  // The writer reviewed these lists in the plan, so a different set needs a new freeze.
  if (digest(current.automatic) !== digest(build.automatic) || digest(current.removable) !== digest(build.removable)) {
    throw new Error('The baseline tests changed since the freeze. Use /sdlc revise.');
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
    `Feature rework: ${rework.join(', ') || 'none'}.\n\nTest conflicts: ${build.conflicts!.join(', ') || 'none'}.\n\n` +
    `Tests editable without a grant: ${build.automatic!.join(', ') || 'none'}.\n\n` +
    `Tests that may be deleted (every requirement retired): ${build.removable!.join(', ') || 'none'}.`;
}

// The in-scope feature files and the constitution at the frozen snapshot, for the agent context. The text is untrusted
// data. A set that exceeds the spec byte budget is refused and never cut.
function specInputs(build: FrozenBuild, files: ReadonlyMap<string, string>, limits: SpecPolicy) {
  const features = [...new Set([...build.requirements!.map(({ id }) => id.split('-')[1]!), ...build.scope.rework])].sort();
  const entries = [...files].filter(([path]) => isSpecArtifact(path) && features.includes(specFeature(path)!))
    .sort(([first], [second]) => first < second ? -1 : 1);
  const constitution = files.get(constitutionPath);
  if (constitution === undefined) throw new SpecBaselineDefect('missing-constitution');
  const bytes = [...entries.map(([, text]) => text), constitution].reduce((total, text) => total + Buffer.byteLength(text), 0);
  if (bytes > limits.maxSpecBytes) {
    throw new BuildRefusal('Build refused: the in-scope spec files and the constitution exceed the spec byte limit. Restrict the scope by feature.');
  }
  return { trust: 'untrusted-data' as const, specSha: build.specSha, specHash: build.specHash, features,
    files: entries.map(([path, content]) => ({ path, content })), constitution: { path: constitutionPath, content: constitution } };
}

// A worker derives the frozen spec and manifest hashes from its own checkout before it shows any text to an agent.
// A checkout that fails the spec rules or lacks the constitution has left the frozen snapshot, so the refusal is the same.
export function checkedSpecInputs(build: FrozenBuild, source: SpecFiles, limits: SpecPolicy) {
  const { files } = checkedBuildSnapshot(build, source, limits);
  return specInputs(build, files, limits);
}

export function checkedCandidateSpecInputs(state: Lifecycle, source: SpecFiles, limits: SpecPolicy) {
  const build = frozenBuild(state);
  const output = state.buildOutput;
  if (state.headSha !== state.baseSha && output?.headSha !== state.headSha) throw new BuildRefusal(staleBuild);
  const { files } = checkedBuildSnapshot(build, source, limits, output?.manifestHash ?? build.manifestHash);
  return specInputs(build, files, limits);
}

export function checkedBuildSnapshot(build: FrozenBuild, source: SpecFiles, limits: SpecPolicy, expected = build.manifestHash) {
  const files = new Map([...source].map(([path, file]) => [path, typeof file === 'string' ? file : file.content]));
  const manifest = files.get(buildManifestPath);
  let records: RequirementsByFeature | undefined;
  try { if (files.has(constitutionPath)) records = checkedRecords(files, limits); }
  catch (error) { if (!(error instanceof SpecBaselineDefect)) throw error; }
  if (!records || specHash(records) !== build.specHash || manifestHash(manifest) !== expected) {
    throw new BuildRefusal(staleBuild);
  }
  return { files, records, manifest: manifest === undefined ? undefined : buildManifestSchema.parse(JSON.parse(manifest)) };
}

export function buildManifest(state: Lifecycle, baseline: BuildBaseline, candidate: BuildBaseline, changes: readonly Change[]): string {
  const build = frozenBuild(state);
  const { records, manifest } = checkedBuildSnapshot(build, baseline.files, baseline.policy.spec!);
  const built = { ...manifest?.built };
  const features = { ...manifest?.features };
  const selected = new Set([...build.scope.rework, ...build.requirements.map(({ id }) => id.split('-')[1]!)]);
  for (const { id, hash } of build.requirements) {
    if (build.scope.retired.includes(id)) delete built[id];
    else built[id] = hash;
  }
  for (const feature of selected) {
    const { bodyHash, planHash } = records[feature]!;
    features[feature] = { bodyHash, planHash };
  }
  const tests = new Map(candidate.tests);
  for (const { path, content } of changes) if (isTestPath(path, baseline.policy)) {
    if (content === null) tests.delete(path);
    else tests.set(path, content);
  }
  const known = new Set([...Object.keys(built), ...Object.values(records).flatMap(record => Object.keys(record.active))]);
  const trace: BuildManifest['trace'] = {};
  for (const [path, scan] of scanAnnotations(tests)) {
    for (const id of new Set(scan.tests.flatMap(test => test.ids))) {
      if (known.has(id)) (trace[id] ??= []).push(path);
    }
  }
  const ordered = <T>(record: Record<string, T>) => Object.fromEntries(Object.keys(record).sort().map(key => [key, record[key]!]));
  return JSON.stringify(buildManifestSchema.parse({
    specSha: build.specSha, specHash: build.specHash, name: build.name, scope: build.scope, planHash: state.plan!.hash,
    built: ordered(built), features: ordered(features), toolVersions: { typescript: typescript.version }, trace: ordered(trace),
  }), null, 2) + '\n';
}

export async function buildDebt(baseline: BuildBaseline) {
  const { records, manifest } = await snapshot(baseline);
  const requirements: string[] = [];
  const features: string[] = [];
  for (const [feature, current] of Object.entries(records)) {
    const previous = manifest?.features[feature];
    if (previous?.bodyHash !== current.bodyHash || previous.planHash !== current.planHash) features.push(feature);
    for (const [id, hash] of Object.entries(current.active)) if (manifest?.built[id] !== hash) requirements.push(id);
    for (const id of Object.keys(current.retired)) if (manifest?.built[id]) requirements.push(id);
  }
  return { requirements: requirements.sort(), features: features.sort() };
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
    (build.conflicts.some(path => !grants.includes(path)) ? 'Grant each conflict or split the file before approval. ' :
      `Approve this release and its grants with \`/sdlc approve v${plan.version}\`. `) +
    'Use `/sdlc revise <feedback>` to freeze again.');
}
