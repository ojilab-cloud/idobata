import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

// The verify job checks out full history. Reject a shallow boundary rather than
// mistaking its truncated parent list for a parentless public history root.
// This initial-release policy deliberately accepts only the parentless root A.
// Before pinning a later builder, retain A as the parentless trust anchor and
// require every later signer to descend from A and be an ancestor of source.
// See docs/infrastructure/deployment.md; do not simply remove the root check.
export function checkHistory(policy, source, cwd = process.cwd()) {
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  assert.match(source, /^[a-f0-9]{40}$/);
  assert.equal(git('rev-parse', '--is-shallow-repository'), 'false');
  assert.equal(git('rev-parse', '--verify', `${source}^{commit}`), source);
  assert.ok(policy.allowedSignerDigests.length > 0);
  for (const signer of policy.allowedSignerDigests) {
    assert.match(signer, /^[a-f0-9]{40}$/);
    assert.equal(git('rev-parse', '--verify', `${signer}^{commit}`), signer);
    assert.equal(git('rev-list', '--parents', '-n', '1', signer), signer, 'Signer must be the parentless public root A');
    git('merge-base', '--is-ancestor', signer, source);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: {
      'signer-digest': { type: 'string' },
    } });
    assert.equal(positionals.length, 1);
    assert.match(values['signer-digest'] ?? '', /^[a-f0-9]{40}$/);
    checkHistory({ allowedSignerDigests: [values['signer-digest']] }, positionals[0]);
    console.log('Pinned public root is an ancestor of the release source.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
