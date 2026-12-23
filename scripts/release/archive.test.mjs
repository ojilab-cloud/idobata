import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { archiveEntries, collectPayload, encodeArchive, packArchive, validatePublic, verifyArchive } from "./archive.mjs";

async function fixture(t) {
  const root = await mkdtemp(resolve(".release-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ["dist/idobata", "dist/client/static", "migrations", "public/static"]) {
    await mkdir(resolve(root, dir), { recursive: true });
  }
  for (const [path, data] of [
    ["dist/idobata/index.js", "export default {};"],
    ["dist/idobata/wrangler.json", '{"account_id":"not-for-distribution"}'],
    ["dist/client/static/app.css", "body {}"],
    ["dist/client/.assetsignore", "control"],
    ["dist/client/_headers", "control"],
    ["dist/client/_redirects", "control"],
    ["migrations/0001_init.sql", "SELECT 1;"],
  ]) await writeFile(resolve(root, path), data);
  return root;
}

const script = resolve("scripts/release/archive.mjs");
test("pack produces a deterministic uncompressed ustar payload, omitting build controls", async (t) => {
  const root = await fixture(t);
  const file = resolve(root, "release.tar");
  await packArchive(file, root);
  const entries = await verifyArchive(file);
  assert.deepEqual([...entries.keys()], [
    "dist", "dist/client", "dist/client/static", "dist/client/static/app.css",
    "dist/idobata", "dist/idobata/index.js", "migrations", "migrations/0001_init.sql",
  ]);
  assert.equal(entries.get("migrations/0001_init.sql").data.toString(), "SELECT 1;");
  assert.deepEqual(await readFile(file), encodeArchive(await collectPayload(root)));
  const tar = spawnSync("tar", ["-tf", file], { encoding: "utf8" });
  assert.equal(tar.status, 0, tar.stderr);
  assert.deepEqual(tar.stdout.trim().split("\n"), [...entries.keys()]);
  const cli = spawnSync(process.execPath, [script, "check", file], { encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  await assert.rejects(packArchive(file, root), /EEXIST/);
});

for (const path of [
  "dist/unexpected.js", "dist/idobata/extra.js", "dist/idobata/index.js.map",
  "dist/client/.env", "dist/client/static/.dev.vars", "dist/client/.wrangler",
  "dist/client/wrangler.json", "dist/client/static/wrangler.jsonc",
  "migrations/notes.txt", "migrations/1_bad.sql", "migrations/0004_bad-name.sql",
]) {
  test(`pack rejects unexpected file ${path} without producing an archive`, async (t) => {
    const root = await fixture(t);
    await writeFile(resolve(root, path), "unexpected");
    const file = resolve(root, "release.tar");
    await assert.rejects(packArchive(file, root));
    await assert.rejects(readFile(file), /ENOENT/);
  });
}

for (const path of ["dist", "dist/client", "dist/client/static/app.css", "dist/idobata/index.js", "dist/idobata/wrangler.json", "dist/client/_headers", "migrations", "migrations/0001_init.sql"]) {
  test(`pack rejects symlink even in excluded controls: ${path}`, async (t) => {
    const root = await fixture(t);
    await rm(resolve(root, path), { recursive: true });
    await symlink("missing-target", resolve(root, path));
    await assert.rejects(collectPayload(root));
  });
}

for (const path of ["public", "public/static", "public/static/link.js"]) {
  test(`public source validation rejects links before Vite can dereference them: ${path}`, async (t) => {
    const root = await fixture(t);
    if (path !== "public/static/link.js") await rm(resolve(root, path), { recursive: true });
    await symlink(resolve(root, "dist/client/static/app.css"), resolve(root, path));
    await assert.rejects(validatePublic(root), /Public assets/);
    // The built asset is already a regular file, as it would be after Vite's copy.
    await assert.rejects(packArchive(resolve(root, "release.tar"), root), /Public assets/);
    const cli = spawnSync(process.execPath, [script, "sources"], { cwd: root, encoding: "utf8" });
    assert.notEqual(cli.status, 0);
  });
}

test("public source validation accepts ordinary assets and rejects hard links and FIFO", async (t) => {
  const root = await fixture(t);
  await writeFile(resolve(root, "public/static/app.js"), "asset");
  await validatePublic(root);
  const cli = spawnSync(process.execPath, [script, "sources"], { cwd: root, encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  await link(resolve(root, "public/static/app.js"), resolve(root, "public/static/copy.js"));
  await assert.rejects(validatePublic(root), /Hard-linked public/);
  await rm(resolve(root, "public/static/copy.js"));
  assert.equal(spawnSync("mkfifo", [resolve(root, "public/static/fifo")]).status, 0);
  await assert.rejects(validatePublic(root), /Public assets/);
});

test("pack excludes .wrangler state but still rejects links inside it", async (t) => {
  const root = await fixture(t);
  await mkdir(resolve(root, "dist/.wrangler/state"), { recursive: true });
  await writeFile(resolve(root, "dist/.wrangler/state/local.json"), "local-only");
  const entries = archiveEntries(encodeArchive(await collectPayload(root)));
  assert(![...entries.keys()].some((path) => path.includes(".wrangler")));
  await symlink("missing", resolve(root, "dist/.wrangler/state/link"));
  await assert.rejects(collectPayload(root));
});

test("pack rejects directories masquerading as generated control files", async (t) => {
  const root = await fixture(t);
  await rm(resolve(root, "dist/client/_headers"));
  await mkdir(resolve(root, "dist/client/_headers"));
  await assert.rejects(collectPayload(root), /Unexpected control file type/);
});

test("pack rejects hard links and special files", async (t) => {
  const root = await fixture(t);
  await link(resolve(root, "dist/idobata/index.js"), resolve(root, "linked"));
  await assert.rejects(collectPayload(root), /Hard-linked/);
  await rm(resolve(root, "linked"));
  const fifo = resolve(root, "dist/client/fifo");
  assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
  await assert.rejects(collectPayload(root), /Only regular/);
});

for (const path of ["dist/idobata/index.js", "dist/client/static/app.css", "migrations/0001_init.sql"]) {
  test(`pack rejects missing required payload ${path}`, async (t) => {
    const root = await fixture(t);
    await rm(resolve(root, path));
    await assert.rejects(packArchive(resolve(root, "release.tar"), root));
  });
}

// Mutate the first header and recompute checksum, so policy tests cannot pass
// merely because the header checksum is invalid.
function mutateHeader(bytes, change) {
  const result = Buffer.from(bytes);
  const header = result.subarray(0, 512);
  change(header);
  header.fill(32, 148, 156);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(`${sum.toString(8).padStart(7, "0")}\0`, 148, 8, "ascii");
  return result;
}

for (const name of ["/dist", "../dist", "dist/../oops", "dist//client", "dist/./client", "other", "dist/client/_headers", "dist/client/.env"]) {
  test(`archive validator rejects unsafe or control path ${name}`, async (t) => {
    const bytes = encodeArchive(await collectPayload(await fixture(t)));
    assert.throws(() => archiveEntries(mutateHeader(bytes, (header) => {
      header.fill(0, 0, 100);
      header.write(name, 0, "ascii");
    })));
  });
}
for (const type of ["1", "2", "3", "4", "6", "x", "g", "L", "K"]) {
  test(`archive validator rejects link, special, or extended type ${type}`, async (t) => {
    const bytes = encodeArchive(await collectPayload(await fixture(t)));
    assert.throws(() => archiveEntries(mutateHeader(bytes, (header) => header.write(type, 156))));
  });
}

for (const mode of ["0006777", "0000777", "0000644", "0000000"]) {
  test(`archive validator rejects unexpected directory mode ${mode}`, async (t) => {
    const bytes = encodeArchive(await collectPayload(await fixture(t)));
    assert.throws(() => archiveEntries(mutateHeader(bytes, (header) => {
      header.write(`${mode}\0`, 100, 8, "ascii");
    })), /Unexpected archive mode/);
  });
}

test("archive validator rejects executable or setuid file modes", async (t) => {
  const bytes = encodeArchive(await collectPayload(await fixture(t)));
  const entries = archiveEntries(bytes);
  let offset = 0;
  for (const entry of entries.values()) {
    if (entry.type === "0") break;
    offset += 512 + Math.ceil(entry.data.length / 512) * 512;
  }
  for (const mode of ["0000755", "0006777"]) {
    const changed = Buffer.concat([
      bytes.subarray(0, offset),
      mutateHeader(bytes.subarray(offset), (header) => header.write(`${mode}\0`, 100, 8, "ascii")),
    ]);
    assert.throws(() => archiveEntries(changed), /Unexpected archive mode/);
  }
});

test("archive validator rejects malformed headers, truncation, trailing data, and duplicates", async (t) => {
  const bytes = encodeArchive(await collectPayload(await fixture(t)));
  for (const bad of [
    bytes.subarray(0, -1), bytes.subarray(0, -1024),
    Buffer.concat([bytes, Buffer.alloc(512, 1)]),
    Buffer.concat([bytes.subarray(0, 512), bytes]),
    mutateHeader(bytes, (header) => header.write("bad", 257)),
    mutateHeader(bytes, (header) => header.write("target", 157)),
    mutateHeader(bytes, (header) => header.write("00000000001\0", 124)),
  ]) assert.throws(() => archiveEntries(bad));
  const corrupt = Buffer.from(bytes);
  corrupt[0] ^= 1;
  assert.throws(() => archiveEntries(corrupt), /checksum/);
});

test("archive output refuses a symlink and CLI rejects unsupported operations", async (t) => {
  const root = await fixture(t);
  const file = resolve(root, "release.tar");
  await symlink("missing", file);
  await assert.rejects(packArchive(file, root), /EEXIST/);
  await assert.rejects(verifyArchive(file));
  for (const args of [[], ["extract", file], ["pack", file, "extra"]]) {
    assert.notEqual(spawnSync(process.execPath, [script, ...args]).status, 0);
  }
});

test("archive and payload reject sizes above the shared 128 MiB limit", async (t) => {
  const root = await fixture(t);
  const limit = 128 * 1024 * 1024;
  const file = resolve(root, "oversized.tar");
  await writeFile(file, "");
  await truncate(file, limit + 1);
  await assert.rejects(verifyArchive(file), /Archive exceeds 128 MiB/);
  await truncate(resolve(root, "dist/idobata/index.js"), limit + 1);
  await assert.rejects(collectPayload(root), /Payload exceeds 128 MiB/);
  // Padding is allowed at the boundary, but one more block must be rejected.
  const bytes = Buffer.alloc(limit + 512);
  const payload = encodeArchive(await collectPayload(await fixture(t)));
  payload.copy(bytes);
  assert.doesNotThrow(() => archiveEntries(bytes.subarray(0, limit)));
  assert.throws(() => archiveEntries(bytes), /Archive exceeds 128 MiB/);
});

test("application has no deployment command or production credentials", async () => {
  const ci = await readFile(".github/workflows/ci.yml", "utf8");
  assert.match(ci, /name: CI\n/);
  // Only the trace-delivery environment is allowed, never a deployment one.
  assert.equal((ci.match(/^    environment: cicd-sensor$/gm) ?? []).length, 1);
  assert.doesNotMatch(ci.replace(/^    environment: cicd-sensor\n/m, ""), /secrets\.|CLOUDFLARE_|load-secrets|wrangler deploy|environment:/);
  const release = await readFile(".github/workflows/release.yml", "utf8");
  assert.doesNotMatch(release, /secrets\.|CLOUDFLARE_|load-secrets|wrangler deploy|environment:/);
  const pkg = JSON.parse(await readFile("package.json", "utf8"));
  assert.equal(pkg.name, "idobata");
  assert(!Object.keys(pkg.scripts).some((name) => name.startsWith("deploy")));
  assert.match(pkg.scripts.build, /^node scripts\/release\/archive\.mjs sources && /);
});
