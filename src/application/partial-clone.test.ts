import { beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";

import {
  clonePartially,
  commitProjectFiles,
  deterministicGitEnv,
  gitRun,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { tempDirs } from "../test-helpers/temp-dirs";
import { extractCommitFiles } from "./audit-snapshot";

const CLI = join(import.meta.dir, "../index.ts");
const HISTORY =
  "SELECT file_path, commit_count, lines_added, lines_removed, last_commit_at FROM file_churn ORDER BY file_path";
const NO_LINES = "Added and removed lines are not measured";
const NO_CONTENTS = "this clone lacks the contents of old files";
const TURN_ON = 'set "churn": { "lines": true }';
const NO_LISTS = "lacks the file lists of old commits";
const STEPS =
  "complete the clone with `git config --unset remote.origin.partialclonefilter` and `git fetch --refetch`, then run `codemap --full`";
const NO_DOWNLOAD =
  /[:.] The files of the base commit \S+ aren't in this clone, and Git could not download them\. Git says: (?:fatal|error): .+\n$/;
const DAY = "2026-01-01T00:00:00.000Z";

const tempDir = tempDirs();

function row(
  file: string,
  commits: number,
  added: number | null,
  removed: number | null,
) {
  return {
    file_path: file,
    commit_count: commits,
    lines_added: added,
    lines_removed: removed,
    last_commit_at: DAY,
  };
}

const WITH_LINES = JSON.stringify({ churn: { lines: true } });

function createClone(filter: "blob:none" | "tree:0", config = WITH_LINES) {
  const parent = tempDir("partial-clone-");
  const source = join(parent, "source");
  const root = join(parent, "clone");
  writeProjectFiles(source, {
    ".gitignore": ".codemap/\n",
    "a.ts": "export function a() {}\n",
    "b.ts": "export const b = 1;\n",
  });
  initGitRepository(source);
  commitProjectFiles(source, "one");
  commitProjectFiles(source, "two", {
    "a.ts": "export function a() {}\nexport const a2 = 2;\n",
  });
  gitRun(source, "switch", "-q", "-c", "side", "HEAD~1");
  commitProjectFiles(source, "side one", { "c.ts": "export const c = 1;\n" });
  commitProjectFiles(source, "side two", { "c.ts": "export const c = 2;\n" });
  gitRun(source, "switch", "-q", "main");
  clonePartially(source, root, filter);
  writeProjectFiles(root, { ".codemap/config.json": config });

  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [CLI, "--root", root, ...args], {
      encoding: "utf8",
      env: { ...deterministicGitEnv(), CI: undefined },
    });
    return { ...result, answer: () => JSON.parse(result.stdout) as unknown };
  };
  const offline = (...args: string[]) => {
    renameSync(source, `${source}-off`);
    try {
      return run(...args);
    } finally {
      renameSync(`${source}-off`, source);
    }
  };
  return { source, root, run, offline };
}

function countDownloads(root: string): number {
  return readdirSync(join(root, ".git", "objects", "pack")).filter((file) =>
    file.endsWith(".promisor"),
  ).length;
}

