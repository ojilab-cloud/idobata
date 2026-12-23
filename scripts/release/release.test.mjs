import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { verifyPolicy } from './lib/release-policy.mjs';
import { checkHistory } from './check-history.mjs';

import { policy, verificationArgs } from './workflow-fixture.mjs';
const workflow = readFileSync('.github/workflows/release.yml', 'utf8');
const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
function job(text, name) {
  const match = text.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z]+:|$(?![\\s\\S]))`, 'm'));
  assert.ok(match, name);
  return match[1];
}
function script(text) {
  const match = text.match(/        run: \|\n((?:          .*\n)+)/);
  assert.ok(match);
  return match[1].replace(/^          /gm, '');
}
const release = { jobs: {
  publish: { steps: [{}, { run: script(job(workflow, 'publish')) }] },
  verify: { steps: [{ run: script(job(workflow, 'verify')) }] },
} };
const sha = 'a'.repeat(40);
const digest = createHash('sha256').update('opaque tar').digest('hex');
const signer = policy.allowedSignerDigests[0];
const repository = `https://github.com/${policy.repository}`;
const fixture = [{ verificationResult: {
  signature: { certificate: {
    issuer: 'https://token.actions.githubusercontent.com', sourceRepositoryURI: repository,
    sourceRepositoryIdentifier: policy.repositoryId, sourceRepositoryOwnerIdentifier: policy.repositoryOwnerId,
    runInvocationURI: `${repository}/actions/runs/123/attempts/1`,
    sourceRepositoryDigest: sha, sourceRepositoryRef: policy.sourceRef,
    buildSignerURI: `https://github.com/${policy.signerWorkflow}@${signer}`,
    buildSignerDigest: signer, buildConfigURI: `${repository}/${policy.buildConfigPath}@${policy.sourceRef}`,
    buildConfigDigest: sha, buildTrigger: 'push', runnerEnvironment: 'github-hosted',
    sourceRepositoryVisibilityAtSigning: 'public',
  } },
  verifiedTimestamps: [{ type: 'Tlog' }],
  statement: { _type: 'https://in-toto.io/Statement/v1', predicateType: policy.predicateType,
    subject: [{ name: 'release.tar', digest: { sha256: digest } }],
    predicate: { buildDefinition: { buildType: 'https://actions.github.io/buildtypes/workflow/v1',
      externalParameters: { workflow: { repository, ref: policy.sourceRef, path: policy.buildConfigPath } },
    }, runDetails: { builder: { id: `https://github.com/${policy.signerWorkflow}@${signer}` },
      metadata: { invocationId: `${repository}/actions/runs/123/attempts/1` } } },
  },
} }];

