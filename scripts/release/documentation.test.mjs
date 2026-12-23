import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { policy } from './workflow-fixture.mjs';
const deployment = readFileSync('docs/infrastructure/deployment.md', 'utf8');

test('release documentation describes the implemented transport, runner and limits', () => {
  for (const path of ['README.md', 'docs/infrastructure/README.md', 'docs/infrastructure/deployment.md']) {
    const text = readFileSync(path, 'utf8');
    assert.doesNotMatch(text, /worker-<SHA>|takumi-runner|Takumi Guard|256 MiB/, path);
    for (const required of ['release.tar', 'release.tar.sigstore.json', 'sha-<source SHA 先頭 12 桁>', '128 MiB', 'ubuntu-24.04', 'contents: read']) {
      assert.ok(text.includes(required), `${path}: ${required}`);
    }
  }
  assert.ok(deployment.includes('134217728 bytes'));
  assert.ok(deployment.includes('Actions artifact はジョブ間の一時転送に限り'));
  assert.ok(deployment.includes('親を持つ更新版 builder の SHA は拒否する'));
  assert.ok(deployment.includes('以降の signer は A の子孫かつ source の祖先'));
  assert.ok(deployment.includes('第三者による認証ではない'));
});

test('documented independent verification pins every gh identity flag and supplies full-policy verification', () => {
  const commands = [...deployment.matchAll(/```bash\n([\s\S]*?)```/g)].map(match => match[1]);
  for (const block of commands) {
    const syntax = spawnSync('bash', ['-n'], { input: block, encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);
  }
  const command = commands.find(text => text.includes('gh attestation verify'));
  assert.ok(command);
  assert.ok(command.includes(`SIGNER_SHA='${policy.allowedSignerDigests[0]}'`));
  for (const expected of [
    'jq -e', 'verified-attestation.json', '.verificationResult.signature.certificate',
    `.sourceRepositoryIdentifier == "${policy.repositoryId}"`,
    `.sourceRepositoryOwnerIdentifier == "${policy.repositoryOwnerId}"`,
    '.sourceRepositoryVisibilityAtSigning == "public"', '.runnerEnvironment == "github-hosted"',
  ]) assert.ok(command.includes(expected), expected);
  const gh = command.slice(command.indexOf('gh attestation verify')).replace(/\\\n\s*/g, ' ');
  for (const expected of [
    'gh attestation verify release.tar',
    '--bundle release.tar.sigstore.json',
    `--repo ${policy.repository}`,
    `--signer-workflow ${policy.signerWorkflow}`,
    '--signer-digest "$SIGNER_SHA"',
    `--source-ref ${policy.sourceRef}`,
    '--source-digest "$SOURCE_SHA"',
    `--predicate-type ${policy.predicateType}`,
    '--deny-self-hosted-runners',
    '--cert-oidc-issuer https://token.actions.githubusercontent.com',
    '--format json',
  ]) assert.ok(gh.includes(expected), expected);
  assert.ok(deployment.includes('SLSA の必須要件や GitHub CLI の既定検査そのものではない'));
  assert.ok(deployment.includes(`\`${policy.repositoryId}\``));
  assert.ok(deployment.includes(`\`${policy.repositoryOwnerId}\``));
  const fullPolicy = commands.find(text => text.includes('node scripts/release/verify-release.mjs'));
  assert.ok(fullPolicy);
  assert.ok(fullPolicy.startsWith('set -euo pipefail\n'));
  assert.equal(fullPolicy.match(/^SIGNER_SHA='([^']+)'$/m)?.[1], policy.allowedSignerDigests[0]);
  assert.ok(fullPolicy.includes("SOURCE_SHA='<レビュー済みの source の完全 SHA>'"));
  for (const expected of [
    `--repo ${policy.repository}`, `--signer-workflow ${policy.signerWorkflow}`,
    '--signer-digest "$SIGNER_SHA"', `--source-ref ${policy.sourceRef}`, '--source-digest "$SOURCE_SHA"',
    `--predicate-type ${policy.predicateType}`, `--repository-id ${policy.repositoryId}`,
    `--owner-id ${policy.repositoryOwnerId}`, `--build-config-path ${policy.buildConfigPath}`,
    `--build-trigger ${policy.buildTrigger}`, '--bundle verified-release/release.tar.sigstore.json',
  ]) {
    assert.ok(fullPolicy.includes(expected), expected);
  }
  assert.ok(fullPolicy.indexOf('node scripts/release/verify-release.mjs') < fullPolicy.indexOf('node scripts/release/archive.mjs check'));
});
