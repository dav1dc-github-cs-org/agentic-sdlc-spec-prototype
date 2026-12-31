import { Octokit } from '@octokit/rest';
import { execFileSync } from 'node:child_process';
import { appendFileSync, closeSync, constants, existsSync, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { checkedBuildSnapshot, checkedCandidateSpecInputs, frozenBuild } from './build.ts';
import { assessChanges, changeAuthority, changeLimits, describeCapabilities, isRepairableSourcePath, isSafePath, validateChanges,
  type Capabilities, type ChangeContext } from './changes.ts';
import { advisoriesSchema, assertReportFor, blockerSchema, coverageNumbersSchema, lifecycleSchema, policySchema, reportSchema, resolvePolicy, shaSchema, specPolicySchema,
  traceabilitySchema, workerReportSchema, type Blocker, type Change, type Policy } from './contracts.ts';
import { dependencyChanges, dependencyPlan, validatePlanPolicy, verifyDependencyFiles } from './dependencies.ts';
import { buildHash } from './domain.ts';
import { feedbackFixes } from './feedback.ts';
import { GitHub } from './github.ts';
import { activeDecisions, assertJobAuthorization, BudgetExceeded, currentBaselineCoverage, executionHash, type Lifecycle, type LifecycleKind, type Stage,
  type TargetRef } from './lifecycle.ts';
import { checkJobs, isCheck, lifecycleKinds, profileFor } from './profiles.ts';
import { readUntrusted } from './sandbox.ts';
import { bundleFile, createBundle, manifestFile, manifestSchema, materialize, readManifest, requireFrozenBuild,
  sourceCommits, sourceDirectory, sourceMetadata, verifyManifest, workerTarget } from './source.ts';
import { checkSpecSnapshot, requirementsSchema, specFeature, specHash, specInputRules, specIssue,
  type RequirementsByFeature, type SpecIssue } from './spec.ts';
import { renderProposal } from './spec-proposal.ts';
import { readSpecBase, readSpecFiles, SpecInputError } from './spec-io.ts';
import { registryPath } from './targets.ts';
import { buildTraceIds, encodeTraceability, readTraceTests, runtimeReportLimit, TraceFailure, traceTests } from './traceability.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function prepareContext(state: Lifecycle, input: {
  issue: number; job: string; sourceSha: string; controlSha: string; stage: string; kind?: string;
}): void {
  const job = state.job;
  if (!job || state.issueNumber !== input.issue || job.id !== input.job ||
      job.inputSha !== input.sourceSha || state.headSha !== input.sourceSha ||
      job.controlSha !== input.controlSha || state.controlSha !== input.controlSha || job.stage !== input.stage ||
      input.kind !== undefined && input.kind !== profileFor(state.kind).kind ||
      ['paused', 'cancelled', 'blocked', 'merged', 'pr_open'].includes(state.phase)) {
    throw new Error('Dispatch does not match a runnable registered job');
  }
  if (state.kind === 'build') requireFrozenBuild(state);
  if (job.executionHash !== undefined && job.executionHash !== executionHash(state)) throw new Error('Execution breakdown changed');
  assertJobAuthorization(state, job);
}

