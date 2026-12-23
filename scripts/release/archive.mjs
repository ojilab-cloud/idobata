import assert from "node:assert/strict";
import { lstat, readFile, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const MAX_BYTES = 128 * 1024 * 1024;
const CONTROLS = new Set([
  "wrangler.json", "wrangler.jsonc", ".wrangler", ".assetsignore", "_headers", "_redirects",
]);

function allowedPath(path, type) {
  const parts = path.split("/");
  if (!parts.every((part) =>
    /^[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*$/u.test(part) && !CONTROLS.has(part)
  )) return false;
  if (["dist", "dist/idobata", "dist/client", "migrations"].includes(path)) return type === "5";
  if (path === "dist/idobata/index.js") return type === "0";
  if (path.startsWith("dist/client/")) return true;
  return type === "0" && /^migrations\/[0-9]{4}_[A-Za-z0-9_]+\.sql$/u.test(path);
}

// Accept only the small ustar subset produced by CI. No tar implementation gets
// to reinterpret PAX/GNU metadata, links, device nodes, or ambiguous paths.
export function archiveEntries(bytes) {
  assert(bytes.length <= MAX_BYTES, "Archive exceeds 128 MiB");
  assert(bytes.length % 512 === 0, "Truncated archive");
  const entries = new Map();
  let offset = 0;
  const text = (buffer) => {
    const end = buffer.indexOf(0);
    const value = end < 0 ? buffer : buffer.subarray(0, end);
    assert([...value].every((byte) => byte >= 32 && byte <= 126), "Non-ASCII header");
    if (end >= 0) assert(buffer.subarray(end).every((byte) => byte === 0), "Invalid string padding");
    return value.toString("ascii");
  };
  const octal = (buffer) => {
    const value = buffer.toString("ascii").replace(/[\0 ]+$/u, "").trimStart();
    assert(/^[0-7]+$/u.test(value), "Invalid octal field");
    const number = Number.parseInt(value, 8);
    assert(Number.isSafeInteger(number), "Oversized field");
    return number;
  };
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    assert(header.subarray(257, 263).equals(Buffer.from("ustar\0")), "Require POSIX ustar");
    assert(header.subarray(263, 265).toString() === "00", "Invalid ustar version");
    const sum = header.reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte), 0);
    assert.equal(octal(header.subarray(148, 156)), sum, "Invalid header checksum");
    const prefix = text(header.subarray(345, 500));
    const name = `${prefix ? `${prefix}/` : ""}${text(header.subarray(0, 100))}`;
    const type = String.fromCharCode(header[156]);
    assert(type === "0" || type === "5", "Only regular files and directories are allowed");
    assert.equal(octal(header.subarray(100, 108)), type === "5" ? 0o755 : 0o644, "Unexpected archive mode");
    assert.equal(text(header.subarray(157, 257)), "", "Link target is forbidden");
    const path = type === "5" && name.endsWith("/") ? name.slice(0, -1) : name;
    assert(allowedPath(path, type), `Unexpected archive path: ${path}`);
    assert(!entries.has(path), "Duplicate archive member");
    const size = octal(header.subarray(124, 136));
    assert(type !== "5" || size === 0, "Directory contains data");
    const end = offset + 512 + size;
    assert(end <= bytes.length, "Truncated member");
    entries.set(path, { type, data: bytes.subarray(offset + 512, end) });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  assert(bytes.length - offset >= 1024, "Missing archive terminator");
  assert(bytes.subarray(offset).every((byte) => byte === 0), "Data after archive terminator");
  for (const [path, entry] of entries) {
    const parts = path.split("/");
    if (parts.length === 1) assert.equal(entry.type, "5", "Root must be a directory");
    while (parts.length > 1) {
      parts.pop();
      assert.equal(entries.get(parts.join("/"))?.type, "5", "Missing parent directory");
    }
  }
  assert.equal(entries.get("dist")?.type, "5", "Missing dist");
  assert.equal(entries.get("dist/idobata/index.js")?.type, "0", "Missing Worker entry");
  assert([...entries].some(([path, entry]) => path.startsWith("dist/client/") && entry.type === "0"), "Missing static assets");
  assert.equal(entries.get("migrations")?.type, "5", "Missing migrations");
  assert([...entries].some(([path, entry]) => path.startsWith("migrations/") && entry.type === "0"), "Missing migration files");
  return entries;
}

