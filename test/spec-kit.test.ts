import assert from 'node:assert/strict';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { isProtectedPath } from '../src/changes.ts';
import { policySchema } from '../src/contracts.ts';
import { fileDigest } from '../src/dependencies.ts';
import lock from '../.specify/spec-kit.lock.json' with { type: 'json' };

test('Spec Kit lock covers the complete local snapshot and pins its exact bytes', () => {
  const paths = ['LICENSE', ...['templates', 'prompts'].flatMap(dir =>
    readdirSync(`.specify/${dir}`).map(name => `${dir}/${name}`))];
  assert.deepEqual(Object.keys(lock.files).sort(), paths.sort());
  assert.match(lock.commit, /^[0-9a-f]{40}$/);
  assert.equal(lock.files.LICENSE.adaptedSha256, lock.files.LICENSE.upstreamSha256);
  for (const [path, entry] of Object.entries(lock.files)) {
    const file = `.specify/${path}`;
    assert.match(entry.upstreamSha256, /^[0-9a-f]{64}$/, file);
    const handle = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(handle);
      assert.ok(stat.isFile() && !(stat.mode & 0o111), file);
      assert.equal(fileDigest(readFileSync(handle)), entry.adaptedSha256, file);
    } finally { closeSync(handle); }
  }
});

test('policy protects the human constitution, notice, lock and vendored files', () => {
  const policy = policySchema.parse(JSON.parse(readFileSync('.github/sdlc/policy.json', 'utf8')));
  for (const path of ['memory/constitution.md', 'NOTICE.md', 'spec-kit.lock.json', ...Object.keys(lock.files)]) {
    const file = `.specify/${path}`;
    assert.ok(lstatSync(file).isFile(), file);
    assert.ok(isProtectedPath(file, policy), file);
  }
});
