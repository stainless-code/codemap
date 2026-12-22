import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import { DEFAULT_INCLUDE_PATTERNS, resolveCodemapConfig } from "../config";
import { closeDb, createTables, insertFile, setMeta } from "../db";
import { globSync } from "../glob-sync";
import { hashContent } from "../hash";
import { openCodemapDatabase } from "../sqlite-db";
import { extensionMatcher, readGitTree } from "./git-tree";
import { getChangedFiles } from "./index-engine";
import { computeResolverInputFingerprint } from "./index-fingerprint";

let repo = "";

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "codemap-git-tree-")));
  git(repo, "init", "-q");
});

afterEach(() => rmSync(repo, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  const result = Bun.spawnSync(["git", ...identity, ...args], {
    cwd,
    env: process.env,
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

function write(...paths: string[]): void {
  for (const path of paths) {
    const file = join(repo, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ name: path }));
  }
}

function commit(): string {
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "c");
  return git(repo, "rev-parse", "HEAD");
}

/** Changes since `head` for an index that holds `paths` as they are now. */
function changesSince(
  head: string,
  root: string,
  paths: string[],
  change: () => void,
  include?: string[],
) {
  const db = openCodemapDatabase(":memory:");
  try {
    createTables(db);
    setMeta(db, "last_indexed_commit", head);
    for (const path of paths) {
      insertFile(db, {
        path,
        content_hash: hashContent(readFileSync(join(root, path), "utf8")),
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
    }
    change();
    const diff = getChangedFiles(db, resolveCodemapConfig(root, { include }))!;
    return { changed: diff.changed.sort(), deleted: diff.deleted.sort() };
  } finally {
    closeDb(db);
  }
}

describe("readGitTree", () => {
  test.each(["", "packages/app", "ignored/project"])(
    "finds the manifests a walk finds (project %p)",
    (project) => {
      writeFileSync(
        join(repo, ".gitignore"),
        "node_modules/\nignored/\n*.local/\nlone/package.json\n",
      );
      const root = join(repo, project);
      const inProject = (path: string) => join(project, path);
      write(
        ...[
          "package.json",
          "tracked/package.json",
          "deleted/package.json",
          "ignored/deep/package.json",
          "lone/package.json",
          "a.local/package.json",
          "a.local/node_modules/x/package.json",
          "node_modules/x/package.json",
          "dist/package.json",
          "space é/package.json",
        ].map(inProject),
      );
      commit();
      write(inProject("untracked/package.json"));
      rmSync(join(root, "deleted"), { recursive: true });
      for (const nested of ["nested", "sub"]) {
        write(inProject(`${nested}/package.json`), inProject(`${nested}/a.ts`));
        git(join(root, nested), "init", "-q");
        git(join(root, nested), "add", "-A");
        git(join(root, nested), "commit", "-qm", "n");
      }
      if (project !== "ignored/project") git(root, "add", "sub");
      symlinkSync("tracked", join(root, "linked"));
      mkdirSync(join(root, "file-link"));
      symlinkSync("../package.json", join(root, "file-link/package.json"));

      const config = resolveCodemapConfig(root, {});
      const tree = readGitTree(config)!;
      const walked = globSync(["**/package.json"], root, {
        ignore: [...config.excludeDirNames].map((name) => `**/${name}/**`),
      });
      expect(walked).toContain("ignored/deep/package.json");
      expect(tree.manifests.sort()).toEqual(walked.sort());
      expect(computeResolverInputFingerprint(config, tree)).toBe(
        computeResolverInputFingerprint(config),
      );
    },
  );

  test("is undefined without a commit or a repository", () => {
    expect(readGitTree(resolveCodemapConfig(repo, {}))).toBeUndefined();
    rmSync(join(repo, ".git"), { recursive: true });
    expect(readGitTree(resolveCodemapConfig(repo, {}))).toBeUndefined();
  });
});

test("extensionMatcher agrees with the glob library", () => {
  const names = ["a.ts", ".ts", "a.d.ts", "a.TS", "ts", "a.tsx", "a.ts.bak"];
  write(...names, ...names.map((name) => `.dot/deep/${name}`), "a.md", "b.sh");
  const all = globSync(["**/*"], repo, { ignore: [".git/**"] });
  for (const include of [DEFAULT_INCLUDE_PATTERNS, ["**/*.ts"]]) {
    expect(all.filter(extensionMatcher(include)!).sort()).toEqual(
      globSync(include, repo, { ignore: [".git/**"] }).sort(),
    );
  }
  expect(extensionMatcher(["**/*.ts", "docs/*.md"])).toBeUndefined();
  expect(extensionMatcher(["**/*.{ts,m*}"])).toBeUndefined();
});

describe("getChangedFiles", () => {
  test("finds each kind of change in a project below the top", () => {
    const root = join(repo, "packages/app");
    const files = [
      "edited",
      "deleted",
      "ignored",
      "moved",
      "same",
      "committed",
    ];
    write(...files.map((name) => `packages/app/${name}.ts`), "outside.ts");
    const head = commit();
    const change = () => {
      write("packages/other.ts");
      writeFileSync(join(root, "committed.ts"), "committed");
      commit();
      writeFileSync(join(root, "edited.ts"), "edited");
      rmSync(join(root, "deleted.ts"));
      git(root, "mv", "moved.ts", "renamed.ts");
      git(root, "rm", "-q", "--cached", "ignored.ts");
      writeFileSync(join(root, ".gitignore"), "ignored.ts\nhidden.ts\n");
      write(
        "packages/app/new.ts",
        "packages/app/hidden.ts",
        "packages/app/new.txt",
        "packages/app/dist/built.ts",
      );
    };
    const indexed = files.map((name) => `${name}.ts`);
    expect(changesSince(head, root, indexed, change)).toEqual({
      changed: ["committed.ts", "edited.ts", "new.ts", "renamed.ts"],
      deleted: ["deleted.ts", "ignored.ts", "moved.ts"],
    });
  });

  test("finds new files of an include pattern that needs a walk", () => {
    write("a.ts", "docs/a.custom");
    writeFileSync(join(repo, ".gitignore"), "gen/\n");
    const head = commit();
    const change = () =>
      write("docs/b.custom", "b.custom", "gen/c.custom", "c.ts");
    expect(
      changesSince(head, repo, ["a.ts", "docs/a.custom"], change, [
        "**/*.ts",
        "{docs,gen}/*.custom",
      ]),
    ).toEqual({ changed: ["c.ts", "docs/b.custom"], deleted: [] });
  });

  test("answers null when the indexed commit is not an ancestor", () => {
    write("a.ts");
    const first = commit();
    write("b.ts");
    const second = commit();
    git(repo, "reset", "-q", "--hard", first);
    const db = openCodemapDatabase(":memory:");
    createTables(db);
    setMeta(db, "last_indexed_commit", second);
    expect(getChangedFiles(db, resolveCodemapConfig(repo, {}))).toBeNull();
    closeDb(db);
  });
});

test.skipIf(process.platform === "win32")(
  "a query without changes runs Git three times",
  () => {
    write("a.ts");
    writeFileSync(join(repo, ".gitignore"), ".codemap/\nbin/\ngit.log\n");
    commit();
    const log = join(repo, "git.log");
    const real = Bun.which("git")!;
    write("bin/git");
    writeFileSync(
      join(repo, "bin/git"),
      `#!/bin/sh\necho "$1" >> '${log}'\nexec '${real}' "$@"\n`,
    );
    chmodSync(join(repo, "bin/git"), 0o755);
    const query = () => {
      writeFileSync(log, "");
      const indexTs = join(import.meta.dir, "..", "index.ts");
      const result = Bun.spawnSync(
        [
          process.execPath,
          indexTs,
          "query",
          "--json",
          "SELECT path FROM files",
        ],
        {
          cwd: repo,
          env: {
            ...process.env,
            CODEMAP_ROOT: repo,
            PATH: join(repo, "bin") + delimiter + process.env.PATH,
          },
        },
      );
      expect(JSON.parse(result.stdout.toString())).toEqual([{ path: "a.ts" }]);
      return readFileSync(log, "utf8").trim().split("\n");
    };
    query();
    expect(query()).toEqual(["rev-parse", "ls-files", "status"]);
  },
);
