import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
const jobs = Object.fromEntries([...ci.matchAll(/^  (test|monitored):\n([\s\S]*?)(?=^  \w+:|$(?![\s\S]))/gm)].map(m => [m[1], m[2]]));
const main = "github.repository == 'ojilab-cloud/idobata' && github.ref == 'refs/heads/main' && github.event_name == 'push'";
const checkout = '      - uses: actions/checkout@';

function validate(text) {
  assert.ok(text.startsWith('name: CI\n\non:\n  pull_request:\n  merge_group:\n  push:\n    branches:\n      - main\n'));
  assert.deepEqual([...text.matchAll(/^  (\w+):\n    (?:if:|runs-on:)/gm)].map(m => m[1]), ['test', 'monitored']);
  assert.equal(text.slice(0, text.indexOf('jobs:')).match(/permissions:[\s\S]*$/)[0], 'permissions:\n  contents: read\n\n');
  assert.ok(jobs.test.startsWith(`    if: \u0024{{ !(${main}) }}\n    runs-on: ubuntu-24.04\n    steps:\n`));
  assert.ok(jobs.monitored.startsWith(`    if: \u0024{{ ${main} }}\n    runs-on: ubuntu-24.04\n    timeout-minutes: 20\n    environment: cicd-sensor\n    permissions:\n      contents: read\n      id-token: write\n    steps:\n`));
  assert.doesNotMatch(jobs.test, /id-token:|environment:|sensor|shisho/);
  assert.equal((text.match(/id-token: write/g) ?? []).length, 1);
  assert.doesNotMatch(text, /continue-on-error:|always\(\)|secrets\.|attestations:|contents: write/);
  // Preserve the complete original workload, not just a representative command.
  const original = spawnSync('git', ['show', '113613e33649d12f0870ff63e22c9b4a7c48bdd0:.github/workflows/ci.yml'], { encoding: 'utf8' });
  const shallow = spawnSync('git', ['rev-parse', '--is-shallow-repository'], { encoding: 'utf8' });
  assert.equal(shallow.status, 0, shallow.stderr);
  if (shallow.stdout.trim() !== 'true') assert.equal(original.status, 0, original.stderr);
  // Only shallow Actions checkouts may omit B; full-history checks must fail
  // rather than silently substituting a potentially modified release workload.
  const release = readFileSync('.github/workflows/release.yml', 'utf8');
  const reference = original.status === 0 ? original.stdout.slice(original.stdout.indexOf(checkout)).trimEnd() : release.split('    steps:\n')[1].split('    permissions:')[0].trimEnd();
  for (const section of Object.values(jobs)) assert.equal(section.slice(section.indexOf(checkout)).trimEnd(), reference);
}

test('ordinary CI has exactly one complete workload for each supported event and repository', () => {
  validate(ci);
  for (const repository of ['ojilab-cloud/idobata', 'someone/idobata']) {
    for (const ref of ['refs/heads/main', 'refs/heads/topic', 'refs/pull/1/merge', 'refs/heads/gh-readonly-queue/main/pr-1']) {
      for (const event_name of ['push', 'pull_request', 'merge_group', 'workflow_dispatch']) {
        const github = { repository, ref, event_name };
        const selected = Object.entries(jobs).filter(([, section]) => {
          const expression = section.split('\n')[0].match(/\$\{\{ (.*) \}\}/)[1];
          return Function('github', `return (${expression});`)(github);
        }).map(([name]) => name);
        assert.deepEqual(selected, [repository === 'ojilab-cloud/idobata' && ref === 'refs/heads/main' && event_name === 'push' ? 'monitored' : 'test']);
      }
    }
  }
});

test('Takumi authentication fails closed before sensor and checkout; outputs stay suppressed', () => {
  const section = jobs.monitored;
  const names = ['Require Takumi bot configuration', 'Authenticate to Shisho Cloud for trace delivery', 'Require Takumi Manager authentication', 'Start cicd-sensor (Takumi Manager)', checkout];
  for (let i = 1; i < names.length; i++) assert.ok(section.indexOf(names[i - 1]) < section.indexOf(names[i]));
  assert.match(section, /uses: flatt-security\/shisho-cloud-action@85917b87b9344f2d6de761ac2c8ef4433775bcf3 # v1.2.0\n        with:\n          bot-id: \$\{\{ vars.TAKUMI_SENSOR_BOT_ID \}\}\n          export-token: true\n          expires-in-minutes: 25/);
  assert.match(section, /uses: cicd-sensor\/cicd-sensor-action@a3012dd223e148a4d941e5fe456d275c9127746c # v0.0.42\n        with:\n          cicd-sensor-version: v0.0.50\n          manager-url: https:\/\/manager.cicdsensor.cloud.shisho.dev\n          manager-token: \$\{\{ steps.auth.outputs.token \}\}\n          enable-html-report: false\n          enable-debug: false\n          enable-attestation-artifact: false/);
  for (const variable of ['BOT_ID', 'MANAGER_TOKEN']) {
    assert.ok(section.includes(`run: test -n "$${variable}"`));
    for (const value of ['', 'synthetic-token']) {
      const result = spawnSync('bash', ['-c', `test -n "$${variable}"`], { env: { [variable]: value }, encoding: 'utf8' });
      assert.equal(result.status, value ? 0 : 1);
      assert.equal(result.stdout + result.stderr, '');
    }
  }
});
