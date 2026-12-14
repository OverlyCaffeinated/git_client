/** Pure-Node tests for the openFileInEditor containment rule (GIT-57). */
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { isInsideRealRoot, resolveRepoFile } from '../src/pathSafety';

function main(): void {
  const repo = resolve('/repo');

  // Ordinary repo-relative paths resolve inside the root.
  assert.equal(resolveRepoFile(repo, 'src/main.ts'), join(repo, 'src/main.ts'));
  assert.equal(resolveRepoFile(repo, './src/main.ts'), join(repo, 'src/main.ts'));

  // Traversal, absolute paths and malformed input are rejected.
  for (const bad of [
    '../secret.txt',
    'a/../../secret.txt',
    './a/../b.ts',
    'src/../../../etc/passwd',
    '..\\..\\secret.txt',
    '/etc/passwd',
    'C:\\Windows\\win.ini',
    '\\\\server\\share\\file',
    '',
    '   ',
  ]) {
    assert.equal(resolveRepoFile(repo, bad), null, `should reject ${JSON.stringify(bad)}`);
  }

  // A sibling directory with the same prefix must not pass by string prefix.
  assert.equal(resolveRepoFile('/repo', '../repo-secrets/key'), null);

  // Missing/empty repository roots and NUL bytes are rejected too.
  assert.equal(resolveRepoFile('', 'file.ts'), null);
  assert.equal(resolveRepoFile(repo, 'file\u0000.ts'), null);

  // Real-path containment (after realpathSync) rejects symlink escapes even
  // when the lexical path was fine. The root itself is not a file.
  assert.equal(isInsideRealRoot(repo, join(repo, 'src/main.ts')), true);
  assert.equal(isInsideRealRoot(repo, join(repo, 'nested/deep/file.ts')), true);
  assert.equal(isInsideRealRoot(repo, repo), false);
  assert.equal(isInsideRealRoot(repo, '/etc/passwd'), false);
  assert.equal(isInsideRealRoot('/repo', '/repo-secrets/key'), false);
  assert.equal(isInsideRealRoot('', join(repo, 'file.ts')), false);
  assert.equal(isInsideRealRoot(repo, ''), false);

  console.log('path safety tests passed');
}

main();
