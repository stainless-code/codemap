import { describe, expect, it } from "bun:test";
import { existsSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  commitProjectFiles,
  gitRun,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { tempDirs } from "../test-helpers/temp-dirs";

const CLI = join(import.meta.dir, "../index.ts");
const GEN = "src/gen/g.ts";
const SCSS = "src/x.scss";
const makeFolder = tempDirs();

function project() {
  const root = makeFolder("codemap-outside-files-");
  initGitRepository(root);
  commitProjectFiles(root, "start", {
    ".gitignore": ".codemap/\nsrc/gen/\nsrc/y.ts\n",
    "src/y.tsx": "export const y = 1;\n",
    "src/again.ts": 'export * from "./y";\n',
    "src/a.ts": 'import "./x.scss";\nimport { g } from "./gen/g";\ng;\n',
    [SCSS]: "a {}\n",
  });
  return root;
}

function codemap(root: string, ...args: string[]): string {
  const run = Bun.spawnSync([process.execPath, CLI, "--root", root, ...args]);
  expect(run.exitCode, run.stderr.toString()).toBe(0);
  return run.stdout.toString();
}

function targets(root: string, ...args: string[]): (string | null)[] {
  const sql = "SELECT resolved_path FROM imports ORDER BY source";
  const rows = JSON.parse(codemap(root, "query", "--json", ...args, sql)) as {
    resolved_path: string | null;
  }[];
  return rows.map(({ resolved_path }) => resolved_path);
}

function reExportOf(root: string): string | null {
  const sql = "SELECT re_export_resolved_path AS target FROM exports";
  const rows = JSON.parse(codemap(root, "query", "--json", sql)) as {
    target: string | null;
  }[];
  return rows.find(({ target }) => target !== null)?.target ?? null;
}

const write = (root: string, path: string) =>
  writeProjectFiles(root, { [path]: "" });
const remove = (root: string, path: string) =>
  rmSync(join(root, path), { recursive: true });

describe("the next command after a file outside the index", () => {
  it("comes or goes sees where its import leads", () => {
    const root = project();
    expect(targets(root)).toEqual([null, SCSS]);
    remove(root, SCSS);
    expect(targets(root)).toEqual([null, null]);
    write(root, GEN);
    expect(targets(root)).toEqual([GEN, null]);
    write(root, SCSS);
    expect(targets(root)).toEqual([GEN, SCSS]);
    remove(root, "src/gen");
    expect(targets(root)).toEqual([null, SCSS]);
  }, 60_000);

  it("changes only the case of its name uses the name on disk", () => {
    const root = project();
    expect(targets(root)).toEqual([null, SCSS]);
    renameSync(join(root, SCSS), join(root, "src/X.scss"));
    const ignoresCase = existsSync(join(root, SCSS));
    const renamed = [null, ignoresCase ? "src/X.scss" : null];
    expect(targets(root)).toEqual(renamed);
    codemap(root, "--full");
    expect(targets(root)).toEqual(renamed);
  }, 60_000);

  it("comes sees it after a look with --no-auto-index", () => {
    const root = project();
    expect(targets(root)).toEqual([null, SCSS]);
    write(root, GEN);
    expect(targets(root, "--no-auto-index")).toEqual([null, SCSS]);
    expect(targets(root)).toEqual([GEN, SCSS]);
  }, 60_000);

  it("comes sees it in a new worktree with a copy of the index", () => {
    const root = project();
    write(root, GEN);
    expect(targets(root)).toEqual([GEN, SCSS]);
    const other = join(makeFolder("codemap-outside-files-"), "other");
    gitRun(root, "worktree", "add", "-q", other);
    expect(targets(other)).toEqual([null, SCSS]);
    write(other, GEN);
    expect(targets(other)).toEqual([GEN, SCSS]);
    remove(other, SCSS);
    expect(targets(other)).toEqual([GEN, null]);
    expect(targets(root)).toEqual([GEN, SCSS]);

    expect(reExportOf(other)).toBe("src/y.tsx");
    write(other, "src/y.ts");
    expect(reExportOf(other)).toBeNull();
  }, 60_000);
});
