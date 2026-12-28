import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveCodemapConfig } from "./config";
import {
  filterRowsByChangedFiles,
  getFilesChangedSince,
  joinRespelled,
  PATH_COLUMNS,
} from "./git-changed";
import { groupRowsBy } from "./group-by";
import { initCodemap } from "./runtime";
import { installCodemapTestTeardown } from "./test-helpers/runtime-reset";

installCodemapTestTeardown();

beforeEach(() => initCodemap(resolveCodemapConfig(tmpdir(), undefined)));

let projectRoot: string;

function fixtureEnv(): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("GIT_") || k.startsWith("HUSKY")) continue;
    e[k] = v;
  }
  e.GIT_AUTHOR_DATE = "2026-01-01T00:00:00Z";
  e.GIT_COMMITTER_DATE = "2026-01-01T00:00:00Z";
  return e;
}

function git(args: string[], input?: string): string {
  const r = spawnSync("git", args, {
    cwd: projectRoot,
    env: fixtureEnv(),
    input,
  });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")}: ${r.stderr.toString().trim()}`);
  }
  return r.stdout.toString().trim();
}

function commitAll(message: string): string {
  git(["add", "."]);
  git(["commit", "-m", message, "--no-gpg-sign"]);
  return git(["rev-parse", "HEAD"]);
}

describe("filterRowsByChangedFiles", () => {
  const changed = new Set(["src/a.ts", "src/b.tsx"]);

  it("keeps rows where file_path matches", () => {
    const out = filterRowsByChangedFiles(
      [
        { name: "Foo", file_path: "src/a.ts" },
        { name: "Bar", file_path: "src/c.ts" },
      ],
      changed,
    );
    expect(out).toEqual([{ name: "Foo", file_path: "src/a.ts" }]);
  });

  it("keeps rows where path matches", () => {
    const out = filterRowsByChangedFiles(
      [
        { path: "src/a.ts", line_count: 10 },
        { path: "src/c.ts", line_count: 20 },
      ],
      changed,
    );
    expect(out).toEqual([{ path: "src/a.ts", line_count: 10 }]);
  });

  it("keeps rows where from_path OR to_path matches (dependencies-shape)", () => {
    const out = filterRowsByChangedFiles(
      [
        { from_path: "src/a.ts", to_path: "src/x.ts" },
        { from_path: "src/y.ts", to_path: "src/b.tsx" },
        { from_path: "src/y.ts", to_path: "src/z.ts" },
      ],
      changed,
    );
    expect(out).toEqual([
      { from_path: "src/a.ts", to_path: "src/x.ts" },
      { from_path: "src/y.ts", to_path: "src/b.tsx" },
    ]);
  });

  it("passes through rows with no recognised path column", () => {
    const out = filterRowsByChangedFiles(
      [{ count: 42 }, { kind: "TODO", n: 7 }],
      changed,
    );
    expect(out).toHaveLength(2);
  });

  it("handles non-object rows by passing them through", () => {
    const out = filterRowsByChangedFiles([1, "x", null], changed);
    expect(out).toEqual([1, "x", null]);
  });

  it("PATH_COLUMNS covers the schema's path-bearing columns", () => {
    expect(PATH_COLUMNS).toContain("path");
    expect(PATH_COLUMNS).toContain("file_path");
    expect(PATH_COLUMNS).toContain("from_path");
    expect(PATH_COLUMNS).toContain("to_path");
    expect(PATH_COLUMNS).toContain("resolved_path");
  });

  it("groupRowsBy prefers path over file_path, in PATH_COLUMNS order", () => {
    const row = { path: "src/a.ts", file_path: "other/b.ts" };
    expect(groupRowsBy([row], (p) => p)).toEqual([
      { key: "src/a.ts", count: 1, rows: [row] },
    ]);
  });
});