export function readPersona(directory: string, stage: Stage, kind: LifecycleKind): string {
  if (!profileFor(kind).agents.includes(stage)) throw new Error('No agent for the registered stage');
  try {
    return readFileSync(join(directory, `${stage}.${kind}.agent.md`), 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    return readFileSync(join(directory, `${stage}.agent.md`), 'utf8');
  }
}

export function collectChanges(source: string, sha: string, stage: Stage, policy: Policy, kind: LifecycleKind, context: ChangeContext): Change[] {
  shaSchema.parse(sha);
  const directory = realpathSync(source);
  const git = (args: string[]) => execFileSync('git', ['-C', directory, ...args], {
    encoding: 'utf8', maxBuffer: 2_000_000, timeout: 30_000,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null',
      GIT_CONFIG_KEY_1: 'core.fsmonitor', GIT_CONFIG_VALUE_1: 'false' },
  }).split('\0').filter(Boolean);
  const paths = new Set([
    ...git(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', sha, '--']),
    ...git(['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  const changes: Change[] = [];
  const unsupported = 'Only bounded regular text files can be collected';
  const limits = changeLimits(policy, kind);
  // The first file over the byte limit. A build reports it after the scan, so a path or content error elsewhere wins in any order.
  let oversize: number | undefined;
  for (const path of paths) {
    validateChanges([{ path, content: '' }], stage, policy, kind, context);
    const absolute = resolve(directory, path);
    if (!absolute.startsWith(directory + sep)) throw new Error('File escapes the source checkout');
    let handle: number | undefined;
    try {
      if (kind === 'spec_change' && realpathSync(dirname(absolute)) !== dirname(absolute)) {
        throw new Error('Spec path contains a symlink');
      }
      // O_NOFOLLOW rejects a swapped symlink, and the descriptor is then the only path-independent view.
      handle = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
      const info = fstatSync(handle);
      if (!info.isFile()) throw new Error(unsupported);
      if (info.size > limits.maxChangeBytes) {
        if (kind !== 'build') throw new Error(unsupported);
        oversize ??= info.size;
        continue;
      }
      if (kind === 'spec_change' && (info.mode & 0o111)) throw new Error(`Invalid spec file mode: ${path}`);
      changes.push({ path, content: new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(handle)) });
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      if (code === 'ENOENT') changes.push({ path, content: null });
      else if (code === 'ELOOP') throw new Error(unsupported);
      else throw error;
    } finally {
      if (handle !== undefined) closeSync(handle);
    }
  }
  if (oversize !== undefined) throw new BudgetExceeded('Change-size budget exceeded', { limit: 'bytes', observed: oversize });
  validateChanges(changes, stage, policy, kind, context);
  return changes.sort((first, second) => first.path.localeCompare(second.path));
}

export function restoreCheckpoint(state: Lifecycle, source: string, policy: Policy, baselineTests: readonly string[]): boolean {
  const job = state.job!;
  const checkpoint = state.recoveries?.find(recovery => recovery.status === 'active' && recovery.checkpoint &&
    recovery.checkpoint.job.inputSha === job.inputSha && recovery.checkpoint.job.controlSha === job.controlSha &&
    recovery.checkpoint.job.planHash === job.planHash && recovery.checkpoint.job.taskId === job.taskId &&
    recovery.checkpoint.job.stage === job.stage && recovery.checkpoint.job.stepId === job.stepId &&
    recovery.checkpoint.job.executionHash === job.executionHash)?.checkpoint;
  if (!checkpoint) return false;
  validateChanges(checkpoint.changes, job.stage, policy, ...changeAuthority(state, baselineTests));
  writeDraft(source, checkpoint.changes);
  return true;
}

export function writeDraft(source: string, changes: Change[]): void {
  const directory = realpathSync(source);
  for (const change of changes) {
    if (!/^[a-zA-Z0-9_./-]+$/.test(change.path) || change.path.startsWith('/') ||
        change.path.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
      throw new Error('Unsafe draft path');
    }
    let parent = directory;
    for (const segment of change.path.split('/').slice(0, -1)) {
      const next = join(parent, segment);
      try { mkdirSync(next); }
      catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error; }
      if (realpathSync(next) !== next) throw new Error('Draft path contains a symlink');
      parent = next;
    }
    const path = join(directory, change.path);
    if (change.content === null) {
      try { unlinkSync(path); }
      catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
      continue;
    }
    const handle = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o644);
    try {
      if (!fstatSync(handle).isFile()) throw new Error('Draft target must be a regular file');
      ftruncateSync(handle, 0);
      writeFileSync(handle, change.content, 'utf8');
    } finally { closeSync(handle); }
  }
}

// The context lists the editable and the immutable baseline tests apart. Authority needs both to apply the deletion rule.
function allBaselineTests(capabilities?: Capabilities): string[] | undefined {
  return capabilities && [...capabilities.immutableTests, ...capabilities.mutableBaselineTests];
}

function workerInput() {
  const input = {
    issue: z.coerce.number().int().positive().parse(process.env.SDLC_ISSUE), job: process.env.SDLC_JOB ?? '',
    sourceSha: shaSchema.parse(process.env.SDLC_SOURCE_SHA), controlSha: shaSchema.parse(process.env.SDLC_CONTROL_SHA),
    stage: process.env.SDLC_STAGE ?? '', kind: process.env.SDLC_KIND,
  };
  if (process.env.GITHUB_SHA !== input.controlSha || process.env.GITHUB_ACTOR !== process.env.SDLC_BOT_LOGIN) {
    throw new Error('Worker must run the trusted workflow revision under the controller App identity');
  }
  return input;
}

function sourceManifest(state: Lifecycle, target: TargetRef, input: ReturnType<typeof workerInput>, policy: Policy) {
  const directory = resolve(process.env.GITHUB_WORKSPACE ?? process.cwd(), process.env.SDLC_SOURCE_DIR ?? sourceDirectory);
  const manifest = readManifest(directory);
  verifyManifest(manifest, { target, issue: input.issue, job: input.job, kind: state.kind,
    constitutionHash: state.kind === 'build' ? requireFrozenBuild(state).constitutionHash : undefined,
    preflight: state.job?.purpose === 'baseline_preflight',
    controlSha: input.controlSha, commits: sourceCommits(state) }, policy);
  return manifest;
}

export async function prepare(registry = join(root, registryPath)): Promise<void> {
  const policy = resolvePolicy(JSON.parse(readFileSync(join(root, '.github/sdlc/policy.json'), 'utf8')),
    process.env.SDLC_AIC_CREDIT_LIMIT);
  const input = workerInput();
  const target = workerTarget(process.env, registry);
  const control = new Octokit({ auth: process.env.GH_TOKEN });
  // Only control-plane state is read here; target code and trees arrive through the verified source manifest.
  const github = new GitHub(process.env.GITHUB_REPOSITORY ?? '', policy, process.env.SDLC_BOT_LOGIN ?? '', control,
    'auto', target && { ...target, api: control });
  const record = await github.load(input.issue);
  if (!record) throw new Error('No registered lifecycle');
  prepareContext(record.state, input);
  const job = record.state.job!;
  const metadata = target ? sourceManifest(record.state, target, input, policy) :
    record.state.kind === 'spec_change' && !isCheck(job.stage) ? await sourceMetadata(record.state, policy, true, github) :
      { baselineTests: await github.baselineTests(record.state) };
  const { baselineTests } = metadata;
  const profile = profileFor(record.state.kind);
  if (isCheck(job.stage) && (input.kind ?? 'delivery') !== profile.kind) throw new Error('Missing registered check kind');
  const capabilities = describeCapabilities(job.stage, policy, ...changeAuthority(record.state, baselineTests),
    currentBaselineCoverage(record.state, job.controlSha));
  // Only a baseline preflight measures coverage, and only of the probed baseline that it scans.
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT,
    `base_sha=${sourceCommits(record.state).base}\nscan_sha=${job.probeSha ?? input.sourceSha}\n` +
    `measure_baseline=${job.purpose === 'baseline_preflight' && profile.preflight !== 'spec'}\n`);
  if (process.env.GITHUB_OUTPUT && input.kind !== undefined) {
    const scanners = profile.scan.filter(scanner => scanner !== 'codeql');
    // A baseline preflight reports a failed spec check as a defect of the default branch, so the result can name it.
    appendFileSync(process.env.GITHUB_OUTPUT, `kind=${profile.kind}\nscanners=${JSON.stringify(scanners)}\n` +
      `codeql=${profile.scan.includes('codeql')}\nvalidation=${profile.validate[0]}\n` +
      `baseline_preflight=${job.purpose === 'baseline_preflight'}\n` +
      (profile.kind === 'spec_change' && job.specHash ? `spec_hash=${job.specHash}\n` : ''));
  }
  const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd();
  // A build job reads the frozen in-scope spec and the constitution as bounded untrusted data. An input that no longer
  // matches the freeze fails before any agent runs, and no part of it is cut to fit.
  const specInputs = record.state.kind === 'build' && !isCheck(job.stage) ? (() => {
    if (!policy.spec) throw new Error('Spec policy is required for build jobs');
    return checkedCandidateSpecInputs(record.state, readSpecFiles(join(workspace, 'source'), policy.spec), policy.spec);
  })() : undefined;
  if (!isCheck(job.stage)) {
    writeFileSync(join(workspace, '.sdlc-persona.md'), readPersona(join(root, '.github/agents'), job.stage, profile.kind));
  }
  if (record.state.job!.purpose === 'dependency_repair') {
    const changes = dependencyChanges(record.state, policy).filter(change => !record.state.dependencyPatches?.some(patch =>
      patch.path === change.path && patch.planHash === record.state.plan?.hash));
    writeDraft(join(workspace, 'source'), changes);
  }
  restoreCheckpoint(record.state, join(workspace, 'source'), policy, baselineTests);
  // A scan receipt and the full round contain untriaged or declined text. Do not pass them through the ordinary state.
  const { prFeedback, ...state } = record.state;
  state.evidence = state.evidence.map(({ advisories, ...item }) => item);
  writeFileSync(join(workspace, '.sdlc-context.json'), JSON.stringify({
    state, policy, capabilities,
    ...('constitutionHash' in metadata ? { sourceSpec: { specPaths: metadata.specPaths,
      constitutionPaths: metadata.constitutionPaths, constitutionHash: metadata.constitutionHash } } : {}),
    ...(specInputs ? { specInputs } : {}),
    ...(state.kind === 'spec_change' && job.stage === 'code' ?
      { requirementBlocks: renderProposal(state.plan!.specProposal!, state.spec!.allocation) } : {}),
    decisions: job.purpose && job.purpose !== 'pr_feedback' ? [] : activeDecisions(record.state),
    ...(job.purpose === 'pr_feedback' ? { findings: prFeedback!.findings } : {}),
    ...(prFeedback?.status === 'repairing' && ['code', 'review'].includes(job.stage) ? { repairs: feedbackFixes(prFeedback) } : {}),
    // No agent reads the build validation context. Its traceability job rechecks the repair binding with the round.
    ...(prFeedback && state.kind === 'build' && job.stage === 'validate' ? { prFeedback } : {}),
  }, null, 2));
  mkdirSync(join(workspace, '.sdlc-output'), { recursive: true });
  if (input.stage === 'security' || input.stage === 'code') {
    const security = input.stage === 'security';
    const checkpoint = {
      outcome: 'blocked' as const,
      summary: (security ? 'Security review incomplete. Review has not started.\n\n' : 'Coding work incomplete. Work has not started.\n\n') +
        `Scope: source commit ${input.sourceSha}.\n` +
        'Review coverage and evidence: no checks recorded.\n' +
        (security ? 'Outstanding work: all applicable security review areas.\n\n' : 'Outstanding work: all assigned acceptance criteria.\n\n') +
        'Stop reason and handoff: initial checkpoint only; complete the independent review before reporting pass.',
      blocker: { category: 'incomplete_work' as const, scope: security ? 'repository' as const : 'task' as const, paths: [],
        constraint: 'The registered stage has not completed', diagnostics: [], remedies: ['Continue the registered work and verify it'] },
    };
    writeFileSync(join(workspace, '.sdlc-output/report.json'), JSON.stringify(checkpoint));
    writeFileSync(join(workspace, '.sdlc-output/result.json'), JSON.stringify(reportSchema.parse({
      ...checkpoint, jobId: input.job, inputSha: input.sourceSha, changes: [],
    })));
  }
}

function collect(): void {
  const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd();
  const context = JSON.parse(readFileSync(join(workspace, '.sdlc-context.json'), 'utf8')) as {
    state: Lifecycle; policy: Policy; capabilities?: Capabilities;
  };
  const job = context.state.job!;
  const raw = workerReportSchema.parse(JSON.parse(readFileSync(join(workspace, '.sdlc-output/report.json'), 'utf8')));
  let changes: Change[];
  try {
    changes = collectChanges(join(workspace, 'source'), job.inputSha, job.stage, context.policy,
      ...changeAuthority(context.state, allBaselineTests(context.capabilities)));
  } catch (error) {
    if (context.state.kind !== 'build' || !(error instanceof BudgetExceeded) || !error.budget) throw error;
    // The prepared checkpoint would otherwise stay as the result, and the controller would retry it. A build over its file or
    // byte budget returns this stop and nothing else: no changes, and no text from the agent's report.
    writeFileSync(join(workspace, '.sdlc-output/result.json'), JSON.stringify(reportSchema.parse({
      jobId: job.id, inputSha: job.inputSha, outcome: 'blocked', budget: error.budget, changes: [],
      summary: `Build stopped: ${error.message}. The build budget in policy.spec.build is exhausted. No changes were collected.`,
    })));
    console.error(`Build stopped: ${error.message}. The controller stops this build and never truncates the scope. ` +
      'Do not shorten, split or retry the work to fit the budget.');
    return;
  }
  const report = reportSchema.parse({ ...raw, jobId: job.id, inputSha: job.inputSha, changes,
    ...(context.state.kind === 'spec_change' && job.stage === 'review' ? { kind: context.state.kind, specHash: job.specHash } : {}),
    ...(job.purpose === 'pr_feedback' ? { findingsHash: job.findingsHash } : {}) });
  assertReportFor(context.state.kind, job.stage, report, context.policy.spec);
  writeFileSync(join(workspace, '.sdlc-output/result.json'), JSON.stringify(report));
}

function checkPermissions(): void {
  const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd();
  const context = JSON.parse(readFileSync(join(workspace, '.sdlc-context.json'), 'utf8')) as {
    state: Lifecycle; policy: Policy; capabilities: Capabilities;
  };
  const paths = process.argv.slice(3);
  if (!paths.length) throw new Error('Provide at least one proposed path');
  const result = assessChanges(paths.map(path => ({ path, content: '' })), context.state.job!.stage,
    context.policy, ...changeAuthority(context.state, allBaselineTests(context.capabilities)));
  console.log(JSON.stringify(result));
  if (!result.allowed) process.exitCode = 1;
}

type Reporter = 'security' | 'codeql' | 'tests' | 'traceability';
const reporterLabels: Record<Reporter, string> = { security: 'Security scan diagnostics (untrusted scanner data)',
  codeql: 'CodeQL diagnostics (untrusted scanner data)', tests: 'Test diagnostics (untrusted check data)',
  traceability: 'Build traceability diagnostics' };

// A check may request only the recovery that it can prove; any other blocker falls back to the generic one.
function acceptsBlocker(reporter: Exclude<Reporter, 'traceability'>, blocker: Blocker): boolean {
  if (reporter === 'codeql') return true;
  const paths = [...blocker.paths, ...blocker.diagnostics.flatMap(item => item.path ? [item.path] : [])];
  const only = (tool: string) => blocker.diagnostics.length > 0 && blocker.diagnostics.every(item => item.tool === tool);
  if (blocker.scope !== 'repository') return false;
  if (reporter === 'tests') {
    const policy = resolvePolicy(JSON.parse(readFileSync(join(root, '.github/sdlc/policy.json'), 'utf8')));
    // A test result may request only a coding repair: never maintenance of protected files or immutable tests.
    return blocker.category === 'candidate_defect' && only('tests') && paths.every(path => isRepairableSourcePath(path, policy));
  }
  // An audit names only the lockfile that npm read, and a credential finding only waits for a maintainer.
  return blocker.category === 'candidate_defect' && only('audit') && paths.length > 0 &&
      paths.every(path => ['npm-shrinkwrap.json', 'package-lock.json'].includes(path)) ||
    blocker.category === 'capability_gap' && only('secrets') && paths.every(isSafePath);
}

const specFailureSchema = z.array(z.object({
  rule: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/), path: z.string().max(240), line: z.number().int().positive().max(1_000_000),
}).strict()).min(1).max(20);

