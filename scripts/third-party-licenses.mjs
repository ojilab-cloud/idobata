import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { verifyThirdPartyCoverage } from "./third-party-coverage.mjs";

// Use the installed, lockfile-pinned package contents, not a license database or
// guessed copyright holders. Include the full runtime dependency closure even
// when tree-shaking may omit some of it from a particular build.
const root = resolve(import.meta.dirname, "..");
const output = join(root, "public/static/third-party-licenses.txt");
const packages = new Map();
function locate(name, from) {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(candidate)) return realpathSync(candidate);
    assert.notEqual(dir, dirname(dir), `Missing installed dependency: ${name}`);
  }
}
function visit(name, from) {
  const dir = locate(name, from);
  if (packages.has(dir)) return;
  const metadata = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const files = readdirSync(dir).filter((file) => /^(license|licence|notice|copying)(\..*)?$/iu.test(file)).sort();
  assert(files.some((file) => /^(license|licence)(\..*)?$/iu.test(file)), `Missing license text: ${name}`);
  assert.equal(typeof metadata.license, "string", `Missing license identifier: ${name}`);
  packages.set(dir, { metadata, files, dir });
  for (const dependency of Object.keys(metadata.dependencies ?? {})) visit(dependency, dir);
  // Do not silently omit a newly introduced optional or peer dependency: it
  // needs an explicit review of what the runtime bundle actually distributes.
  assert.equal(Object.keys(metadata.optionalDependencies ?? {}).length, 0, `Review optional dependencies: ${name}`);
  assert.equal(Object.keys(metadata.peerDependencies ?? {}).length, 0, `Review peer dependencies: ${name}`);
}
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
for (const name of Object.keys(manifest.dependencies)) visit(name, root);
const runtimeDirectories = [...packages.keys()];
// Its generated CSS is shipped alongside the Worker runtime.
visit("tailwindcss", root);
// Conservative coverage of executable upstream source maps, including optional
// validators that this particular Worker build may tree-shake away.
const inlinePackages = [
  ["@cfworker/json-schema", "4.1.1"],
  ["ajv", "8.18.0"],
  ["ajv-formats", "3.0.1"],
  ["content-type", "1.0.5"],
  ["fast-deep-equal", "3.1.3"],
  ["fast-uri", "3.1.9"],
  ["json-schema-traverse", "1.0.0"],
].map(([name, version]) => {
  const dir = join(root, "third_party", name, version);
  const metadata = JSON.parse(readFileSync(join(dir, "provenance.json"), "utf8"));
  assert.equal(metadata.name, name);
  assert.equal(metadata.version, version);
  assert.equal(metadata.license, name === "fast-uri" ? "BSD-3-Clause" : "MIT");
  assert.match(metadata.dist.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/u);
  assert(metadata.dist.tarball.startsWith("https://registry.npmjs.org/"));
  const files = Object.keys(metadata.files).sort();
  assert(files.some((file) => /^licen[cs]e(?:\..*)?$/iu.test(file)), `Missing inline license: ${name}`);
  for (const file of files) {
    assert(/^(license|licence|notice|copying)(\.[\w.-]+)?$/iu.test(file), `Unexpected inline notice path: ${file}`);
    const hash = createHash("sha256").update(readFileSync(join(dir, file))).digest("hex");
    assert.equal(hash, metadata.files[file], `Vendored inline license differs from verified upstream text: ${name}/${file}`);
  }
  return { metadata, files, dir };
});
const htmxDir = join(root, "third_party/htmx.org/2.0.10");
const htmx = JSON.parse(readFileSync(join(htmxDir, "provenance.json"), "utf8"));
assert.equal(htmx.name, "htmx.org");
assert.equal(htmx.version, "2.0.10");
assert.equal(htmx.license, "0BSD");
assert.equal(htmx.asset, "public/static/htmx.min.js");
const htmxLicense = readFileSync(join(htmxDir, "LICENSE"));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
assert.equal(sha256(readFileSync(join(root, htmx.asset))), htmx.assetSha256, "Vendored htmx differs from verified upstream bytes");
assert.equal(sha256(htmxLicense), htmx.licenseSha256, "Vendored htmx license differs from verified upstream text");
let text = "Third-party runtime dependency, generated CSS, and vendored asset notices\n\n" +
  "These notices apply only to the named third-party packages, not to this project.\n" +
  "Generated from installed package metadata and original LICENSE/NOTICE files,\n" +
  "plus verified vendored licenses and provenance records for htmx and inline dependencies.\n" +
  "Includes the runtime dependency closure, inline dependencies, and Tailwind CSS; this may exceed the bundled subset.\n";
for (const { metadata, files, dir } of [...packages.values(), ...inlinePackages].sort((a, b) =>
  `${a.metadata.name}@${a.metadata.version}`.localeCompare(`${b.metadata.name}@${b.metadata.version}`, "en"))) {
  text += `\n${"=".repeat(72)}\n${metadata.name}@${metadata.version}\nLicense: ${metadata.license}\n`;
  if (metadata.dist) text += `Source: ${metadata.dist.tarball}\n`;
  if (metadata.licenseSource) text += `License source: ${metadata.licenseSource.url}\n`;
  for (const file of files) text += `\n--- ${file} ---\n${readFileSync(join(dir, file), "utf8").trimEnd()}\n`;
}
text += `\n${"=".repeat(72)}\n${htmx.name}@${htmx.version}\nLicense: ${htmx.license}\n` +
  `Source: ${htmx.dist.tarball}\n\n--- LICENSE ---\n${htmxLicense.toString("utf8").trimEnd()}\n`;
const [mode, ...extra] = process.argv.slice(2);
assert(["--write", "--check"].includes(mode) &&
  (extra.length === 0 || (mode === "--check" && extra.length === 1 && extra[0] === "--bundle")),
  "Usage: node scripts/third-party-licenses.mjs --write|--check [--bundle]");
const builtFiles = extra.length ? [join(root, "dist/idobata/index.js"), join(root, "dist/client/static/app.css")] : [];
const observed = verifyThirdPartyCoverage(runtimeDirectories, builtFiles,
  [...packages.values(), ...inlinePackages].map(({ metadata }) => metadata));
if (mode === "--write") writeFileSync(output, text);
else assert.equal(readFileSync(output, "utf8"), text, "Third-party notices are stale; run node scripts/third-party-licenses.mjs --write and review the diff");
if (extra.length) assert.equal(readFileSync(join(root, "dist/client/static/third-party-licenses.txt"), "utf8"), text,
  "Built third-party notices are stale; rebuild before distribution");
console.log(`Third-party notices ${mode === "--write" ? "generated" : "verified"} for ${packages.size + inlinePackages.length + 1} packages; inline coverage: ${observed.join(", ")}.`);
