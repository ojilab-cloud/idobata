import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { verifyPolicy } from './lib/release-policy.mjs';

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    repo: { type: 'string' }, 'signer-workflow': { type: 'string' }, 'signer-digest': { type: 'string' },
    'source-ref': { type: 'string' }, 'source-digest': { type: 'string' }, 'predicate-type': { type: 'string' },
    'repository-id': { type: 'string' }, 'owner-id': { type: 'string' },
    'build-config-path': { type: 'string' }, 'build-trigger': { type: 'string' },
    bundle: { type: 'string' }, 'trusted-root': { type: 'string' },
  } });
  const required = ['repo', 'signer-workflow', 'signer-digest', 'source-ref', 'source-digest', 'predicate-type', 'repository-id', 'owner-id', 'build-config-path', 'build-trigger'];
  if (positionals.length !== 1 || required.some(key => !values[key]?.trim())) {
    throw Error('Supply all trusted expectations explicitly: --repo, --signer-workflow, --signer-digest, --source-ref, --source-digest, --predicate-type, --repository-id, --owner-id, --build-config-path, --build-trigger');
  }
  if (!/^[^/\s]+\/[^/\s]+$/.test(values.repo) ||
      !/^[^/\s]+\/[^/\s]+\/\.github\/workflows\/[^@\s]+$/.test(values['signer-workflow']) ||
      !/^[a-f0-9]{40}$/.test(values['source-digest']) ||
      !/^[a-f0-9]{40}$/.test(values['signer-digest']) || /^0+$/.test(values['signer-digest']) ||
      !/^[1-9][0-9]*$/.test(values['repository-id']) || !/^[1-9][0-9]*$/.test(values['owner-id']) ||
      !/^refs\/[^\s]+$/.test(values['source-ref']) || !/^https?:\/\/[^\s]+$/.test(values['predicate-type']) ||
      /[\s]/.test(values['build-config-path']) || /[\s]/.test(values['build-trigger'])) {
    throw Error('Invalid trusted expectations');
  }
  const policy = {
    repository: values.repo, signerWorkflow: values['signer-workflow'],
    allowedSignerDigests: [values['signer-digest']], sourceRef: values['source-ref'],
    predicateType: values['predicate-type'], repositoryId: values['repository-id'],
    repositoryOwnerId: values['owner-id'], buildConfigPath: values['build-config-path'],
    buildTrigger: values['build-trigger'],
  };
  const source = values['source-digest'];
  const file = positionals[0];
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1 || stat.size > 134217728) throw Error('Invalid release file');
  if (values.bundle) {
    const bundleStat = lstatSync(values.bundle);
    if (!bundleStat.isFile() || bundleStat.isSymbolicLink() || bundleStat.size < 1 || bundleStat.size > 134217728) throw Error('Invalid release bundle');
  }
  const digest = createHash('sha256').update(readFileSync(file)).digest('hex');
  let verified = false;
  let lastError = '';
  for (const signer of policy.allowedSignerDigests) {
    if (!/^[a-f0-9]{40}$/.test(signer)) throw Error('Invalid signer digest');
    const args = ['attestation', 'verify', file, '--repo', policy.repository,
      '--signer-workflow', policy.signerWorkflow, '--signer-digest', signer,
      '--source-ref', policy.sourceRef, '--source-digest', source,
      '--deny-self-hosted-runners', '--cert-oidc-issuer', 'https://token.actions.githubusercontent.com',
      '--predicate-type', policy.predicateType, '--format', 'json'];
    if (values.bundle) args.push('--bundle', values.bundle);
    if (values['trusted-root']) args.push('--custom-trusted-root', values['trusted-root']);
    const result = spawnSync('gh', args, { encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
    if (result.status !== 0) {
      lastError = result.stderr?.trim() || result.error?.message || `gh exited with status ${result.status}`;
      continue;
    }
    try {
      verifyPolicy(JSON.parse(result.stdout), policy, source, digest, signer);
      verified = true;
      break;
    } catch { /* Another allowed signer may match; never trust unverified JSON. */ }
  }
  if (!verified) {
    if (lastError) console.error(lastError);
    throw Error('Release attestation verification failed');
  }
  console.log(`Verified ${source} sha256:${digest}`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