// Rebuild diagnostics from bounded fields. Only the registered preflight can diagnose the default branch.
function specDefect(file: string | undefined, url: string, baseline: boolean): { blocker: Blocker; summary: string } | undefined {
  if (!file || !existsSync(file)) return undefined;
  let issues: SpecIssue[];
  try {
    const raw = readFileSync(file, 'utf8');
    if (raw.length > 16_000) return undefined;
    issues = specFailureSchema.parse(JSON.parse(raw)).map(item => specIssue(item.rule, item.path, item.line))
      .filter(issue => !specInputRules.has(issue.rule));
  } catch { return undefined; }
  if (!issues.length) return undefined;
  const named = issues.map(issue => `${issue.rule} ${issue.path}:${issue.line}`);
  const editable = issues.every(({ path }) => specFeature(path) && /^specs\/[^/]+\/(spec|plan)\.md$/.test(path));
  return {
    summary: (baseline ? 'The spec baseline check failed on the default branch: ' : 'The candidate spec check failed: ') +
      named.slice(0, 5).join('; ') +
      `${named.length > 5 ? `; ${named.length - 5} more` : ''}. Inspect ${url}.`,
    blocker: blockerSchema.parse({ category: baseline ? 'spec_baseline_defect' : editable ? 'candidate_defect' : 'spec_defect',
      scope: 'repository',
      paths: [...new Set(issues.map(issue => issue.path).filter(isSafePath))].sort(),
      constraint: baseline ? 'The default branch must pass the spec check before a spec change can start' :
        'The candidate must pass the spec check without changing approved requirements',
      diagnostics: issues.map((issue, index) => ({ tool: 'policy', ruleId: issue.rule, line: issue.line, message: named[index],
        ...isSafePath(issue.path) ? { path: issue.path } : {} })),
      remedies: baseline ? ['Repair the named rule and file on the default branch', 'Repeat the baseline preflight after the repair'] :
        [editable ? 'Repair only the approved prose or plan and repeat all gates' : 'Use /sdlc revise for a new approval'] }),
  };
}

