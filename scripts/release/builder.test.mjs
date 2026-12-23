import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import test from "node:test";
import { buildRelease, rejectEnvironmentFiles } from "./build.mjs";

const source = readFileSync(".github/workflows/idobata-build.yml", "utf8");
const [header, build, attest] = source.split(/^  (?:build|attest):\n/mu);
// Extract the actual literal shell blocks for execution, not test-only copies.
function shell(job, name) {
  const step = job.slice(job.indexOf(`      - name: ${name}\n`));
  assert(step.startsWith(`      - name: ${name}\n`));
  const match = step.match(/        run: \|\n((?:          .*\n)+)/u);
  assert(match, name);
  return match[1].replace(/^          /gmu, "");
}
const guards = [shell(build, "Require the trusted caller"), shell(attest, "Require the trusted caller and artifact ID")];
const hash = shell(attest, "Hash the opaque release bytes");
const trusted = {
  CALLER_REPOSITORY: "ojilab-cloud/idobata", CALLER_REPOSITORY_ID: "1508785518",
  CALLER_WORKFLOW: "ojilab-cloud/idobata/.github/workflows/release.yml@refs/heads/main",
  CALLER_EVENT: "push", CALLER_REF: "refs/heads/main", RUNNER_ENVIRONMENT: "github-hosted",
  BUILD_ARTIFACT_ID: "12345",
};
function sandbox(fn) {
  const root = mkdtempSync(resolve(".builder-test-"));
  try { return fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
function run(script, root, extra = {}) {
  return spawnSync("bash", ["--noprofile", "--norc", "-euo", "pipefail", "-c", script], {
    cwd: root, env: { PATH: process.env.PATH, ...trusted, RUNNER_TEMP: root, GITHUB_OUTPUT: join(root, "outputs"), ...extra },
    encoding: "utf8", timeout: 5000,
  });
}

test("builder stays callable only after adding the separate child B release caller", () => {
  assert.match(header, /^name: Idobata isolated builder\n\non:\n  workflow_call:\n    outputs:\n/u);
  assert.match(header, /\npermissions: \{\}\n\njobs:\n$/u);
  assert.deepEqual([...header.matchAll(/^  ([\w-]+):/gmu)].map(match => match[1]), ["workflow_call"]);
  assert.deepEqual([...source.matchAll(/^  ([\w-]+):/gmu)].map(match => match[1]), ["workflow_call", "build", "attest"]);
  assert.equal((header.match(/^      [\w-]+:/gmu) ?? []).length, 3);
  for (const key of ["release-artifact-id", "provenance-artifact-id", "release-digest"]) {
    assert(header.includes('value: ${{ jobs.attest.outputs.' + key + ' }}'));
  }
  assert.doesNotMatch(source, /\b(?:inputs|secrets|vars)\s*[.:]|workflow_dispatch|\n(?:env|concurrency):/u);
  const release = readFileSync(".github/workflows/release.yml", "utf8");
  assert.match(release, /uses: ojilab-cloud\/idobata\/\.github\/workflows\/idobata-build\.yml@[a-f0-9]{40}\n/u);
  assert.doesNotMatch(release, /uses: \.\/\.github\/workflows\//u);
  assert.match(release, /--signer-workflow 'ojilab-cloud\/idobata\/\.github\/workflows\/idobata-build\.yml'/u);
});

test("builder isolates permissions, checkout, environment and pinned actions", () => {
  assert.match(build, /^    runs-on: ubuntu-24\.04\n    timeout-minutes: 15\n    permissions:\n      contents: read\n    outputs:\n/u);
  assert.match(attest, /^    needs: build\n    runs-on: ubuntu-24\.04\n    timeout-minutes: 10\n    permissions:\n      id-token: write\n      attestations: write\n    outputs:\n/u);
  assert.equal((source.match(/id-token: write/gu) ?? []).length, 1);
  assert.equal((source.match(/attestations: write/gu) ?? []).length, 1);
  assert.doesNotMatch(source, /contents: write|continue-on-error:|\n\s+if:|\n\s+environment:|\n\s+container:|\n\s+services:|\n\s+defaults:|\n\s+RUNNER_\w+:|\n\s+GITHUB_\w+:/u);
  assert.doesNotMatch(source, /^    env:|^    if:|^        working-directory:/mu);
  assert.equal((source.match(/^        env:/gmu) ?? []).length, 3);
  assert.equal((source.match(/^        run: \|/gmu) ?? []).length, 6);
  assert.equal((source.match(/^        shell: bash/gmu) ?? []).length, 6);
  const uses = [...source.matchAll(/^      - uses: (\S+)/gmu)].map(match => match[1]);
  assert.equal(uses.length, 7);
  for (const action of uses) assert.match(action, /^actions\/[a-z-]+@[a-f0-9]{40}$/u);
  assert.deepEqual(uses.map(action => action.split("@")[0]), [
    "actions/checkout", "actions/setup-node", "actions/upload-artifact",
    "actions/download-artifact", "actions/attest", "actions/upload-artifact", "actions/upload-artifact",
  ]);
  assert.match(build, /persist-credentials: false/u);
  assert.match(build, /node-version-file: .node-version\n          package-manager-cache: false/u);
  assert.match(shell(build, "Build without signing permissions"), /corepack enable pnpm\npnpm install --frozen-lockfile --ignore-scripts\nnode scripts\/release\/build\.mjs\n$/u);
  for (const job of [build, attest]) {
    const expected = Object.entries({
      CALLER_REPOSITORY: "github.repository", CALLER_REPOSITORY_ID: "github.repository_id",
      CALLER_WORKFLOW: "github.workflow_ref", CALLER_EVENT: "github.event_name", CALLER_REF: "github.ref",
      ...(job === attest ? { BUILD_ARTIFACT_ID: "needs.build.outputs.artifact-id" } : {}),
    }).map(([key, expression]) => '          ' + key + ': ${{ ' + expression + ' }}').join("\n");
    assert(job.includes('        env:\n' + expected + '\n        shell: bash\n'));
  }
  assert.match(attest, /        env:\n          BUNDLE_PATH: \$\{\{ steps.attest.outputs.bundle-path \}\}\n        shell: bash\n/u);
  assert.doesNotMatch(attest, /actions\/checkout/u);
  for (const script of [...attest.matchAll(/        run: \|\n((?:          .*\n)+)/gu)]) {
    assert.doesNotMatch(script[1], /\b(?:tar|unzip|node|pnpm|npm|curl|wget|eval|source)\s/u);
  }
  for (const script of [...source.matchAll(/        run: \|\n((?:          .*\n)+)/gu)]) {
    assert.doesNotMatch(script[1], /\$\{\{/u);
  }
});

test("artifacts use immutable IDs, opaque raw transport and separate release and bundle outputs", () => {
  assert.match(build, /artifact-id: \$\{\{ steps.upload.outputs.artifact-id \}\}/u);
  assert.match(build, /path: \$\{\{ runner.temp \}\}\/build-\$\{\{ github.run_id \}\}-\$\{\{ github.run_attempt \}\}.tar\n          archive: false/u);
  assert.match(attest, /artifact-ids: \$\{\{ needs.build.outputs.artifact-id \}\}\n          path: \$\{\{ runner.temp \}\}\/incoming\n(?:          #.*\n)*          skip-decompress: true\n          digest-mismatch: error/u);
  assert.match(attest, /subject-name: release.tar\n          subject-digest: sha256:\$\{\{ steps.subject.outputs.digest \}\}/u);
  for (const [output, step] of [["release-artifact-id", "release.outputs.artifact-id"], ["provenance-artifact-id", "provenance.outputs.artifact-id"], ["release-digest", "subject.outputs.digest"]]) {
    assert(attest.includes(output + ': ${{ steps.' + step + ' }}'));
  }
  for (const kind of ["release", "provenance"]) {
    assert(attest.includes('name: idobata-' + kind + '-${{ github.run_id }}-${{ github.run_attempt }}'));
  }
  assert.match(attest, /path: \$\{\{ runner.temp \}\}\/release\/release.tar\n/u);
  assert.match(attest, /path: \$\{\{ runner.temp \}\}\/release\/release.tar.sigstore.json\n/u);
  assert.equal((source.match(/if-no-files-found: error\n          overwrite: false\n          retention-days: 1/gu) ?? []).length, 3);
});

test("both real caller guards reject wrong identity, different repository ID, event, ref and runner", () => {
  for (const guard of guards) {
    sandbox(root => assert.equal(run(guard, root).status, 0));
    for (const extra of [
      { CALLER_REPOSITORY: "attacker/idobata" }, { CALLER_REPOSITORY_ID: "1" },
      { CALLER_REPOSITORY_ID: "" }, { CALLER_WORKFLOW: "ojilab-cloud/idobata/.github/workflows/other.yml@refs/heads/main" },
      { CALLER_EVENT: "pull_request" }, { CALLER_EVENT: "workflow_dispatch" },
      { CALLER_REF: "refs/heads/topic" }, { CALLER_REF: "refs/tags/main" }, { RUNNER_ENVIRONMENT: "self-hosted" },
    ]) sandbox(root => assert.notEqual(run(guard, root, extra).status, 0));
  }
  for (const id of ["", "0", "-1", "1,2", "12x", "1\nother=2", "$(touch bad)"]) {
    sandbox(root => assert.notEqual(run(guards[1], root, { BUILD_ARTIFACT_ID: id }).status, 0));
  }
});

test("attest hashes opaque bytes without interpretation", () => sandbox(root => {
  mkdirSync(join(root, "incoming"));
  mkdirSync(join(root, "release"));
  const bytes = Buffer.from("not a tar\n$(touch should-not-exist)\n");
  writeFileSync(join(root, "incoming", "anything"), bytes);
  const result = run(hash, root);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(join(root, "release/release.tar")), bytes);
  assert.equal(readFileSync(join(root, "outputs"), "utf8"), `digest=${createHash("sha256").update(bytes).digest("hex")}\n`);
}));

test("attest rejects empty, multiple, nested, linked and oversized inputs", () => {
  for (const setup of [
    () => {}, p => writeFileSync(join(p, "empty"), ""),
    p => { writeFileSync(join(p, "one"), "x"); writeFileSync(join(p, "two"), "x"); },
    p => mkdirSync(join(p, "nested")), p => symlinkSync("/etc/hosts", join(p, "link")),
    p => { writeFileSync(join(p, "large"), ""); truncateSync(join(p, "large"), 134217729); },
  ]) sandbox(root => {
    mkdirSync(join(root, "incoming")); mkdirSync(join(root, "release"));
    setup(join(root, "incoming"));
    assert.notEqual(run(hash, root).status, 0);
  });
});

test("raw transfer names distinguish attempts", () => sandbox(root => {
  writeFileSync(join(root, "release.tar"), "opaque");
  for (const attempt of ["1", "2"]) {
    const result = run(shell(build, "Prepare raw transfer"), root, { GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: attempt });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(root, `build-42-${attempt}.tar`), "utf8"), "opaque");
  }
}));

test("environment file names are rejected recursively without reading contents or following links", async () => {
  const root = mkdtempSync(resolve(".builder-test-"));
  try {
    mkdirSync(join(root, "nested"));
    for (const name of [".env", ".env.production", ".dev.vars", ".dev.vars.local"]) {
      const path = join(root, "nested", name);
      symlinkSync("unreadable-and-missing", path);
      await assert.rejects(rejectEnvironmentFiles(root), /Environment file is forbidden/u);
      rmSync(path);
    }
    await rejectEnvironmentFiles(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("build, pack and check inherit only the five allowed environment variables", async () => {
  const root = mkdtempSync(resolve(".builder-test-"));
  const oldPath = process.env.PATH;
  process.env.VITE_SECRET = "must-not-leak";
  try {
    writeFileSync(join(root, "pnpm"), `#!${process.execPath}\nimport { appendFileSync } from 'node:fs';\nappendFileSync('calls', JSON.stringify({args:process.argv.slice(2),env:process.env})+'\\n');\n`);
    chmodSync(join(root, "pnpm"), 0o755);
    process.env.PATH = root;
    await buildRelease(root);
    const calls = readFileSync(join(root, "calls"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(calls.map(call => call.args), [["build"], ["release:pack"], ["release:check"]]);
    for (const call of calls) assert.deepEqual(call.env, { PATH: root, HOME: process.env.HOME, CI: "true", LC_ALL: "C", TZ: "UTC" });
    rmSync(join(root, "calls"));
    writeFileSync(join(root, ".env"), "never read");
    await assert.rejects(buildRelease(root), /Environment file/u);
    assert.throws(() => readFileSync(join(root, "calls")), /ENOENT/u);
  } finally {
    process.env.PATH = oldPath;
    delete process.env.VITE_SECRET;
    rmSync(root, { recursive: true, force: true });
  }
});
