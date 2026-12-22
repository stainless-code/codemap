import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { isolatedMinimalFixture } from "../test-helpers/minimal-fixture";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

import { resolveCodemapConfig } from "../config";
import { closeDb, openDb } from "../db";
import { initCodemap } from "../runtime";
import { parseAffectedRest } from "./cmd-affected";

const repoRoot = join(import.meta.dir, "..", "..");
const indexTs = join(repoRoot, "src", "index.ts");
const minimalRoot = isolatedMinimalFixture();
let bunBin: string | null = null;

async function runCli(
  args: string[],
  opts: {
    env?: Record<string, string>;
    stdin?: string;
  } = {},
): Promise<{ exitCode: number; out: string; err: string }> {
  if (bunBin === null) {
    throw new Error("cmd-affected.test: bunBin not initialised by beforeAll.");
  }
  const proc = Bun.spawn([bunBin, indexTs, ...args], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
    stdin: opts.stdin === undefined ? "ignore" : "pipe",
    env: { ...process.env, ...opts.env },
  });
  if (opts.stdin !== undefined) {
    const stdin = proc.stdin;
    if (stdin === undefined) {
      throw new Error(
        "cmd-affected.test: expected pipe stdin on spawned process.",
      );
    }
    stdin.write(opts.stdin);
    stdin.end();
  }
  const exitCode = await proc.exited;
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  return { exitCode, out, err };
}

beforeAll(() => {
  bunBin = Bun.which("bun");
  if (!bunBin || !existsSync(indexTs)) {
    throw new Error(
      `cmd-affected.test: cannot locate Bun (${bunBin}) or src entry (${indexTs}).`,
    );
  }
});

describe("parseAffectedRest", () => {
  it("returns help on --help / -h", () => {
    expect(parseAffectedRest(["affected", "--help"]).kind).toBe("help");
    expect(parseAffectedRest(["affected", "-h"]).kind).toBe("help");
  });

  it("parses defaults with no path source flags", () => {
    expect(parseAffectedRest(["affected"])).toEqual({
      kind: "run",
      stdin: false,
      changedSince: undefined,
      positionalPaths: [],
      testGlob: undefined,
      maxDepth: undefined,
      json: false,
      noAutoIndex: undefined,
    });
  });

  it("parses --stdin, --json, --changed-since, and --params", () => {
    expect(
      parseAffectedRest([
        "affected",
        "--stdin",
        "--json",
        "--changed-since",
        "origin/main",
        "--params",
        "test_glob=*.test.ts,max_depth=12",
      ]),
    ).toEqual({
      kind: "run",
      stdin: true,
      changedSince: "origin/main",
      positionalPaths: [],
      testGlob: "*.test.ts",
      maxDepth: 12,
      json: true,
      noAutoIndex: undefined,
    });
  });

  it("parses positional paths", () => {
    expect(
      parseAffectedRest(["affected", "./src/a.ts", "src/b.ts", "--json"]),
    ).toEqual({
      kind: "run",
      stdin: false,
      changedSince: undefined,
      positionalPaths: ["src/a.ts", "src/b.ts"],
      testGlob: undefined,
      maxDepth: undefined,
      json: true,
      noAutoIndex: undefined,
    });
  });

  it("parses --no-auto-index", () => {
    expect(
      parseAffectedRest(["affected", "src/a.ts", "--no-auto-index", "--json"]),
    ).toEqual({
      kind: "run",
      stdin: false,
      changedSince: undefined,
      positionalPaths: ["src/a.ts"],
      testGlob: undefined,
      maxDepth: undefined,
      json: true,
      noAutoIndex: true,
    });
  });

  it("rejects positional paths combined with --stdin", () => {
    const r = parseAffectedRest(["affected", "--stdin", "src/a.ts"]);
    expect(r.kind).toBe("error");
  });

  it("rejects changed_files in --params", () => {
    const r = parseAffectedRest([
      "affected",
      "--params",
      "changed_files=src/a.ts",
    ]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toMatch(/changed_files/);
  });

  it("rejects --changed-since without ref", () => {
    const r = parseAffectedRest(["affected", "--changed-since"]);
    expect(r.kind).toBe("error");
  });

  it("rejects invalid max_depth in --params", () => {
    const r = parseAffectedRest([
      "affected",
      "--params",
      "max_depth=not-a-number",
    ]);
    expect(r.kind).toBe("error");
  });

  it("rejects non-integer max_depth in --params", () => {
    const r = parseAffectedRest(["affected", "--params", "max_depth=1.5"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toMatch(/integer/);
  });
});

describe("codemap affected — fixtures/minimal e2e", () => {
  beforeAll(async () => {
    const idx = await runCli(["--full"], {
      env: { CODEMAP_ROOT: minimalRoot },
    });
    expect(idx.exitCode).toBe(0);
  }, 120_000);

  it("returns transitive test file for a changed source path", async () => {
    const r = await runCli(
      ["affected", "src/lib/complexity-fixture.ts", "--json"],
      { env: { CODEMAP_ROOT: minimalRoot } },
    );
    expect(r.exitCode).toBe(0);
    const rows = JSON.parse(r.out) as Array<{
      test_path: string;
      impact_depth: number;
      actions?: unknown[];
    }>;
    expect(rows).toEqual([
      {
        test_path: "src/__tests__/smoke.test.ts",
        impact_depth: 1,
        actions: [
          {
            type: "run-affected-tests",
            description:
              "Test file paths only — CI composes the exit policy and runner command.",
          },
        ],
      },
    ]);
  });

  it("reads changed paths from stdin pipeline", async () => {
    const r = await runCli(["affected", "--stdin", "--json"], {
      env: { CODEMAP_ROOT: minimalRoot },
      stdin: "src/lib/complexity-fixture.ts\n",
    });
    expect(r.exitCode).toBe(0);
    const rows = JSON.parse(r.out) as Array<{ test_path: string }>;
    expect(rows.map((row) => row.test_path)).toEqual([
      "src/__tests__/smoke.test.ts",
    ]);
  });

  it("returns empty array when stdin has no paths", async () => {
    const r = await runCli(["affected", "--stdin", "--json"], {
      env: { CODEMAP_ROOT: minimalRoot },
      stdin: "\n\n",
    });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.out)).toEqual([]);
  });

  it("records recipe recency after a successful run", async () => {
    const r = await runCli(
      ["affected", "src/lib/complexity-fixture.ts", "--json"],
      { env: { CODEMAP_ROOT: minimalRoot } },
    );
    expect(r.exitCode).toBe(0);
    initCodemap(resolveCodemapConfig(minimalRoot, undefined));
    const db = openDb();
    try {
      const row = db
        .query<{ run_count: number }>(
          "SELECT run_count FROM recipe_recency WHERE recipe_id = 'affected-tests'",
        )
        .get();
      expect(row?.run_count).toBeGreaterThanOrEqual(1);
    } finally {
      closeDb(db);
    }
  });

  it("does not record recency when stdin has no paths", async () => {
    initCodemap(resolveCodemapConfig(minimalRoot, undefined));
    let before = 0;
    const dbBefore = openDb();
    try {
      before =
        dbBefore
          .query<{ run_count: number }>(
            "SELECT run_count FROM recipe_recency WHERE recipe_id = 'affected-tests'",
          )
          .get()?.run_count ?? 0;
    } finally {
      closeDb(dbBefore);
    }
    const r = await runCli(["affected", "--stdin", "--json"], {
      env: { CODEMAP_ROOT: minimalRoot },
      stdin: "\n\n",
    });
    expect(r.exitCode).toBe(0);
    const dbAfter = openDb();
    try {
      const after =
        dbAfter
          .query<{ run_count: number }>(
            "SELECT run_count FROM recipe_recency WHERE recipe_id = 'affected-tests'",
          )
          .get()?.run_count ?? 0;
      expect(after).toBe(before);
    } finally {
      closeDb(dbAfter);
    }
  });
});

/** `meta` value straight from an index file — no runtime init, no root switch. */
function metaOf(rootDir: string, key: string): string | undefined {
  const path = join(rootDir, ".codemap", "index.db");
  if (!existsSync(path)) return undefined;
  const db = new Database(path, { readonly: true });
  try {
    const row = db
      .query<{ value: string }, [string]>(
        "SELECT value FROM meta WHERE key = ?",
      )
      .get(key);
    return row?.value;
  } finally {
    db.close();
  }
}

describe("codemap affected — unindexed repo (scoped indexing)", () => {
  const scopedRoot = isolatedMinimalFixture();
  const changed = "src/lib/complexity-fixture.ts";

  it("answers from a scoped index and reports partial coverage", async () => {
    expect(existsSync(join(scopedRoot, ".codemap", "index.db"))).toBe(false);
    const r = await runCli(["affected", changed, "--json"], {
      env: { CODEMAP_ROOT: scopedRoot },
    });
    expect(r.exitCode).toBe(0);
    const rows = JSON.parse(r.out) as Array<{
      test_path: string;
      impact_depth: number;
    }>;
    expect(rows.map((row) => row.test_path)).toEqual([
      "src/__tests__/smoke.test.ts",
    ]);
    // Coverage is reported, not implied.
    expect(r.err).toContain("Auto-indexed (scoped)");
    expect(r.err).toContain("Index coverage: partial");
    expect(metaOf(scopedRoot, "index_coverage")).toBe("partial");
    const covered = JSON.parse(
      metaOf(scopedRoot, "index_coverage_files") ?? "[]",
    ) as string[];
    expect(covered).toContain(changed);
    expect(covered).toContain("src/__tests__/smoke.test.ts");
    // Scoped: the fixture's tree is larger than what the plan needed.
    const includeSet = Number(metaOf(scopedRoot, "index_coverage_include_set"));
    expect(includeSet).toBeGreaterThan(covered.length);
    // A scoped index never claims the tree.
    expect(metaOf(scopedRoot, "last_indexed_commit")).toBeUndefined();
  }, 120_000);

  it("matches the full-index answer once the repo is indexed fully", async () => {
    const scoped = await runCli(["affected", changed, "--json"], {
      env: { CODEMAP_ROOT: scopedRoot },
    });
    expect(scoped.exitCode).toBe(0);
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: scopedRoot } });
    expect(idx.exitCode).toBe(0);
    expect(metaOf(scopedRoot, "index_coverage")).toBe("full");
    expect(metaOf(scopedRoot, "index_coverage_files")).toBeUndefined();
    const full = await runCli(["affected", changed, "--json"], {
      env: { CODEMAP_ROOT: scopedRoot },
    });
    expect(full.exitCode).toBe(0);
    expect(JSON.parse(scoped.out)).toEqual(JSON.parse(full.out));
  }, 120_000);
});