function checks(): void {
  const jobId = process.env.SDLC_JOB;
  const inputSha = process.env.SDLC_SOURCE_SHA;
  const stage = process.env.SDLC_STAGE ?? '';
  if (!isCheck(stage)) throw new Error('Unexpected check stage');
  const results = JSON.parse(process.env.SDLC_CHECK_RESULTS ?? '{}') as Record<string, {
    result?: string; outputs?: { kind?: string; baseline_preflight?: string; spec_hash?: string; diagnostics?: string; blocker?: string; integration_hash?: string;
      coverage?: string; advisories?: string; traceability?: string };
  }>;
  const profile = profileFor(z.enum(lifecycleKinds).parse(results.prepare?.outputs?.kind ?? 'delivery'));
  if (process.env.SDLC_KIND !== undefined && process.env.SDLC_KIND !== results.prepare?.outputs?.kind) {
    throw new Error('Check kind does not match the registered profile');
  }
  // A foreign target's Reader-zone source job fetches its code and computes its integration; nothing else may reach it.
  const target = Boolean(process.env.SDLC_TARGET_ID);
  const integrationJob = target ? 'source' : 'integration';
  const { required } = checkJobs(profile, stage, target);
  const failed = required.filter(name => results[name]?.result !== 'success');
  let traceability: z.infer<typeof traceabilitySchema> | undefined;
  if (required.includes('traceability') && !failed.length) {
    const encoded = results.traceability?.outputs?.traceability;
    if (encoded && encoded.length <= 24_000) {
      try { traceability = traceabilitySchema.parse(JSON.parse(encoded)); } catch { /* Missing receipt fails the gate below. */ }
    }
    if (!traceability) failed.push('traceability_receipt');
  }
  const baseline = results.prepare?.outputs?.baseline_preflight === 'true';
  const candidateHash = profile.kind === 'spec_change' && !baseline ? results.prepare?.outputs?.spec_hash : undefined;
  if (profile.kind === 'spec_change' && (baseline ? stage !== 'validate' : !candidateHash)) {
    throw new Error('Missing registered spec candidate hash');
  }
  const integrationHash = stage === 'integrate' ? results[integrationJob]?.outputs?.integration_hash : undefined;
  if (stage === 'integrate' && !failed.length && !/^[a-f0-9]{64}$/.test(integrationHash ?? '')) {
    failed.push(target && results.source?.outputs?.blocker ? 'integration' : 'integration_receipt');
  }
  // The tests job runs candidate code, which writes the test report that the job's outputs parse; only an ordinary failure
  // may report through them.
  // A security finding waits for a maintainer, so it precedes a CodeQL repair of a candidate that must change anyway.
  const reporters: Reporter[] = [];
  if (stage === 'scan' && results.security?.result === 'failure') {
    const audit = process.env.SDLC_AUDIT_OUTPUTS;
    if (profile.scan.includes('audit') && audit && existsSync(audit)) {
      results.security.outputs = z.object({ diagnostics: z.string().optional(), blocker: z.string().optional() })
        .parse(JSON.parse(readFileSync(audit, 'utf8')));
    }
    reporters.push('security');
  }
  if (failed.includes('codeql')) reporters.push('codeql');
  if (stage === 'validate' && profile.validate.includes('tests') && results.tests?.result === 'failure') reporters.push('tests');
  if (required.includes('traceability') && results.traceability?.result === 'failure') reporters.push('traceability');
  let diagnostics = '';
  for (const reporter of reporters) {
    const encoded = results[reporter]?.outputs?.diagnostics;
    if (typeof encoded !== 'string' || encoded.length > 32_000) continue;
    try {
      const parsed = z.string().min(1).max(6000).safeParse(JSON.parse(encoded));
      // Two reports share the summary limit.
      if (parsed.success) diagnostics += `\n\n${reporterLabels[reporter]}:\n${parsed.data.slice(0, 10_000 / reporters.length)}`;
    } catch { /* Output that is not JSON adds no diagnostics. */ }
  }
  const decode = (encoded: string | undefined) => {
    if (!encoded || encoded.length > 32_000) return undefined;
    try { return blockerSchema.parse(JSON.parse(encoded)); } catch { return undefined; }
  };
  let blocker: Blocker | undefined;
  for (const reporter of reporters) {
    const reported = decode(results[reporter]?.outputs?.blocker);
    if (reported && reporter !== 'traceability' && acceptsBlocker(reporter, reported)) {
      blocker = reported;
      break;
    }
  }
  if (!blocker && failed.includes('integration')) blocker = decode(results[integrationJob]?.outputs?.blocker);
  const url = `https://github.com/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`;
  const defect = !blocker && stage === 'validate' && profile.validate.includes('spec-check') &&
    results.tests?.result === 'failure' && failed.length === 1 ?
    specDefect(process.env.SDLC_SPEC_FAILURE, url, baseline) : undefined;
  if (defect) blocker = defect.blocker;
  if (failed.length && !blocker && !(failed.length === 1 && failed[0] === 'traceability' && diagnostics)) blocker = {
    category: 'incomplete_work' as const, scope: 'repository' as const, paths: [],
    constraint: 'Required deterministic checks have not completed successfully', diagnostics: failed.map(name => ({
      tool: 'platform' as const, message: `${name}: ${results[name]?.result ?? 'missing'}` })),
    remedies: ['Inspect the failed check and retry only within the bounded recovery budget'] };
  // The optional coverage job runs only baseline code. Its numbers are agent context: they never decide this result.
  let baselineCoverage: z.infer<typeof coverageNumbersSchema> | undefined;
  const measured = results.coverage?.outputs?.coverage;
  if (stage === 'scan' && profile.preflight !== 'spec' && !failed.length && results.coverage?.result === 'success' && measured && measured.length <= 200) {
    try { baselineCoverage = coverageNumbersSchema.parse(JSON.parse(measured)); } catch { /* Malformed numbers add no context. */ }
  }
  const advisories = !failed.length && stage === 'scan' && profile.scan.includes('codeql') && results.codeql?.outputs?.advisories;
  const success = {
    scan: profile.scan.includes('codeql') ? 'CodeQL, dependency audit, and secret scanning passed.' : 'Secret scanning passed.',
    integrate: 'Approved baseline and retained feature trees were integrated without overlapping changes.',
    validate: profile.validate.includes('spec-check') ? 'Spec check passed.' :
      'Baseline and candidate test suites passed; candidate coverage meets the fixed thresholds and non-regression requirement.' +
        (traceability ? ' Build traceability passed.' : ''),
  };
  const report = reportSchema.parse({ jobId, inputSha, kind: profile.kind,
    ...(candidateHash ? { specHash: candidateHash } : {}),
    outcome: failed.length ? 'changes_requested' : 'pass',
    summary: defect?.summary ?? (failed.length ? `Required checks failed or did not run: ${failed.join(', ')}. Inspect ${url}.${diagnostics}` : success[stage]),
    ...(blocker ? { blocker } : {}), ...(stage === 'integrate' && !failed.length ? { integrationHash } : {}),
    ...(baselineCoverage ? { baselineCoverage } : {}),
    ...(traceability ? { traceability } : {}),
    ...(advisories ? { advisories: advisoriesSchema.parse(JSON.parse(advisories)) } : {}),
    changes: [],
  });
  mkdirSync('.sdlc-output', { recursive: true });
  writeFileSync('.sdlc-output/result.json', JSON.stringify(report));
}

