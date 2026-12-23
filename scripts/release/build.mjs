import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Inspect names and types only: secret file contents must never enter the build.
export async function rejectEnvironmentFiles(root) {
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      assert(!entry.name.startsWith(".env") && !entry.name.startsWith(".dev.vars"),
        `Environment file is forbidden: ${resolve(directory, entry.name)}`);
      if (entry.isDirectory()) await visit(resolve(directory, entry.name));
    }
  }
  await visit(root);
}

export async function buildRelease(root) {
  await rejectEnvironmentFiles(root);
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, CI: "true", LC_ALL: "C", TZ: "UTC" };
  for (const command of ["build", "release:pack", "release:check"]) {
    execFileSync("pnpm", [command], { cwd: root, stdio: "inherit", env });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  assert.equal(process.argv.length, 2, "Usage: node scripts/release/build.mjs");
  await buildRelease(fileURLToPath(new URL("../../", import.meta.url)));
}
