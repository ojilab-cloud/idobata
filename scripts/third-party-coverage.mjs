import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// Upstream packages can bundle code that is absent from their npm dependency
// manifest. Inspect their executable source maps as well as retained banners.
export function verifyThirdPartyCoverage(directories, builtFiles, records) {
  const covered = new Map();
  for (const { name, version } of records) {
    if (!covered.has(name)) covered.set(name, new Set());
    covered.get(name).add(version);
  }
  const observed = new Set();
  function requireNotice(name, version, origin) {
    assert(covered.has(name), `Missing third-party notice: ${name} (${origin})`);
    if (version) assert(covered.get(name).has(version), `Missing third-party notice: ${name}@${version} (${origin})`);
    observed.add(version ? `${name}@${version}` : name);
  }
  function sourceMap(map, origin) {
    for (const source of map.sources ?? []) {
      if (!source.includes("node_modules/")) continue;
      const path = source.split("node_modules/").at(-1);
      const match = /^(?:(@[^/]+\/[^/]+)|([^/]+))\//u.exec(path);
      assert(match, `Unrecognized third-party source: ${source} (${origin})`);
      const name = match[1] ?? match[2];
      const locator = /(?:^|\/)\.pnpm\/([^/]+)\/node_modules\//u.exec(source)?.[1];
      const prefix = `${name.replace("/", "+")}@`;
      const version = locator?.startsWith(prefix) ? locator.slice(prefix.length).split("_")[0] : undefined;
      requireNotice(name, version, `${origin}: ${source}`);
    }
    for (const section of map.sections ?? []) sourceMap(section.map, origin);
  }
  function banners(text, origin) {
    for (const [banner] of text.matchAll(/\/\*![\s\S]*?\*\//gu)) {
      const content = banner.slice(3, -2).replace(/^[\s*]+/u, "");
      const match = /^(@[\w.-]+\/[\w.-]+|[\w.-]+)(?:\s|$)/u.exec(content);
      assert(match, `Unrecognized license banner; review required (${origin}): ${banner}`);
      const version = /^\s+v?(\d+\.\d+\.\d+)(?:\s|$)/u.exec(content.slice(match[0].trimEnd().length))?.[1];
      requireNotice(match[1], version, origin);
    }
  }
  function visit(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const file = join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (/\.(?:js|mjs|cjs)\.map$/u.test(entry.name)) sourceMap(JSON.parse(readFileSync(file, "utf8")), file);
      else if (/\.(?:js|mjs|cjs)$/u.test(entry.name)) banners(readFileSync(file, "utf8"), file);
    }
  }
  for (const directory of directories) visit(directory);
  for (const file of builtFiles) banners(readFileSync(file, "utf8"), file);
  return [...observed].sort();
}
