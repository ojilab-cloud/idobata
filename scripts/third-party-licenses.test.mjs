import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { verifyThirdPartyCoverage } from "./third-party-coverage.mjs";

function fixture(t) {
  const root = mkdtempSync(resolve(".license-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["scripts", "public/static"]) mkdirSync(join(root, dir), { recursive: true });
  copyFileSync(new URL("./third-party-licenses.mjs", import.meta.url), join(root, "scripts/third-party-licenses.mjs"));
  copyFileSync(new URL("./third-party-coverage.mjs", import.meta.url), join(root, "scripts/third-party-coverage.mjs"));
  cpSync(new URL("../third_party", import.meta.url), join(root, "third_party"), { recursive: true });
  copyFileSync(new URL("../public/static/htmx.min.js", import.meta.url), join(root, "public/static/htmx.min.js"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: { example: "1.0.0" } }));
  function pkg(name, extra = {}) {
    const dir = join(root, "node_modules", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", license: "MIT", ...extra }));
    writeFileSync(join(dir, "LICENSE"), `Original license for ${name}\n`);
    return dir;
  }
  pkg("example", { dependencies: { transitive: "1.0.0" } });
  pkg("transitive");
  pkg("tailwindcss");
  const run = (...args) => spawnSync(process.execPath, [join(root, "scripts/third-party-licenses.mjs"), ...args], { encoding: "utf8" });
  return { root, pkg, run, output: join(root, "public/static/third-party-licenses.txt") };
}

test("notices preserve original license and NOTICE text for the dependency closure and CSS", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.root, "node_modules/example/NOTICE"), "Original attribution\n");
  assert.equal(f.run("--write").status, 0);
  const text = readFileSync(f.output, "utf8");
  for (const name of ["example", "transitive", "tailwindcss"]) {
    assert(text.includes(`${name}@1.0.0`));
    assert(text.includes(`Original license for ${name}`));
  }
  assert(text.includes("Original attribution"));
  assert(text.includes("htmx.org@2.0.10\nLicense: 0BSD"));
  assert(text.includes(readFileSync(new URL("../third_party/htmx.org/2.0.10/LICENSE", import.meta.url), "utf8")));
  for (const [name, version, file] of [
    ["@cfworker/json-schema", "4.1.1", "LICENSE.md"],
    ["ajv", "8.18.0", "LICENSE"], ["ajv-formats", "3.0.1", "LICENSE"],
    ["content-type", "1.0.5", "LICENSE"], ["fast-deep-equal", "3.1.3", "LICENSE"],
    ["fast-uri", "3.1.9", "LICENSE"], ["json-schema-traverse", "1.0.0", "LICENSE"],
  ]) {
    assert(text.includes(`${name}@${version}`));
    assert(text.includes(readFileSync(join(f.root, "third_party", name, version, file), "utf8").trimEnd()));
  }
  assert(text.includes("fast-uri@3.1.9\nLicense: BSD-3-Clause"));
  assert.equal(f.run("--check").status, 0);
  writeFileSync(f.output, text + "stale");
  assert.notEqual(f.run("--check").status, 0);
});

test("notices reject missing original license text", (t) => {
  const f = fixture(t);
  rmSync(join(f.root, "node_modules/transitive/LICENSE"));
  const result = f.run("--write");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Missing license text/);
});

for (const field of ["peerDependencies", "optionalDependencies"]) {
  test(`notices require review for ${field}`, (t) => {
    const f = fixture(t);
    f.pkg("transitive", { [field]: { unreviewed: "1.0.0" } });
    assert.notEqual(f.run("--write").status, 0);
  });
}

for (const path of ["public/static/htmx.min.js", "third_party/htmx.org/2.0.10/LICENSE"]) {
  test(`notices reject modified vendored htmx source: ${path}`, (t) => {
    const f = fixture(t);
    writeFileSync(join(f.root, path), "modified");
    const result = f.run("--write");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Vendored htmx.*differs from verified upstream/);
  });
}

test("inline license changes fail provenance verification", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.root, "third_party/content-type/1.0.5/LICENSE"), "modified");
  const result = f.run("--write");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Vendored inline license differs/);
});

