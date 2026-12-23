// Test-only extraction of the real invocation; no deployment trust values live here.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const workflow = readFileSync('.github/workflows/release.yml', 'utf8');
const signer = workflow.match(/^          signer='([a-f0-9]{40})'$/m)?.[1];
assert.ok(signer);
const literal = flag => {
  const matches = [...workflow.matchAll(new RegExp(`^            --${flag} '([^']+)'`, 'gm'))];
  assert.equal(matches.length, 1, flag);
  return matches[0][1];
};
export const policy = {
  repository: literal('repo'), repositoryId: literal('repository-id'), repositoryOwnerId: literal('owner-id'),
  signerWorkflow: literal('signer-workflow'), allowedSignerDigests: [signer],
  sourceRef: literal('source-ref'), predicateType: literal('predicate-type'),
  buildConfigPath: literal('build-config-path'), buildTrigger: literal('build-trigger'),
};
export function verificationArgs(expected, source) {
  return ['--repo', expected.repository, '--repository-id', expected.repositoryId,
    '--owner-id', expected.repositoryOwnerId, '--signer-workflow', expected.signerWorkflow,
    '--signer-digest', expected.allowedSignerDigests[0], '--source-ref', expected.sourceRef,
    '--source-digest', source, '--predicate-type', expected.predicateType,
    '--build-config-path', expected.buildConfigPath, '--build-trigger', expected.buildTrigger];
}