function checkTraceability() {
  const context = z.object({ state: z.record(z.string(), z.unknown()), policy: z.unknown(), prFeedback: z.unknown().optional() })
    .loose().parse(JSON.parse(readFileSync('.sdlc-context.json', 'utf8')));
  if ('prFeedback' in context.state) throw new Error('Unexpected PR feedback in the ordinary state');
  const state = lifecycleSchema.parse({ ...context.state, ...(context.prFeedback === undefined ? {} : { prFeedback: context.prFeedback }) });
  const policy = policySchema.parse(context.policy);
  prepareContext(state, { issue: Number(process.env.SDLC_ISSUE), job: process.env.SDLC_JOB ?? '',
    sourceSha: process.env.SDLC_SOURCE_SHA ?? '', controlSha: process.env.SDLC_CONTROL_SHA ?? '', stage: 'validate', kind: 'build' });
  if (!policy.spec || !state.job?.planHash) throw new Error('Missing build validation policy or plan');
  const build = frozenBuild(state);
  const { records, manifest } = checkedBuildSnapshot(build, readSpecFiles('baseline', policy.spec), policy.spec);
  const { active, retired } = buildTraceIds(build);
  const effective = new Set(Object.values(records).flatMap(feature => [
    ...Object.keys(feature.active),
    ...Object.keys(feature.retired).filter(id => manifest?.built[id]),
  ]).filter(id => !retired.has(id)));
  const output = process.env.GITHUB_OUTPUT;
  const report = process.env.SDLC_TRACE_RESULTS;
  if (!output) throw new Error('Missing traceability output destination');
  try {
    const runtime = report ? readUntrusted(report, runtimeReportLimit) : undefined;
    if (!runtime) throw new Error('Missing bounded test results for traceability');
    const tests = traceTests(readTraceTests('source', policy), readTraceTests('baseline', policy), runtime.toString('utf8'),
      active, effective, retired);
    appendFileSync(output, `traceability=${encodeTraceability({ tests, buildHash: buildHash(build), planHash: state.job.planHash })}\n`);
  } catch (error) {
    if (error instanceof TraceFailure) appendFileSync(output, `diagnostics=${JSON.stringify(error.message)}\n`);
    throw error;
  }
}