describe("a clone with --filter=blob:none", () => {
  const { root, run, offline } = createClone("blob:none");
  let downloads: number;

  beforeAll(() => {
    downloads = countDownloads(root);
    const first = offline("--full");
    expect(first.status, first.stderr).toBe(0);
  });

  it("counts the commits without a download, and no lines", () => {
    const result = offline("query", "--json", HISTORY);
    expect(result.answer()).toEqual([
      row("a.ts", 2, null, null),
      row("b.ts", 1, null, null),
    ]);
    expect(result.stderr).toContain(NO_LINES);
    expect(result.stderr).toContain(NO_CONTENTS);
    expect(result.stderr).toContain(STEPS);
    expect(countDownloads(root)).toBe(downloads);
  });

  it("names the setting first when that is off", () => {
    writeProjectFiles(root, { ".codemap/config.json": "{}" });
    const result = offline("query", "--json", HISTORY);
    writeProjectFiles(root, { ".codemap/config.json": WITH_LINES });
    expect(result.answer()).toEqual([
      row("a.ts", 2, null, null),
      row("b.ts", 1, null, null),
    ]);
    expect(result.stderr).toContain(TURN_ON);
    expect(result.stderr).not.toContain(NO_CONTENTS);
  });

  it.each([
    ["SELECT * FROM file_churn", true],
    ["SELECT f.path, c.* FROM files f JOIN file_churn c", true],
    ["SELECT SUM(lines_added) AS n FROM file_churn", true],
    ["SELECT COUNT(*) AS n FROM file_churn", false],
    ["SELECT commit_count * 2 AS n FROM file_churn", false],
    ["SELECT * FROM files", false],
  ])("%p says that lines are missing: %p", (sql, isTold) => {
    const { stderr } = offline("query", "--json", sql);
    expect(stderr.split(NO_LINES)).toHaveLength(isTold ? 2 : 1);
  });

  it("ranks by commits and says that the lines are missing", () => {
    const result = offline("query", "--json", "--recipe", "churn-complexity");
    expect(result.answer()).toMatchObject([
      { file_path: "a.ts", churn_complexity_score: 2, lines_added: null },
    ]);
    expect(result.stderr).toContain(NO_CONTENTS);
  });

  it("fails a gate on lines instead of passing it", () => {
    writeProjectFiles(root, {
      ".codemap/config.json": JSON.stringify({
        churn: { lines: true },
        gates: [
          {
            name: "Lines",
            level: "error",
            sql: "SELECT file_path FROM file_churn WHERE lines_added > 0",
          },
        ],
      }),
    });
    const result = offline("gate");
    writeProjectFiles(root, { ".codemap/config.json": WITH_LINES });
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain(NO_LINES);
  });

  it("adds a new commit the same way", () => {
    commitProjectFiles(root, "three", { "b.ts": "export const b = 3;\n" });
    expect(offline("query", "--json", HISTORY).answer()).toEqual([
      row("a.ts", 2, null, null),
      row("b.ts", 2, null, null),
    ]);
  });

  it("follows a branch switch", () => {
    gitRun(root, "switch", "-q", "side");
    expect(offline("query", "--json", HISTORY).answer()).toEqual([
      row("a.ts", 1, null, null),
      row("b.ts", 1, null, null),
      row("c.ts", 2, null, null),
    ]);
    gitRun(root, "switch", "-q", "main");
    expect(offline("query", "--json", HISTORY).answer()).toEqual([
      row("a.ts", 2, null, null),
      row("b.ts", 2, null, null),
    ]);
  });

  it("measures all lines once the clone is complete", () => {
    gitRun(root, "config", "--unset", "remote.origin.partialclonefilter");
    gitRun(root, "fetch", "-q", "--refetch");
    commitProjectFiles(root, "four", { "b.ts": "export const b = 4;\n" });
    const result = run("query", "--json", HISTORY);
    expect(result.answer()).toEqual([
      row("a.ts", 2, 2, 0),
      row("b.ts", 3, 3, 2),
    ]);
    expect(result.stderr).not.toContain(NO_LINES);
  });
});

describe.each([
  ["remote", ["remote", "remove", "origin"]],
  ["filter setting", ["config", "--unset", "remote.origin.partialclonefilter"]],
])("a partial clone that lost its %s", (_, loseIt) => {
  it("counts the commits, and no lines, also after a commit", () => {
    const { root, run } = createClone("blob:none");
    gitRun(root, ...loseIt);
    const downloads = countDownloads(root);
    const first = run("query", "--json", HISTORY);
    expect(first.answer()).toEqual([
      row("a.ts", 2, null, null),
      row("b.ts", 1, null, null),
    ]);
    expect(first.stderr).toContain(NO_LINES);

    commitProjectFiles(root, "three", { "c.ts": "export const c = 3;\n" });
    expect(run("query", "--json", HISTORY).answer()).toEqual([
      row("a.ts", 2, null, null),
      row("b.ts", 1, null, null),
      row("c.ts", 1, null, null),
    ]);
    expect(countDownloads(root)).toBe(downloads);
  });

  it("says that there are no file lists", () => {
    const { root, run } = createClone("tree:0");
    gitRun(root, ...loseIt);
    const downloads = countDownloads(root);
    const { stderr, answer } = run("query", "--json", HISTORY);
    expect(answer()).toEqual([]);
    expect(stderr).toContain(NO_LISTS);
    expect(countDownloads(root)).toBe(downloads);
  });
});

it("measures no lines at all once one file lacks old contents", () => {
  const { source, root, run } = createClone("blob:none");
  gitRun(root, "config", "--unset", "remote.origin.partialclonefilter");
  gitRun(root, "fetch", "-q", "--refetch");
  expect(run("query", "--json", HISTORY).answer()).toEqual([
    row("a.ts", 2, 2, 0),
    row("b.ts", 1, 1, 0),
  ]);

  commitProjectFiles(source, "three", { "b.ts": "export const b = 3;\n" });
  commitProjectFiles(source, "four", { "b.ts": "export const b = 4;\n" });
  gitRun(root, "fetch", "-q", "--filter=blob:none", "origin");
  gitRun(root, "merge", "-q", "origin/main");
  gitRun(root, "remote", "remove", "origin");
  expect(run("query", "--json", HISTORY).answer()).toEqual([
    row("a.ts", 2, null, null),
    row("b.ts", 3, null, null),
  ]);
});