test("source maps detect unlisted inline names and versions, including scoped and indexed maps", (t) => {
  const f = fixture(t);
  const file = join(f.root, "node_modules/example/dist.mjs.map");
  const source = "../../../node_modules/.pnpm/@scope+inline@2.0.0/node_modules/@scope/inline/index.js";
  writeFileSync(file, JSON.stringify({ sections: [{ map: { sources: [source] } }] }));
  const dir = join(f.root, "node_modules/example");
  assert.throws(() => verifyThirdPartyCoverage([dir], [], []), /Missing third-party notice: @scope\/inline/);
  assert.throws(() => verifyThirdPartyCoverage([dir], [], [{ name: "@scope/inline", version: "1.0.0" }]), /@scope\/inline@2.0.0/);
  assert.deepEqual(verifyThirdPartyCoverage([dir], [], [{ name: "@scope/inline", version: "2.0.0" }]), ["@scope/inline@2.0.0"]);
  // A regular --check, not just the helper, must fail for missing inline code.
  rmSync(file);
  assert.equal(f.run("--write").status, 0);
  writeFileSync(file, JSON.stringify({ sources: [source] }));
  const result = f.run("--check");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Missing third-party notice: @scope\/inline/);
});

test("runtime dependency banners and non-pnpm source paths require notices", (t) => {
  const f = fixture(t);
  const dir = join(f.root, "node_modules/example");
  writeFileSync(join(dir, "inline.js"), "/*! unlisted Copyright Example MIT Licensed */");
  assert.throws(() => verifyThirdPartyCoverage([dir], [], []), /Missing third-party notice: unlisted/);
  rmSync(join(dir, "inline.js"));
  writeFileSync(join(dir, "inline.js.map"), JSON.stringify({ sources: ["../node_modules/unlisted/index.js"] }));
  assert.throws(() => verifyThirdPartyCoverage([dir], [], []), /Missing third-party notice: unlisted/);
});

test("post-build checking rejects unknown banners, missing build output, and stale copied notices", (t) => {
  const f = fixture(t);
  assert.equal(f.run("--write").status, 0);
  assert.notEqual(f.run("--check", "--bundle").status, 0);
  mkdirSync(join(f.root, "dist/idobata"), { recursive: true });
  mkdirSync(join(f.root, "dist/client/static"), { recursive: true });
  const worker = join(f.root, "dist/idobata/index.js");
  const css = join(f.root, "dist/client/static/app.css");
  const notices = join(f.root, "dist/client/static/third-party-licenses.txt");
  writeFileSync(worker, "/*! content-type Copyright(c) 2015 Douglas Christopher Wilson MIT Licensed */");
  writeFileSync(css, "/*! tailwindcss v1.0.0 | MIT License */");
  copyFileSync(f.output, notices);
  assert.equal(f.run("--check", "--bundle").status, 0);
  writeFileSync(worker, "/*! unlisted Copyright Example MIT Licensed */");
  const missing = f.run("--check", "--bundle");
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Missing third-party notice: unlisted/);
  writeFileSync(worker, "/*! ??? */");
  assert.match(f.run("--check", "--bundle").stderr, /Unrecognized license banner/);
  writeFileSync(worker, "/*! content-type MIT Licensed */");
  writeFileSync(css, "/*! tailwindcss v2.0.0 | MIT License */");
  assert.match(f.run("--check", "--bundle").stderr, /tailwindcss@2.0.0/);
  writeFileSync(css, "/*! tailwindcss v1.0.0 | MIT License */");
  writeFileSync(notices, "stale");
  assert.match(f.run("--check", "--bundle").stderr, /Built third-party notices are stale/);
});

test("normal build and release test commands enforce notice verification", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(manifest.scripts.build, /&& node scripts\/third-party-licenses\.mjs --check --bundle$/u);
  assert.match(manifest.scripts["test:release"], /scripts\/third-party-licenses\.test\.mjs/u);
});

test("checked-in notices match the installed package originals", () => {
  execFileSync(process.execPath, [new URL("./third-party-licenses.mjs", import.meta.url).pathname, "--check"]);
});
