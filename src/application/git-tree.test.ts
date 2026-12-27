import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import { DEFAULT_INCLUDE_PATTERNS, resolveCodemapConfig } from "../config";
import { closeDb, createTables, insertFile, setMeta } from "../db";
import { globSync } from "../glob-sync";
import { hashContent } from "../hash";
import { openCodemapDatabase } from "../sqlite-db";
import { gitRun as git, commitProjectFiles } from "../test-helpers/git-repo";
import { includeMatcher, readGitTree } from "./git-tree";
import { DEFAULT_INCLUDE_GLOBS, getChangedFiles } from "./index-engine";
import { readResolverInputs } from "./index-fingerprint";

let repo = "";

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "codemap-git-tree-")));
  git(repo, "init", "-q");
});

afterEach(() => rmSync(repo, { recursive: true, force: true }));

function write(...paths: string[]): void {
  for (const path of paths) {
    const file = join(repo, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ name: path }));
  }
}

function commit(): string {
  return commitProjectFiles(repo, "c");
}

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
    setMeta(db, "indexed_at", "0");
    for (const path of paths) {
      insertFile(db, {
        path,
        content_hash: hashContent(readFileSync(join(root, path), "utf8")),
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: Math.floor(statSync(join(root, path)).mtimeMs),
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

function withHookEnv(
  vars: Record<string, string | undefined>,
  run: () => void,
): void {
  const saved = { ...process.env };
  const keys = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    ...Object.keys(vars),
  ];
  for (const key of keys) {
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  try {
    run();
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

function treeShape(tree: ReturnType<typeof readGitTree>) {
  if (tree === undefined) return undefined;
  return {
    head: tree.head,
    files: [...tree.files].sort(),
    dirty: [...tree.dirty].sort(),
  };
}

describe("readGitTree", () => {
  test("answers the same in a linked worktree subfolder under a hook's GIT_DIR", () => {
    write("apps/web/src/a.ts", "src/b.ts");
    commit();
    const wtParent = mkdtempSync(join(tmpdir(), "codemap-git-tree-wt-"));
    const wt = join(wtParent, "wt");
    try {
      git(repo, "worktree", "add", "-q", wt, "HEAD");
      writeFileSync(
        join(wt, "apps", "web", "src", "a.ts"),
        JSON.stringify({ name: "changed" }),
      );
      const root = join(wt, "apps", "web");
      const config = resolveCodemapConfig(root, {});
      const baseline = treeShape(readGitTree(config));
      expect(baseline?.files).toContain("src/a.ts");

      withHookEnv({ GIT_DIR: join(repo, ".git", "worktrees", "wt") }, () => {
        expect(treeShape(readGitTree(config))).toEqual(baseline);
      });
      withHookEnv({ GIT_DIR: ".git" }, () => {
        expect(treeShape(readGitTree(config))).toEqual(baseline);
      });
    } finally {
      rmSync(wtParent, { recursive: true, force: true });
    }
  });

  test("honors core.excludesFile passed through the environment config", () => {
    write("src/a.ts");
    commit();
    const excludes = join(repo, "excludes.txt");
    writeFileSync(excludes, "src/secret.ts\n");
    write("src/secret.ts");
    const config = resolveCodemapConfig(repo, {});
    expect(treeShape(readGitTree(config))?.files).toContain("src/secret.ts");

    withHookEnv(
      {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.excludesFile",
        GIT_CONFIG_VALUE_0: excludes,
      },
      () => {
        const tree = treeShape(readGitTree(config));
        expect(tree?.files).not.toContain("src/secret.ts");
        expect(tree?.dirty).not.toContain("src/secret.ts");
      },
    );
  });

  test("reads the pair repository when no .git is above the folder", () => {
    write("src/a.ts");
    const head = commit();
    const plain = mkdtempSync(join(tmpdir(), "codemap-git-tree-plain-"));
    try {
      const config = resolveCodemapConfig(plain, {});
      withHookEnv(
        {
          GIT_DIR: join(repo, ".git"),
          GIT_WORK_TREE: repo,
        },
        () => {
          const tree = treeShape(readGitTree(config));
          expect(tree?.head).toBe(head);
          expect(tree?.files).toContain("src/a.ts");
        },
      );
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  test("answers the same under a partial commit's GIT_INDEX_FILE", () => {
    write("src/a.ts", "src/b.ts");
    commit();
    writeFileSync(join(repo, "src", "a.ts"), JSON.stringify({ n: 2 }));
    writeFileSync(join(repo, "src", "b.ts"), JSON.stringify({ n: 3 }));
    git(repo, "add", "src/a.ts");
    const config = resolveCodemapConfig(repo, {});
    const baseline = treeShape(readGitTree(config));

    const partialIndex = join(repo, ".git", "index-partial");
    writeFileSync(partialIndex, readFileSync(join(repo, ".git", "index")));
    const savedIndex = process.env.GIT_INDEX_FILE;
    process.env.GIT_INDEX_FILE = partialIndex;
    try {
      const r = Bun.spawnSync(
        [
          "git",
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@example.com",
          "rm",
          "--cached",
          "-q",
          "src/b.ts",
        ],
        { cwd: repo, env: { ...process.env } },
      );
      expect(r.exitCode).toBe(0);
      expect(treeShape(readGitTree(config))).toEqual(baseline);
    } finally {
      if (savedIndex === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = savedIndex;
    }
  });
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
      expect(tree.manifests!.sort()).toEqual(
        project === "ignored/project"
          ? walked.sort()
          : ["dist/package.json", ...walked].sort(),
      );
      expect(readResolverInputs(config, tree).fingerprint).toBe(
        readResolverInputs(config, { files: tree.files }).fingerprint,
      );
    },
  );

  test("lists the tsconfig files in one order, whatever the order of the files", () => {
    write("b/tsconfig.json", "a/tsconfig.json", "tsconfig.json");
    commit();
    const config = resolveCodemapConfig(repo, {});
    const tree = readGitTree(config)!;
    const manifests = ["b/tsconfig.json", "a/tsconfig.json"];
    for (const order of [manifests, manifests.toReversed()]) {
      expect(
        readResolverInputs(config, { ...tree, manifests: order }).tsconfigFiles,
      ).toEqual(["a/tsconfig.json", "b/tsconfig.json", "tsconfig.json"]);
    }
  });

  test("reads no manifest through a link that Git doesn't report", () => {
    write("sub/package.json", "mod/package.json");
    git(join(repo, "mod"), "init", "-q");
    git(join(repo, "mod"), "add", "-A");
    git(join(repo, "mod"), "commit", "-qm", "m");
    commit();
    git(repo, "update-index", "--assume-unchanged", "sub/package.json");
    const outside = mkdtempSync(join(tmpdir(), "codemap-git-tree-out-"));
    try {
      writeFileSync(join(outside, "package.json"), "{}");
      for (const folder of ["sub", "mod"]) {
        rmSync(join(repo, folder), { recursive: true });
        symlinkSync(outside, join(repo, folder));
      }
      const config = resolveCodemapConfig(repo, {});
      expect(readGitTree(config)!.manifests).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true });
    }
  });

  test("is undefined without a commit or a repository", () => {
    expect(readGitTree(resolveCodemapConfig(repo, {}))).toBeUndefined();
    rmSync(join(repo, ".git"), { recursive: true });
    expect(readGitTree(resolveCodemapConfig(repo, {}))).toBeUndefined();
  });
});

test("includeMatcher agrees with the glob library", () => {
  write(
    "src/a.ts",
    "src/b.tsx",
    "src/noext",
    "src/.hidden.ts",
    "src/.ts",
    "src/x.TS",
    "src/sub/c.ts",
    "src/sub/deep/x.d.ts",
    "src/sub/page.mdx",
    "lib/util.ts",
    "lib/.dot/e.ts",
    "root.ts",
    ".env",
    "README.md",
    "my dir/g.ts",
    "weird (1)+x/f.ts",
    ".babelrc",
    ".npmrc",
    ".netrc",
    ".pypirc",
    ".terraformrc",
    ".envrc",
    ".bashrc",
    ".zshrc",
    ".curlrc",
    ".wgetrc",
    ".cargo/credentials.toml",
    ".streamlit/secrets.toml",
    ".husky/pre-commit",
    "api/Dockerfile",
    "api/dockerfile.dev",
    "api/not-a-Dockerfile",
    "api/Cargo.toml",
  );
  const all = globSync(["**/*"], repo, { ignore: [".git/**"] });
  const srcAll = [
    "src/.hidden.ts",
    "src/.ts",
    "src/a.ts",
    "src/b.tsx",
    "src/noext",
    "src/sub/c.ts",
    "src/sub/deep/x.d.ts",
    "src/sub/page.mdx",
    "src/x.TS",
  ];
  const cases: [string[], string[]][] = [
    [
      ["**/.*rc", "!**/.npmrc"],
      [
        ".babelrc",
        ".bashrc",
        ".curlrc",
        ".envrc",
        ".netrc",
        ".pypirc",
        ".terraformrc",
        ".wgetrc",
        ".zshrc",
      ],
    ],
    [["**/Dockerfile*"], ["api/Dockerfile"]],
    [["src/*b*"], ["src/b.tsx"]],
    [["src/.*.ts"], ["src/.hidden.ts"]],
    [
      ["src/**/*.ts"],
      [
        "src/.hidden.ts",
        "src/.ts",
        "src/a.ts",
        "src/sub/c.ts",
        "src/sub/deep/x.d.ts",
      ],
    ],
    [["src/**"], srcAll],
    [["./src/**"], srcAll],
    [
      ["src/*"],
      [
        "src/.hidden.ts",
        "src/.ts",
        "src/a.ts",
        "src/b.tsx",
        "src/noext",
        "src/x.TS",
      ],
    ],
    [
      ["**/*.ts"],
      [
        "lib/.dot/e.ts",
        "lib/util.ts",
        "my dir/g.ts",
        "root.ts",
        "src/.hidden.ts",
        "src/.ts",
        "src/a.ts",
        "src/sub/c.ts",
        "src/sub/deep/x.d.ts",
        "weird (1)+x/f.ts",
      ],
    ],
    [["*.ts"], ["root.ts"]],
    [
      ["src/a.ts", ".env"],
      [".env", "src/a.ts"],
    ],
    [
      ["src/**/*.{ts,tsx}"],
      [
        "src/.hidden.ts",
        "src/.ts",
        "src/a.ts",
        "src/b.tsx",
        "src/sub/c.ts",
        "src/sub/deep/x.d.ts",
      ],
    ],
    [["src/**/*.d.ts"], ["src/sub/deep/x.d.ts"]],
    [
      ["src/**", "!src/sub/**"],
      [
        "src/.hidden.ts",
        "src/.ts",
        "src/a.ts",
        "src/b.tsx",
        "src/noext",
        "src/x.TS",
      ],
    ],
    [
      ["!src/sub/**", "src/**"],
      [
        "src/.hidden.ts",
        "src/.ts",
        "src/a.ts",
        "src/b.tsx",
        "src/noext",
        "src/x.TS",
      ],
    ],
    [["my dir/**"], ["my dir/g.ts"]],
    [["**"], [...all].sort()],
    [["src/**/*.TS"], ["src/x.TS"]],
    [["src/**/a.ts"], ["src/a.ts"]],
    [
      ["**/*.ts", "src/*.mdx"],
      [
        "lib/.dot/e.ts",
        "lib/util.ts",
        "my dir/g.ts",
        "root.ts",
        "src/.hidden.ts",
        "src/.ts",
        "src/a.ts",
        "src/sub/c.ts",
        "src/sub/deep/x.d.ts",
        "weird (1)+x/f.ts",
      ],
    ],
  ];
  for (const [include, expected] of cases) {
    const matcher = includeMatcher(include);
    expect({ include, matcherDefined: matcher !== undefined }).toEqual({
      include,
      matcherDefined: true,
    });
    expect(all.filter(matcher!).sort()).toEqual([...expected].sort());
    expect(all.filter(matcher!).sort()).toEqual(
      globSync(include, repo, { ignore: [".git/**"] }).sort(),
    );
  }
  const byDefault = all.filter(includeMatcher(DEFAULT_INCLUDE_PATTERNS)!);
  expect(byDefault).toEqual(
    expect.arrayContaining([
      ".babelrc",
      ".husky/pre-commit",
      "api/Dockerfile",
      "api/dockerfile.dev",
      "api/Cargo.toml",
    ]),
  );
  const secret =
    /\.(?:npm|net|pypi|terraform|env|bash|zsh|curl|wget)rc$|\/(?:credentials|secrets)\./;
  expect(all.filter((path) => secret.test(path))).toHaveLength(11);
  expect(byDefault.filter((path) => secret.test(path))).toEqual([]);
  expect(byDefault).not.toContain("api/not-a-Dockerfile");
  expect(byDefault.sort()).toEqual(
    globSync(DEFAULT_INCLUDE_GLOBS, repo, { ignore: [".git/**"] }).sort(),
  );
  const folded = includeMatcher(["Components/**"], true)!;
  expect(
    ["components/a.ts", "COMPONENTS/a.ts", "Components/a.ts"].filter(folded),
  ).toEqual(["components/a.ts", "COMPONENTS/a.ts", "Components/a.ts"]);
  expect(includeMatcher(["Components/**"])!("components/a.ts")).toBe(false);
  for (const include of [
    ["src/\\**"],
    ["weird (1)+x/**"],
    ["/src/**"],
    ["**/*.{ts,m*}"],
    ["src/[ab].ts"],
    ["src/*.{ts}"],
    ["a|b/**"],
    ["**/a|b.ts"],
  ]) {
    expect(includeMatcher(include)).toBeUndefined();
  }
});

test("includeMatcher excludes what the glob library excludes, folders too", () => {
  write(
    "a.ts",
    "!a.ts",
    "src/a.ts",
    "src/!a.ts",
    "src/b.js",
    "src/sub/a.ts",
    "src/sub/deep/b.js",
    "src/x.ts/deep/a.ts",
    "sub/sub/a.ts",
    "lib/.dot/a.ts",
  );
  const walk = (include: string[]) =>
    globSync(include, repo, { ignore: [".git/**"] }).sort();
  const all = walk(["**/*"]);
  const exclusions = ["", "src/", "sub/", "src/sub/", "./"].flatMap((folder) =>
    ["*", "**", "*.ts", "a.ts", "!a.ts", "src", "sub", "x.ts"].flatMap(
      (name) => [`!${folder}${name}`, `!${folder}**/${name}`],
    ),
  );
  for (const included of ["**/*", "**/*.ts", "src/**"]) {
    for (const excluded of [...exclusions, "!!a.ts"]) {
      const include = [included, excluded];
      const matcher = includeMatcher(include);
      if (matcher === undefined) continue;
      expect({ include, files: all.filter(matcher) }).toEqual({
        include,
        files: walk(include),
      });
    }
  }
  expect(includeMatcher(["src/**/*.ts"])!("src/a\nb.ts")).toBe(true);
  for (const excluded of ["!sub", "!src/sub", "!src/sub/*", "!**/sub"]) {
    expect(includeMatcher(["**/*.ts", excluded])).toBeDefined();
  }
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

  test("keeps a file that a merge conflict calls deleted but left on disk", () => {
    write("a.ts");
    commit();
    git(repo, "checkout", "-qb", "other");
    git(repo, "rm", "-q", "a.ts");
    git(repo, "commit", "-qm", "removed");
    git(repo, "checkout", "-q", "-");
    writeFileSync(join(repo, "a.ts"), "changed");
    const head = commit();
    const merge = () => {
      expect(() => git(repo, "merge", "other")).toThrow();
      expect(git(repo, "status", "--porcelain")).toBe("UD a.ts");
    };
    expect(changesSince(head, repo, ["a.ts"], merge)).toEqual({
      changed: [],
      deleted: [],
    });
  });

  test.each([undefined, "--assume-unchanged", "--skip-worktree"])(
    "sees behind a mark for Git (%p)",
    (mark) => {
      const files = ["edited.ts", "gone.ts", "same.ts", "src/moved.ts"];
      write(...files);
      const head = commit();
      const change = () => {
        if (mark) git(repo, "update-index", mark, ...files);
        writeFileSync(join(repo, "edited.ts"), "edited");
        rmSync(join(repo, "gone.ts"));
        renameSync(join(repo, "src"), join(repo, "dist"));
        symlinkSync("dist", join(repo, "src"));
      };
      expect(changesSince(head, repo, files, change)).toEqual({
        changed: ["edited.ts"],
        deleted: ["gone.ts", "src/moved.ts"],
      });
    },
  );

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

  test("going back to an earlier commit gives the exact changed and deleted files", () => {
    writeFileSync(join(repo, "a.ts"), "one");
    writeFileSync(join(repo, "b.ts"), "b");
    commit();
    writeFileSync(join(repo, "a.ts"), "two");
    writeFileSync(join(repo, "c.ts"), "c");
    const second = commit();
    git(repo, "reset", "-q", "--hard", "HEAD~1");
    const db = openCodemapDatabase(":memory:");
    createTables(db);
    setMeta(db, "last_indexed_commit", second);
    setMeta(db, "indexed_at", "0");
    for (const [path, content] of [
      ["a.ts", "two"],
      ["b.ts", "b"],
      ["c.ts", "c"],
    ] as const) {
      insertFile(db, {
        path,
        content_hash: hashContent(content),
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
    }
    const diff = getChangedFiles(db, resolveCodemapConfig(repo, {}))!;
    expect({
      changed: diff.changed.sort(),
      deleted: diff.deleted.sort(),
    }).toEqual({
      changed: ["a.ts"],
      deleted: ["c.ts"],
    });
    closeDb(db);
  });

  test("a sibling branch gives the exact changed and deleted files", () => {
    writeFileSync(join(repo, "a.ts"), "base");
    writeFileSync(join(repo, "shared.ts"), "shared");
    const base = commit();
    writeFileSync(join(repo, "a.ts"), "side one");
    writeFileSync(join(repo, "s1.ts"), "s1");
    const sideOne = commit();
    git(repo, "checkout", "-q", "-b", "side-two", base);
    writeFileSync(join(repo, "a.ts"), "side two");
    writeFileSync(join(repo, "s2.ts"), "s2");
    commit();
    const db = openCodemapDatabase(":memory:");
    createTables(db);
    setMeta(db, "last_indexed_commit", sideOne);
    setMeta(db, "indexed_at", "0");
    for (const [path, content] of [
      ["a.ts", "side one"],
      ["s1.ts", "s1"],
      ["shared.ts", "shared"],
    ] as const) {
      insertFile(db, {
        path,
        content_hash: hashContent(content),
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
    }
    const diff = getChangedFiles(db, resolveCodemapConfig(repo, {}))!;
    expect({
      changed: diff.changed.sort(),
      deleted: diff.deleted.sort(),
    }).toEqual({
      changed: ["a.ts", "s2.ts"],
      deleted: ["s1.ts"],
    });
    closeDb(db);
  });

  test.each(["", "packages/app"])(
    "a merge conflict names every conflicted file dirty (project %p)",
    (project) => {
      const at = (path: string) =>
        project === "" ? path : join(project, path);
      const put = (path: string, content: string) => {
        const file = join(repo, at(path));
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, content);
      };
      const commitAll = () => {
        git(
          repo,
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@example.com",
          "add",
          "-A",
        );
        return commit();
      };
      put("edited.ts", "base\n");
      put("del.ts", "base\n");
      put("keep.ts", "base\n");
      commitAll();
      git(repo, "checkout", "-q", "-b", "theirs");
      put("edited.ts", "theirs\n");
      put("both.ts", "theirs\n");
      put("del.ts", "theirs\n");
      commitAll();
      git(repo, "checkout", "-q", "-");
      put("edited.ts", "ours\n");
      put("both.ts", "ours\n");
      rmSync(join(repo, at("del.ts")));
      commitAll();
      spawnSync(
        "git",
        [
          "-C",
          repo,
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@example.com",
          "merge",
          "--no-ff",
          "theirs",
        ],
        { encoding: "utf8" },
      );
      const root = project === "" ? repo : join(repo, project);
      const tree = readGitTree(resolveCodemapConfig(root, {}))!;
      expect([...tree.dirty].sort()).toEqual(
        ["both.ts", "del.ts", "edited.ts"].sort(),
      );
    },
  );

  test("answers null when the indexed commit is gone", () => {
    write("a.ts");
    commit();
    const db = openCodemapDatabase(":memory:");
    createTables(db);
    setMeta(db, "last_indexed_commit", "1".repeat(40));
    expect(getChangedFiles(db, resolveCodemapConfig(repo, {}))).toBeNull();
    closeDb(db);
  });
});

describe.skipIf(process.platform === "win32")("codemap query", () => {
  const indexTs = join(import.meta.dir, "..", "index.ts");

  function query(root = repo, sql = "SELECT path FROM files") {
    const log = join(repo, "git.log");
    writeFileSync(log, "");
    const result = Bun.spawnSync(
      [process.execPath, indexTs, "query", "--json", sql],
      {
        cwd: root,
        env: {
          ...process.env,
          CODEMAP_ROOT: root,
          PATH: join(repo, "bin") + delimiter + process.env.PATH,
        },
      },
    );
    const rows = JSON.parse(result.stdout.toString()) as { path: string }[];
    return {
      paths: rows.map((row) => row.path).sort(),
      commands: readFileSync(log, "utf8").trim().split("\n").sort(),
      indexed: /Auto-indexed \((\w+)\)/.exec(result.stderr.toString())?.[1],
    };
  }

  function wrapGit(script = ""): void {
    writeFileSync(
      join(repo, ".gitignore"),
      ".codemap/\nbin/\ngit.log\nignored/\n",
    );
    write("bin/git");
    writeFileSync(
      join(repo, "bin/git"),
      `#!/bin/sh\necho "$1" >> '${repo}/git.log'\n${script}\nexec '${Bun.which("git")}' "$@"\n`,
    );
    chmodSync(join(repo, "bin/git"), 0o755);
  }

  const fast = ["ls-files", "rev-parse", "status"];
  const slow = [...fast, "ls-files", "status"].sort();

  test.each([
    ["nothing special", "", fast],
    ["a hint", 'echo "hint: try this" >&2', fast],
    [
      "a line-ending warning",
      `echo "warning: in the working copy of 'a.ts', LF will be replaced by CRLF the next time Git touches it" >&2`,
      fast,
    ],
    [
      "an fsmonitor error",
      'echo "error: fsmonitor--daemon failed to start" >&2',
      fast,
    ],
    [
      "a folder Git can't open",
      `[ "$1" = status ] && echo "warning: could not open directory 'x/': Permission denied" >&2`,
      slow,
    ],
    [
      "an option Git doesn't know",
      'case "$*" in *--ignored=matching*) exit 129;; esac',
      slow,
    ],
  ])(
    "with %s, checks once and stays quiet",
    (_name, script, commands) => {
      write("a.ts", "ignored/package.json");
      wrapGit(script);
      commit();
      query();
      expect(query()).toEqual({
        paths: ["a.ts"],
        commands,
        indexed: undefined,
      });

      write("new.ts");
      expect(query()).toMatchObject({
        paths: ["a.ts", "new.ts"],
        indexed: "incremental",
      });
      expect(query().indexed).toBeUndefined();
    },
    60_000,
  );

  test("asks Git for the status beside its other work", () => {
    write("a.ts");
    wrapGit(`if [ "$1" = ls-files ]; then
      for i in $(seq 50); do grep -q status '${repo}/git.log' && break; sleep 0.1; done
      grep -q status '${repo}/git.log' || echo alone >> '${repo}/git.log'
    fi`);
    commit();
    query();
    expect(query().commands).toEqual(fast);
  }, 60_000);

  test.each(["", "ignored/linked"])(
    "sees a file that is committed between two answers of Git (work tree %p)",
    (workTree) => {
      write("a.ts");
      wrapGit();
      commit();
      if (workTree) git(repo, "worktree", "add", "-q", workTree);
      const root = join(repo, workTree);
      write(join(workTree, "b.ts"));
      expect(query(root).paths).toEqual(["a.ts", "b.ts"]);

      const real = `'${Bun.which("git")}'`;
      wrapGit(`cd '${root}'
      if [ "$1" = ls-files ]; then
        ${real} "$@"; code=$?; touch '${repo}/bin/listed'; exit $code
      fi
      if [ "$1" = status ] && mkdir '${repo}/bin/moved' 2>/dev/null; then
        for i in $(seq 100); do [ -e '${repo}/bin/listed' ] && break; sleep 0.1; done
        ${real} add b.ts && ${real} -c user.name=t -c user.email=t@example.com commit -qm b
      fi`);
      const { paths, commands } = query(root);
      expect(git(root, "log", "-1", "--format=%s")).toBe("b");
      expect(paths).toEqual(["a.ts", "b.ts"]);
      expect(commands.filter((name) => name === "status")).toHaveLength(2);
    },
    60_000,
  );

  test("answers although every look sees another commit", () => {
    write("a.ts");
    wrapGit();
    commit();
    query();
    wrapGit(`if [ "$1" = status ]; then
      '${Bun.which("git")}' -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m again
    fi`);
    write("b.ts");
    const { paths, commands } = query();
    expect(paths).toEqual(["a.ts", "b.ts"]);
    expect(commands.filter((name) => name === "status")).toHaveLength(3);
  }, 60_000);

  test("leaves the index file of Git as it is", () => {
    write("a.ts");
    wrapGit();
    commit();
    query();
    utimesSync(join(repo, "a.ts"), 1, 1);
    const index = () => readFileSync(join(repo, ".git/index"), "hex");
    const before = index();
    query();
    expect(index()).toBe(before);
  }, 60_000);

  test("checks once, also when it has to update the index", () => {
    write("a.ts");
    wrapGit();
    commit();
    query();
    const timesRun = (commands: string[], name: string) =>
      commands.filter((command) => command === name).length;

    write("b.ts");
    const { commands, indexed } = query();
    expect(indexed).toBe("incremental");
    for (const name of ["ls-files", "status"]) {
      expect([name, timesRun(commands, name)]).toEqual([name, 1]);
    }

    commit();
    const afterCommit = query().commands;
    for (const name of ["ls-files", "status", "diff"]) {
      expect([name, timesRun(afterCommit, name)]).toEqual([name, 1]);
    }
  }, 60_000);

  test("reads the history after a commit only for an answer about it", () => {
    write("a.ts");
    wrapGit(`case "$*" in *" log "*) echo log >> '${repo}/git.log';; esac`);
    commit();
    query();
    const editAndCommit = (times: string) => {
      writeFileSync(join(repo, "a.ts"), `export const times = ${times};`);
      query();
      commit();
    };

    editAndCommit("2");
    const afterCommit = query();
    expect(afterCommit.indexed).toBe("incremental");
    expect(afterCommit.commands).not.toContain("log");
    expect(query().commands).toEqual(fast);

    const churn =
      "SELECT file_path || ' ' || commit_count AS path FROM file_churn";
    const history = query(repo, churn);
    expect(history.commands).toContain("log");
    expect(history.paths).toContain("a.ts 2");
    expect(query(repo, churn).commands).toEqual(fast);

    editAndCommit("3");
    query();
    write("b.ts");
    query();
    expect(query(repo, churn)).toMatchObject({
      paths: expect.arrayContaining(["a.ts 3"]),
      commands: fast,
    });

    editAndCommit("4");
    Bun.spawnSync([process.execPath, indexTs, "context"], { cwd: repo });
    expect(query(repo, churn)).toMatchObject({
      paths: expect.arrayContaining(["a.ts 4"]),
      commands: fast,
    });
  }, 60_000);

  test("works in a folder whose name has a line break", () => {
    write("odd\nname/a.ts");
    wrapGit();
    commit();
    const root = join(repo, "odd\nname");
    writeFileSync(join(root, ".gitignore"), ".codemap/\n");
    query(root);
    write("odd\nname/b.ts");
    expect(query(root).paths).toEqual(["a.ts", "b.ts"]);
    expect(query(root)).toMatchObject({ commands: fast, indexed: undefined });
  }, 60_000);

  test.skipIf(process.getuid?.() === 0).each([0, 0o444])(
    "answers when a folder can't be read (mode %i)",
    (mode) => {
      write("a.ts", "closed/b.ts", "closed/package.json");
      wrapGit();
      commit();
      query();
      chmodSync(join(repo, "closed"), mode);
      try {
        expect(query()).toMatchObject({ paths: ["a.ts"], indexed: "full" });
        expect(query().indexed).toBeUndefined();
      } finally {
        chmodSync(join(repo, "closed"), 0o755);
      }
    },
    60_000,
  );
});