function integrationBlocker(error: unknown) {
  const message = error instanceof Error ? error.message.slice(0, 2000) : 'Integration could not complete';
  return blockerSchema.parse({ category: 'approval_conflict', scope: 'repository', paths: [],
    constraint: 'The approved baseline must combine with retained work without discarding conflicting edits',
    diagnostics: [{ tool: 'policy', message }], remedies: ['Resolve the overlapping changes through a new scoped amendment'] });
}

async function integration(): Promise<void> {
  const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd();
  const context = JSON.parse(readFileSync(join(workspace, '.sdlc-context.json'), 'utf8')) as { state: Lifecycle; policy: Policy };
  const github = new GitHub(process.env.GITHUB_REPOSITORY ?? '', context.policy, process.env.SDLC_BOT_LOGIN ?? '',
    new Octokit({ auth: process.env.GH_TOKEN }));
  try {
    const hash = await github.integration(context.state);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `integration_hash=${hash}\n`);
  } catch (error) {
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `blocker=${JSON.stringify(integrationBlocker(error))}\n`);
    throw error;
  }
}

// Runs in the Reader zone: it alone holds target read access, and it never executes target code.
export async function source(registry = join(root, registryPath)): Promise<void> {
  const policy = resolvePolicy(JSON.parse(readFileSync(join(root, '.github/sdlc/policy.json'), 'utf8')));
  const input = workerInput();
  const target = workerTarget(process.env, registry);
  if (!target) throw new Error('The source job serves only registered foreign targets');
  const token = process.env.SDLC_READER_TOKEN;
  if (!token) throw new Error('The target Reader token is unavailable');
  const github = new GitHub(process.env.GITHUB_REPOSITORY ?? '', policy, process.env.SDLC_BOT_LOGIN ?? '',
    new Octokit({ auth: process.env.GH_TOKEN }), 'auto', { ...target, api: new Octokit({ auth: token }) });
  await github.verifyTarget();
  const record = await github.load(input.issue);
  if (!record) throw new Error('No registered lifecycle');
  prepareContext(record.state, input);
  const commits = sourceCommits(record.state);
  const metadata = await sourceMetadata(record.state, policy, target.spec === true, github);
  const directory = join(process.env.GITHUB_WORKSPACE ?? process.cwd(), sourceDirectory);
  mkdirSync(directory, { recursive: true });
  const outputs: string[] = [];
  let bundle = null;
  if (input.stage === 'integrate') {
    // A conflict is a reportable result, not a job failure; failing here would skip the trusted result job.
    try { outputs.push(`integration_hash=${await github.integration(record.state)}`); }
    catch (error) { outputs.push(`blocker=${JSON.stringify(integrationBlocker(error))}`); }
  } else {
    bundle = createBundle({ remote: `https://github.com/${target.repository}.git`, token, commits, output: join(directory, bundleFile) });
  }
  const manifest = manifestSchema.parse({ schemaVersion: 1, target: { id: target.id, repository: target.repository },
    issue: input.issue, job: input.job, controlSha: input.controlSha, commits, bundle, ...metadata });
  writeFileSync(join(directory, manifestFile), JSON.stringify(manifest));
  if (process.env.GITHUB_OUTPUT && outputs.length) appendFileSync(process.env.GITHUB_OUTPUT, `${outputs.join('\n')}\n`);
}