// Vite dereferences public/ symlinks when copying assets. Check the source
// before build and again at packaging time, not only the resulting dist tree.
export async function validatePublic(root = process.cwd()) {
  async function visit(path) {
    const stat = await lstat(resolve(root, path));
    assert(stat.isFile() || stat.isDirectory(), `Public assets must be regular files or directories: ${path}`);
    assert(!stat.isFile() || stat.nlink === 1, `Hard-linked public asset: ${path}`);
    if (path === "public") assert(stat.isDirectory(), "public must be a directory");
    if (stat.isDirectory()) {
      for (const name of await readdir(resolve(root, path))) await visit(`${path}/${name}`);
    }
  }
  await visit("public");
}

// Build from a closed set of roots. Known build-control output is deliberately
// omitted, not copied into CD. Everything else outside the payload is an error.
export async function collectPayload(root = process.cwd()) {
  await validatePublic(root);
  const entries = new Map();
  let total = 0;
  async function visit(path, excluded = false, control = false) {
    const stat = await lstat(resolve(root, path));
    assert(stat.isFile() || stat.isDirectory(), `Only regular files and directories: ${path}`);
    assert(!stat.isFile() || stat.nlink === 1, `Hard-linked file: ${path}`);
    if (excluded) {
      if (control) {
        assert(
          path === "dist/.wrangler" ? stat.isDirectory() : stat.isFile(),
          `Unexpected control file type: ${path}`,
        );
      }
      if (stat.isDirectory()) {
        for (const name of await readdir(resolve(root, path))) await visit(`${path}/${name}`, true);
      }
      return;
    }
    const type = stat.isDirectory() ? "5" : "0";
    assert(allowedPath(path, type), `Unexpected build path: ${path}`);
    if (type === "5") {
      entries.set(path, { type, data: Buffer.alloc(0) });
      for (const name of (await readdir(resolve(root, path))).sort()) {
        const child = `${path}/${name}`;
        const omit = child === "dist/idobata/wrangler.json" || child === "dist/.wrangler" ||
          (path.startsWith("dist/client") && [".assetsignore", "_headers", "_redirects"].includes(name));
        await visit(child, omit, omit);
      }
    } else {
      total += stat.size;
      assert(total <= MAX_BYTES, "Payload exceeds 128 MiB");
      entries.set(path, { type, data: await readFile(resolve(root, path)) });
    }
  }
  await visit("dist");
  await visit("migrations");
  return entries;
}

export function encodeArchive(entries) {
  const blocks = [];
  for (const [path, { type, data }] of entries) {
    const header = Buffer.alloc(512);
    // Deliberately do not support PAX or GNU long names. Fail instead of truncating.
    let name = path;
    let prefix = "";
    if (Buffer.byteLength(name) > 100) {
      const split = path.lastIndexOf("/");
      prefix = path.slice(0, split);
      name = path.slice(split + 1);
    }
    assert(Buffer.byteLength(name) <= 100 && Buffer.byteLength(prefix) <= 155, "Path too long for ustar");
    header.write(name, 0, 100, "ascii");
    header.write(prefix, 345, 155, "ascii");
    const octal = (value, offset, length) => {
      const digits = value.toString(8);
      assert(digits.length < length, "Field too large for ustar");
      header.write(`${digits.padStart(length - 1, "0")}\0`, offset, length, "ascii");
    };
    octal(type === "5" ? 0o755 : 0o644, 100, 8);
    octal(0, 108, 8);
    octal(0, 116, 8);
    octal(data.length, 124, 12);
    octal(0, 136, 12);
    header.fill(32, 148, 156);
    header.write(type, 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    octal(header.reduce((sum, byte) => sum + byte, 0), 148, 8);
    blocks.push(header, data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  const bytes = Buffer.concat(blocks);
  archiveEntries(bytes);
  return bytes;
}

export async function verifyArchive(file) {
  const stat = await lstat(file);
  assert(stat.isFile() && stat.nlink === 1, "Archive must be a regular file without hard links");
  assert(stat.size <= MAX_BYTES, "Archive exceeds 128 MiB");
  return archiveEntries(await readFile(file));
}

export async function packArchive(file, root = process.cwd()) {
  const bytes = encodeArchive(await collectPayload(root));
  // Never follow or overwrite an existing output path (including a symlink).
  await writeFile(file, bytes, { flag: "wx", mode: 0o644 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [mode, file, ...extra] = process.argv.slice(2);
  assert(
    !extra.length && ((mode === "sources" && !file) || (file && ["pack", "check"].includes(mode))),
    "Usage: node scripts/release/archive.mjs sources | pack|check FILE",
  );
  if (mode === "sources") await validatePublic();
  else if (mode === "pack") await packArchive(file);
  else await verifyArchive(file);
  console.log(mode === "sources"
    ? "Public asset source types verified."
    : "Release payload paths and types verified (no production configuration).");
}