describe("codemap affected — --no-auto-index", () => {
  const changed = "src/lib/complexity-fixture.ts";

  it("reads a frozen index on a read-only index directory without writing", async () => {
    const root = isolatedMinimalFixture();
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);

    const stateDir = join(root, ".codemap");
    const dbPath = join(stateDir, "index.db");
    const before = statSync(dbPath).mtimeMs;
    chmodSync(stateDir, 0o555);
    try {
      const r = await runCli(
        ["affected", changed, "--json", "--no-auto-index"],
        { env: { CODEMAP_ROOT: root } },
      );
      expect(r.exitCode).toBe(0);
      const rows = JSON.parse(r.out) as Array<{ test_path: string }>;
      expect(rows.map((row) => row.test_path)).toEqual([
        "src/__tests__/smoke.test.ts",
      ]);
      // The read-only run neither rebuilt nor refreshed the index.
      expect(r.err).not.toContain("Auto-indexed");
    } finally {
      chmodSync(stateDir, 0o755);
    }
    expect(statSync(dbPath).mtimeMs).toBe(before);
  }, 180_000);

  it("leaves config.json byte-identical on a read-only state dir", async () => {
    const root = isolatedMinimalFixture();
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);

    const stateDir = join(root, ".codemap");
    const configPath = join(stateDir, "config.json");
    const gitignorePath = join(stateDir, ".gitignore");
    // Unsorted keys: the `ensureStateConfig` reconciler rewrites this file on
    // any ordinary run, so a read-only mount would fail the write.
    writeFileSync(configPath, '{"fts5":false,"autoIndex":true}\n', "utf8");
    const before = readFileSync(configPath);
    // A read-only mount forbids writes to the files as well as the directory.
    chmodSync(configPath, 0o444);
    chmodSync(gitignorePath, 0o444);
    chmodSync(stateDir, 0o555);
    try {
      const r = await runCli(
        ["affected", changed, "--json", "--no-auto-index"],
        { env: { CODEMAP_ROOT: root } },
      );
      expect(r.err).toBe("");
      expect(r.exitCode).toBe(0);
      const rows = JSON.parse(r.out) as Array<{ test_path: string }>;
      expect(rows.map((row) => row.test_path)).toEqual([
        "src/__tests__/smoke.test.ts",
      ]);
    } finally {
      chmodSync(stateDir, 0o755);
      chmodSync(configPath, 0o644);
      chmodSync(gitignorePath, 0o644);
    }
    expect(readFileSync(configPath).equals(before)).toBe(true);
  }, 180_000);

  it("refuses a partial index that does not cover the plan, without extending it", async () => {
    const root = isolatedMinimalFixture();
    const scoped = await runCli(["affected", changed, "--json"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(scoped.exitCode).toBe(0);
    const coveredBefore = metaOf(root, "index_coverage_files");

    const r = await runCli(
      ["affected", "src/utils/format.ts", "--json", "--no-auto-index"],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(r.exitCode).toBe(1);
    const payload = JSON.parse(r.out) as { error: string };
    expect(payload.error).toMatch(/partial/i);
    expect(payload.error).toContain("codemap --full");
    expect(payload.error).toContain("drop `--no-auto-index`");
    expect(payload.error).not.toContain("turn on `autoIndex`");
    expect(metaOf(root, "index_coverage_files")).toBe(coveredBefore);
  }, 180_000);

  it("reports a missing index instead of building one", async () => {
    const root = isolatedMinimalFixture();
    const r = await runCli(["affected", changed, "--json", "--no-auto-index"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(r.exitCode).toBe(1);
    const payload = JSON.parse(r.out) as { error: string };
    expect(payload.error).toMatch(/no index/i);
    expect(payload.error).toContain("codemap");
    expect(existsSync(join(root, ".codemap", "index.db"))).toBe(false);
  }, 120_000);
});

describe("codemap query --recipe — unindexed repo (scoped indexing)", () => {
  const queryRoot = isolatedMinimalFixture();
  const changed = "src/lib/complexity-fixture.ts";

  it("runs a file-anchored recipe from a scoped index", async () => {
    const r = await runCli(
      [
        "query",
        "--recipe",
        "affected-tests",
        "--params",
        `changed_files=${changed}`,
        "--json",
      ],
      { env: { CODEMAP_ROOT: queryRoot } },
    );
    expect(r.exitCode).toBe(0);
    const rows = JSON.parse(r.out) as Array<{ test_path: string }>;
    expect(rows.map((row) => row.test_path)).toEqual([
      "src/__tests__/smoke.test.ts",
    ]);
    expect(r.err).toContain("Auto-indexed (scoped)");
    expect(r.err).toContain("Index coverage: partial");
  }, 120_000);
});

/**
 * A tree with two independent import chains, so a scoped run for one anchor
 * covers nothing the other needs — the cross-anchor case a partial index must
 * answer only by extending itself.
 */
function twoChainRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "codemap-affected-chains-"));
  writeChain(dir, "base", "src/lib", "src/app", "src/__tests__");
  writeChain(dir, "other", "src/lib", "src/app", "src/__tests__");
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeChain(
  dir: string,
  name: string,
  libDir: string,
  appDir: string,
  testDir: string,
): void {
  const write = (relPath: string, text: string): void => {
    const path = join(dir, relPath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, "utf8");
  };
  write("package.json", "{}\n");
  write(`${libDir}/${name}.ts`, `export const ${name} = 1;\n`);
  write(
    `${appDir}/${name}-uses.ts`,
    `import { ${name} } from "../lib/${name}";\nexport const uses${name} = ${name};\n`,
  );
  write(
    `${testDir}/${name}.test.ts`,
    `import { uses${name} } from "../app/${name}-uses";\nexpect(uses${name}).toBe(1);\n`,
  );
}

describe("codemap affected — deleted file still imported", () => {
  function writeRepro(dir: string): void {
    const write = (relPath: string, text: string): void => {
      const path = join(dir, relPath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, "utf8");
    };
    write("package.json", '{"name":"repro"}\n');
    write("src/a.ts", "export const a = 1;\n");
    write("src/b.ts", 'import { a } from "./a";\nexport const b = a;\n');
    write(
      "test/b.test.ts",
      'import { b } from "../src/b";\nimport { test } from "bun:test";\ntest("b", () => { b; });\n',
    );
    write("src/lonely.ts", "export const lonely = 1;\n");
  }

  const reproRoots: string[] = [];
  afterAll(() => {
    for (const dir of reproRoots) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function reproRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), "codemap-affected-deleted-"));
    writeRepro(dir);
    reproRoots.push(dir);
    return dir;
  }

  function tempRoot(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), `codemap-${prefix}-`));
    reproRoots.push(dir);
    return dir;
  }

  it("finds the importer test after deletion from a full index", async () => {
    const root = reproRoot();
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);
    const before = await runCli(["affected", "src/a.ts", "--json"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(before.exitCode).toBe(0);
    expect(JSON.parse(before.out)).toEqual([
      {
        test_path: "test/b.test.ts",
        impact_depth: 2,
        actions: [
          {
            type: "run-affected-tests",
            description:
              "Test file paths only — CI composes the exit policy and runner command.",
          },
        ],
      },
    ]);

    rmSync(join(root, "src", "a.ts"));
    const r = await runCli(
      ["affected", "src/a.ts", "--json", "--with-summary"],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(r.exitCode).toBe(0);
    const payload = JSON.parse(r.out) as {
      matches: Array<{
        test_path: string;
        impact_depth: number;
        actions?: unknown;
      }>;
      summary: {
        tests: number;
        max_depth_reached: number;
        terminated_by: string;
        coverage: { coverage: string };
      };
    };
    expect(payload.matches).toEqual([
      {
        test_path: "test/b.test.ts",
        impact_depth: 2,
        actions: [
          {
            type: "run-affected-tests",
            description:
              "Test file paths only — CI composes the exit policy and runner command.",
          },
        ],
      },
    ]);
    expect(payload.summary.tests).toBe(1);
    expect(payload.summary.max_depth_reached).toBe(2);
    expect(payload.summary.terminated_by).toBe("exhausted");
    expect(payload.summary.coverage.coverage).toBe("full");
    expect(r.err).toContain("Auto-indexed (incremental)");
  }, 180_000);

  it("finds the importer test after deletion with no index yet", async () => {
    const root = reproRoot();
    rmSync(join(root, "src", "a.ts"));
    const r = await runCli(["affected", "src/a.ts", "--json"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(r.exitCode).toBe(0);
    const rows = JSON.parse(r.out) as Array<{
      test_path: string;
      impact_depth: number;
    }>;
    expect(rows.map((row) => row.test_path)).toEqual(["test/b.test.ts"]);
    expect(rows[0]?.impact_depth).toBe(2);
    expect(r.err).toContain("Index coverage: partial");
  }, 180_000);

  it("still returns [] for a deleted file nothing imports", async () => {
    const root = reproRoot();
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);
    rmSync(join(root, "src", "lonely.ts"));
    const r = await runCli(["affected", "src/lonely.ts", "--json"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.out)).toEqual([]);
  }, 180_000);

  it("finds importers through .js specifiers, aliases, re-exports, dynamic import, require and index", async () => {
    const root = reproRoot();
    const write = (relPath: string, text: string): void => {
      const path = join(root, relPath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, "utf8");
    };
    write(
      "tsconfig.json",
      '{"compilerOptions":{"baseUrl":".","paths":{"@lib/base":["src/lib2/base.ts"]}}}\n',
    );
    write("src/lib2/base.ts", "export const base = 1;\n");
    write("src/pkg/index.ts", "export const pkg = 1;\n");
    write(
      "src/m-js.ts",
      'import { base } from "./lib2/base.js";\nexport const mJs = base;\n',
    );
    write(
      "src/m-alias.ts",
      'import { base } from "@lib/base";\nexport const mAlias = base;\n',
    );
    write("src/barrel.ts", 'export { base } from "./lib2/base";\n');
    write(
      "src/m-reexport.ts",
      'import { base } from "./barrel";\nexport const mReexport = base;\n',
    );
    write(
      "src/m-dynamic.ts",
      'export const load = () => import("./lib2/base");\n',
    );
    write(
      "src/m-require.ts",
      'const { base } = require("./lib2/base");\nexport const mRequire = base;\n',
    );
    write(
      "src/m-index.ts",
      'import { pkg } from "./pkg";\nexport const mIndex = pkg;\n',
    );
    const importerTest = (name: string, mod: string, expr: string): void => {
      write(
        `test/${name}.test.ts`,
        `import { ${expr} } from "../src/${mod}";\nimport { test } from "bun:test";\ntest("${name}", () => { ${expr}; });\n`,
      );
    };
    importerTest("m-js", "m-js", "mJs");
    importerTest("m-alias", "m-alias", "mAlias");
    importerTest("m-reexport", "m-reexport", "mReexport");
    write(
      "test/m-dynamic.test.ts",
      'import { load } from "../src/m-dynamic";\nimport { test } from "bun:test";\ntest("m-dynamic", () => { load; });\n',
    );
    importerTest("m-require", "m-require", "mRequire");
    importerTest("m-index", "m-index", "mIndex");

    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);
    rmSync(join(root, "src", "lib2", "base.ts"));
    rmSync(join(root, "src", "pkg", "index.ts"));

    const r = await runCli(
      ["affected", "src/lib2/base.ts", "src/pkg/index.ts", "--json"],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(r.exitCode).toBe(0);
    const rows = JSON.parse(r.out) as Array<{ test_path: string }>;
    expect(rows.map((row) => row.test_path).sort()).toEqual([
      "test/m-alias.test.ts",
      "test/m-dynamic.test.ts",
      "test/m-index.test.ts",
      "test/m-js.test.ts",
      "test/m-reexport.test.ts",
      "test/m-require.test.ts",
    ]);
  }, 180_000);

  function aliasRoot(): string {
    const root = tempRoot("affected-alias");
    for (const dir of ["src/store", "src/lib", "src/utils", "test"]) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    writeFileSync(join(root, "package.json"), "{}\n");
    writeFileSync(
      join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: {
            "@db": ["src/store/client.ts"],
            "@lib": ["src/lib/index.ts"],
          },
        },
      }),
    );
    writeFileSync(
      join(root, "src/store/client.ts"),
      "export const client = 1;\n",
    );
    writeFileSync(
      join(root, "src/lib/index.ts"),
      "export const libIndex = 1;\n",
    );
    writeFileSync(join(root, "src/utils/path.ts"), "export const p = 1;\n");
    writeFileSync(
      join(root, "src/use-db.ts"),
      'import { client } from "@db";\nexport const useDb = client;\n',
    );
    writeFileSync(
      join(root, "src/use-lib.ts"),
      'import { libIndex } from "@lib";\nexport const useLib = libIndex;\n',
    );
    writeFileSync(
      join(root, "src/builtin.ts"),
      'import { join } from "path";\nexport const useJoin = join;\n',
    );
    writeFileSync(
      join(root, "test/use-db.test.ts"),
      'import { useDb } from "../src/use-db";\nvoid useDb;\n',
    );
    writeFileSync(
      join(root, "test/use-lib.test.ts"),
      'import { useLib } from "../src/use-lib";\nvoid useLib;\n',
    );
    writeFileSync(
      join(root, "test/builtin.test.ts"),
      'import { useJoin } from "../src/builtin";\nvoid useJoin;\n',
    );
    return root;
  }

  it("matches a deleted file through the real tsconfig alias, not its stem", async () => {
    const root = aliasRoot();
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);
    rmSync(join(root, "src/store/client.ts"));
    rmSync(join(root, "src/lib/index.ts"));
    rmSync(join(root, "src/utils/path.ts"));

    const r = await runCli(
      ["affected", "src/store/client.ts", "src/lib/index.ts", "--json"],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(r.exitCode).toBe(0);
    const rows = JSON.parse(r.out) as Array<{ test_path: string }>;
    expect(rows.map((row) => row.test_path).sort()).toEqual([
      "test/use-db.test.ts",
      "test/use-lib.test.ts",
    ]);

    // The stem of a deleted utils/path.ts must not claim the "path"
    // builtin importer.
    const trapped = await runCli(["affected", "src/utils/path.ts", "--json"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(trapped.exitCode).toBe(0);
    expect(JSON.parse(trapped.out)).toEqual([]);
  }, 180_000);

  it("finds an alias importer in a scoped run beside another changed file", async () => {
    const root = aliasRoot();
    rmSync(join(root, "src/store/client.ts"));

    const r = await runCli(
      ["affected", "src/store/client.ts", "src/use-lib.ts", "--json"],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(r.exitCode).toBe(0);
    const rows = JSON.parse(r.out) as Array<{ test_path: string }>;
    expect(rows.map((row) => row.test_path)).toContain("test/use-db.test.ts");
  }, 180_000);

  it("warns may be incomplete when an alias import cannot be mapped", async () => {
    const root = tempRoot("affected-unmappable");
    for (const dir of ["src", "test"]) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ imports: { "#config": "./src/config.ts" } }),
    );
    writeFileSync(
      join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: { "@app/*": ["src/app/*"] },
        },
      }),
    );
    writeFileSync(join(root, "src/config.ts"), "export const config = 1;\n");
    writeFileSync(
      join(root, "src/uses-config.ts"),
      'import { config } from "#config";\nexport const usesConfig = config;\n',
    );
    writeFileSync(
      join(root, "src/uses-missing.ts"),
      'import { x } from "#missing";\nexport const usesMissing = x;\n',
    );
    writeFileSync(
      join(root, "test/uses-config.test.ts"),
      'import { usesConfig } from "../src/uses-config";\nvoid usesConfig;\n',
    );
    writeFileSync(
      join(root, "test/uses-missing.test.ts"),
      'import { usesMissing } from "../src/uses-missing";\nvoid usesMissing;\n',
    );
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);
    rmSync(join(root, "src/config.ts"));

    const r = await runCli(
      ["affected", "src/config.ts", "--json", "--with-summary"],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(r.exitCode).toBe(0);
    const parsed = JSON.parse(r.out) as {
      matches: Array<{ test_path: string }>;
      summary: { warnings: string[] };
    };
    expect(parsed.matches.map((row) => row.test_path)).toEqual([
      "test/uses-config.test.ts",
    ]);
    expect(r.err).toContain("may be incomplete");
    expect(parsed.summary.warnings).toHaveLength(1);
    expect(parsed.summary.warnings[0]).toContain("may be incomplete");
  }, 180_000);

  it("resolves an absolute in-project path instead of calling it deleted", async () => {
    const root = tempRoot("affected-absolute");
    writeRepro(root);
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);

    const found = await runCli(["affected", join(root, "src/a.ts"), "--json"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(found.exitCode).toBe(0);
    const foundRows = JSON.parse(found.out) as Array<{
      test_path: string;
      impact_depth: number;
    }>;
    expect(foundRows.map((row) => [row.test_path, row.impact_depth])).toEqual([
      ["test/b.test.ts", 2],
    ]);

    const lonely = await runCli(
      ["affected", join(root, "src/lonely.ts"), "--json"],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(lonely.exitCode).toBe(0);
    expect(JSON.parse(lonely.out)).toEqual([]);
    expect(lonely.err).not.toContain("may be incomplete");
  }, 180_000);

  function folderRoot(): string {
    const root = tempRoot("affected-folder");
    writeFileSync(join(root, "package.json"), "{}\n");
    mkdirSync(join(root, "src/lib2"), { recursive: true });
    mkdirSync(join(root, "test"), { recursive: true });
    writeFileSync(join(root, "src/lib2/util.ts"), "export const util = 1;\n");
    writeFileSync(
      join(root, "src/uses-util.ts"),
      'import { util } from "./lib2/util";\nexport const usesUtil = util;\n',
    );
    writeFileSync(
      join(root, "test/uses-util.test.ts"),
      'import { usesUtil } from "../src/uses-util";\nvoid usesUtil;\n',
    );
    return root;
  }

  it("matches importers of a deleted folder named with a trailing slash", async () => {
    const root = folderRoot();
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);
    rmSync(join(root, "src/lib2"), { recursive: true, force: true });

    const r = await runCli(["affected", "src/lib2/", "--json"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(r.exitCode).toBe(0);
    const rows = JSON.parse(r.out) as Array<{ test_path: string }>;
    expect(rows.map((row) => row.test_path)).toEqual([
      "test/uses-util.test.ts",
    ]);
  }, 180_000);

  it("matches resolved rows under a deleted folder on a stale index", async () => {
    const root = folderRoot();
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);
    rmSync(join(root, "src/lib2"), { recursive: true, force: true });

    const r = await runCli(
      ["affected", "src/lib2", "--no-auto-index", "--json"],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(r.exitCode).toBe(0);
    const rows = JSON.parse(r.out) as Array<{ test_path: string }>;
    expect(rows.map((row) => row.test_path)).toEqual([
      "test/uses-util.test.ts",
    ]);
  }, 180_000);

  it("does not claim package-root importers for a deleted internal file", async () => {
    const root = tempRoot("affected-workspace");
    const write = (relPath: string, text: string): void => {
      const path = join(root, relPath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, "utf8");
    };
    write(
      "package.json",
      JSON.stringify({ name: "ws", workspaces: ["packages/*"] }),
    );
    write(
      "packages/core/package.json",
      JSON.stringify({
        name: "@org/core",
        exports: { ".": "./src/index.ts" },
      }),
    );
    write("packages/core/src/index.ts", "export const core = 1;\n");
    write("packages/core/src/internal.ts", "export const internal = 1;\n");
    write(
      "packages/core/src/other.ts",
      'import { internal } from "./internal";\nexport const other = internal;\n',
    );
    write(
      "packages/core/src/other.test.ts",
      'import { other } from "./other";\nvoid other;\n',
    );
    write("packages/app/package.json", JSON.stringify({ name: "@org/app" }));
    write(
      "packages/app/src/main.ts",
      'import { core } from "@org/core";\nexport const main = core;\n',
    );
    write(
      "packages/app/src/main.test.ts",
      'import { main } from "./main";\nvoid main;\n',
    );
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);
    rmSync(join(root, "packages/core/src/internal.ts"));

    const r = await runCli(
      ["affected", "packages/core/src/internal.ts", "--json"],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(r.exitCode).toBe(0);
    const rows = JSON.parse(r.out) as Array<{ test_path: string }>;
    expect(rows.map((row) => row.test_path)).toEqual([
      "packages/core/src/other.test.ts",
    ]);
  }, 180_000);

  it("says may be incomplete for an unmappable bare specifier, not for deps or builtins", async () => {
    const root = tempRoot("affected-honest");
    for (const dir of ["src", "test"]) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ dependencies: { "left-pad": "^1.0.0" } }),
    );
    writeFileSync(join(root, "src/gone.ts"), "export const gone = 1;\n");
    writeFileSync(
      join(root, "src/uses-gone.ts"),
      'import { gone } from "./gone";\nexport const usesGone = gone;\n',
    );
    writeFileSync(
      join(root, "test/uses-gone.test.ts"),
      'import { usesGone } from "../src/uses-gone";\nvoid usesGone;\n',
    );
    writeFileSync(
      join(root, "src/uses-missing.ts"),
      'import { x } from "@missing/pkg";\nexport const usesMissing = x;\n',
    );
    writeFileSync(
      join(root, "src/uses-dep.ts"),
      'import pad from "left-pad";\nimport { join } from "node:path";\nexport const usesDep = pad ?? join;\n',
    );
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);
    rmSync(join(root, "src/gone.ts"));

    const r = await runCli(
      ["affected", "src/gone.ts", "--json", "--with-summary"],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(r.exitCode).toBe(0);
    const parsed = JSON.parse(r.out) as {
      matches: Array<{ test_path: string }>;
      summary: { terminated_by: string; warnings?: string[] };
    };
    expect(parsed.matches.map((row) => row.test_path)).toEqual([
      "test/uses-gone.test.ts",
    ]);
    expect(r.err).toContain("may be incomplete");
    expect(r.err).toContain("@missing/pkg");
    expect(r.err).not.toContain("left-pad");
    expect(parsed.summary.terminated_by).toBe("unresolved");
    expect(parsed.summary.warnings?.[0]).toContain("may be incomplete");
  }, 180_000);

  it("finds a deleted file through the configured tsconfigPath", async () => {
    const root = aliasRoot();
    writeFileSync(
      join(root, "tsconfig.app.json"),
      readFileSync(join(root, "tsconfig.json"), "utf8"),
    );
    writeFileSync(
      join(root, "tsconfig.json"),
      JSON.stringify({
        files: [],
        references: [{ path: "./tsconfig.app.json" }],
      }),
    );
    mkdirSync(join(root, ".codemap"), { recursive: true });
    writeFileSync(
      join(root, ".codemap", "config.json"),
      JSON.stringify({ tsconfigPath: "tsconfig.app.json" }),
    );
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);
    rmSync(join(root, "src/store/client.ts"));

    const r = await runCli(["affected", "src/store/client.ts", "--json"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(r.exitCode).toBe(0);
    const rows = JSON.parse(r.out) as Array<{ test_path: string }>;
    expect(rows.map((row) => row.test_path)).toEqual(["test/use-db.test.ts"]);
  }, 180_000);

  it("picks node conditions over default in imports, in declared order", async () => {
    const root = tempRoot("affected-conditions");
    for (const dir of ["src", "test"]) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        imports: {
          "#cfg": {
            default: "./src/cfg.browser.ts",
            node: "./src/cfg.node.ts",
          },
        },
      }),
    );
    writeFileSync(
      join(root, "src/cfg.browser.ts"),
      "export const cfg = 'browser';\n",
    );
    writeFileSync(
      join(root, "src/cfg.node.ts"),
      "export const cfg = 'node';\n",
    );
    writeFileSync(
      join(root, "src/uses-cfg.ts"),
      'import { cfg } from "#cfg";\nexport const usesCfg = cfg;\n',
    );
    writeFileSync(
      join(root, "test/uses-cfg.test.ts"),
      'import { usesCfg } from "../src/uses-cfg";\nvoid usesCfg;\n',
    );
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);
    rmSync(join(root, "src/cfg.node.ts"));

    const r = await runCli(["affected", "src/cfg.node.ts", "--json"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(r.exitCode).toBe(0);
    const rows = JSON.parse(r.out) as Array<{ test_path: string }>;
    expect(rows.map((row) => row.test_path)).toEqual(["test/uses-cfg.test.ts"]);
  }, 180_000);

  it("expands # specifiers through tsconfig paths when imports has no entry", async () => {
    const root = tempRoot("affected-hash-paths");
    for (const dir of ["src", "test"]) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    writeFileSync(join(root, "package.json"), "{}\n");
    writeFileSync(
      join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: { "#/*": ["./src/*"] },
        },
      }),
    );
    writeFileSync(join(root, "src/config.ts"), "export const config = 1;\n");
    writeFileSync(
      join(root, "src/uses-config.ts"),
      'import { config } from "#/config";\nexport const usesConfig = config;\n',
    );
    writeFileSync(
      join(root, "test/uses-config.test.ts"),
      'import { usesConfig } from "../src/uses-config";\nvoid usesConfig;\n',
    );
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);
    rmSync(join(root, "src/config.ts"));

    const r = await runCli(["affected", "src/config.ts", "--json"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(r.exitCode).toBe(0);
    const rows = JSON.parse(r.out) as Array<{ test_path: string }>;
    expect(rows.map((row) => row.test_path)).toEqual([
      "test/uses-config.test.ts",
    ]);
    expect(r.err).not.toContain("may be incomplete");
  }, 180_000);

  it("matches a builtin name shadowed by baseUrl to the project file", async () => {
    const root = tempRoot("affected-builtin-shadow");
    for (const dir of ["src", "test"]) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    writeFileSync(join(root, "package.json"), "{}\n");
    writeFileSync(
      join(root, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { baseUrl: "src" } }),
    );
    writeFileSync(join(root, "src/path.ts"), "export const join = () => '';\n");
    writeFileSync(
      join(root, "src/uses-path.ts"),
      'import { join } from "path";\nexport const usesPath = join;\n',
    );
    writeFileSync(
      join(root, "test/uses-path.test.ts"),
      'import { usesPath } from "../src/uses-path";\nvoid usesPath;\n',
    );
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);
    rmSync(join(root, "src/path.ts"));

    const r = await runCli(["affected", "src/path.ts", "--json"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(r.exitCode).toBe(0);
    const rows = JSON.parse(r.out) as Array<{ test_path: string }>;
    expect(rows.map((row) => row.test_path)).toEqual([
      "test/uses-path.test.ts",
    ]);
    expect(r.err).not.toContain("may be incomplete");
  }, 180_000);

  it("expands workspace exports pattern keys for subpaths", async () => {
    const root = tempRoot("affected-exports-pattern");
    const write = (relPath: string, text: string): void => {
      const path = join(root, relPath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, "utf8");
    };
    write(
      "package.json",
      JSON.stringify({ name: "ws", workspaces: ["packages/*"] }),
    );
    write(
      "packages/core/package.json",
      JSON.stringify({
        name: "@org/core",
        exports: { "./*": "./src/*.ts" },
      }),
    );
    write("packages/core/src/foo.ts", "export const foo = 1;\n");
    write("packages/app/package.json", JSON.stringify({ name: "@org/app" }));
    write(
      "packages/app/src/main.ts",
      'import { foo } from "@org/core/foo";\nexport const main = foo;\n',
    );
    write(
      "packages/app/src/main.test.ts",
      'import { main } from "./main";\nvoid main;\n',
    );
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);
    rmSync(join(root, "packages/core/src/foo.ts"));

    const r = await runCli(["affected", "packages/core/src/foo.ts", "--json"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(r.exitCode).toBe(0);
    const rows = JSON.parse(r.out) as Array<{ test_path: string }>;
    expect(rows.map((row) => row.test_path)).toEqual([
      "packages/app/src/main.test.ts",
    ]);
  }, 180_000);

  it("reaches the old importers of a committed rename with --changed-since", async () => {
    const root = tempRoot("affected-rename");
    writeFileSync(join(root, "package.json"), "{}\n");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src/a.ts"), "export const a = 1;\n");
    writeFileSync(
      join(root, "src/b.ts"),
      'import { a } from "./a";\nexport const b = a;\n',
    );
    writeFileSync(
      join(root, "src/b.test.ts"),
      'import { b } from "./b";\nvoid b;\n',
    );
    const git = (args: string[]): void => {
      execFileSync("git", args, { cwd: root, stdio: "ignore" });
    };
    git(["init", "-q"]);
    git(["config", "user.email", "t@example.com"]);
    git(["config", "user.name", "T"]);
    git(["add", "-A"]);
    git(["commit", "-qm", "one"]);
    git(["mv", "src/a.ts", "src/a2.ts"]);
    git(["commit", "-qm", "two"]);

    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);

    const r = await runCli(
      ["affected", "--changed-since", "HEAD~1", "--json"],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(r.exitCode).toBe(0);
    const rows = JSON.parse(r.out) as Array<{ test_path: string }>;
    expect(rows.map((row) => row.test_path)).toEqual(["src/b.test.ts"]);
  }, 180_000);
});

