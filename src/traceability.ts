import { globSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import { isSafePath, isTestPath, type SnapshotEntry } from './changes.ts';
import { maxStateBytes, traceabilitySchema, type FrozenBuild, type Policy, type Report, type Traceability } from './contracts.ts';
import { readUntrusted } from './sandbox.ts';
import { scanAnnotations } from './spec.ts';

export const runtimeReportLimit = 8_000_000;

// Node's parent reporter owns stdout. Test stdout and stderr are events and are not forwarded to this channel.
export const traceReporter = `data:text/javascript,${encodeURIComponent(`
export default async function* (events) {
  for await (const { type, data } of events) {
    if (type === 'test:summary' && !data.file) {
      yield JSON.stringify(['summary', data.success, data.counts.tests]) + '\\n';
    } else if (['test:start', 'test:pass', 'test:fail'].includes(type)) {
      let file = data.file;
      if (typeof file === 'string' && file.startsWith(process.cwd() + '/')) file = file.slice(process.cwd().length + 1);
      yield JSON.stringify([type, data.nesting, file, data.name, data.details?.type ?? null,
        Boolean(data.skip), Boolean(data.todo)]) + '\\n';
    }
  }
}`)}`;

const row = z.tuple([z.enum(['test:start', 'test:pass', 'test:fail']), z.number().int().min(0).max(100),
  z.string().max(4096), z.string().min(1).max(1000), z.enum(['suite', 'test']).nullable(), z.boolean(), z.boolean()]);
const summary = z.tuple([z.literal('summary'), z.literal(true), z.number().int().nonnegative()]);
const key = (path: string, names: string[]) => JSON.stringify([path, ...names]);
const idsIn = (name: string): string[] => name.match(/(?<![\w-])REQ-\d+-\d{3}(?![\w-])/g) ?? [];

export class TraceFailure extends Error {}

function results(report: string, paths: ReadonlySet<string>) {
  const invalid = (path?: string) => new TraceFailure(`Incomplete test results${path ? `: ${path}` : '.'}`);
  if (!report || Buffer.byteLength(report) > runtimeReportLimit || !report.endsWith('\n')) throw invalid();
  const stack: { path: string; name: string; children: boolean }[] = [];
  const leaves = new Map<string, { path: string; passed: boolean }>();
  const lines = report.slice(0, -1).split('\n');
  for (const [index, line] of lines.entries()) {
    let data: unknown;
    try { data = JSON.parse(line); } catch { throw invalid(); }
    if (index === lines.length - 1) {
      const end = summary.safeParse(data);
      if (!end.success || stack.length || end.data[2] !== leaves.size) throw invalid();
      return leaves;
    }
    const parsed = row.safeParse(data);
    if (!parsed.success) throw invalid();
    const [type, depth, path, name, kind, skip, todo] = parsed.data;
    if (!paths.has(path)) throw invalid();
    if (type === 'test:start') {
      if (stack.length !== depth || stack.some(parent => parent.path !== path)) throw invalid(path);
      if (depth) stack[depth - 1]!.children = true;
      stack.push({ path, name, children: false });
    } else {
      const item = stack.pop();
      if (stack.length !== depth || item?.path !== path || item.name !== name || !kind) throw invalid(path);
      if (kind === 'suite') {
        if (!item.children || type !== 'test:pass' || skip || todo) throw invalid(path);
      } else {
        const id = key(path, [...stack.map(parent => parent.name), name]);
        if (item.children || leaves.has(id)) throw invalid(path);
        leaves.set(id, { path, passed: type === 'test:pass' && !skip && !todo });
      }
    }
  }
  throw invalid();
}

export function readTraceTests(root: string, policy: Policy) {
  const directory = realpathSync(root);
  const paths = globSync(policy.testPaths, { cwd: directory }).sort();
  if (paths.length > 1000) throw new TraceFailure('Test file limit exceeded.');
  const files = new Map<string, string>();
  let remaining = 20_000_000;
  for (const path of paths) {
    if (!isSafePath(path) || path.length > 240) throw new TraceFailure('Unsafe test path.');
    const file = join(directory, path);
    const parent = dirname(file);
    // The verified checkout has no concurrent writer in this job. Reject aliases in its parent path, and check
    // the final entry's type and size on the same no-follow descriptor used to read its bytes.
    if (realpathSync(parent) !== parent) throw new TraceFailure(`Unsupported test directory: ${path}`);
    let bytes: Buffer | undefined;
    try { bytes = readUntrusted(join(parent, basename(file)), Math.min(maxStateBytes, remaining)); }
    catch (error) { throw new TraceFailure(`Unsupported test file: ${path}`, { cause: error }); }
    if (!bytes) throw new TraceFailure(`Missing test file: ${path}`);
    remaining -= bytes.length;
    try { files.set(path, new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch (error) {
      if (!(error instanceof TypeError)) throw error;
      throw new TraceFailure(`Unsupported test file: ${path}`);
    }
  }
  return files;
}

export function buildTraceIds(build: Pick<FrozenBuild, 'requirements' | 'scope'>) {
  const retired = new Set(build.scope.retired);
  if (!build.requirements) throw new Error('Missing frozen requirement references');
  return { retired, active: build.requirements.map(({ id }) => id).filter(id => !retired.has(id)) };
}

export function traceTests(head: ReadonlyMap<string, string>, base: ReadonlyMap<string, string>, report: string,
  active: readonly string[], effective: ReadonlySet<string>, retired: ReadonlySet<string>): Traceability['tests'] {
  const candidate = scanAnnotations(head);
  const baseline = scanAnnotations(new Map([...base].filter(([path]) => head.has(path) && base.get(path) !== head.get(path))));
  const failures = new Set<string>();
  const fail = (rule: string, path?: string, id?: string) => {
    if (failures.size < 20) failures.add([rule, id, path].filter(Boolean).join(': '));
  };
  const table: Traceability['tests'] = Object.fromEntries(active.map(id => [id, []]));
  const leaves = new Map<string, { path: string; name: string[]; ids: string[] }>();
  for (const [path, scan] of candidate) {
    if (!scan.supported || scan.ambiguous || !scan.tests.length) fail('Unsupported or ambiguous tests', path);
    if (scan.orphanAnnotations || scan.suiteAnnotations) fail('Unattached annotation', path);
    for (const id of scan.annotationIds) {
      if (retired.has(id)) fail('Retired requirement', path, id);
      else if (!effective.has(id)) fail('Unknown requirement', path, id);
    }
    const old = baseline.get(path);
    const oldNames = new Set(old?.supported && !old.ambiguous ? old.tests.map(test => key(path, test.qualifiedName)) : []);
    const fileIds = new Set(scan.annotationIds);
    for (const test of scan.tests) {
      const name = test.qualifiedName;
      const leaf = key(path, name);
      const nameIds = new Set(idsIn(name.at(-1)!));
      for (const id of name.flatMap(idsIn)) fileIds.add(id);
      if (!test.ids.length && head.get(path) !== base.get(path) && !oldNames.has(leaf)) fail('New test has no annotation', path);
      if (test.skipped || test.todo) fail('Skipped or todo test', path);
      for (const id of test.ids) if (!nameIds.has(id)) fail('Test name lacks requirement', path, id);
      leaves.set(leaf, { path, name, ids: test.ids });
    }
    if (!base.has(path) && fileIds.size !== 1) fail('New test file must name one requirement', path);
  }
  if (failures.size) throw new TraceFailure([...failures].join('\n'));
  const observed = results(report, new Set(head.keys()));
  for (const [leaf, item] of leaves) {
    if (!observed.get(leaf)?.passed) fail('No unique passing test result', item.path, item.ids[0]);
    else for (const id of new Set(item.ids)) table[id]?.push({ path: item.path, name: item.name });
    observed.delete(leaf);
  }
  for (const { path } of observed.values()) fail('Unexpected test result', path);
  for (const id of active) if (!table[id]!.length) fail('No passing test for requirement', undefined, id);
  if (failures.size) throw new TraceFailure([...failures].join('\n'));
  return table;
}

export function validateTraceReceipt(receipt: Traceability | undefined, build: FrozenBuild, buildHash: string, planHash: string, policy: Policy) {
  const { active } = buildTraceIds(build);
  if (!receipt || receipt.buildHash !== buildHash || receipt.planHash !== planHash ||
      Object.keys(receipt.tests).length !== active.length ||
      active.some(id => !receipt.tests[id]?.every(({ path, name }) =>
        isSafePath(path) && isTestPath(path, policy) && idsIn(name.at(-1) ?? '').includes(id)))) {
    throw new Error('Missing or mismatched build traceability evidence');
  }
}

export function validateConvergence(report: Pick<Report, 'outcome' | 'convergence' | 'trace'>, build: FrozenBuild,
  files: ReadonlyMap<string, SnapshotEntry>, policy: Policy) {
  const { active, retired } = buildTraceIds(build);
  const inScope = new Set([...active, ...retired]);
  for (const [id, { code, tests }] of Object.entries(report.trace ?? {})) {
    if (!inScope.has(id)) throw new Error(`Trace requirement is outside the build scope: ${id}`);
    for (const path of [...code, ...tests]) {
      const entry = files.get(path);
      if (!isSafePath(path) || entry?.type !== 'blob' || !['100644', '100755'].includes(entry.mode ?? '')) {
        throw new Error(`Trace path is not a file at the candidate head: ${id}`);
      }
    }
    if (tests.some(path => !isTestPath(path, policy))) throw new Error(`Trace test path is outside the test set: ${id}`);
    if (!retired.has(id) && (!code.length || !tests.length)) throw new Error(`Active trace requires code and test paths: ${id}`);
  }
  if (report.outcome === 'pass') {
    if (report.convergence !== 'converged' || !report.trace ||
        [...inScope].some(id => !report.trace?.[id])) {
      throw new Error('Converged review requires a complete build trace');
    }
  } else if (report.outcome === 'changes_requested') {
    const gaps = report.convergence;
    if (!Array.isArray(gaps) || gaps.some(({ id }) => !inScope.has(id))) {
      throw new Error('Build review changes require in-scope convergence gaps');
    }
  } else if (report.convergence) throw new Error('Blocked review cannot report convergence');
}

export function encodeTraceability(receipt: Traceability) {
  const parsed = traceabilitySchema.safeParse(receipt);
  if (!parsed.success) throw new TraceFailure('Traceability evidence budget exceeded.');
  return JSON.stringify(parsed.data);
}
