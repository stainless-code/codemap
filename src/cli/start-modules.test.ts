import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tempDirs } from "../test-helpers/temp-dirs";

const tempDir = tempDirs();
// Git hooks export variables that point to the outer checkout.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
);
const cliEntry = join(import.meta.dir, "..", "cli-entry.ts");

/** The packages that `codemap <args>` loads. */
function packagesOf(root: string, ...args: string[]): string[] {
  const probe = join(root, "probe.cjs");
  writeFileSync(
    probe,
    `process.on("exit", () => {
      const files = Object.keys(require.cache).map((path) => path.replaceAll("\\\\", "/"));
      const names = files.map((path) => /.*\\/node_modules\\/((?:@[^/]+\\/)?[^/]+)/.exec(path)?.[1]);
      console.error("packages:" + JSON.stringify(names.filter(Boolean)));
    });`,
  );
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    [process.execPath, "--preload", probe, cliEntry, ...args],
    { cwd: root, env: { ...env, CODEMAP_ROOT: root } },
  );
  const loaded = /^packages:(.*)$/m.exec(stderr.toString())?.[1];
  if (exitCode !== 0 || loaded === undefined) {
    throw new Error(`exit code ${exitCode}\n${stdout}${stderr}`);
  }
  return [...new Set(JSON.parse(loaded) as string[])].sort();
}

test("a lookup in a fresh index of a Git project loads no parser, resolver, watcher or schema package", () => {
  const root = tempDir("codemap-start-modules-");
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "tsconfig.json"), "{}");
  writeFileSync(join(root, "src/a.ts"), "export function start() {}\n");
  writeFileSync(
    join(root, "src/b.ts"),
    'import { start } from "./a";\nstart();\n',
  );

  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  for (const args of [
    ["init"],
    ["add", "src", "tsconfig.json"],
    ["commit", "-m", "c"],
  ]) {
    const git = Bun.spawnSync(["git", ...identity, ...args], {
      cwd: root,
      env,
    });
    if (git.exitCode !== 0) throw new Error(git.stderr.toString());
  }

  expect(packagesOf(root)).toContain("oxc-parser");
  for (const lookup of [
    ["show", "start", "--json"],
    ["impact", "start", "--json"],
    ["query", "--json", "SELECT path FROM files"],
  ]) {
    expect([lookup[0], packagesOf(root, ...lookup)]).toEqual([lookup[0], []]);
  }
}, 60_000);