describe("codemap affected — test_glob_only", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const dir of roots) rmSync(dir, { recursive: true, force: true });
  });

  function priceRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), "codemap-affected-globonly-"));
    const write = (relPath: string, text: string): void => {
      const path = join(dir, relPath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, "utf8");
    };
    write("package.json", '{"name":"helper"}\n');
    write("src/price.ts", "export const price = 1;\n");
    write(
      "test/price-contract.ts",
      'import { price } from "../src/price";\nimport { test } from "bun:test";\nexport function contract() { test("c", () => { price; }); }\n',
    );
    write(
      "test/price.test.ts",
      'import { contract } from "./price-contract";\ncontract();\n',
    );
    roots.push(dir);
    return dir;
  }

  async function affectedPaths(
    root: string,
    args: string[],
  ): Promise<string[]> {
    const r = await runCli(["affected", "src/price.ts", ...args, "--json"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(r.exitCode).toBe(0);
    const rows = JSON.parse(r.out) as Array<{ test_path: string }>;
    return rows.map((row) => row.test_path);
  }

  it("keeps test_suites files by default when a glob is set", async () => {
    const root = priceRoot();
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);
    expect(
      await affectedPaths(root, ["--params", "test_glob=*.test.ts"]),
    ).toEqual(["test/price-contract.ts", "test/price.test.ts"]);
  }, 180_000);

  it("returns only glob-matched files with test_glob_only=true", async () => {
    const root = priceRoot();
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);
    expect(
      await affectedPaths(root, [
        "--params",
        "test_glob=*.test.ts,test_glob_only=true",
      ]),
    ).toEqual(["test/price.test.ts"]);
  }, 180_000);

  it("returns only glob-matched files with --test-glob-only and no glob", async () => {
    const root = priceRoot();
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);
    expect(await affectedPaths(root, ["--test-glob-only"])).toEqual([
      "test/price.test.ts",
    ]);
  }, 180_000);

  it("covers every indexed script extension in the default suffixes", async () => {
    const root = priceRoot();
    const write = (relPath: string, text: string): void => {
      const path = join(root, relPath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, "utf8");
    };
    write(
      "test/price.test.mjs",
      'import { price } from "../src/price";\nimport { test } from "bun:test";\ntest("p", () => { price; });\n',
    );
    write(
      "test/price.spec.cts",
      'import { price } from "../src/price";\nimport { test } from "bun:test";\ntest("p", () => { price; });\n',
    );
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);

    expect(await affectedPaths(root, ["--test-glob-only"])).toEqual([
      "test/price.spec.cts",
      "test/price.test.mjs",
      "test/price.test.ts",
    ]);
    // With the option off the same files arrive through test_suites, and
    // the contract helper stays.
    expect(await affectedPaths(root, [])).toEqual([
      "test/price-contract.ts",
      "test/price.spec.cts",
      "test/price.test.mjs",
      "test/price.test.ts",
    ]);
  }, 180_000);

  it("counts the newer suffixes only with test_glob_only on", async () => {
    const root = priceRoot();
    const write = (relPath: string, text: string): void => {
      const path = join(root, relPath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, "utf8");
    };
    // No test() call: not an indexed suite, so only a suffix glob can match.
    write(
      "test/plain.test.mjs",
      'import { price } from "../src/price";\nexport const plain = price;\n',
    );
    write(
      "test/plain.test.ts",
      'import { price } from "../src/price";\nexport const plain = price;\n',
    );
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);

    // Option off: the .ts suffix matches as before, the .mjs one does not.
    expect(await affectedPaths(root, [])).toContain("test/plain.test.ts");
    expect(await affectedPaths(root, [])).not.toContain("test/plain.test.mjs");
    // Option on: both suffixes count.
    const globOnly = await affectedPaths(root, ["--test-glob-only"]);
    expect(globOnly).toContain("test/plain.test.mjs");
    expect(globOnly).toContain("test/plain.test.ts");
  }, 180_000);

  it("honours test_glob_only as a bare recipe param", async () => {
    const root = priceRoot();
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);
    const r = await runCli(
      [
        "query",
        "--recipe",
        "affected-tests",
        "--params",
        "changed_files=src/price.ts,test_glob_only=true",
        "--json",
      ],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(r.exitCode).toBe(0);
    const rows = JSON.parse(r.out) as Array<{ test_path: string }>;
    expect(rows.map((row) => row.test_path)).toEqual(["test/price.test.ts"]);
  }, 180_000);
});

