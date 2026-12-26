import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { replaceGitLog } from "../test-helpers/git-shim";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

import { resolveCodemapConfig } from "../config";
import {
  closeDb,
  createSchema,
  getMeta,
  insertFile,
  insertFileChurn,
  META_CHURN_CONFIG_FINGERPRINT,
  META_CHURN_INDEXED_COMMIT,
  setMeta,
} from "../db";
import { initCodemap } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import {
  computeChurnTrend,
  ingestFileChurnFromGit,
  readChurnHistoryAhead,
  refreshFileChurn,
} from "./churn-ingest";
import { ingestChurnFromJsonFile } from "./ingest-churn-run";

let projectRoot: string;

function fixtureEnv(dates: {
  author: string;
  committer: string;
}): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("GIT_") || k.startsWith("HUSKY")) continue;
    e[k] = v;
  }
  e.GIT_AUTHOR_DATE = dates.author;
  e.GIT_COMMITTER_DATE = dates.committer;
  return e;
}

const FIRST_DATE = "2026-06-01T12:00:00Z";
let commitDate = FIRST_DATE;

function git(args: string[], env?: NodeJS.ProcessEnv): void {
  const r = spawnSync("git", args, {
    cwd: projectRoot,
    env: env ?? fixtureEnv({ author: commitDate, committer: commitDate }),
  });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")}: ${r.stderr.toString().trim()}`);
  }
}

function commitAll(message: string, env?: NodeJS.ProcessEnv): void {
  git(["add", "."], env);
  git(["commit", "-qm", message, "--no-gpg-sign"], env);
}

describe("computeChurnTrend", () => {
  it("returns null when commit_count is below threshold", () => {
    expect(
      computeChurnTrend({
        commit_count: 3,
        recent_weighted: 2,
        older_weighted: 1,
      }),
    ).toBeNull();
  });

  it("classifies accelerating when recent mass dominates", () => {
    expect(
      computeChurnTrend({
        commit_count: 8,
        recent_weighted: 7,
        older_weighted: 2,
      }),
    ).toBe("accelerating");
  });

  it("classifies cooling when older mass dominates", () => {
    expect(
      computeChurnTrend({
        commit_count: 10,
        recent_weighted: 1,
        older_weighted: 9,
      }),
    ).toBe("cooling");
  });

  it("classifies stable when recent and older mass are balanced", () => {
    expect(
      computeChurnTrend({
        commit_count: 8,
        recent_weighted: 5,
        older_weighted: 5,
      }),
    ).toBe("stable");
  });
});

describe("ingestFileChurnFromGit", () => {
  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), "codemap-churn-"));
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "t@example.com"]);
    git(["config", "user.name", "T"]);
    git(["config", "commit.gpgsign", "false"]);
  });

  afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it("populates file_churn for indexed paths from git history", () => {
    mkdirSync(join(projectRoot, "src"), { recursive: true });
    writeFileSync(join(projectRoot, "src/hot.ts"), "export const a = 1;\n");
    commitAll("add hot");
    writeFileSync(join(projectRoot, "src/hot.ts"), "export const a = 2;\n");
    commitAll("edit hot");

    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      insertFile(db, {
        path: "src/hot.ts",
        content_hash: "h",
        size: 10,
        line_count: 1,
        language: "typescript",
        last_modified: 1,
        indexed_at: 1,
      });

      const result = ingestFileChurnFromGit(db, {
        projectRoot,
        quiet: true,
      });
      expect(result.ok).toBe(true);
      expect(result.rowCount).toBe(1);
      expect(result.elapsedMs).toBeGreaterThanOrEqual(0);

      const row = db
        .query<{
          file_path: string;
          commit_count: number;
          weighted_commits: number;
        }>(
          "SELECT file_path, commit_count, weighted_commits FROM file_churn WHERE file_path = ?",
        )
        .get("src/hot.ts");
      expect(row?.commit_count).toBe(2);
      expect(row?.weighted_commits).toBeGreaterThan(0);
    } finally {
      closeDb(db);
    }
  });

  it("respects since ref (only commits after anchor)", () => {
    mkdirSync(join(projectRoot, "src"), { recursive: true });
    writeFileSync(join(projectRoot, "src/a.ts"), "v1\n");
    commitAll(
      "old",
      fixtureEnv({
        author: "2024-01-01T12:00:00Z",
        committer: "2024-01-01T12:00:00Z",
      }),
    );
    const anchor = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: projectRoot,
      encoding: "utf-8",
    })
      .stdout.toString()
      .trim();
    writeFileSync(join(projectRoot, "src/a.ts"), "v2\n");
    commitAll(
      "new",
      fixtureEnv({
        author: "2026-06-01T12:00:00Z",
        committer: "2026-06-01T12:00:00Z",
      }),
    );

    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      insertFile(db, {
        path: "src/a.ts",
        content_hash: "a",
        size: 10,
        line_count: 1,
        language: "typescript",
        last_modified: 1,
        indexed_at: 1,
      });
      const result = ingestFileChurnFromGit(db, {
        projectRoot,
        since: anchor,
        quiet: true,
      });
      expect(result.ok).toBe(true);
      const row = db
        .query<{ commit_count: number }>(
          "SELECT commit_count FROM file_churn WHERE file_path = 'src/a.ts'",
        )
        .get();
      expect(row?.commit_count).toBe(1);
    } finally {
      closeDb(db);
    }
  });

  it("warns when the since ref is not found and loads no rows", () => {
    mkdirSync(join(projectRoot, "src"), { recursive: true });
    writeFileSync(join(projectRoot, "src/a.ts"), "v1\n");
    commitAll("one");
    writeFileSync(join(projectRoot, "src/a.ts"), "v2\n");
    commitAll("two");

    const db = openCodemapDatabase(":memory:");
    const errors: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    };
    try {
      createSchema(db);
      insertFile(db, {
        path: "src/a.ts",
        content_hash: "a",
        size: 10,
        line_count: 1,
        language: "typescript",
        last_modified: 1,
        indexed_at: 1,
      });
      const result = ingestFileChurnFromGit(db, {
        projectRoot,
        since: "nope-ref-xyz",
        quiet: true,
      });
      expect(result.ok).toBe(false);
      expect(result.reason).toContain("git log failed");
      const row = db
        .query<{ commit_count: number }>(
          "SELECT commit_count FROM file_churn WHERE file_path = 'src/a.ts'",
        )
        .get();
      expect(row).toBeNull();
    } finally {
      console.error = original;
      closeDb(db);
    }
    expect(errors).toEqual([
      '[churn] churn.since "nope-ref-xyz" was not found, so no Git history is counted from it.',
    ]);
  });

  it("skips gracefully when not a git repository", () => {
    const noGit = mkdtempSync(join(tmpdir(), "codemap-no-git-"));
    try {
      const db = openCodemapDatabase(":memory:");
      try {
        createSchema(db);
        insertFile(db, {
          path: "src/x.ts",
          content_hash: "x",
          size: 1,
          line_count: 1,
          language: "typescript",
          last_modified: 1,
          indexed_at: 1,
        });
        const result = ingestFileChurnFromGit(db, {
          projectRoot: noGit,
          quiet: true,
        });
        expect(result.ok).toBe(false);
        expect(result.reason).toContain("not a git");
        const n = db
          .query<{ c: number }>("SELECT COUNT(*) AS c FROM file_churn")
          .get()?.c;
        expect(n).toBe(0);
      } finally {
        closeDb(db);
      }
    } finally {
      rmSync(noGit, { recursive: true, force: true });
    }
  });
});