function materializeSource(): void {
  const [destination, sha] = process.argv.slice(3);
  const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd();
  materialize({ directory: resolve(workspace, process.env.SDLC_SOURCE_DIR ?? sourceDirectory),
    destination: destination ?? '', sha: sha ?? '', workspace });
}

function dependencies(): void {
  const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd();
  const context = JSON.parse(readFileSync(join(workspace, '.sdlc-context.json'), 'utf8')) as { state: Lifecycle; policy: Policy };
  validatePlanPolicy(dependencyPlan(context.state), context.policy, ...changeAuthority(context.state));
  const source = join(workspace, 'source');
  if (context.state.job?.purpose === 'dependency_preflight' && context.state.preflight?.kind === 'dependencies') {
    writeDraft(source, dependencyChanges(context.state, context.policy));
  }
  verifyDependencyFiles(context.state, source);
}

function specCommand(derive: boolean): SpecIssue[] {
  let failure = specIssue('arguments', 'specs/');
  try {
    const { values } = parseArgs({ args: process.argv.slice(3), options: {
      source: { type: 'string', default: process.cwd() === root ? '.' : 'source' },
      baseline: { type: 'string' }, base: { type: 'string' }, level: { type: 'string', default: derive ? 'draft' : 'publication' },
    } });
    if (!values.source || values.level !== 'draft' && values.level !== 'publication' ||
        values.baseline !== undefined && (!values.baseline || !values.base)) return [failure];
    const policyPath = '.github/sdlc/policy.json';
    failure = specIssue('policy', policyPath);
    const policy = resolvePolicy(JSON.parse(readFileSync(join(root, policyPath), 'utf8'))).spec ?? specPolicySchema.parse({});
    failure = specIssue('read-error', 'specs/');
    const directory = realpathSync(values.source);
    const base = readSpecBase(values.baseline ?? directory, policy, values.base);
    const files = readSpecFiles(directory, policy);
    const { issues, derived } = checkSpecSnapshot(files, policy, { base, level: values.level, derive });
    const expected = process.env.SDLC_SPEC_HASH;
    if (!derive && !issues.length && expected) {
      const records: RequirementsByFeature = {};
      for (const [path, file] of files) {
        const feature = specFeature(path);
        if (feature && /^specs\/[^/]+\/requirements\.json$/.test(path)) {
          records[feature] = requirementsSchema.parse(JSON.parse(typeof file === 'string' ? file : file.content));
        }
      }
      if (specHash(records) !== expected) return [specIssue('candidate-hash', 'specs/')];
    }
    if (derive && !issues.length) {
      failure = specIssue('write-error', 'specs/');
      writeDraft(directory, Array.from(derived, ([path, content]) => ({ path, content })));
    }
    return issues;
  } catch (error) {
    return [error instanceof SpecInputError ? error.issue : failure];
  }
}

if (import.meta.main) {
  const operation = process.argv[2];
  if (operation === 'prepare') await prepare();
  else if (operation === 'collect') collect();
  else if (operation === 'check') checkPermissions();
  else if (operation === 'checks') checks();
  else if (operation === 'traceability') checkTraceability();
  else if (operation === 'integrate') await integration();
  else if (operation === 'dependencies') dependencies();
  else if (operation === 'source') await source();
  else if (operation === 'materialize') materializeSource();
  else if (operation === 'spec-check' || operation === 'spec-derive') {
    const issues = specCommand(operation === 'spec-derive');
    for (const issue of issues) {
      console.error(`${issue.rule} ${issue.path}:${issue.line}`);
      process.exitCode = 1;
    }
    // No candidate text or exception messages leave the validator.
    if (issues.length && process.env.SDLC_SPEC_FAILURE) {
      writeFileSync(process.env.SDLC_SPEC_FAILURE, JSON.stringify(issues.slice(0, 20).map(({ rule, path, line }) =>
        ({ rule, path, line: Math.min(Math.max(line, 1), 1_000_000) }))));
    }
  }
  else throw new Error('Expected prepare, collect, check, checks, integrate, dependencies, source, materialize, spec-check, or spec-derive');
}