describe("codemap affected — own-package name imports", () => {
  const ownRoots: string[] = [];
  afterAll(() => {
    for (const dir of ownRoots) rmSync(dir, { recursive: true, force: true });
  });

  function ownRoot(libPackageJson: string, symlink: boolean): string {
    const root = mkdtempSync(join(tmpdir(), "codemap-affected-own-"));
    ownRoots.push(root);
    const write = (relPath: string, text: string): void => {
      const path = join(root, relPath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, "utf8");
    };
    write(
      "package.json",
      JSON.stringify({ private: true, workspaces: ["packages/*"] }),
    );
    write("packages/lib/package.json", libPackageJson);
    write("packages/lib/src/index.ts", "export const hello = 1;\n");
    write("packages/lib/dist/index.js", "export const hello = 1;\n");
    write(
      "packages/app/package.json",
      JSON.stringify({
        name: "app",
        dependencies: { "@me/lib": "*", "left-pad": "^1.0.0" },
      }),
    );
    write(
      "packages/app/src/a.test.ts",
      'import { hello } from "@me/lib";\nimport { test } from "bun:test";\ntest("x", () => { hello; });\n',
    );
    if (symlink) {
      mkdirSync(join(root, "node_modules", "@me"), { recursive: true });
      symlinkSync(
        join(root, "packages", "lib"),
        join(root, "node_modules", "@me", "lib"),
        "junction",
      );
    }
    return root;
  }

  const DIST_LIB = JSON.stringify({
    name: "@me/lib",
    main: "./dist/index.js",
  });

  it("says unresolved, naming the package, when its entry is dist output", async () => {
    const root = ownRoot(DIST_LIB, true);
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);

    const r = await runCli(
      ["affected", "packages/lib/src/index.ts", "--json", "--with-summary"],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(r.exitCode).toBe(0);
    const parsed = JSON.parse(r.out) as {
      matches: unknown[];
      summary: { terminated_by: string; warnings?: string[] };
    };
    expect(parsed.summary.terminated_by).toBe("unresolved");
    expect(r.err).toContain("@me/lib");
    expect(r.err).toContain("may be incomplete");
    expect(parsed.summary.warnings?.[0]).toContain("@me/lib");
  }, 180_000);

  it("says unresolved with no index yet", async () => {
    const root = ownRoot(DIST_LIB, false);
    const r = await runCli(
      ["affected", "packages/lib/src/index.ts", "--json", "--with-summary"],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(r.exitCode).toBe(0);
    const parsed = JSON.parse(r.out) as {
      summary: { terminated_by: string };
    };
    expect(parsed.summary.terminated_by).toBe("unresolved");
    expect(r.err).toContain("@me/lib");
  }, 180_000);

  it("says unresolved under --test-glob-only and for a deleted file", async () => {
    const root = ownRoot(DIST_LIB, true);
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);

    const globOnly = await runCli(
      [
        "affected",
        "packages/lib/src/index.ts",
        "--test-glob-only",
        "--json",
        "--with-summary",
      ],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(globOnly.exitCode).toBe(0);
    expect(JSON.parse(globOnly.out).summary.terminated_by).toBe("unresolved");
    expect(globOnly.err).toContain("@me/lib");

    rmSync(join(root, "packages/lib/src/index.ts"));
    const deleted = await runCli(
      ["affected", "packages/lib/src/index.ts", "--json", "--with-summary"],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(deleted.exitCode).toBe(0);
    expect(JSON.parse(deleted.out).summary.terminated_by).toBe("unresolved");
    expect(deleted.err).toContain("@me/lib");
  }, 180_000);

  it("stays scoped and agrees with the full run, also on a second call", async () => {
    const root = ownRoot(DIST_LIB, true);
    const args = [
      "affected",
      "packages/lib/src/index.ts",
      "--json",
      "--with-summary",
    ];
    const first = await runCli(args, { env: { CODEMAP_ROOT: root } });
    expect(first.exitCode).toBe(0);
    const firstParsed = JSON.parse(first.out) as {
      matches: unknown[];
      summary: { terminated_by: string; coverage: { coverage: string } };
    };
    expect(firstParsed.summary.coverage.coverage).toBe("partial");
    expect(firstParsed.summary.terminated_by).toBe("unresolved");
    expect(firstParsed.matches).toEqual([]);

    const second = await runCli(args, { env: { CODEMAP_ROOT: root } });
    expect(second.exitCode).toBe(0);
    const secondParsed = JSON.parse(second.out) as typeof firstParsed;
    expect(secondParsed.summary.terminated_by).toBe("unresolved");
    expect(secondParsed.matches).toEqual(firstParsed.matches);
    const warningOf = (err: string): string =>
      err
        .split("\n")
        .filter((line) => line.includes("may be incomplete"))
        .join("\n");
    expect(warningOf(second.err)).toBe(warningOf(first.err));
    expect(warningOf(first.err)).toContain("@me/lib");

    // The full-index answer matches the scoped one on tests and wording.
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);
    const full = await runCli(args, { env: { CODEMAP_ROOT: root } });
    expect(full.exitCode).toBe(0);
    const fullParsed = JSON.parse(full.out) as typeof firstParsed;
    expect(fullParsed.summary.terminated_by).toBe("unresolved");
    expect(fullParsed.matches).toEqual(firstParsed.matches);
    expect(warningOf(full.err)).toBe(warningOf(first.err));
  }, 180_000);

  it("says unresolved when a custom condition hides the source entry", async () => {
    const root = ownRoot(
      JSON.stringify({
        name: "@me/lib",
        exports: {
          ".": { custom: "./src/index.ts", default: "./dist/index.js" },
        },
      }),
      true,
    );
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);

    const r = await runCli(
      ["affected", "packages/lib/src/index.ts", "--json", "--with-summary"],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.out).summary.terminated_by).toBe("unresolved");
    expect(r.err).toContain("@me/lib");
  }, 180_000);

  it("stays exhausted when the package entry is its source", async () => {
    const root = ownRoot(
      JSON.stringify({
        name: "@me/lib",
        exports: { ".": "./src/index.ts" },
      }),
      true,
    );
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);

    const r = await runCli(
      ["affected", "packages/lib/src/index.ts", "--json", "--with-summary"],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(r.exitCode).toBe(0);
    const parsed = JSON.parse(r.out) as {
      matches: Array<{ test_path: string }>;
      summary: { terminated_by: string };
    };
    expect(parsed.matches.map((row) => row.test_path)).toEqual([
      "packages/app/src/a.test.ts",
    ]);
    expect(parsed.summary.terminated_by).toBe("exhausted");
    expect(r.err).not.toContain("may be incomplete");
  }, 180_000);

  it("says unresolved for a self-name import mapped to dist", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-affected-self-"));
    ownRoots.push(root);
    const write = (relPath: string, text: string): void => {
      const path = join(root, relPath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, "utf8");
    };
    write(
      "package.json",
      JSON.stringify({
        name: "selfpkg",
        exports: { "./sub": "./dist/sub.js" },
      }),
    );
    write("src/sub.ts", "export const sub = 1;\n");
    write("dist/sub.js", "export const sub = 1;\n");
    write(
      "src/uses.ts",
      'import { sub } from "selfpkg/sub";\nexport const uses = sub;\n',
    );
    write(
      "test/uses.test.ts",
      'import { uses } from "../src/uses";\nvoid uses;\n',
    );
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);

    const r = await runCli(
      ["affected", "src/sub.ts", "--json", "--with-summary"],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(r.exitCode).toBe(0);
    const parsed = JSON.parse(r.out) as {
      summary: { terminated_by: string };
    };
    expect(parsed.summary.terminated_by).toBe("unresolved");
    expect(r.err).toContain("selfpkg");
  }, 180_000);

  it("stays exhausted when the importer reaches the source relatively and an npm dep is imported", async () => {
    const root = ownRoot(DIST_LIB, false);
    writeFileSync(
      join(root, "packages/app/src/a.test.ts"),
      'import { hello } from "../../lib/src/index";\nimport pad from "left-pad";\nimport { test } from "bun:test";\ntest("x", () => { hello; pad; });\n',
    );
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);

    const r = await runCli(
      ["affected", "packages/lib/src/index.ts", "--json", "--with-summary"],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(r.exitCode).toBe(0);
    const parsed = JSON.parse(r.out) as {
      matches: Array<{ test_path: string }>;
      summary: { terminated_by: string };
    };
    expect(parsed.matches.map((row) => row.test_path)).toEqual([
      "packages/app/src/a.test.ts",
    ]);
    expect(parsed.summary.terminated_by).toBe("exhausted");
    expect(r.err).not.toContain("may be incomplete");
  }, 180_000);
});