describe("refreshFileChurn", () => {
  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), "codemap-churn-refresh-"));
    initCodemap(resolveCodemapConfig(projectRoot, undefined));
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "t@example.com"]);
    git(["config", "user.name", "T"]);
    git(["config", "commit.gpgsign", "false"]);
    mkdirSync(join(projectRoot, "src"), { recursive: true });
    writeFileSync(join(projectRoot, "src/a.ts"), "export const a = 1;\n");
    commitAll("seed");
  });

  afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it("idle skip requires populated file_churn even when HEAD meta matches", () => {
    const head = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: projectRoot,
      encoding: "utf-8",
    })
      .stdout.toString()
      .trim();
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      insertFile(db, {
        path: "src/a.ts",
        content_hash: "a",
        size: 10,
        line_count: 1,
        language: "typescript",
        last_modified: 1,
        indexed_at: 1,
      });
      setMeta(db, META_CHURN_INDEXED_COMMIT, head);
      setMeta(db, META_CHURN_CONFIG_FINGERPRINT, "90||no-lines");

      const result = refreshFileChurn(db, {
        projectRoot,
        mode: "idle",
        halfLifeDays: 90,
        since: null,
        quiet: true,
      });
      expect(result.reason).not.toBe("skipped: HEAD unchanged");
      expect(result.ok).toBe(true);
      expect(result.rowCount).toBeGreaterThan(0);
    } finally {
      closeDb(db);
    }
  });

  it("skips git when config churn.file is set", () => {
    writeFileSync(
      join(projectRoot, "churn.json"),
      JSON.stringify([
        {
          file_path: "src/a.ts",
          commit_count: 99,
          weighted_commits: 88,
          lines_added: 1,
          lines_removed: 0,
          last_commit_at: "2026-06-01T00:00:00Z",
          churn_trend: "stable",
          computed_at: "2026-06-10T00:00:00Z",
        },
      ]),
    );
    initCodemap(
      resolveCodemapConfig(projectRoot, { churn: { file: "churn.json" } }),
    );
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      insertFile(db, {
        path: "src/a.ts",
        content_hash: "a",
        size: 10,
        line_count: 1,
        language: "typescript",
        last_modified: 1,
        indexed_at: 1,
      });
      const result = refreshFileChurn(db, {
        projectRoot,
        quiet: true,
      });
      expect(result.ok).toBe(true);
      expect(result.reason).toBe("config churn.file");
      const row = db
        .query<{ commit_count: number }>(
          "SELECT commit_count FROM file_churn WHERE file_path = 'src/a.ts'",
        )
        .get();
      expect(row?.commit_count).toBe(99);
    } finally {
      closeDb(db);
    }
  });

  it("idle skip when HEAD, rows, and config fingerprint match", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      insertFile(db, {
        path: "src/a.ts",
        content_hash: "a",
        size: 10,
        line_count: 1,
        language: "typescript",
        last_modified: 1,
        indexed_at: 1,
      });
      ingestFileChurnFromGit(db, { projectRoot, quiet: true });
      const result = refreshFileChurn(db, {
        projectRoot,
        mode: "idle",
        halfLifeDays: 90,
        since: null,
        quiet: true,
      });
      expect(result.reason).toBe("skipped: HEAD unchanged");
      expect(result.elapsedMs).toBeLessThan(50);
    } finally {
      closeDb(db);
    }
  });

  it("incremental scope merges churn for changed paths only", () => {
    mkdirSync(join(projectRoot, "src"), { recursive: true });
    writeFileSync(join(projectRoot, "src/a.ts"), "export const a = 1;\n");
    writeFileSync(join(projectRoot, "src/b.ts"), "export const b = 1;\n");
    commitAll("seed both");
    writeFileSync(join(projectRoot, "src/a.ts"), "export const a = 2;\n");
    commitAll("edit a once");

    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      for (const path of ["src/a.ts", "src/b.ts"]) {
        insertFile(db, {
          path,
          content_hash: path,
          size: 10,
          line_count: 1,
          language: "typescript",
          last_modified: 1,
          indexed_at: 1,
        });
      }
      ingestFileChurnFromGit(db, { projectRoot, quiet: true });
      const bBefore = db
        .query<{ commit_count: number }>(
          "SELECT commit_count FROM file_churn WHERE file_path = 'src/b.ts'",
        )
        .get()?.commit_count;

      writeFileSync(join(projectRoot, "src/a.ts"), "export const a = 3;\n");
      commitAll("edit a again");
      const scoped = ingestFileChurnFromGit(db, {
        projectRoot,
        scopePaths: ["src/a.ts"],
        quiet: true,
      });
      expect(scoped.ok).toBe(true);
      const aAfter = db
        .query<{ commit_count: number }>(
          "SELECT commit_count FROM file_churn WHERE file_path = 'src/a.ts'",
        )
        .get()?.commit_count;
      const bAfter = db
        .query<{ commit_count: number }>(
          "SELECT commit_count FROM file_churn WHERE file_path = 'src/b.ts'",
        )
        .get()?.commit_count;
      expect(aAfter).toBe(3);
      expect(bAfter).toBe(bBefore);
    } finally {
      closeDb(db);
    }
  });

  it.each([300, 600])(
    "incremental scope of %i files with long names",
    (count) => {
      const folder = `src/${"f".repeat(60)}`;
      const paths = Array.from(
        { length: count },
        (_, i) => `${folder}/${"n".repeat(60)}${i}.ts`,
      );
      mkdirSync(join(projectRoot, folder), { recursive: true });
      const write = (content: string) => {
        for (const path of paths) {
          writeFileSync(join(projectRoot, path), content);
        }
      };
      write("export const a = 1;\n");
      writeFileSync(join(projectRoot, "src/other.ts"), "1;\n");
      commitAll("one");
      write("export const a = 2;\n");
      writeFileSync(join(projectRoot, "src/other.ts"), "2;\n");
      commitAll("two");

      const db = openCodemapDatabase(":memory:");
      try {
        createSchema(db);
        for (const path of [...paths, "src/other.ts"]) {
          insertFile(db, {
            path,
            content_hash: path,
            size: 10,
            line_count: 1,
            language: "typescript",
            last_modified: 1,
            indexed_at: 1,
          });
        }
        const result = ingestFileChurnFromGit(db, {
          projectRoot,
          scopePaths: paths,
          quiet: true,
        });
        expect(result).toMatchObject({ ok: true, rowCount: count });
        expect(
          db
            .query(
              "SELECT commit_count, COUNT(*) AS files FROM file_churn GROUP BY 1",
            )
            .all(),
        ).toEqual([{ commit_count: 2, files: count }]);
      } finally {
        closeDb(db);
      }
    },
    60_000,
  );

  describe("after new commits", () => {
    const paths = ["src/a.ts", "src/b.ts", "src/new.ts", "src/[id]/c.ts"];
    const write = (path: string, content: string) => {
      mkdirSync(join(projectRoot, path, ".."), { recursive: true });
      writeFileSync(join(projectRoot, path), content);
    };
    const openIndex = () => {
      const db = openCodemapDatabase(":memory:");
      createSchema(db);
      for (const path of paths) {
        insertFile(db, {
          path,
          content_hash: path,
          size: 10,
          line_count: 1,
          language: "typescript",
          last_modified: 1,
          indexed_at: 1,
        });
      }
      return db;
    };
    const refresh = (
      db: ReturnType<typeof openIndex>,
      changedPaths?: string[],
      { root = projectRoot, since = null as string | null } = {},
    ) => {
      const result = refreshFileChurn(db, {
        projectRoot: root,
        churnFile: null,
        halfLifeDays: 90,
        since,
        lines: true,
        quiet: true,
        mode: "full",
        changedPaths,
      });
      expect(result.ok).toBe(true);
    };
    const daysLater = (days: number) => {
      commitDate = new Date(
        Date.parse(commitDate) + days * 86_400_000,
      ).toISOString();
    };
    afterEach(() => {
      commitDate = FIRST_DATE;
    });
    const counts = (db: ReturnType<typeof openIndex>) =>
      db
        .query(
          `SELECT file_path, commit_count, weighted_commits, lines_added, lines_removed, last_commit_at, churn_trend
           FROM file_churn ORDER BY 1`,
        )
        .all();

    it("a refresh gives what a full one gives", () => {
      write("src/a.ts", "1;\n");
      write("src/b.ts", "1;\n");
      write("src/[id]/c.ts", "1;\n");
      commitAll("start");
      const db = openIndex();
      try {
        refresh(db);
        const steps: Record<string, () => void> = {
          "a commit": () => {
            write("src/a.ts", "2;\n");
            commitAll("a");
          },
          "a folder in brackets": () => {
            write("src/[id]/c.ts", "2;\n");
            commitAll("c");
          },
          "an amended commit": () => {
            git(["reset", "-q", "--soft", "HEAD~1"]);
            write("src/b.ts", "2;\n");
            commitAll("b and c");
          },
          "a renamed file": () => {
            git(["mv", "src/b.ts", "src/new.ts"]);
            commitAll("rename");
          },
          "another branch": () => {
            git(["checkout", "-q", "-b", "other", "HEAD~2"]);
            write("src/b.ts", "3;\n");
            commitAll("other");
          },
          "a merge": () => {
            git(["merge", "-q", "-s", "ours", "-m", "merge", "@{-1}"]);
          },
          "a dropped commit": () => git(["reset", "-q", "--hard", "HEAD~1"]),
          "the same change on both sides of a merge": () => {
            git(["checkout", "-q", "-b", "side"]);
            write("src/a.ts", "same;\n");
            write("src/b.ts", "side;\n");
            commitAll("side");
            git(["checkout", "-q", "-"]);
            write("src/a.ts", "same;\n");
            write("src/[id]/c.ts", "main;\n");
            commitAll("main");
          },
          "their merge": () => {
            git(["merge", "-q", "-m", "merge", "side"]);
          },
          "no commit": () => {},
        };
        for (const [step, run] of Object.entries(steps)) {
          daysLater(17);
          run();
          refresh(db, []);
          const full = openIndex();
          try {
            refresh(full);
            expect({ step, rows: counts(db) }).toEqual({
              step,
              rows: counts(full),
            });
          } finally {
            closeDb(full);
          }
        }
      } finally {
        closeDb(db);
      }
    }, 60_000);

    it("weighs commits by their age at HEAD, whatever the time of the run", () => {
      const weights = (db: ReturnType<typeof openIndex>) =>
        db
          .query(
            "SELECT file_path, weighted_commits, churn_trend FROM file_churn ORDER BY 1",
          )
          .all();
      write("src/b.ts", "1;\n");
      commitAll("b");
      daysLater(90);
      write("src/a.ts", "2;\n");
      commitAll("a");
      const db = openIndex();
      try {
        refresh(db);
        expect(weights(db)).toEqual([
          { file_path: "src/a.ts", weighted_commits: 1.5, churn_trend: null },
          { file_path: "src/b.ts", weighted_commits: 0.5, churn_trend: null },
        ]);
        daysLater(90);
        write("README.md", "not indexed\n");
        commitAll("nothing indexed");
        refresh(db, []);
        expect(weights(db)).toEqual([
          { file_path: "src/a.ts", weighted_commits: 0.75, churn_trend: null },
          { file_path: "src/b.ts", weighted_commits: 0.25, churn_trend: null },
        ]);
      } finally {
        closeDb(db);
      }
    });

    it("moves the trend of a file that no new commit touched", () => {
      for (const n of [1, 2, 3, 4]) {
        write("src/b.ts", `${n};\n`);
        commitAll(`b${n}`);
      }
      const db = openIndex();
      const trend = () =>
        db
          .query<{ churn_trend: string | null }>(
            "SELECT churn_trend FROM file_churn WHERE file_path = 'src/b.ts'",
          )
          .get()?.churn_trend;
      try {
        refresh(db);
        expect(trend()).toBe("accelerating");
        daysLater(46);
        write("src/a.ts", "2;\n");
        commitAll("a");
        refresh(db, []);
        expect(trend()).toBe("cooling");
      } finally {
        closeDb(db);
      }
    });

    it.each([
      { name: "a project in a folder with brackets", folder: "[app]" },
      { name: "`since` that moves with HEAD", since: "HEAD~1" },
    ])("$name", ({ folder = "", since = null }) => {
      const root = join(projectRoot, folder);
      write(`${folder}/src/a.ts`, "1;\n");
      commitAll("start");
      write(`${folder}/src/b.ts`, "1;\n");
      commitAll("b");
      const db = openIndex();
      const full = openIndex();
      try {
        refresh(db, undefined, { root, since });
        write(`${folder}/src/a.ts`, "3;\n");
        commitAll("a");
        refresh(db, [], { root, since });
        refresh(full, undefined, { root, since });
        expect(counts(db)).toEqual(counts(full));
        expect(counts(db)).toHaveLength(since ? 1 : 2);
      } finally {
        closeDb(db);
        closeDb(full);
      }
    });

    const headOf = () =>
      spawnSync("git", ["rev-parse", "HEAD"], {
        cwd: projectRoot,
        encoding: "utf-8",
      }).stdout.trim();
    const refreshOptions = () => ({
      projectRoot,
      churnFile: null,
      halfLifeDays: 90,
      since: null as string | null,
      lines: true,
      quiet: true,
    });

    it("a history that was read ahead counts only for its commit", async () => {
      const ahead = await readChurnHistoryAhead({
        projectRoot,
        head: headOf(),
        since: null,
        lines: true,
      }).result;
      expect(ahead?.log).toMatchObject({
        ok: true,
        stdout: expect.stringContaining("src/a.ts"),
      });

      const db = openIndex();
      const other = openIndex();
      try {
        const options = refreshOptions();
        const history = {
          ...ahead!,
          log: {
            ok: true as const,
            stdout: `COMMIT ${headOf()} 1780000000\n7\t0\tsrc/a.ts\n`,
          },
        };
        refreshFileChurn(db, { ...options, history });
        expect(counts(db)).toMatchObject([{ lines_added: 7 }]);

        write("src/a.ts", "export const a = 1;\nexport const b = 2;\n");
        commitAll("change");
        refreshFileChurn(db, { ...options, history });
        refreshFileChurn(other, options);
        expect(counts(db)).toEqual(counts(other));
        expect(counts(db)).toMatchObject([{ commit_count: 2, lines_added: 2 }]);
      } finally {
        closeDb(db);
        closeDb(other);
      }
    });

    it("a history that was read ahead doesn't count after its tag moved", async () => {
      write("src/a.ts", "1;\n");
      commitAll("one");
      git(["tag", "start"]);
      write("src/a.ts", "2;\n");
      commitAll("two");
      write("src/a.ts", "3;\n");
      commitAll("three");
      const options = { ...refreshOptions(), since: "start" };
      const history = await readChurnHistoryAhead({
        ...options,
        head: headOf(),
      }).result;
      const db = openIndex();
      try {
        refreshFileChurn(db, { ...options, history });
        expect(counts(db)).toMatchObject([{ commit_count: 2 }]);
        git(["tag", "-f", "start", "HEAD~1"]);
        refreshFileChurn(db, { ...options, history });
        expect(counts(db)).toMatchObject([{ commit_count: 1 }]);
      } finally {
        closeDb(db);
      }
    });

    it.skipIf(process.platform === "win32")(
      "a history that is too long is read only once",
      async () => {
        const calls = join(projectRoot, "calls");
        const restore = replaceGitLog(
          `echo log >> '${calls}'; exec head -c 70000000 /dev/zero`,
        );
        const db = openIndex();
        try {
          const options = refreshOptions();
          const history = await readChurnHistoryAhead({
            ...options,
            head: headOf(),
          }).result;
          const result = refreshFileChurn(db, { ...options, history });
          expect(result).toMatchObject({
            ok: false,
            reason: "skipped: git log failed (unknown)",
          });
          expect(readFileSync(calls, "utf8")).toBe("log\n");
        } finally {
          restore();
          closeDb(db);
        }
      },
    );

    it("a refresh leaves out what no new commit touched", () => {
      write("src/a.ts", "1;\n");
      write("src/b.ts", "1;\n");
      commitAll("start");
      const db = openIndex();
      const commitsOf = (path: string) =>
        db
          .query<{ commit_count: number }>(
            "SELECT commit_count FROM file_churn WHERE file_path = ?",
          )
          .get(path)?.commit_count;
      try {
        refresh(db);
        db.run("UPDATE file_churn SET commit_count = 99");
        write("src/a.ts", "2;\n");
        commitAll("a");
        refresh(db, []);
        expect(commitsOf("src/a.ts")).toBeLessThan(99);
        expect(commitsOf("src/b.ts")).toBe(99);
      } finally {
        closeDb(db);
      }
    }, 60_000);
  });

  it("incremental scope falls back to full refresh when config fingerprint drifts", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      insertFile(db, {
        path: "src/a.ts",
        content_hash: "a",
        size: 10,
        line_count: 1,
        language: "typescript",
        last_modified: 1,
        indexed_at: 1,
      });
      setMeta(db, META_CHURN_CONFIG_FINGERPRINT, "30|v1.0.0");
      ingestFileChurnFromGit(db, { projectRoot, quiet: true });
      const fullCount = db
        .query<{ c: number }>("SELECT COUNT(*) AS c FROM file_churn")
        .get()?.c;
      const scoped = refreshFileChurn(db, {
        projectRoot,
        mode: "incremental",
        changedPaths: ["src/a.ts"],
        halfLifeDays: 90,
        since: null,
        quiet: true,
      });
      expect(scoped.ok).toBe(true);
      const afterCount = db
        .query<{ c: number }>("SELECT COUNT(*) AS c FROM file_churn")
        .get()?.c;
      expect(afterCount).toBe(fullCount);
      expect(getMeta(db, META_CHURN_CONFIG_FINGERPRINT)).toBe("90||no-lines");
    } finally {
      closeDb(db);
    }
  });

  it("deletions mode stamps meta without running git log", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      insertFile(db, {
        path: "src/a.ts",
        content_hash: "a",
        size: 10,
        line_count: 1,
        language: "typescript",
        last_modified: 1,
        indexed_at: 1,
      });
      ingestFileChurnFromGit(db, { projectRoot, quiet: true });
      const result = refreshFileChurn(db, {
        projectRoot,
        mode: "deletions",
        halfLifeDays: 90,
        since: null,
        quiet: true,
      });
      expect(result.reason).toBe("deletions: churn pruned via CASCADE");
      expect(getMeta(db, META_CHURN_INDEXED_COMMIT)).toBeTruthy();
    } finally {
      closeDb(db);
    }
  });
});
describe("ingested churn preservation", () => {
  const churnRows = (entries: Array<[string, number]>) =>
    JSON.stringify(
      entries.map(([file_path, commit_count]) => ({
        file_path,
        commit_count,
        weighted_commits: commit_count / 2,
        lines_added: 7,
        lines_removed: 2,
        last_commit_at: "2026-06-01T00:00:00Z",
        churn_trend: "stable",
        computed_at: "2026-06-10T00:00:00Z",
      })),
    );

  const indexFiles = (
    db: ReturnType<typeof openCodemapDatabase>,
    paths: string[],
  ) => {
    for (const path of paths) {
      insertFile(db, {
        path,
        content_hash: path,
        size: 10,
        line_count: 1,
        language: "typescript",
        last_modified: 1,
        indexed_at: 1,
      });
    }
  };

  const churnOf = (db: ReturnType<typeof openCodemapDatabase>, path: string) =>
    db
      .query("SELECT commit_count FROM file_churn WHERE file_path = ?")
      .get(path);

  const ingest = (db: ReturnType<typeof openCodemapDatabase>, json: string) => {
    writeFileSync(join(projectRoot, "manual.json"), json);
    const result = ingestChurnFromJsonFile(db, {
      projectRoot,
      path: "manual.json",
      manual: true,
    });
    expect(result.ok).toBe(true);
  };

  afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it("a derived path keeps its git row; an untracked one is gap-filled", () => {
    projectRoot = mkdtempSync(join(tmpdir(), "codemap-churn-preserve-git-"));
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "t@example.com"]);
    git(["config", "user.name", "T"]);
    git(["config", "commit.gpgsign", "false"]);
    initCodemap(resolveCodemapConfig(projectRoot, undefined));
    mkdirSync(join(projectRoot, "src"), { recursive: true });
    writeFileSync(join(projectRoot, "src/a.ts"), "export const a = 1;\n");
    commitAll("seed");
    writeFileSync(join(projectRoot, "src/manual.ts"), "export const m = 1;\n");

    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      indexFiles(db, ["src/a.ts", "src/manual.ts"]);
      ingestFileChurnFromGit(db, { projectRoot, quiet: true });
      expect(churnOf(db, "src/a.ts")).toEqual({ commit_count: 1 });

      ingest(
        db,
        churnRows([
          ["src/manual.ts", 42],
          ["src/a.ts", 42],
        ]),
      );
      expect(churnOf(db, "src/a.ts")).toEqual({ commit_count: 1 });
      expect(churnOf(db, "src/manual.ts")).toEqual({ commit_count: 42 });

      writeFileSync(join(projectRoot, "src/a.ts"), "export const a = 2;\n");
      git(["add", "src/a.ts"]);
      git(["commit", "-m", "edit a", "--no-gpg-sign"]);
      const refreshed = refreshFileChurn(db, {
        projectRoot,
        mode: "full",
        halfLifeDays: 90,
        since: null,
        quiet: true,
      });
      expect(refreshed.ok).toBe(true);
      expect(churnOf(db, "src/a.ts")).toEqual({ commit_count: 2 });
      expect(churnOf(db, "src/manual.ts")).toEqual({ commit_count: 42 });
      expect(
        db
          .query(
            "SELECT file_path, commit_count FROM file_churn_ingest ORDER BY file_path",
          )
          .all(),
      ).toEqual([
        { file_path: "src/a.ts", commit_count: 42 },
        { file_path: "src/manual.ts", commit_count: 42 },
      ]);
    } finally {
      closeDb(db);
    }
  });

  it("a churn.file that no longer loads drops its stale config rows", () => {
    projectRoot = mkdtempSync(join(tmpdir(), "codemap-churn-config-broken-"));
    initCodemap(resolveCodemapConfig(projectRoot, undefined));

    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      indexFiles(db, ["src/a.ts", "src/manual.ts"]);
      ingest(db, churnRows([["src/manual.ts", 42]]));

      const configPath = join(projectRoot, "config-churn.json");
      writeFileSync(configPath, churnRows([["src/a.ts", 5]]));
      const loaded = refreshFileChurn(db, {
        projectRoot,
        mode: "full",
        halfLifeDays: 90,
        since: null,
        churnFile: configPath,
        quiet: true,
      });
      expect(loaded.reason).toBe("config churn.file");
      expect(
        db
          .query(
            "SELECT file_path, commit_count, source FROM file_churn ORDER BY file_path",
          )
          .all(),
      ).toEqual([
        { file_path: "src/a.ts", commit_count: 5, source: "config" },
        { file_path: "src/manual.ts", commit_count: 42, source: "manual" },
      ]);

      rmSync(configPath);
      const failed = refreshFileChurn(db, {
        projectRoot,
        mode: "full",
        halfLifeDays: 90,
        since: null,
        churnFile: configPath,
        quiet: true,
      });
      expect(failed.ok).toBe(false);
      expect(
        db
          .query(
            "SELECT file_path, commit_count, source FROM file_churn ORDER BY file_path",
          )
          .all(),
      ).toEqual([
        { file_path: "src/manual.ts", commit_count: 42, source: "manual" },
      ]);
    } finally {
      closeDb(db);
    }
  });

  it("a broken config churn.file only clears its rows on a full refresh", () => {
    projectRoot = mkdtempSync(join(tmpdir(), "codemap-churn-config-modes-"));
    initCodemap(resolveCodemapConfig(projectRoot, undefined));

    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      indexFiles(db, ["src/a.ts"]);
      const configPath = join(projectRoot, "config-churn.json");
      writeFileSync(configPath, churnRows([["src/a.ts", 5]]));
      const loaded = refreshFileChurn(db, {
        projectRoot,
        mode: "full",
        halfLifeDays: 90,
        since: null,
        churnFile: configPath,
        quiet: true,
      });
      expect(loaded.reason).toBe("config churn.file");
      expect(churnOf(db, "src/a.ts")).toEqual({ commit_count: 5 });

      writeFileSync(configPath, "{ not json");
      for (const mode of ["incremental", "idle"] as const) {
        const failed = refreshFileChurn(db, {
          projectRoot,
          mode,
          halfLifeDays: 90,
          since: null,
          churnFile: configPath,
          quiet: true,
          changedPaths: mode === "incremental" ? ["src/a.ts"] : undefined,
        });
        expect(failed.ok).toBe(false);
        expect(churnOf(db, "src/a.ts")).toEqual({ commit_count: 5 });
      }

      const failed = refreshFileChurn(db, {
        projectRoot,
        mode: "full",
        halfLifeDays: 90,
        since: null,
        churnFile: configPath,
        quiet: true,
      });
      expect(failed.ok).toBe(false);
      expect(churnOf(db, "src/a.ts")).toBeNull();
    } finally {
      closeDb(db);
    }
  });

  it("a config churn.file that matches no indexed path keeps its rows", () => {
    projectRoot = mkdtempSync(join(tmpdir(), "codemap-churn-config-nomatch-"));
    initCodemap(resolveCodemapConfig(projectRoot, undefined));

    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      indexFiles(db, ["src/a.ts"]);
      const configPath = join(projectRoot, "config-churn.json");
      writeFileSync(configPath, churnRows([["src/a.ts", 5]]));
      refreshFileChurn(db, {
        projectRoot,
        mode: "full",
        halfLifeDays: 90,
        since: null,
        churnFile: configPath,
        quiet: true,
      });
      expect(churnOf(db, "src/a.ts")).toEqual({ commit_count: 5 });

      writeFileSync(configPath, churnRows([["src/not-indexed.ts", 9]]));
      const failed = refreshFileChurn(db, {
        projectRoot,
        mode: "full",
        halfLifeDays: 90,
        since: null,
        churnFile: configPath,
        quiet: true,
      });
      expect(failed.ok).toBe(false);
      expect(failed.reason).toContain("no rows for indexed files");
      expect(churnOf(db, "src/a.ts")).toEqual({ commit_count: 5 });
    } finally {
      closeDb(db);
    }
  });

  it.skipIf(process.platform === "win32")(
    "keeps derived rows when git cannot start or refuses",
    () => {
      projectRoot = mkdtempSync(join(tmpdir(), "codemap-churn-git-down-"));
      initCodemap(resolveCodemapConfig(projectRoot, undefined));

      const db = openCodemapDatabase(":memory:");
      const seedRows = () => {
        db.run("DELETE FROM file_churn");
        insertFileChurn(
          db,
          [
            {
              file_path: "src/a.ts",
              commit_count: 5,
              weighted_commits: 4,
              lines_added: 9,
              lines_removed: 1,
              last_commit_at: null,
              churn_trend: null,
              computed_at: "2026-06-10T00:00:00Z",
            },
          ],
          "git",
        );
        insertFileChurn(
          db,
          [
            {
              file_path: "src/b.ts",
              commit_count: 6,
              weighted_commits: 5,
              lines_added: 3,
              lines_removed: 0,
              last_commit_at: null,
              churn_trend: null,
              computed_at: "2026-06-10T00:00:00Z",
            },
          ],
          "config",
        );
      };
      const expectKept = (pathPrefix: string, keepRestOfPath: boolean) => {
        const previousPath = process.env.PATH;
        try {
          process.env.PATH = keepRestOfPath
            ? `${pathPrefix}:${previousPath ?? ""}`
            : pathPrefix;
          const refreshed = refreshFileChurn(db, {
            projectRoot,
            mode: "full",
            halfLifeDays: 90,
            since: null,
            quiet: true,
          });
          expect(refreshed.ok).toBe(false);
          expect(refreshed.reason).toContain("git unavailable");
          expect(churnOf(db, "src/a.ts")).toEqual({ commit_count: 5 });
          expect(churnOf(db, "src/b.ts")).toEqual({ commit_count: 6 });
        } finally {
          process.env.PATH = previousPath;
        }
      };

      try {
        createSchema(db);
        indexFiles(db, ["src/a.ts", "src/b.ts"]);

        const refusing = mkdtempSync(
          join(tmpdir(), "codemap-churn-git-refuses-"),
        );
        try {
          writeFileSync(
            join(refusing, "git"),
            "#!/bin/sh\necho 'fatal: detected dubious ownership in repository at /x' >&2\nexit 128\n",
            { mode: 0o755 },
          );
          seedRows();
          expectKept(refusing, true);
        } finally {
          rmSync(refusing, { recursive: true, force: true });
        }

        const empty = mkdtempSync(join(tmpdir(), "codemap-churn-git-absent-"));
        try {
          seedRows();
          expectKept(empty, false);
        } finally {
          rmSync(empty, { recursive: true, force: true });
        }
      } finally {
        closeDb(db);
      }
    },
  );

  it("config churn.file wins for its paths; manual rows fill the rest", () => {
    projectRoot = mkdtempSync(join(tmpdir(), "codemap-churn-preserve-config-"));
    initCodemap(resolveCodemapConfig(projectRoot, undefined));

    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      indexFiles(db, ["src/a.ts", "src/manual.ts"]);
      ingest(
        db,
        churnRows([
          ["src/a.ts", 42],
          ["src/manual.ts", 42],
        ]),
      );

      writeFileSync(
        join(projectRoot, "config-churn.json"),
        churnRows([["src/a.ts", 5]]),
      );
      const refreshed = refreshFileChurn(db, {
        projectRoot,
        mode: "full",
        halfLifeDays: 90,
        since: null,
        churnFile: join(projectRoot, "config-churn.json"),
        quiet: true,
      });
      expect(refreshed.ok).toBe(true);
      expect(refreshed.reason).toBe("config churn.file");
      expect(
        db
          .query(
            "SELECT file_path, commit_count FROM file_churn ORDER BY file_path",
          )
          .all(),
      ).toEqual([
        { file_path: "src/a.ts", commit_count: 5 },
        { file_path: "src/manual.ts", commit_count: 42 },
      ]);
      expect(
        db
          .query(
            "SELECT file_path, commit_count FROM file_churn_ingest ORDER BY file_path",
          )
          .all(),
      ).toEqual([
        { file_path: "src/a.ts", commit_count: 42 },
        { file_path: "src/manual.ts", commit_count: 42 },
      ]);
    } finally {
      closeDb(db);
    }
  });

  it("a failed git log keeps derived rows and only fills gaps", () => {
    projectRoot = mkdtempSync(join(tmpdir(), "codemap-churn-bad-ref-"));
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "t@example.com"]);
    git(["config", "user.name", "T"]);
    git(["config", "commit.gpgsign", "false"]);
    initCodemap(resolveCodemapConfig(projectRoot, undefined));
    mkdirSync(join(projectRoot, "src"), { recursive: true });
    writeFileSync(join(projectRoot, "src/a.ts"), "export const a = 1;\n");
    commitAll("seed");
    writeFileSync(join(projectRoot, "src/a.ts"), "export const a = 2;\n");
    commitAll("edit");
    writeFileSync(join(projectRoot, "src/manual.ts"), "export const m = 1;\n");

    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      indexFiles(db, ["src/a.ts", "src/manual.ts"]);
      ingestFileChurnFromGit(db, { projectRoot, quiet: true });
      expect(churnOf(db, "src/a.ts")).toEqual({ commit_count: 2 });

      ingest(
        db,
        churnRows([
          ["src/a.ts", 42],
          ["src/manual.ts", 42],
        ]),
      );
      expect(churnOf(db, "src/a.ts")).toEqual({ commit_count: 2 });

      const refreshed = refreshFileChurn(db, {
        projectRoot,
        mode: "full",
        halfLifeDays: 90,
        since: "refs/heads/no-such-ref",
        quiet: true,
      });
      expect(refreshed.ok).toBe(false);
      expect(refreshed.reason).toContain("git log failed");
      expect(churnOf(db, "src/a.ts")).toEqual({ commit_count: 2 });
      expect(churnOf(db, "src/manual.ts")).toEqual({ commit_count: 42 });
    } finally {
      closeDb(db);
    }
  });

  it("manual churn for an untracked indexed file survives full and incremental passes", () => {
    projectRoot = mkdtempSync(join(tmpdir(), "codemap-churn-untracked-"));
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "t@example.com"]);
    git(["config", "user.name", "T"]);
    git(["config", "commit.gpgsign", "false"]);
    initCodemap(resolveCodemapConfig(projectRoot, undefined));
    mkdirSync(join(projectRoot, "src"), { recursive: true });
    writeFileSync(join(projectRoot, "src/a.ts"), "export const a = 1;\n");
    commitAll("seed");
    writeFileSync(join(projectRoot, "src/manual.ts"), "export const m = 1;\n");

    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      indexFiles(db, ["src/a.ts", "src/manual.ts"]);
      ingest(db, churnRows([["src/manual.ts", 42]]));

      const full = refreshFileChurn(db, {
        projectRoot,
        mode: "full",
        halfLifeDays: 90,
        since: null,
        quiet: true,
      });
      expect(full.ok).toBe(true);
      expect(churnOf(db, "src/manual.ts")).toEqual({ commit_count: 42 });
      expect(churnOf(db, "src/a.ts")).toEqual({ commit_count: 1 });

      writeFileSync(join(projectRoot, "src/a.ts"), "export const a = 2;\n");
      git(["add", "src/a.ts"]);
      git(["commit", "-m", "edit a", "--no-gpg-sign"]);
      const merged = refreshFileChurn(db, {
        projectRoot,
        mode: "incremental",
        changedPaths: ["src/a.ts"],
        halfLifeDays: 90,
        since: null,
        quiet: true,
      });
      expect(merged.ok).toBe(true);
      expect(churnOf(db, "src/a.ts")).toEqual({ commit_count: 2 });
      expect(churnOf(db, "src/manual.ts")).toEqual({ commit_count: 42 });

      writeFileSync(
        join(projectRoot, "src/manual.ts"),
        "export const m = 2;\n",
      );
      const mergedUntracked = refreshFileChurn(db, {
        projectRoot,
        mode: "incremental",
        changedPaths: ["src/manual.ts"],
        halfLifeDays: 90,
        since: null,
        quiet: true,
      });
      expect(mergedUntracked.ok).toBe(true);
      expect(churnOf(db, "src/manual.ts")).toEqual({ commit_count: 42 });
    } finally {
      closeDb(db);
    }
  });

  it("ingest-churn on a tracked file leaves no manual value behind", () => {
    projectRoot = mkdtempSync(join(tmpdir(), "codemap-churn-tracked-"));
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "t@example.com"]);
    git(["config", "user.name", "T"]);
    git(["config", "commit.gpgsign", "false"]);
    initCodemap(resolveCodemapConfig(projectRoot, undefined));
    mkdirSync(join(projectRoot, "src"), { recursive: true });
    writeFileSync(join(projectRoot, "src/a.ts"), "export const a = 1;\n");
    commitAll("seed");
    writeFileSync(join(projectRoot, "src/a.ts"), "export const a = 2;\n");
    commitAll("edit");

    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      indexFiles(db, ["src/a.ts"]);
      ingestFileChurnFromGit(db, { projectRoot, quiet: true });
      expect(churnOf(db, "src/a.ts")).toEqual({ commit_count: 2 });

      ingest(db, churnRows([["src/a.ts", 42]]));
      expect(churnOf(db, "src/a.ts")).toEqual({ commit_count: 2 });
      expect(
        db
          .query(
            "SELECT commit_count FROM file_churn_ingest WHERE file_path = ?",
          )
          .get("src/a.ts"),
      ).toEqual({ commit_count: 42 });

      setMeta(db, META_CHURN_CONFIG_FINGERPRINT, "90||no-lines");
      writeFileSync(join(projectRoot, "src/b.ts"), "export const b = 1;\n");
      git(["add", "src/b.ts"]);
      git(["commit", "-m", "add b", "--no-gpg-sign"]);
      indexFiles(db, ["src/b.ts"]);
      const merged = refreshFileChurn(db, {
        projectRoot,
        mode: "incremental",
        changedPaths: ["src/b.ts"],
        halfLifeDays: 90,
        since: null,
        quiet: true,
      });
      expect(merged.ok).toBe(true);
      expect(churnOf(db, "src/a.ts")).toEqual({ commit_count: 2 });
      expect(churnOf(db, "src/b.ts")).toEqual({ commit_count: 1 });
      expect(
        db
          .query<{ n: number }>(
            "SELECT COUNT(*) AS n FROM file_churn WHERE commit_count = 42",
          )
          .get(),
      ).toEqual({ n: 0 });
    } finally {
      closeDb(db);
    }
  });

  it("a smaller manual re-ingest keeps git-derived rows", () => {
    projectRoot = mkdtempSync(join(tmpdir(), "codemap-churn-smaller-"));
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "t@example.com"]);
    git(["config", "user.name", "T"]);
    git(["config", "commit.gpgsign", "false"]);
    initCodemap(resolveCodemapConfig(projectRoot, undefined));
    mkdirSync(join(projectRoot, "src"), { recursive: true });
    writeFileSync(join(projectRoot, "src/a.ts"), "export const a = 1;\n");
    commitAll("seed");
    writeFileSync(join(projectRoot, "src/manual.ts"), "export const m = 1;\n");

    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      indexFiles(db, ["src/a.ts", "src/manual.ts"]);
      ingestFileChurnFromGit(db, { projectRoot, quiet: true });
      expect(churnOf(db, "src/a.ts")).toEqual({ commit_count: 1 });

      ingest(
        db,
        churnRows([
          ["src/a.ts", 42],
          ["src/manual.ts", 42],
        ]),
      );
      ingest(db, churnRows([["src/manual.ts", 7]]));

      expect(churnOf(db, "src/a.ts")).toEqual({ commit_count: 1 });
      expect(churnOf(db, "src/manual.ts")).toEqual({ commit_count: 7 });
      expect(
        db
          .query(
            "SELECT file_path, commit_count FROM file_churn_ingest ORDER BY file_path",
          )
          .all(),
      ).toEqual([{ file_path: "src/manual.ts", commit_count: 7 }]);
    } finally {
      closeDb(db);
    }
  });

  it("re-ingesting updated values updates file_churn immediately", () => {
    projectRoot = mkdtempSync(join(tmpdir(), "codemap-churn-reingest-"));
    initCodemap(resolveCodemapConfig(projectRoot, undefined));

    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      indexFiles(db, ["src/manual.ts"]);
      ingest(db, churnRows([["src/manual.ts", 42]]));
      expect(churnOf(db, "src/manual.ts")).toEqual({ commit_count: 42 });

      ingest(db, churnRows([["src/manual.ts", 99]]));
      expect(churnOf(db, "src/manual.ts")).toEqual({ commit_count: 99 });
      expect(
        db
          .query(
            "SELECT commit_count FROM file_churn_ingest WHERE file_path = 'src/manual.ts'",
          )
          .get(),
      ).toEqual({ commit_count: 99 });
    } finally {
      closeDb(db);
    }
  });

  it("records churn provenance per row instead of a writer marker", () => {
    projectRoot = mkdtempSync(join(tmpdir(), "codemap-churn-provenance-"));
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "t@example.com"]);
    git(["config", "user.name", "T"]);
    git(["config", "commit.gpgsign", "false"]);
    initCodemap(resolveCodemapConfig(projectRoot, undefined));
    mkdirSync(join(projectRoot, "src"), { recursive: true });
    writeFileSync(join(projectRoot, "src/a.ts"), "export const a = 1;\n");
    commitAll("seed");
    writeFileSync(join(projectRoot, "src/manual.ts"), "export const m = 1;\n");

    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      indexFiles(db, ["src/a.ts", "src/manual.ts"]);
      ingestFileChurnFromGit(db, { projectRoot, quiet: true });
      ingest(db, churnRows([["src/manual.ts", 42]]));

      expect(
        db
          .query("SELECT file_path, source FROM file_churn ORDER BY file_path")
          .all(),
      ).toEqual([
        { file_path: "src/a.ts", source: "git" },
        { file_path: "src/manual.ts", source: "manual" },
      ]);
      expect(getMeta(db, "churn_source")).toBeUndefined();
    } finally {
      closeDb(db);
    }
  });

  it("a full refresh in a non-git checkout clears stale git rows", () => {
    projectRoot = mkdtempSync(join(tmpdir(), "codemap-churn-stale-git-"));
    initCodemap(resolveCodemapConfig(projectRoot, undefined));

    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      indexFiles(db, ["src/a.ts"]);
      insertFileChurn(
        db,
        [
          {
            file_path: "src/a.ts",
            commit_count: 5,
            weighted_commits: 4,
            lines_added: 9,
            lines_removed: 1,
            last_commit_at: null,
            churn_trend: null,
            computed_at: "2026-06-10T00:00:00Z",
          },
        ],
        "git",
      );
      expect(churnOf(db, "src/a.ts")).toEqual({ commit_count: 5 });

      const refreshed = refreshFileChurn(db, {
        projectRoot,
        mode: "full",
        halfLifeDays: 90,
        since: null,
        quiet: true,
      });
      expect(refreshed.ok).toBe(false);
      expect(refreshed.reason).toContain("not a git repository");
      expect(churnOf(db, "src/a.ts")).toBeNull();
    } finally {
      closeDb(db);
    }
  });

  it("a full refresh in a non-git checkout clears stale config rows", () => {
    projectRoot = mkdtempSync(join(tmpdir(), "codemap-churn-stale-config-"));
    initCodemap(resolveCodemapConfig(projectRoot, undefined));
    writeFileSync(
      join(projectRoot, "churn.json"),
      churnRows([["src/config.ts", 5]]),
    );

    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      indexFiles(db, ["src/config.ts", "src/manual.ts"]);
      ingest(db, churnRows([["src/manual.ts", 42]]));

      const fromConfig = refreshFileChurn(db, {
        projectRoot,
        mode: "full",
        churnFile: "churn.json",
        quiet: true,
      });
      expect(fromConfig.reason).toBe("config churn.file");
      expect(churnOf(db, "src/config.ts")).toEqual({ commit_count: 5 });
      expect(
        db
          .query(
            "SELECT source FROM file_churn WHERE file_path = 'src/config.ts'",
          )
          .get(),
      ).toEqual({ source: "config" });

      rmSync(join(projectRoot, "churn.json"));
      const refreshed = refreshFileChurn(db, {
        projectRoot,
        mode: "full",
        churnFile: null,
        quiet: true,
      });
      expect(refreshed.ok).toBe(false);
      expect(refreshed.reason).toContain("not a git repository");
      expect(churnOf(db, "src/config.ts")).toBeNull();
      expect(churnOf(db, "src/manual.ts")).toEqual({ commit_count: 42 });
    } finally {
      closeDb(db);
    }
  });

  const derivedRow = (file_path: string, commit_count: number) => ({
    file_path,
    commit_count,
    weighted_commits: commit_count / 2,
    lines_added: 7,
    lines_removed: 2,
    last_commit_at: null,
    churn_trend: null,
    computed_at: "2026-06-10T00:00:00Z",
  });

  it("keeps derived rows when a linked worktree's git dir is unavailable", () => {
    projectRoot = mkdtempSync(join(tmpdir(), "codemap-churn-gitdir-gone-"));
    initCodemap(resolveCodemapConfig(projectRoot, undefined));
    writeFileSync(
      join(projectRoot, ".git"),
      "gitdir: ../elsewhere/.git/worktrees/gone\n",
    );

    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      indexFiles(db, ["src/a.ts"]);
      insertFileChurn(db, [derivedRow("src/a.ts", 5)], "git");

      const refreshed = refreshFileChurn(db, {
        projectRoot,
        mode: "full",
        halfLifeDays: 90,
        since: null,
        quiet: true,
      });
      expect(refreshed.ok).toBe(false);
      expect(refreshed.reason).toContain("git unavailable");
      expect(churnOf(db, "src/a.ts")).toEqual({ commit_count: 5 });
    } finally {
      closeDb(db);
    }
  });

  it("an unreadable churn.file still clears stale git rows in a non-git checkout", () => {
    projectRoot = mkdtempSync(
      join(tmpdir(), "codemap-churn-config-broken-git-"),
    );
    initCodemap(resolveCodemapConfig(projectRoot, undefined));
    const configPath = join(projectRoot, "config-churn.json");
    writeFileSync(configPath, "{ not json");

    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      indexFiles(db, ["src/a.ts"]);
      insertFileChurn(db, [derivedRow("src/a.ts", 5)], "git");

      const refreshed = refreshFileChurn(db, {
        projectRoot,
        mode: "full",
        halfLifeDays: 90,
        since: null,
        churnFile: configPath,
        quiet: true,
      });
      expect(refreshed.ok).toBe(false);
      expect(refreshed.reason).toContain("not a git repository");
      expect(churnOf(db, "src/a.ts")).toBeNull();
    } finally {
      closeDb(db);
    }
  });

  it("idle and incremental non-git passes keep config rows", () => {
    projectRoot = mkdtempSync(
      join(tmpdir(), "codemap-churn-config-modes-nogit-"),
    );
    initCodemap(resolveCodemapConfig(projectRoot, undefined));

    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      indexFiles(db, ["src/a.ts", "src/b.ts"]);
      insertFileChurn(db, [derivedRow("src/b.ts", 6)], "config");

      for (const mode of ["idle", "incremental"] as const) {
        const refreshed = refreshFileChurn(db, {
          projectRoot,
          mode,
          halfLifeDays: 90,
          since: null,
          quiet: true,
        });
        expect(refreshed.ok).toBe(false);
        expect(churnOf(db, "src/b.ts")).toEqual({ commit_count: 6 });
      }

      const full = refreshFileChurn(db, {
        projectRoot,
        mode: "full",
        halfLifeDays: 90,
        since: null,
        quiet: true,
      });
      expect(full.ok).toBe(false);
      expect(churnOf(db, "src/b.ts")).toBeNull();
    } finally {
      closeDb(db);
    }
  });

  it("a config payload that normalizes to nothing is not no-indexed-rows", () => {
    projectRoot = mkdtempSync(join(tmpdir(), "codemap-churn-config-escapes-"));
    initCodemap(resolveCodemapConfig(projectRoot, undefined));
    const configPath = join(projectRoot, "config-churn.json");
    writeFileSync(configPath, churnRows([["src/a.ts", 5]]));

    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      indexFiles(db, ["src/a.ts"]);
      const loaded = refreshFileChurn(db, {
        projectRoot,
        mode: "full",
        halfLifeDays: 90,
        since: null,
        churnFile: configPath,
        quiet: true,
      });
      expect(loaded.reason).toBe("config churn.file");
      expect(churnOf(db, "src/a.ts")).toEqual({ commit_count: 5 });

      writeFileSync(configPath, churnRows([["../elsewhere.ts", 9]]));
      const failed = refreshFileChurn(db, {
        projectRoot,
        mode: "full",
        halfLifeDays: 90,
        since: null,
        churnFile: configPath,
        quiet: true,
      });
      expect(failed.ok).toBe(false);
      expect(failed.reason).toContain("no usable file_path");
      expect(churnOf(db, "src/a.ts")).toBeNull();
    } finally {
      closeDb(db);
    }
  });

  it("non-git refresh keeps manually ingested rows", () => {
    projectRoot = mkdtempSync(join(tmpdir(), "codemap-churn-preserve-nogit-"));
    initCodemap(resolveCodemapConfig(projectRoot, undefined));

    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      indexFiles(db, ["src/manual.ts"]);
      ingest(db, churnRows([["src/manual.ts", 42]]));

      const refreshed = refreshFileChurn(db, {
        projectRoot,
        mode: "full",
        halfLifeDays: 90,
        since: null,
        quiet: true,
      });
      expect(refreshed.ok).toBe(false);
      expect(churnOf(db, "src/manual.ts")).toEqual({ commit_count: 42 });
      expect(
        (
          db
            .query<{ n: number }>("SELECT COUNT(*) AS n FROM file_churn")
            .get() as {
            n: number;
          }
        ).n,
      ).toBe(1);
    } finally {
      closeDb(db);
    }
  });
});