describe("getFilesChangedSince", () => {
  const root = process.cwd();

  it("returns ok set for HEAD (empty diff against itself)", () => {
    const r = getFilesChangedSince("HEAD", root);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.files).toBeInstanceOf(Set);
  });

  it("rejects empty ref", () => {
    const r = getFilesChangedSince("", root);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("non-empty ref");
  });

  it("rejects unresolvable ref with a clean error", () => {
    const r = getFilesChangedSince("not-a-real-ref-xyz123", root);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("cannot resolve");
  });

  describe("temp git repo", () => {
    beforeEach(() => {
      projectRoot = mkdtempSync(join(tmpdir(), "codemap-git-changed-"));
      git(["init", "-q", "-b", "main", "--template="]);
      git(["config", "user.email", "t@example.com"]);
      git(["config", "user.name", "T"]);
      git(["config", "commit.gpgsign", "false"]);
    });

    it("honors core.excludesFile passed through the environment config", () => {
      mkdirSync(join(projectRoot, "src"), { recursive: true });
      writeFileSync(join(projectRoot, "src", "a.ts"), "export const a = 1;\n");
      commitAll("base");
      const excludes = join(projectRoot, "excludes.txt");
      writeFileSync(excludes, "src/secret.ts\n");
      mkdirSync(join(projectRoot, "src"), { recursive: true });
      writeFileSync(
        join(projectRoot, "src", "secret.ts"),
        "export const s = 1;\n",
      );

      const saved = { ...process.env };
      const run = () => {
        const r = getFilesChangedSince("HEAD", projectRoot);
        return r.ok ? [...r.files].sort() : r;
      };
      expect(run()).toContain("src/secret.ts");
      try {
        process.env.GIT_CONFIG_COUNT = "1";
        process.env.GIT_CONFIG_KEY_0 = "core.excludesFile";
        process.env.GIT_CONFIG_VALUE_0 = excludes;
        expect(run()).not.toContain("src/secret.ts");
      } finally {
        for (const key of [
          "GIT_CONFIG_COUNT",
          "GIT_CONFIG_KEY_0",
          "GIT_CONFIG_VALUE_0",
        ]) {
          if (saved[key] === undefined) delete process.env[key];
          else process.env[key] = saved[key];
        }
      }
    });

    it("reads the pair repository when no .git is above the folder", () => {
      mkdirSync(join(projectRoot, "src"), { recursive: true });
      writeFileSync(join(projectRoot, "src", "a.ts"), "export const a = 1;\n");
      const head = commitAll("base");
      writeFileSync(join(projectRoot, "src", "a.ts"), "export const a = 2;\n");
      const plain = mkdtempSync(join(tmpdir(), "codemap-changed-plain-"));
      const saved = { ...process.env };
      try {
        process.env.GIT_DIR = join(projectRoot, ".git");
        process.env.GIT_WORK_TREE = projectRoot;
        const r = getFilesChangedSince("HEAD", plain);
        expect(r.ok).toBe(true);
        if (r.ok) expect([...r.files].sort()).toEqual(["src/a.ts"]);
        expect(head).toHaveLength(40);
      } finally {
        for (const key of ["GIT_DIR", "GIT_WORK_TREE"]) {
          if (saved[key] === undefined) delete process.env[key];
          else process.env[key] = saved[key];
        }
        rmSync(plain, { recursive: true, force: true });
      }
    });

    it("answers the same from a subfolder under a hook's GIT_DIR", () => {
      const sub = join(projectRoot, "apps", "web");
      mkdirSync(join(sub, "src"), { recursive: true });
      writeFileSync(join(sub, "src", "w.ts"), "export const w = 1;\n");
      writeFileSync(join(sub, "src", "v.ts"), "export const v = 1;\n");
      commitAll("base");
      writeFileSync(join(sub, "src", "w.ts"), "export const w = 2;\n");

      const saved = { ...process.env };
      const run = () => {
        const r = getFilesChangedSince("HEAD", sub);
        return r.ok ? [...r.files].sort() : r;
      };
      const baseline = run();
      expect(baseline).toEqual(["src/w.ts"]);
      try {
        delete process.env.GIT_WORK_TREE;
        process.env.GIT_DIR = join(projectRoot, ".git");
        expect(run()).toEqual(baseline);
        process.env.GIT_DIR = ".git";
        expect(run()).toEqual(baseline);
      } finally {
        for (const key of ["GIT_DIR", "GIT_WORK_TREE"]) {
          if (saved[key] === undefined) delete process.env[key];
          else process.env[key] = saved[key];
        }
      }
    });

    afterEach(() => {
      rmSync(projectRoot, { recursive: true, force: true });
    });

    it("includes paths with spaces from porcelain -z output", () => {
      mkdirSync(join(projectRoot, "src"), { recursive: true });
      writeFileSync(
        join(projectRoot, "src/my module.ts"),
        "export const x = 1;\n",
      );
      const base = commitAll("add spaced file");
      writeFileSync(
        join(projectRoot, "src/my module.ts"),
        "export const x = 2;\n",
      );

      const r = getFilesChangedSince(base, projectRoot);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.files.has("src/my module.ts")).toBe(true);
    });

    it("reads a committed rename as delete old path plus add new path for the affected caller", () => {
      mkdirSync(join(projectRoot, "src"), { recursive: true });
      writeFileSync(join(projectRoot, "src/old.ts"), "export const x = 1;\n");
      const base = commitAll("add old");
      git(["mv", "src/old.ts", "src/new.ts"]);
      commitAll("rename old to new");

      const r = getFilesChangedSince(base, projectRoot, fixtureEnv(), {
        renamesAsChanges: true,
      });
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.files.has("src/old.ts")).toBe(true);
        expect(r.files.has("src/new.ts")).toBe(true);
      }
    });

    it("lists each file of a new folder that is not in git yet", () => {
      writeFileSync(join(projectRoot, "a.ts"), "export const a = 1;\n");
      commitAll("add a");
      mkdirSync(join(projectRoot, "src/fresh/deep"), { recursive: true });
      writeFileSync(join(projectRoot, "src/fresh/new.ts"), "");
      writeFileSync(join(projectRoot, "src/fresh/deep/inner.ts"), "");

      expect(getFilesChangedSince("HEAD", projectRoot, fixtureEnv())).toEqual({
        ok: true,
        files: new Set(["src/fresh/deep/inner.ts", "src/fresh/new.ts"]),
      });
    });

    it("answers for a project in a folder of the repository", () => {
      const project = join(projectRoot, "packages/app");
      mkdirSync(join(project, "src"), { recursive: true });
      mkdirSync(join(projectRoot, "src"));
      writeFileSync(join(project, "src/committed.ts"), "");
      writeFileSync(join(project, "src/edited.ts"), "");
      const base = commitAll("add project");
      writeFileSync(join(project, "src/committed.ts"), "export {};\n");
      writeFileSync(join(projectRoot, "src/outside-committed.ts"), "");
      commitAll("change project");
      writeFileSync(join(project, "src/edited.ts"), "export {};\n");
      writeFileSync(join(project, "src/new.ts"), "");
      writeFileSync(join(projectRoot, "src/outside.ts"), "");

      const files = new Set([
        "src/committed.ts",
        "src/edited.ts",
        "src/new.ts",
      ]);
      const env = fixtureEnv();
      expect(getFilesChangedSince(base, project, env)).toEqual({
        ok: true,
        files,
      });
      expect(
        getFilesChangedSince(base, project, env, { renamesAsChanges: true }),
      ).toEqual({ ok: true, files });
    });

    it("lists more changed files than fit into the default output limit", () => {
      writeFileSync(join(projectRoot, "a.ts"), "");
      const base = commitAll("add a");
      const blob = git(["hash-object", "a.ts"]);
      const folder = "generated".repeat(10);
      const count = 12_000;
      const entries = Array.from(
        { length: count },
        (_, i) => `100644 ${blob}\t${folder}/${i}.ts\n`,
      );
      git(["update-index", "--add", "--index-info"], entries.join(""));
      git(["commit", "-q", "-m", "add generated", "--no-gpg-sign"]);

      const r = getFilesChangedSince(base, projectRoot, fixtureEnv());
      expect(r.ok && r.files.size).toBe(count);
    });

    it("does not write the index of Git, also when its file times are old", () => {
      writeFileSync(join(projectRoot, "a.ts"), "export const a = 1;\n");
      commitAll("add a");
      const readIndex = () =>
        readFileSync(join(projectRoot, ".git/index")).toString("hex");
      utimesSync(join(projectRoot, "a.ts"), 1_000_000_000, 1_000_000_000);
      const before = readIndex();
      expect(getFilesChangedSince("HEAD", projectRoot, fixtureEnv())).toEqual({
        ok: true,
        files: new Set(),
      });
      expect(readIndex()).toBe(before);
      git(["status", "--porcelain"]);
      expect(readIndex()).not.toBe(before);
    });
  });
});