describe("codemap affected — testReads", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const dir of roots) rmSync(dir, { recursive: true, force: true });
  });

  const SCAN_ROW = {
    test_path: "test/source-scan.test.ts",
    impact_depth: 1,
    actions: [
      {
        type: "run-affected-tests",
        description:
          "Test file paths only — CI composes the exit policy and runner command.",
      },
    ],
  };

  function readsRoot(testReads: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), "codemap-affected-reads-"));
    const write = (relPath: string, text: string): void => {
      const path = join(dir, relPath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, "utf8");
    };
    write("package.json", '{"name":"reads"}\n');
    write("src/price.ts", "export const price = 1;\n");
    write(
      "test/source-scan.test.ts",
      'import { test, expect } from "bun:test";\nimport { readFileSync } from "node:fs";\ntest("no TODO", () => { expect(readFileSync("src/price.ts", "utf8")).not.toContain("TODO"); });\n',
    );
    write("fixtures/data.json", '{"price":1}\n');
    if (testReads !== null) {
      write(".codemap/config.json", `${JSON.stringify({ testReads })}\n`);
    }
    roots.push(dir);
    return dir;
  }

  const VALID_READS = [
    {
      test: "test/source-scan.test.ts",
      globs: ["src/**", "fixtures/**"],
    },
  ];

  it("selects a test that reads the changed file, with a full index", async () => {
    const root = readsRoot(VALID_READS);
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);
    const r = await runCli(["affected", "src/price.ts", "--json"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.out)).toEqual([SCAN_ROW]);
  }, 180_000);

  it("selects it without any index, and for an unindexed changed file", async () => {
    const root = readsRoot(VALID_READS);
    const byPath = await runCli(["affected", "src/price.ts", "--json"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(byPath.exitCode).toBe(0);
    expect(JSON.parse(byPath.out)).toEqual([SCAN_ROW]);
    expect(byPath.err).toContain("Index coverage: partial");

    const byFixture = await runCli(
      ["affected", "fixtures/data.json", "--json"],
      {
        env: { CODEMAP_ROOT: root },
      },
    );
    expect(byFixture.exitCode).toBe(0);
    expect(JSON.parse(byFixture.out)).toEqual([SCAN_ROW]);
  }, 180_000);

  it("selects it for a deleted changed file, and through --stdin", async () => {
    const root = readsRoot(VALID_READS);
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);
    rmSync(join(root, "src", "price.ts"));
    const deleted = await runCli(["affected", "src/price.ts", "--json"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(deleted.exitCode).toBe(0);
    expect(JSON.parse(deleted.out)).toEqual([SCAN_ROW]);

    const stdin = await runCli(["affected", "--stdin", "--json"], {
      env: { CODEMAP_ROOT: root },
      stdin: "fixtures/data.json\n",
    });
    expect(stdin.exitCode).toBe(0);
    expect(JSON.parse(stdin.out)).toEqual([SCAN_ROW]);
  }, 180_000);

  it("returns [] without the declaration", async () => {
    const root = readsRoot(null);
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);
    const r = await runCli(["affected", "src/price.ts", "--json"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.out)).toEqual([]);
  }, 180_000);

  it("warns, without failing, for entries that match nothing", async () => {
    const root = readsRoot([
      { test: "test/missing.test.ts", globs: ["nope/**"] },
    ]);
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);
    const r = await runCli(
      ["affected", "src/price.ts", "--json", "--with-summary"],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.out).matches).toEqual([]);
    expect(r.err).toContain("testReads");
    expect(r.err).toContain("test/missing.test.ts");
    const summary = JSON.parse(r.out).summary as {
      warnings?: string[];
    };
    expect(summary.warnings).toHaveLength(2);
    expect(summary.warnings?.[0]).toContain("test/missing.test.ts");
    expect(summary.warnings?.[1]).toContain("nope/**");
  }, 180_000);

  it("does not warn when a glob matches a non-indexed file on disk", async () => {
    const root = readsRoot([
      { test: "test/source-scan.test.ts", globs: ["db/**/*.sql"] },
    ]);
    const write = (relPath: string, text: string): void => {
      const path = join(root, relPath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, "utf8");
    };
    write("db/new/seed.sql", "INSERT INTO t VALUES (1);\n");

    const bySql = await runCli(["affected", "db/new/seed.sql", "--json"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(bySql.exitCode).toBe(0);
    expect(JSON.parse(bySql.out)).toEqual([SCAN_ROW]);
    expect(bySql.err).not.toContain("matches no file");

    // The glob matches on disk, so an unrelated change warns about nothing.
    const unrelated = await runCli(["affected", "src/price.ts", "--json"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(unrelated.exitCode).toBe(0);
    expect(unrelated.err).not.toContain("matches no file");
    expect(unrelated.err).not.toContain("test file not found");
  }, 180_000);

  it("does not warn for a glob that matched the changed (deleted) file", async () => {
    const root = readsRoot([
      { test: "test/source-scan.test.ts", globs: ["gone-dir/**"] },
    ]);
    const r = await runCli(["affected", "gone-dir/x.sql", "--json"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.out)).toEqual([SCAN_ROW]);
    expect(r.err).not.toContain("matches no file");
  }, 180_000);

  it("warns and withholds the row when the declared test does not exist", async () => {
    const root = readsRoot([{ test: "test/gone.test.ts", globs: ["src/**"] }]);
    const r = await runCli(["affected", "src/price.ts", "--json"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.out)).toEqual([]);
    expect(r.err).toContain("test/gone.test.ts");
    expect(r.err).toContain("test file not found");
  }, 180_000);

  it("applies test_glob and test_glob_only to declared tests", async () => {
    const root = readsRoot(VALID_READS);
    const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(idx.exitCode).toBe(0);

    const globbed = await runCli(
      ["affected", "src/price.ts", "--params", "test_glob=*.spec.ts", "--json"],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(globbed.exitCode).toBe(0);
    expect(JSON.parse(globbed.out)).toEqual([]);

    const globOnly = await runCli(
      ["affected", "src/price.ts", "--test-glob-only", "--json"],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(globOnly.exitCode).toBe(0);
    expect(JSON.parse(globOnly.out)).toEqual([SCAN_ROW]);

    // A declared test without a test suffix drops out under test_glob_only.
    writeFileSync(
      join(root, "test", "helper-scan.ts"),
      'import { readFileSync } from "node:fs";\nvoid readFileSync;\n',
    );
    writeFileSync(
      join(root, ".codemap", "config.json"),
      `${JSON.stringify({
        testReads: [{ test: "test/helper-scan.ts", globs: ["src/**"] }],
      })}\n`,
    );
    const helper = await runCli(
      ["affected", "src/price.ts", "--test-glob-only", "--json"],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(helper.exitCode).toBe(0);
    expect(JSON.parse(helper.out)).toEqual([]);
  }, 180_000);

  it("reaches a new file in a wholly untracked folder with --changed-since", async () => {
    const root = readsRoot([
      { test: "test/source-scan.test.ts", globs: ["db/**/*.sql"] },
    ]);
    const git = (args: string[]): void => {
      execFileSync("git", args, { cwd: root, stdio: "ignore" });
    };
    git(["init", "-q"]);
    git(["config", "user.email", "t@example.com"]);
    git(["config", "user.name", "T"]);
    git(["add", "-A"]);
    git(["commit", "-qm", "one"]);
    mkdirSync(join(root, "db", "new"), { recursive: true });
    writeFileSync(join(root, "db", "new", "seed.sql"), "SELECT 1;\n");

    const r = await runCli(["affected", "--changed-since", "HEAD", "--json"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.out)).toEqual([SCAN_ROW]);
  }, 180_000);

  it("does not count a withheld declared test in the summary depth", async () => {
    const root = readsRoot([{ test: "test/gone.test.ts", globs: ["src/**"] }]);
    const r = await runCli(
      [
        "affected",
        "src/price.ts",
        "--json",
        "--with-summary",
        "--params",
        "max_depth=0",
      ],
      { env: { CODEMAP_ROOT: root } },
    );
    expect(r.exitCode).toBe(0);
    const summary = JSON.parse(r.out).summary as {
      max_depth_reached: number;
      terminated_by: string;
    };
    expect(summary.max_depth_reached).toBe(0);
    expect(summary.terminated_by).toBe("exhausted");
  }, 180_000);

  it("warns for broken entries with an empty change set", async () => {
    const root = readsRoot([
      { test: "test/missing.test.ts", globs: ["nope/**"] },
    ]);
    const r = await runCli(
      ["affected", "--stdin", "--json", "--with-summary"],
      { env: { CODEMAP_ROOT: root }, stdin: "" },
    );
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.out).matches).toEqual([]);
    expect(r.err).toContain("testReads");
    expect(r.err).toContain("test/missing.test.ts");
    const summary = JSON.parse(r.out).summary as { warnings?: string[] };
    expect(summary.warnings?.length).toBeGreaterThan(0);
  }, 180_000);

  it("refuses wrong testReads config with a clear message", async () => {
    const cases: Array<{ reads: unknown; needle: string }> = [
      {
        reads: [{ test: "/abs/x.test.ts", globs: ["src/**"] }],
        needle: "not absolute",
      },
      {
        reads: [{ test: "test/x.test.ts", globs: ["../outside/**"] }],
        needle: "..",
      },
      {
        reads: [{ test: "..\\outside\\x.test.ts", globs: ["src/**"] }],
        needle: "..",
      },
      {
        reads: [{ test: "  ", globs: ["src/**"] }],
        needle: "blank",
      },
      {
        reads: [{ test: "./", globs: ["src/**"] }],
        needle: "testReads",
      },
      {
        reads: [{ test: "test/x.test.ts", globs: ["src/[z-a]*"] }],
        needle: "GLOB",
      },
    ];
    for (const { reads, needle } of cases) {
      const root = readsRoot(reads);
      const r = await runCli(["affected", "src/price.ts", "--json"], {
        env: { CODEMAP_ROOT: root },
      });
      expect(r.exitCode).not.toBe(0);
      expect(`${r.out}${r.err}`).toContain(needle);
      expect(`${r.out}${r.err}`).toContain("testReads");
    }
  }, 240_000);
});

describe("codemap query --recipe — partial index coverage", () => {
  const chainA = "src/lib/base.ts";
  const chainB = "src/lib/other.ts";

  /** Run `affected-tests` through `codemap query` with the given flags. */
  async function queryAffected(
    root: string,
    changed: string,
    extraArgs: string[] = [],
  ): Promise<{ exitCode: number; out: string; err: string }> {
    return runCli(
      [
        "query",
        "--recipe",
        "affected-tests",
        "--params",
        `changed_files=${changed}`,
        "--json",
        ...extraArgs,
      ],
      { env: { CODEMAP_ROOT: root } },
    );
  }

  it("extends the partial index for a second anchor", async () => {
    const root = twoChainRoot();
    const first = await runCli(["affected", chainA, "--json"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(first.exitCode).toBe(0);
    expect(JSON.parse(first.out)).not.toEqual([]);
    expect(metaOf(root, "index_coverage")).toBe("partial");

    // Chain B is not covered by chain A's scoped run: the run extends the
    // index with B's plan instead of answering from unrelated coverage.
    const extended = await queryAffected(root, chainB);
    expect(extended.exitCode).toBe(0);
    expect(JSON.parse(extended.out)).not.toEqual([]);

    const full = await runCli(["--full"], { env: { CODEMAP_ROOT: root } });
    expect(full.exitCode).toBe(0);
    const fullAnswer = await queryAffected(root, chainB);
    expect(fullAnswer.exitCode).toBe(0);
    expect(JSON.parse(extended.out)).toEqual(JSON.parse(fullAnswer.out));
  }, 240_000);

  it("refuses a second anchor the partial index does not cover", async () => {
    const root = twoChainRoot();
    const first = await runCli(["affected", chainA, "--json"], {
      env: { CODEMAP_ROOT: root },
    });
    expect(first.exitCode).toBe(0);
    expect(metaOf(root, "index_coverage")).toBe("partial");

    const refused = await queryAffected(root, chainB, ["--no-auto-index"]);
    expect(refused.exitCode).toBe(1);
    const message = `${refused.out}${refused.err}`;
    expect(message).toMatch(/partial/i);
    expect(message).toContain(chainB);
    expect(message).toContain("codemap --full");
  }, 240_000);
});
