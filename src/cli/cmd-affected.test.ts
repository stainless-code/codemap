import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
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