describe("joinRespelled, for a disk that ignores case or Unicode form", () => {
  const nfc = "src/caf\u00e9.ts";
  const nfd = nfc.normalize("NFD");

  it.each([
    ["a file", "src/bad.ts", "src/Bad.ts"],
    ["a folder", "src/Old/bad.ts", "src/old/bad.ts"],
    ["another Unicode form", nfc, nfd],
    ["another Unicode form and case", nfd, "src/CAF\u00c9.ts"],
  ])("pairs %s that Git doesn't list", (_, before, after) => {
    const same = "src/same.ts";
    expect(joinRespelled([], [before, same], [after, same])).toEqual([
      { before, after },
    ]);
  });

  it("joins what Git lists as one file gone and one added", () => {
    const [before, after] = ["src/bad.ts", "src/Bad.ts"];
    const other = { before: "x.ts", after: "x.ts" };
    expect(
      joinRespelled(
        [{ after }, other, { before }],
        [before, "x.ts"],
        [after, "x.ts"],
      ),
    ).toEqual([other, { before, after }]);
  });

  it("pairs nothing when there is more than one candidate", () => {
    expect(joinRespelled([], ["a.ts"], ["A.ts", "A.TS"])).toEqual([]);
    expect(joinRespelled([], ["a.ts", "A.ts"], ["A.TS"])).toEqual([]);
  });

  it("pairs nothing when the path is still there or was there", () => {
    expect(joinRespelled([], ["a.ts"], ["a.ts", "A.ts"])).toEqual([]);
    expect(joinRespelled([], ["a.ts", "A.ts"], ["A.ts"])).toEqual([]);
  });

  it("keeps what Git calls renamed", () => {
    const files = [
      { before: "a.ts", after: "b.ts" },
      { before: "c.ts", after: "D.ts" },
    ];
    expect(
      joinRespelled(files, ["a.ts", "c.ts", "d.ts"], ["A.ts", "b.ts", "D.ts"]),
    ).toEqual(files);
  });
});