describe.each(["blob:none", "tree:0"] as const)(
  "a base commit that Git can't download, with --filter=%s",
  (filter) => {
    const { offline } = createClone(filter, "{}");
    beforeAll(() => {
      expect(offline("--full").status).toBe(0);
    });

    it.each([
      [["audit", "--base", "HEAD~1"]],
      [["query", "--recipe", "large-functions", "--base", "HEAD~1"]],
    ])("%p says so in one line", (args) => {
      const result = offline(...args);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(NO_DOWNLOAD);
      expect(result.stderr.trim().split("\n")).toHaveLength(1);
    });
  },
);

it("says so too when --changed-since needs old contents for a rename", () => {
  const { source, root, offline } = createClone("blob:none");
  const text = Array.from({ length: 9 }, (_, i) => `// line ${i}\n`).join("");
  commitProjectFiles(source, "three", { "old.ts": text });
  gitRun(source, "mv", "old.ts", "new.ts");
  commitProjectFiles(source, "four", { "new.ts": `${text}// more\n` });
  gitRun(root, "pull", "-q");
  expect(offline("--full").status).toBe(0);
  const sql = "SELECT path FROM files";
  const result = offline("query", "--changed-since", "HEAD~1", sql);
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(NO_DOWNLOAD);
});

describe("a clone with --filter=tree:0", () => {
  const { root, offline } = createClone("tree:0");
  let downloads: number;

  beforeAll(() => {
    downloads = countDownloads(root);
    const first = offline("--full");
    expect(first.status, first.stderr).toBe(0);
    expect(first.stderr).toContain(NO_LISTS);
  });

  const expectNoHistory = () => {
    const result = offline("query", "--json", HISTORY);
    expect(result.status, result.stderr).toBe(0);
    expect(result.answer()).toEqual([]);
    expect(result.stderr).toContain(NO_LISTS);
    expect(result.stderr).toContain(STEPS);
  };

  it("reads the files, and says why there is no history", () => {
    expectNoHistory();
    expect(
      offline("query", "--json", "SELECT path FROM files").answer(),
    ).toHaveLength(2);
    expect(offline("context").stdout).toContain(NO_LISTS);
    expect(countDownloads(root)).toBe(downloads);
  });

  it("stays so after a commit and a branch switch", () => {
    commitProjectFiles(root, "three", { "b.ts": "export const b = 3;\n" });
    expectNoHistory();
    gitRun(root, "switch", "-q", "side");
    expectNoHistory();
  });
});

describe.each(["blob:none", "tree:0"] as const)(
  "the files of an old commit in a clone with --filter=%s",
  (filter) => {
    it("come in one download, and only those of the project", () => {
      const parent = tempDir("partial-base-");
      const source = join(parent, "source");
      const root = join(parent, "clone");
      const names = Array.from({ length: 5 }, (_, i) => `file-${i}.ts`);
      const files = (text: string) =>
        Object.fromEntries([
          ...names.map((name) => [`app/${name}`, `${text} ${name}\n`]),
          ["package.json", `{ "name": "${text}" }\n`],
          ["other/large.ts", `${text} large\n`],
        ]);
      writeProjectFiles(source, files("old"));
      initGitRepository(source);
      const sha = commitProjectFiles(source, "old");
      const large = gitRun(source, "rev-parse", "HEAD:other/large.ts");
      commitProjectFiles(source, "new", files("new"));
      clonePartially(source, root, filter);
      gitRun(root, "ls-tree", "-r", sha);
      const downloads = countDownloads(root);

      const destRoot = join(parent, "base");
      const error = extractCommitFiles({
        gitTop: root,
        sha,
        prefixSegments: ["app"],
        withJsonOutsidePrefix: true,
        destRoot,
        indexPath: join(parent, "index"),
      });

      expect(error).toBeNull();
      expect(readdirSync(join(destRoot, "app")).toSorted()).toEqual(names);
      expect(existsSync(join(destRoot, "package.json"))).toBeTrue();
      expect(countDownloads(root)).toBe(downloads + 1);
      expect(
        gitRun(root, "rev-list", "--objects", "--all", "--missing=print"),
      ).toContain(`?${large}`);
    });
  },
);
