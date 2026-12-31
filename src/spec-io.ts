import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { maxStateBytes, shaSchema, type SpecPolicy } from './contracts.ts';
import { buildManifestPath, constitutionPath, maxSpecFiles, specIssue, type SpecFiles, type SpecIssue } from './spec.ts';

export class SpecInputError extends Error {
  readonly issue: SpecIssue;
  constructor(rule: string, path: string) {
    super(rule);
    this.issue = specIssue(rule, path);
  }
}

function decode(bytes: Buffer, path: string) {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch (error) {
    if (error instanceof TypeError) throw new SpecInputError('invalid-utf8', path);
    throw error;
  }
}

// A partial clone must not fetch missing objects or refresh its index.
function git(root: string, args: string[], maxBuffer = 4_000_000) {
  const result = spawnSync('git', ['--no-replace-objects', '-c', 'core.fsmonitor=false', ...args], {
    cwd: root, timeout: 30_000, maxBuffer,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
  });
  if (result.status === 1 && args[0] === 'rev-parse') return Buffer.alloc(0);
  if (result.status !== 0) throw new SpecInputError('git-read', 'specs/');
  return result.stdout;
}

// Never follow a candidate link, including one in a parent directory.
export function readSpecFiles(root: string, policy: SpecPolicy): SpecFiles {
  const files = new Map<string, string>();
  // An uninitialized submodule looks like an empty directory on disk.
  if (lstatSync(join(root, '.git'), { throwIfNoEntry: false })) {
    const index = git(root, ['ls-files', '--stage', '-z', '--', 'specs']).toString().split('\0');
    for (const entry of index) {
      if (entry.startsWith('160000 ')) throw new SpecInputError('file-mode', entry.slice(entry.indexOf('\t') + 1));
    }
  }
  let remaining = policy.maxSpecBytes;
  function read(path: string) {
    let handle: number;
    try { handle = openSync(join(root, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      if (code === 'ENOENT' && !path.startsWith('specs/')) return;
      throw new SpecInputError(code === 'ELOOP' ? 'file-mode' : 'read-error', path);
    }
    try {
      const stat = fstatSync(handle);
      if (!stat.isFile() || stat.mode & 0o111 || stat.nlink !== 1) throw new SpecInputError('file-mode', path);
      if (path.startsWith('specs/')) {
        if (files.size >= maxSpecFiles) throw new SpecInputError('file-count', 'specs/');
        remaining -= stat.size;
        if (remaining < 0) throw new SpecInputError('spec-bytes', 'specs/');
      } else if (stat.size > maxStateBytes) throw new SpecInputError('file-size', path);
      files.set(path, decode(readFileSync(handle), path));
    } finally { closeSync(handle); }
  }
  function visit(directory: string) {
    for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) read(path);
      else throw new SpecInputError('file-mode', path);
    }
  }
  for (const path of ['specs', '.specify', '.specify/memory', '.sdlc']) {
    const stat = lstatSync(join(root, path), { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new SpecInputError('file-mode', path);
    if (stat && path === 'specs') visit(path);
  }
  read(constitutionPath);
  read(buildManifestPath);
  return files;
}

// An unavailable explicit base must never mean "first spec".
export function readSpecBase(root: string, policy: SpecPolicy, base?: string): SpecFiles {
  const files = new Map<string, string>();
  const invalid = new SpecInputError('base-unavailable', 'specs/');
  if (!lstatSync(join(root, '.git'), { throwIfNoEntry: false })) {
    if (base !== undefined) throw invalid;
    return files;
  }
  if (base === undefined) {
    base = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']).toString().trim();
    if (!base) return files;
  }
  if (!shaSchema.safeParse(base).success) throw invalid;
  const tree = git(root, ['ls-tree', '-rz', `${base}^{commit}`, '--', 'specs']).toString().split('\0');
  let remaining = policy.maxSpecBytes;
  for (const entry of tree) {
    const [object, path] = entry.split('\t');
    if (!path || !/^specs\/[^/]+\/requirements\.json$/.test(path)) continue;
    const [mode, type, sha] = object!.split(' ');
    if (mode !== '100644' || type !== 'blob' || !sha || files.size >= policy.maxFeatures) throw invalid;
    const bytes = git(root, ['cat-file', 'blob', sha], remaining + 1);
    remaining -= bytes.length;
    if (remaining < 0) throw invalid;
    files.set(path, decode(bytes, path));
  }
  return files;
}