// Inspect literal workflow boundaries without adding a YAML runtime dependency.
// actionlint checks the complete YAML syntax separately.
function validate(w) {
  assert.match(w, /^name: Release\n\non:\n  push:\n    branches: \[main\]\n\npermissions: \{\}\n\nconcurrency:\n  group: release-\$\{\{ github.sha \}\}\n  cancel-in-progress: false\n\njobs:\n/);
  assert.deepEqual([...w.matchAll(/^  ([a-z]+):\n/gm)].map(m => m[1]), ['push', 'ci', 'build', 'verify', 'publish']);
  const ciJob = job(w, 'ci');
  assert.ok(ciJob.startsWith('    runs-on: ubuntu-24.04\n    steps:\n'));
  // CI's read-only path has an event gate; release still runs every original step.
  const testJob = job(ci, 'test');
  assert.match(testJob, /^    if: \$\{\{ !\(github\.repository == 'ojilab-cloud\/idobata' && github\.ref == 'refs\/heads\/main' && github\.event_name == 'push'\) \}\}\n/);
  assert.equal(ciJob.trimEnd(), `${testJob.slice(testJob.indexOf('\n') + 1).trimEnd()}\n    permissions:\n      contents: read`);
  assert.equal(policy.allowedSignerDigests.length, 1);
  const pinned = policy.allowedSignerDigests[0];
  assert.equal([...script(job(w, 'verify')).matchAll(/^signer='([a-f0-9]{40})'$/gm)].length, 1);
  assert.ok(script(job(w, 'verify')).includes(`signer='${pinned}'`));
  assert.equal((script(job(w, 'verify')).match(/verify=\(node scripts\/release\/verify-release\.mjs/g) ?? []).length, 1);
  assert.equal((script(job(w, 'verify')).match(/"\$\{verify\[@\]\}"/g) ?? []).length, 2);
  for (const [key, value] of Object.entries({
    repo: policy.repository, 'repository-id': policy.repositoryId, 'owner-id': policy.repositoryOwnerId,
    'signer-workflow': policy.signerWorkflow, 'source-ref': policy.sourceRef,
    'predicate-type': policy.predicateType, 'build-config-path': policy.buildConfigPath, 'build-trigger': policy.buildTrigger,
  })) assert.ok(script(job(w, 'verify')).includes(`--${key} '${value}'`));
  assert.match(pinned, /^[a-f0-9]{40}$/);
  assert.notEqual(pinned, '0'.repeat(40));
  const buildJob = job(w, 'build');
  assert.equal(buildJob.trim(), `needs: ci\n    uses: ${policy.signerWorkflow}@${pinned}\n    permissions:\n      contents: read\n      id-token: write\n      attestations: write`);
  assert.match(job(w, 'verify'), /fetch-depth: 0/);
  assert.ok(script(job(w, 'verify')).includes('node scripts/release/check-history.mjs --signer-digest "$signer" "$GITHUB_SHA"'));
  for (const [name, needs, permission] of [['verify', 'build', 'read'], ['publish', '[build, verify]', 'write']]) {
    const section = job(w, name);
    assert.ok(section.startsWith(`    needs: ${needs}\n    runs-on: ubuntu-24.04\n    timeout-minutes: 10\n    permissions:\n      contents: ${permission}\n`));
    assert.equal((section.match(/^    permissions:/gm) ?? []).length, 1);
    assert.doesNotMatch(section, /id-token:|attestations:|continue-on-error:|^\s+if:|^    env:/m);
    for (const match of section.matchAll(/^      - uses: (\S+)/gm)) assert.match(match[1], /^[^@]+@[a-f0-9]{40}$/);
    for (const match of section.matchAll(/        run: \|\n((?:          .*\n)+)/g)) assert.doesNotMatch(match[1], /\$\{\{/);
    assert.match(section, /artifact-ids: \$\{\{ needs.build.outputs.release-artifact-id \}\},\$\{\{ needs.build.outputs.provenance-artifact-id \}\}/);
    assert.match(section, /digest-mismatch: error/);
  }
  const publishJob = job(w, 'publish');
  assert.equal((publishJob.match(/^      - /gm) ?? []).length, 2);
  assert.doesNotMatch(publishJob, /actions\/checkout/);
  assert.doesNotMatch(script(publishJob).replace(/^\s*#.*$/gm, ''), /(?:^|[;|\n])\s*(?:tar|unzip|node|pnpm|eval|source)\s|--clobber/);
}

test('CI, release and pinned builder use identical checkout and setup-node versions', () => {
  const builder = readFileSync('.github/workflows/idobata-build.yml', 'utf8');
  for (const action of ['checkout', 'setup-node']) {
    const pins = [ci, workflow, builder].flatMap(text => [...text.matchAll(new RegExp(`uses: actions/${action}@([a-f0-9]{40})`, 'g'))].map(match => match[1]));
    assert.ok(pins.length >= 3);
    assert.equal(new Set(pins).size, 1, action);
  }
});
test('release binds a single immutable public root and exact repository identity', () => {
  validate(workflow);
  assert.equal(policy.repositoryId, '1508785518');
  assert.equal(policy.repositoryOwnerId, '322163411');
});
test('pinned public root is parentless and an ancestor (full-history verify job enforces this at publication)', t => {
  if (spawnSync('git', ['rev-parse', '--is-shallow-repository'], { encoding: 'utf8' }).stdout.trim() === 'true') {
    t.skip('CI has a shallow checkout; release verify explicitly fetches and checks full history');
    return;
  }
  const source = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  checkHistory(policy, source);
});
test('history guard rejects a non-root signer, unrelated source, missing commit and shallow boundary', () => sandbox(root => {
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q');
  const commit = message => {
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  const first = commit('root');
  const child = commit('child');
  const p = { allowedSignerDigests: [first] };
  checkHistory(p, child, root);
  assert.throws(() => checkHistory({ allowedSignerDigests: [child] }, child, root));
  assert.throws(() => checkHistory({ allowedSignerDigests: ['f'.repeat(40)] }, child, root));
  assert.throws(() => checkHistory(p, '--all', root));
  git('checkout', '--orphan', 'unrelated', '-q');
  const unrelated = commit('unrelated root');
  assert.throws(() => checkHistory(p, unrelated, root));
  writeFileSync(join(root, '.git', 'shallow'), `${child}\n`);
  assert.throws(() => checkHistory(p, child, root));
}));
test('release static policy rejects boundary regressions', () => {
  for (const [before, after] of [
    ['branches: [main]', 'branches: [topic]'],
    ['cancel-in-progress: false', 'cancel-in-progress: true'],
    ['    needs: ci', '    if: ${{ true }}\n    needs: ci'],
    [`${policy.signerWorkflow}@${signer}`, './.github/workflows/idobata-build.yml'],
    ['fetch-depth: 0', 'fetch-depth: 1'],
    [`signer='${signer}'`, `signer='${'b'.repeat(40)}'`],
    [`--repository-id '${policy.repositoryId}'`, "--repository-id '1'"],
    ['    needs: ci', '    needs: []'],
    ['    needs: [build, verify]', '    needs: build'],
    ['run: pnpm typecheck', 'run: true'],
    ['      contents: write', '      contents: read'],
    ['      contents: read\n    outputs:', '      contents: write\n    outputs:'],
    ['    uses: ojilab-cloud/', '    secrets: inherit\n    uses: ojilab-cloud/'],
  ]) {
    assert.ok(workflow.includes(before), before);
    assert.throws(() => validate(workflow.replace(before, after)), before);
  }
});

test('verified policy accepts exact expected identity and subject', () => verifyPolicy(fixture, policy, sha, digest, signer));
test('policy rejects missing, changed and unknown identity or predicate data', () => {
  const extensions = fixture[0].verificationResult.signature.certificate;
  for (const key of Object.keys(extensions)) {
    for (const value of [undefined, 'wrong']) {
      const changed = structuredClone(fixture);
      changed[0].verificationResult.signature.certificate[key] = value;
      assert.throws(() => verifyPolicy(changed, policy, sha, digest, signer), key);
    }
  }
  for (const change of [
    v => { v.verifiedTimestamps = []; },
    v => { v.statement._type = 'other'; },
    v => { v.statement.predicate.runDetails.builder.id = 'other'; },
    v => { v.statement.predicate.runDetails.metadata.invocationId = `${repository}/actions/runs/123/attempts/2`; },
    v => { v.signature.certificate.runInvocationURI = `${repository}/actions/runs/123/attempts/1/extra`; },
    v => { v.statement.subject = []; },
    v => { v.statement.subject.push(v.statement.subject[0]); },
    v => { v.statement.subject[0].name = 'other.tar'; },
    v => { v.statement.subject[0].digest.sha256 = '0'.repeat(64); },
    v => { v.statement.predicateType = 'other'; },
    v => { v.statement.predicate.buildDefinition.buildType = 'other'; },
    v => { v.statement.predicate.buildDefinition.externalParameters.inputs = {}; },
    v => { v.statement.predicate.buildDefinition.externalParameters.workflow.extra = true; },
    v => { v.statement.predicate.buildDefinition.externalParameters.workflow.ref = 'refs/heads/topic'; },
  ]) {
    const changed = structuredClone(fixture); change(changed[0].verificationResult);
    assert.throws(() => verifyPolicy(changed, policy, sha, digest, signer));
  }
  assert.throws(() => verifyPolicy([], policy, sha, digest, signer));
  assert.throws(() => verifyPolicy(fixture, policy, sha, digest, 'b'.repeat(40)));
});

function sandbox(fn) {
  const root = mkdtempSync(join(process.cwd(), '.release-test-'));
  try { return fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
test('CLI fails closed on gh failure or absent attestation and passes all identity flags', () => sandbox(root => {
  writeFileSync(join(root, 'release.tar'), 'opaque tar');
  writeFileSync(join(root, 'bundle.json'), 'synthetic bundle; the gh stub stands in for signature verification');
  writeFileSync(join(root, 'fixture.json'), JSON.stringify(fixture));
  writeFileSync(join(root, 'gh'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$ARGS"\ncat "$FIXTURE"\necho "synthetic gh diagnostic" >&2\nexit "$STATUS"\n');
  chmodSync(join(root, 'gh'), 0o755);
  const args = ['scripts/release/verify-release.mjs', join(root, 'release.tar'), ...verificationArgs(policy, sha), '--bundle', join(root, 'bundle.json')];
  const env = { ...process.env, PATH: `${root}:${process.env.PATH}`, ARGS: join(root, 'args'), FIXTURE: join(root, 'fixture.json'), STATUS: '0' };
  const run = () => spawnSync(process.execPath, args, { env, encoding: 'utf8' });
  assert.equal(run().status, 0);
  const actual = readFileSync(env.ARGS, 'utf8').trim().split('\n');
  for (const [flag, value] of [['--repo', policy.repository], ['--signer-workflow', policy.signerWorkflow], ['--signer-digest', signer], ['--source-ref', policy.sourceRef], ['--source-digest', sha], ['--bundle', join(root, 'bundle.json')]]) {
    assert.equal(actual[actual.indexOf(flag) + 1], value);
  }
  assert.ok(actual.includes('--deny-self-hosted-runners'));
  assert.equal(actual[actual.indexOf('--cert-oidc-issuer') + 1], 'https://token.actions.githubusercontent.com');
  for (const changedPolicy of [
    { ...policy, allowedSignerDigests: [''] },
    { ...policy, repositoryId: '1' },
    { ...policy, repositoryOwnerId: '1' },
    { ...policy, repository: 'attacker/idobata' },
    { ...policy, sourceRef: 'refs/heads/topic' },
    { ...policy, signerWorkflow: 'attacker/idobata/.github/workflows/other.yml' },
    { ...policy, predicateType: 'https://example.invalid/other' },
    { ...policy, buildConfigPath: '.github/workflows/other.yml' },
    { ...policy, buildTrigger: 'pull_request' },
    { ...policy, allowedSignerDigests: ['b'.repeat(40)] },
  ]) {
    const changedArgs = ['scripts/release/verify-release.mjs', join(root, 'release.tar'), ...verificationArgs(changedPolicy, sha), '--bundle', join(root, 'bundle.json')];
    assert.notEqual(spawnSync(process.execPath, changedArgs, { env }).status, 0);
  }
  for (const flag of verificationArgs(policy, sha).filter((_, index) => index % 2 === 0)) {
    const missing = [...args]; missing.splice(missing.indexOf(flag), 2);
    assert.notEqual(spawnSync(process.execPath, missing, { env }).status, 0, flag);
  }
  const otherSource = [...args]; otherSource[otherSource.indexOf('--source-digest') + 1] = 'b'.repeat(40);
  assert.notEqual(spawnSync(process.execPath, otherSource, { env }).status, 0);
  rmSync(join(root, 'bundle.json')); assert.notEqual(run().status, 0);
  writeFileSync(join(root, 'bundle.json'), 'synthetic bundle');
  env.STATUS = '1';
  const failed = run();
  assert.notEqual(failed.status, 0); // Valid-looking JSON on failed gh is never accepted.
  assert.match(failed.stderr, /synthetic gh diagnostic/);
  env.STATUS = '0'; writeFileSync(env.FIXTURE, '[]'); assert.notEqual(run().status, 0);
  writeFileSync(env.FIXTURE, JSON.stringify(fixture));
  writeFileSync(join(root, 'release.tar'), 'tampered'); assert.notEqual(run().status, 0);
}));

// Exercise the actual publication shell with a fake GitHub API. This verifies
// control flow and failure handling, not real Sigstore or GitHub interoperability.
const fakeGh = `#!/usr/bin/env node
import fs from 'node:fs';
const a = process.argv.slice(2), file = process.env.STATE;
const s = JSON.parse(fs.readFileSync(file));
function save() { fs.writeFileSync(file, JSON.stringify(s)); }
function missing() { console.error('gh: Not Found (HTTP 404)'); process.exit(1); }
function json(x) { console.log(JSON.stringify(x)); }
function release() { return {id:42, tag_name:'sha-'+process.env.GITHUB_SHA.slice(0,12), draft:s.draft, assets:s.assets.map((x,i)=>({name:x.name,id:i+1}))}; }
if (a[0] === 'api') {
  const endpoint = a.find(x => x.startsWith('repos/'));
  const method = a[a.indexOf('--method')+1];
  if (s.apiFailure) { console.error('HTTP 503'); process.exit(1); }
  if (endpoint.includes('/git/ref/')) { if (!s.tag) missing(); json({object:{type:'commit',sha:s.tag}}); }
  else if (endpoint.endsWith('/git/refs')) { if(s.tag) process.exit(1); s.tag=process.env.GITHUB_SHA; save(); }
  else if (endpoint.includes('/releases/tags/')) { if(!s.release || s.draft) missing(); json(release()); }
  else if (endpoint.includes('/releases/assets/')) { const id=Number(endpoint.split('/').pop()); process.stdout.write(s.assets[id-1].bytes); }
  else if (endpoint.endsWith('/releases/42')) {
    if(!s.release) missing();
    if(method==='PATCH') { s.draft=false; s.published=true; save(); }
    json(release());
  }
  else if (endpoint.endsWith('/releases')) {
    if(method==='POST') { if(s.release) process.exit(3); s.release=true; s.draft=true; save(); json(release()); }
    else {
      if(!a.includes('--paginate') || !a.includes('--slurp')) process.exit(4);
      // A read token cannot see drafts, even through the list endpoint.
      const found = s.release && !(process.env.READ_ONLY==='true' && s.draft) ? [release()] : [];
      if(s.duplicates) found.push({...release(),id:43});
      json([[],found]); // Matching draft may occur on a later page.
    }
  }
  else process.exit(2);
} else if (a[0]==='attestation' && a[1]==='verify') {
  process.stdout.write(fs.readFileSync(process.env.FIXTURE));
} else process.exit(2);
`;
const fakeCurl = `#!/usr/bin/env node
import fs from 'node:fs';
const a=process.argv.slice(2), s=JSON.parse(fs.readFileSync(process.env.STATE));
fs.appendFileSync(process.env.CURL_CALLS, JSON.stringify(a)+'\\n');
const url=new URL(a.at(-1)), name=url.searchParams.get('name');
if(url.hostname!=='uploads.github.com' || !url.pathname.endsWith('/releases/42/assets')) process.exit(2);
if(s.assets.some(x=>x.name===name)) process.exit(1);
s.assets.push({name,bytes:fs.readFileSync(a[a.indexOf('--data-binary')+1].slice(1),'utf8')});
fs.writeFileSync(process.env.STATE,JSON.stringify(s));
console.log('{}');
`;
const hash = text => createHash('sha256').update(text).digest('hex');
function publish(root, state, options = {}) {
  const work = join(root, 'work');
  mkdirSync(join(work, 'release'), { recursive: true });
  writeFileSync(join(work, 'release', 'release.tar'), options.tar ?? 'opaque tar');
  writeFileSync(join(work, 'release', 'release.tar.sigstore.json'), 'new bundle');
  writeFileSync(join(root, 'state.json'), JSON.stringify(state));
  writeFileSync(join(root, 'curl-calls'), '');
  writeFileSync(join(root, 'gh'), fakeGh); chmodSync(join(root, 'gh'), 0o755);
  writeFileSync(join(root, 'curl'), fakeCurl); chmodSync(join(root, 'curl'), 0o755);
  const result = spawnSync('bash', ['-euo', 'pipefail', '-c', release.jobs.publish.steps[1].run], {
    env: { ...process.env, PATH: `${root}:${process.env.PATH}`, RUNNER_TEMP: work,
      GITHUB_REPOSITORY: policy.repository, GITHUB_SHA: sha, STATE: join(root, 'state.json'),
      CURL_CALLS: join(root, 'curl-calls'),
      GH_TOKEN: 'synthetic-push-token', EXPECTED_DIGEST: digest, VERIFIED_BUNDLE_DIGEST: hash(options.bundle ?? 'new bundle') },
    encoding: 'utf8', timeout: 10000,
  });
  return { result, state: JSON.parse(readFileSync(join(root, 'state.json'))),
    curlCalls: readFileSync(join(root, 'curl-calls'), 'utf8').split('\n').filter(Boolean) };
}
test('publication creates draft, uploads both assets and publishes; identical rerun is a no-op', () => sandbox(root => {
  const first = publish(root, { assets: [] });
  assert.equal(first.result.status, 0, first.result.stderr);
  assert.equal(first.state.published, true);
  assert.equal(first.state.assets.length, 2);
  const second = publish(root, first.state);
  assert.equal(second.result.status, 0, second.result.stderr);
  assert.deepEqual(second.state, first.state);
}));
test('publication finds an empty draft on a later page and publishes by its id', () => sandbox(root => {
  const output = publish(root, { tag: sha, release: true, draft: true, assets: [] });
  assert.equal(output.result.status, 0, output.result.stderr);
  assert.equal(output.state.published, true);
}));
test('publication resumes a complete draft when both assets match this attempt', () => sandbox(root => {
  const output = publish(root, { tag: sha, release: true, draft: true, assets: [
    { name: 'release.tar', bytes: 'opaque tar' },
    { name: 'release.tar.sigstore.json', bytes: 'new bundle' },
  ] });
  assert.equal(output.result.status, 0, output.result.stderr);
  assert.equal(output.state.published, true);
  assert.equal(output.state.assets.length, 2);
}));
test('publication retains an earlier verified bundle on an already published release', () => sandbox(root => {
  const state = { tag: sha, release: true, draft: false, assets: [
    { name: 'release.tar', bytes: 'opaque tar' },
    { name: 'release.tar.sigstore.json', bytes: 'old verified bundle' },
  ] };
  const output = publish(root, state, { bundle: 'old verified bundle' });
  assert.equal(output.result.status, 0, output.result.stderr);
  assert.deepEqual(output.state, state);
}));
test('partial draft or unverified old draft bundle fails with explicit same-run recovery', () => {
  for (const assets of [
    [{ name: 'release.tar', bytes: 'opaque tar' }],
    [{ name: 'release.tar', bytes: 'opaque tar' }, { name: 'release.tar.sigstore.json', bytes: 'old bundle' }],
  ]) sandbox(root => {
    const output = publish(root, { tag: sha, release: true, draft: true, assets });
    assert.notEqual(output.result.status, 0);
    assert.match(output.result.stderr, /draft.*delet|delete.*draft/i);
    assert.match(output.result.stderr, /same run/);
    assert.deepEqual(output.state.assets, assets);
    assert.notEqual(output.state.published, true);
  });
});
test('ambiguous matching drafts are rejected without creating or publishing another', () => sandbox(root => {
  const state = { tag: sha, release: true, draft: true, duplicates: true, assets: [] };
  const output = publish(root, state);
  assert.notEqual(output.result.status, 0);
  assert.match(output.result.stderr, /Ambiguous/);
  assert.deepEqual(output.state, state);
}));
test('read-only verification retains only published bundles, never invisible draft bundles', () => {
  for (const draft of [true, false]) sandbox(root => {
    const work = join(root, 'work');
    mkdirSync(join(work, 'release'), { recursive: true });
    writeFileSync(join(work, 'release', 'release.tar'), 'opaque tar');
    writeFileSync(join(work, 'release', 'release.tar.sigstore.json'), 'new bundle');
    writeFileSync(join(root, 'state.json'), JSON.stringify({ tag: sha, release: true, draft, assets: [
      { name: 'release.tar', bytes: 'opaque tar' },
      { name: 'release.tar.sigstore.json', bytes: 'old verified bundle' },
    ] }));
    writeFileSync(join(root, 'fixture.json'), JSON.stringify(fixture));
    writeFileSync(join(root, 'gh'), fakeGh); chmodSync(join(root, 'gh'), 0o755);
    // CI itself may be shallow. Give the real history guard an independent
    // full-history fixture instead of weakening its shallow-repository refusal.
    const history = join(root, 'history');
    mkdirSync(history);
    const git = (...args) => {
      const output = spawnSync('git', args, { cwd: history, encoding: 'utf8' });
      assert.equal(output.status, 0, output.stderr);
      return output.stdout.trim();
    };
    git('init', '-q');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'root');
    const historyRoot = git('rev-parse', 'HEAD');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'source');
    const historySource = git('rev-parse', 'HEAD');
    const historyCommand = `(cd '${history}' && node '${join(process.cwd(), 'scripts/release/check-history.mjs')}' --signer-digest '${historyRoot}' '${historySource}')`;
    const verifyScript = release.jobs.verify.steps.at(-1).run
      .replace('node scripts/release/check-history.mjs --signer-digest "$signer" "$GITHUB_SHA"', historyCommand);
    const result = spawnSync('bash', ['-euo', 'pipefail', '-c', verifyScript], {
      env: { ...process.env, PATH: `${root}:${process.env.PATH}`, RUNNER_TEMP: work,
        GITHUB_REPOSITORY: policy.repository, GITHUB_SHA: sha, STATE: join(root, 'state.json'),
        FIXTURE: join(root, 'fixture.json'), READ_ONLY: 'true', GITHUB_OUTPUT: join(root, 'output'),
        GH_TOKEN: 'synthetic-read-token', EXPECTED_DIGEST: digest },
      encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.status, 0, result.stderr);
    const expected = hash(draft ? 'new bundle' : 'old verified bundle');
    assert.equal(readFileSync(join(root, 'output'), 'utf8'), `bundle-digest=${expected}\n`);
  });
});

test('publication rejects tag collision, asset mismatch, missing public asset and API failure without overwriting', () => {
  for (const state of [
    { tag: 'b'.repeat(40), assets: [] },
    { tag: sha, release: true, draft: true, assets: [{ name: 'release.tar', bytes: 'wrong' }] },
    { tag: sha, release: true, draft: true, assets: [{ name: 'release.tar.sigstore.json', bytes: 'wrong' }] },
    { tag: sha, release: true, draft: false, assets: [] },
    { apiFailure: true, assets: [] },
  ]) sandbox(root => {
    const output = publish(root, state);
    assert.notEqual(output.result.status, 0);
    assert.notEqual(output.state.published, true);
    for (const asset of state.assets) assert.deepEqual(output.state.assets.find(x => x.name === asset.name), asset);
  });
  sandbox(root => {
    const state = { assets: [] };
    const output = publish(root, state, { tar: 'tampered' });
    assert.notEqual(output.result.status, 0);
    assert.deepEqual(output.curlCalls, [], 'A tampered tar must fail before any upload, not merely before publication');
    assert.deepEqual(output.state, state, 'A tampered tar must not create even a tag or draft');
  });
});
