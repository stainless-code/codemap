import { expect, it } from "bun:test";
import { join } from "node:path";

import {
  commitProjectFiles,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { tempDirs } from "../test-helpers/temp-dirs";

const makeDir = tempDirs();
const CLI = join(import.meta.dir, "..", "index.ts");

function run(root: string, ...args: string[]) {
  const { exitCode, stdout } = Bun.spawnSync(
    [process.execPath, CLI, "--root", root, ...args],
    { cwd: root, env: { ...process.env } },
  );
  return { code: exitCode, out: stdout.toString() };
}

const GATE = {
  name: "New functions",
  sql: "SELECT name, file_path FROM symbols WHERE kind = 'function'",
  scope: "introduced",
  level: "error",
};

it.each([[true], [false]])(
  "a base has the tracked files of a build folder (made from the index: %s)",
  (hasIndex) => {
    const root = makeDir("codemap-base-build-");
    initGitRepository(root);
    commitProjectFiles(root, "base", {
      ".codemap/config.json": JSON.stringify({ gates: [GATE] }),
      "src/a.ts": "export function a() {}\n",
      "src/build/b.ts": "export function old() {}\n",
    });
    if (hasIndex) run(root, "--full");
    writeProjectFiles(root, {
      "src/build/b.ts":
        "export function old() {}\nexport function added() {}\n",
      "build/out.ts": "export function out() {}\n",
    });

    const gate = run(root, "gate", "--base", "HEAD", "--json");
    expect(gate.code).toBe(1);
    expect(JSON.parse(gate.out).gates[0].rows).toEqual([
      expect.objectContaining({ name: "added", file_path: "src/build/b.ts" }),
    ]);

    const changes = JSON.parse(run(root, "changes", "--json").out);
    expect(changes.list).toMatchObject([
      { name: "added", change: "added", file_path: "src/build/b.ts" },
    ]);
    expect(changes.unknown.not_indexed).toEqual(["build/out.ts"]);
  },
);
