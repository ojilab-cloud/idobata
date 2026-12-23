import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { policy } from './workflow-fixture.mjs';
const deployment = readFileSync('docs/infrastructure/deployment.md', 'utf8');
const commands = [...deployment.matchAll(/```bash\n([\s\S]*?)```/g)].map(match => match[1]);
const independent = commands.find(text => text.includes('gh attestation verify'));
const fullPolicy = commands.find(text => text.includes('node scripts/release/verify-release.mjs'));
const source = 'a'.repeat(40);
const fixture = [{ verificationResult: { signature: { certificate: {
  sourceRepositoryIdentifier: policy.repositoryId,
  sourceRepositoryOwnerIdentifier: policy.repositoryOwnerId,
  sourceRepositoryVisibilityAtSigning: 'public',
  runnerEnvironment: 'github-hosted',
} } } }];

function sandbox(fn) {
  const root = mkdtempSync(join(process.cwd(), '.documentation-test-'));
  try {
    mkdirSync(join(root, 'bin'));
    return fn(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}
function executable(root, name, contents) {
  const path = join(root, 'bin', name);
  writeFileSync(path, contents);
  chmodSync(path, 0o755);
}
function run(root, script, extra = {}) {
  assert.ok(script);
  const path = join(root, 'verify.sh');
  writeFileSync(path, script.replace("SOURCE_SHA='<レビュー済みの source の完全 SHA>'", `SOURCE_SHA='${source}'`));
  return spawnSync('bash', [path], {
    cwd: root,
    env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, ...extra },
    encoding: 'utf8', timeout: 10000,
  });
}

// These stubs only supply files and verified-output fixtures. jq remains the
// real jq binary so removing or weakening the documented ID check is detected.
const fakeCurl = `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
const url = args.find(arg => arg.startsWith('https://'));
if (url?.startsWith('https://api.github.com/')) {
  console.log(JSON.stringify({object:{type:'commit',sha:process.env.TAG_SOURCE}}));
} else if (url?.startsWith('https://github.com/ojilab-cloud/idobata/releases/download/')) {
  const output = args[args.indexOf('--output')+1];
  if (!['release.tar','release.tar.sigstore.json'].includes(output)) process.exit(2);
  fs.writeFileSync(output, 'synthetic asset');
} else process.exit(2);
`;
const fakeGh = '#!/bin/sh\nprintf "gh\\n" >> "$GH_CALLS"\ncat "$GH_FIXTURE"\nexit "$GH_STATUS"\n';

function verifyIndependent(root, result = fixture, extra = {}) {
  executable(root, 'curl', fakeCurl);
  executable(root, 'gh', fakeGh);
  const fixturePath = join(root, 'fixture.json');
  writeFileSync(fixturePath, typeof result === 'string' ? result : JSON.stringify(result));
  return run(root, independent, {
    TAG_SOURCE: source, GH_FIXTURE: fixturePath, GH_CALLS: join(root, 'gh-calls'), GH_STATUS: '0', ...extra,
  });
}

test('independent documentation script accepts the expected IDs in successfully verified output', () => sandbox(root => {
  const result = verifyIndependent(root);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(join(root, 'verified-release', 'release.tar')));
  assert.ok(existsSync(join(root, 'verified-release', 'release.tar.sigstore.json')));
  assert.equal(readFileSync(join(root, 'gh-calls'), 'utf8'), 'gh\n');
}));

test('independent documentation script rejects changed or missing IDs, visibility and runner', () => {
  const certificate = fixture[0].verificationResult.signature.certificate;
  for (const key of Object.keys(certificate)) {
    for (const value of [undefined, 'wrong']) sandbox(root => {
      const changed = structuredClone(fixture);
      changed[0].verificationResult.signature.certificate[key] = value;
      const result = verifyIndependent(root, changed);
      assert.notEqual(result.status, 0, `${key}: ${value}`);
    });
  }
});

test('independent documentation script rejects absent evidence, malformed output, failed gh and wrong tag', () => {
  for (const evidence of [[], [{}], 'not JSON']) sandbox(root => {
    assert.notEqual(verifyIndependent(root, evidence).status, 0);
  });
  sandbox(root => assert.notEqual(verifyIndependent(root, fixture, { GH_STATUS: '1' }).status, 0));
  sandbox(root => {
    assert.notEqual(verifyIndependent(root, fixture, { TAG_SOURCE: 'b'.repeat(40) }).status, 0);
    assert.equal(existsSync(join(root, 'gh-calls')), false);
    assert.equal(existsSync(join(root, 'verified-release', 'release.tar')), false);
  });
});

test('full-policy documentation script runs archive checking only after successful verification', () => {
  for (const status of ['0', '1']) sandbox(root => {
    executable(root, 'node', '#!/bin/sh\nprintf "%s\\n" "$1" >> "$NODE_CALLS"\ncase "$1" in\n  scripts/release/verify-release.mjs) exit "$VERIFY_STATUS" ;;\n  scripts/release/archive.mjs) exit 0 ;;\n  *) exit 2 ;;\nesac\n');
    const calls = join(root, 'node-calls');
    const result = run(root, fullPolicy, { NODE_CALLS: calls, VERIFY_STATUS: status });
    const actual = readFileSync(calls, 'utf8').trim().split('\n');
    if (status === '0') {
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(actual, ['scripts/release/verify-release.mjs', 'scripts/release/archive.mjs']);
    } else {
      assert.notEqual(result.status, 0);
      assert.deepEqual(actual, ['scripts/release/verify-release.mjs']);
    }
  });
});
