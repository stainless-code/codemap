import { describe, expect, spyOn, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { createCodemap } from "../api";
import * as churnIngest from "../application/churn-ingest";
import * as indexCoverage from "../application/index-coverage";
import { queryRows } from "../application/index-engine";
import {
  getQueryRecipeParams,
  getQueryRecipeSql,
} from "../application/query-recipes";
import { resolveRecipeParams } from "../application/recipe-params";
import { closeEphemeralDatabase, peekEphemeralDatabase } from "../db";
import { resetCodemapForTest } from "../runtime";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { tempDirs } from "../test-helpers/temp-dirs";
import { snapshotTree } from "../test-helpers/tree-snapshot";
import { bootstrapCodemap } from "./bootstrap-codemap";
import { parseQueryRest, runQueryCmd } from "./cmd-query";

const tempDir = tempDirs();

installCodemapTestTeardown();

const REPO_ROOT = join(import.meta.dir, "../..");

/** Copy `fixtures/minimal` into a temp dir (no index db, no lock). */
function fixtureCopy(): string {
  const dir = realpathSync(tempDir("codemap-ephemeral-"));
  cpSync(join(REPO_ROOT, "fixtures/minimal"), dir, {
    recursive: true,
    filter: (path) => !/[/\\]\.codemap[/\\](index\.db.*|.*\.lock)$/.test(path),
  });
  return dir;
}

/** Rows for param-free recipes plus ad-hoc SQL, as one comparable payload. */
function parityPayload(): {
  id: string;
  sql: string;
  bindValues: (string | number | null)[];
}[] {
  const cases: {
    id: string;
    recipe?: string;
    params?: string;
    sql?: string;
  }[] = [
    {
      id: "adhoc-symbols",
      sql: "SELECT name, kind, file_path FROM symbols ORDER BY file_path, name",
    },
    {
      id: "adhoc-imports",
      sql: "SELECT file_path, source FROM imports ORDER BY file_path, source",
    },
    { id: "recipe-fan-out", recipe: "fan-out" },
    { id: "recipe-index-summary", recipe: "index-summary" },
    { id: "recipe-deprecated-symbols", recipe: "deprecated-symbols" },
    {
      id: "recipe-untested-and-dead",
      recipe: "untested-and-dead",
      params: "row_limit=100",
    },
    { id: "recipe-circular-imports", recipe: "circular-imports" },
    { id: "recipe-duplicates", recipe: "duplicates" },
    { id: "recipe-boundary-violations", recipe: "boundary-violations" },
    {
      id: "recipe-find-symbol-definitions",
      recipe: "find-symbol-definitions",
      params: "name=usePermissions",
    },
    {
      id: "recipe-find-call-sites",
      recipe: "find-call-sites",
      params: "callee=fetchJson",
    },
  ];

  return cases.map((c) => {
    if (c.recipe === undefined) {
      return { id: c.id, sql: c.sql as string, bindValues: [] };
    }
    const sql = getQueryRecipeSql(c.recipe);
    if (sql === undefined) throw new Error(`missing recipe ${c.recipe}`);
    if (c.params === undefined) {
      return { id: c.id, sql, bindValues: [] };
    }
    const provided = Object.fromEntries(
      c.params
        .split(",")
        .filter(Boolean)
        .map((pair) => pair.split("=") as [string, string]),
    );
    const resolved = resolveRecipeParams({
      recipeId: c.recipe,
      declared: getQueryRecipeParams(c.recipe),
      provided,
    });
    if (!resolved.ok) throw new Error(resolved.error);
    return { id: c.id, sql, bindValues: resolved.values };
  });
}

async function runCli(
  args: string[],
): Promise<{ exitCode: number; out: string; err: string }> {
  const proc = Bun.spawn(
    [Bun.which("bun")!, join(import.meta.dir, "../index.ts"), ...args],
    {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const exitCode = await proc.exited;
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  return { exitCode, out, err };
}

describe("parseQueryRest --ephemeral", () => {
  test("parses --ephemeral with SQL", () => {
    const r = parseQueryRest(["query", "--ephemeral", "SELECT 1"]);
    expect(r.kind).toBe("run");
    if (r.kind !== "run") return;
    expect(r.ephemeral).toBe(true);
    expect(r.sql).toBe("SELECT 1");
  });

  test("parses --ephemeral with --recipe", () => {
    const r = parseQueryRest(["query", "--ephemeral", "-r", "fan-out"]);
    expect(r.kind).toBe("run");
    if (r.kind !== "run") return;
    expect(r.ephemeral).toBe(true);
    expect(r.recipeId).toBe("fan-out");
  });

  test("omits ephemeral when the flag is absent", () => {
    const r = parseQueryRest(["query", "SELECT 1"]);
    expect(r.kind).toBe("run");
    if (r.kind !== "run") return;
    expect("ephemeral" in r).toBe(false);
  });

  test.each([
    [["query", "--ephemeral", "--save-baseline", "-r", "fan-out"]],
    [["query", "--ephemeral", "--baseline=pre", "-r", "fan-out"]],
    [["query", "--ephemeral", "--baselines"]],
    [["query", "--ephemeral", "--drop-baseline", "pre"]],
    [["query", "--ephemeral", "--recipe", "fan-out", "--print-plan"]],
    [["query", "--ephemeral", "--print-sql", "fan-out"]],
    [["query", "--ephemeral", "--recipes-json"]],
    [["query", "--ephemeral", "--no-auto-index", "SELECT 1"]],
  ])("refuses %j", (argv) => {
    const r = parseQueryRest(argv);
    expect(r.kind).toBe("error");
    if (r.kind !== "error") return;
    expect(r.message).toContain("--ephemeral");
  });
});

describe("--ephemeral bootstrap", () => {
  test("leaves a drifted state dir untouched (gitignore + config reconciliation)", async () => {
    const root = fixtureCopy();
    const stateDir = join(root, ".codemap");
    // Drift both self-healing reconcilers: any write is a failure.
    writeFileSync(join(stateDir, ".gitignore"), "# hand written\n", "utf-8");
    const configPath = join(stateDir, "config.json");
    const drifted = `${JSON.stringify({ fts5: true, boundaries: [] }, null, 4)}\n`;
    writeFileSync(configPath, drifted, "utf-8");
    const before = snapshotTree(stateDir);

    await bootstrapCodemap({ root, configFile: undefined, ephemeral: true });

    expect(snapshotTree(stateDir)).toEqual(before);
    expect(readFileSync(configPath, "utf-8")).toBe(drifted);
    rmSync(root, { recursive: true, force: true });
  });

  test("creates no state dir when none exists", async () => {
    const root = fixtureCopy();
    rmSync(join(root, ".codemap"), { recursive: true, force: true });

    await bootstrapCodemap({ root, configFile: undefined, ephemeral: true });
    const { ensureEphemeralIndex } = await import("../application/ephemeral");
    await ensureEphemeralIndex();

    expect(existsSync(join(root, ".codemap"))).toBe(false);
    closeEphemeralDatabase();
    rmSync(root, { recursive: true, force: true });
  });
});

describe("--ephemeral parity and no writes", () => {
  test("rows match a normal run and nothing under the state dir changes", async () => {
    const root = fixtureCopy();
    const stateDir = join(root, ".codemap");

    const persistent = await createCodemap({ root });
    await persistent.index({ mode: "full", quiet: true });
    const expected = parityPayload().map((c) => ({
      id: c.id,
      rows: queryRows(c.sql, c.bindValues) as unknown[],
    }));
    expect(expected.some((c) => c.rows.length > 0)).toBe(true);

    const afterPersistent = snapshotTree(stateDir);
    expect(Object.keys(afterPersistent)).toContain("index.db");

    // The CLI runs the two halves in separate processes (`query` then
    // `query --ephemeral`), and the mode cannot change inside one: reset the
    // runtime between them for the same effect here.
    resetCodemapForTest();
    const ephemeral = await createCodemap({ root, ephemeral: true });
    expect(ephemeral.databasePath).toBe(":memory:");
    const actual: { id: string; rows: unknown[] }[] = [];
    for (const c of parityPayload()) {
      actual.push({
        id: c.id,
        // `queryAsync` is the public API and takes no binds; parametrised
        // recipes go through the shared readonly query seam the CLI uses.
        rows:
          c.bindValues.length === 0
            ? (await ephemeral.queryAsync(c.sql)).rows
            : queryRows(c.sql, c.bindValues),
      });
    }

    expect(actual.map((c) => c.id)).toEqual(expected.map((c) => c.id));
    for (const [i, c] of actual.entries()) {
      expect({ id: c.id, rows: c.rows }).toEqual(expected[i]);
    }

    expect(snapshotTree(stateDir)).toEqual(afterPersistent);
    closeEphemeralDatabase();
    rmSync(root, { recursive: true, force: true });
  }, 120_000);

  test("indexes current sources instead of reading the persistent index", async () => {
    const root = fixtureCopy();
    const persistent = await createCodemap({ root });
    await persistent.index({ mode: "full", quiet: true });

    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "src/ephemeral-probe.ts"),
      "export function ephemeralProbe() {\n  return 1;\n}\n",
      "utf-8",
    );

    const sql =
      "SELECT name, file_path FROM symbols WHERE name = 'ephemeralProbe'";
    const stale = queryRows(sql) as unknown[];
    expect(stale).toEqual([]);

    // Separate processes for the CLI halves; see the parity test above.
    resetCodemapForTest();
    const ephemeral = await createCodemap({ root, ephemeral: true });
    const fresh = (await ephemeral.queryAsync(sql)).rows;
    expect(fresh).toEqual([
      { name: "ephemeralProbe", file_path: "src/ephemeral-probe.ts" },
    ]);

    closeEphemeralDatabase();
    rmSync(root, { recursive: true, force: true });
  }, 120_000);

  test("rebuilds the in-memory index after close()", async () => {
    const root = fixtureCopy();
    const ephemeral = await createCodemap({ root, ephemeral: true });
    const sql = "SELECT COUNT(*) AS n FROM symbols";
    const before = (await ephemeral.queryAsync(sql)).rows;
    ephemeral.close();
    const after = (await ephemeral.queryAsync(sql)).rows;
    expect(after).toEqual(before);

    ephemeral.close();
    rmSync(root, { recursive: true, force: true });
  }, 120_000);
});

describe("codemap query --ephemeral (CLI)", () => {
  test("answers recipe rows and writes nothing", async () => {
    const root = fixtureCopy();
    const stateDir = join(root, ".codemap");

    const indexed = await runCli(["--root", root]);
    expect(indexed.exitCode).toBe(0);
    const expected = await runCli([
      "--root",
      root,
      "query",
      "--json",
      "--recipe",
      "fan-out",
    ]);
    expect(expected.exitCode).toBe(0);
    expect(JSON.parse(expected.out)).not.toEqual([]);

    const before = snapshotTree(stateDir);
    const ephemeral = await runCli([
      "--root",
      root,
      "query",
      "--json",
      "--ephemeral",
      "--recipe",
      "fan-out",
    ]);
    expect(ephemeral.exitCode).toBe(0);
    expect(ephemeral.out).toBe(expected.out);
    expect(ephemeral.err).toContain("in memory");
    expect(snapshotTree(stateDir)).toEqual(before);

    rmSync(root, { recursive: true, force: true });
  }, 180_000);

  test("works on a checkout that was never indexed", async () => {
    const root = fixtureCopy();
    rmSync(join(root, ".codemap/index.db"), { force: true });
    const run = await runCli([
      "--root",
      root,
      "query",
      "--json",
      "--ephemeral",
      "SELECT COUNT(*) AS n FROM files",
    ]);
    expect(run.exitCode).toBe(0);
    const rows = JSON.parse(run.out) as { n: number }[];
    expect(rows[0]?.n).toBeGreaterThan(0);
    expect(existsSync(join(root, ".codemap/index.db"))).toBe(false);
    expect(existsSync(join(root, ".codemap/index.db-wal"))).toBe(false);
    expect(existsSync(join(root, ".codemap/index.db-shm"))).toBe(false);
    expect(existsSync(join(root, ".codemap/index.lock"))).toBe(false);
    rmSync(root, { recursive: true, force: true });
  }, 180_000);

  test("does not leave a partial in-memory index for the next query", async () => {
    const root = fixtureCopy();
    const churn = spyOn(churnIngest, "refreshFileChurn");
    const log = spyOn(console, "log").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      await runQueryCmd({
        root,
        configFile: undefined,
        sql: getQueryRecipeSql("find-symbol-definitions")!,
        recipeId: "find-symbol-definitions",
        recipeParams: { name: "ProductCard" },
        json: true,
        ephemeral: true,
      });
      expect(String(log.mock.calls[0]?.[0])).toContain("ProductCard");
      expect(error.mock.calls.join("\n")).toContain("Index coverage: partial");
      expect(churn).not.toHaveBeenCalled();
    } finally {
      churn.mockRestore();
      log.mockRestore();
      error.mockRestore();
    }
    expect(peekEphemeralDatabase()).toBeNull();
    const cm = await createCodemap({ root, ephemeral: true });
    const { rows } = await cm.queryAsync("SELECT COUNT(*) AS n FROM files");
    expect(rows).toEqual([{ n: 59 }]);
    cm.close();
    rmSync(root, { recursive: true, force: true });
  }, 120_000);

  test("writes nothing when indexing stops halfway", async () => {
    const root = fixtureCopy();
    const before = snapshotTree(root);
    const log = spyOn(console, "log").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    const mark = spyOn(indexCoverage, "markPartialCoverage").mockImplementation(
      () => {
        throw new Error("stopped halfway");
      },
    );
    const exitCode = process.exitCode;
    try {
      await runQueryCmd({
        root,
        configFile: undefined,
        sql: getQueryRecipeSql("find-symbol-definitions")!,
        recipeId: "find-symbol-definitions",
        recipeParams: { name: "ProductCard" },
        json: true,
        ephemeral: true,
      });
      expect(log.mock.calls).toEqual([['{"error":"stopped halfway"}']]);
    } finally {
      process.exitCode = exitCode ?? 0;
      mark.mockRestore();
      log.mockRestore();
      error.mockRestore();
    }
    expect(peekEphemeralDatabase()).toBeNull();
    expect(snapshotTree(root)).toEqual(before);
    rmSync(root, { recursive: true, force: true });
  }, 120_000);

  test("still builds its in-memory index when user config sets autoIndex: false", async () => {
    const root = fixtureCopy();
    const configPath = join(root, ".codemap/config.json");
    const existing = JSON.parse(readFileSync(configPath, "utf-8")) as Record<
      string,
      unknown
    >;
    writeFileSync(
      configPath,
      `${JSON.stringify({ ...existing, autoIndex: false }, null, 2)}\n`,
      "utf-8",
    );
    const run = await runCli([
      "--root",
      root,
      "query",
      "--json",
      "--ephemeral",
      "SELECT COUNT(*) AS n FROM files",
    ]);
    expect(run.exitCode).toBe(0);
    const rows = JSON.parse(run.out) as { n: number }[];
    expect(rows[0]?.n).toBeGreaterThan(0);
    rmSync(root, { recursive: true, force: true });
  }, 180_000);

  test("refuses to compose with a baseline write", async () => {
    const root = fixtureCopy();
    const run = await runCli([
      "--root",
      root,
      "query",
      "--json",
      "--ephemeral",
      "--save-baseline",
      "-r",
      "fan-out",
    ]);
    expect(run.exitCode).toBe(1);
    expect(run.out).toContain("--ephemeral");
    rmSync(root, { recursive: true, force: true });
  }, 120_000);
});

describe("--ephemeral argument validation order", () => {
  test("an ambient ephemeral run builds and closes without the flag in opts", async () => {
    const root = fixtureCopy();
    const stateDir = join(root, ".codemap");
    const stdout: string[] = [];
    const stderr: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    const originalExitCode = process.exitCode;
    let exitCode: typeof process.exitCode;
    console.log = (...args: unknown[]) => {
      stdout.push(args.map((arg) => String(arg)).join(" "));
    };
    console.error = (...args: unknown[]) => {
      stderr.push(args.map((arg) => String(arg)).join(" "));
    };
    try {
      // The runtime is ephemeral (a library caller bootstrapped it that way)
      // while `opts.ephemeral` is absent: the run must key off the mode, not
      // the flag, or it never builds the in-memory index it is about to read.
      await bootstrapCodemap({ root, configFile: undefined, ephemeral: true });
      const before = snapshotTree(stateDir);
      process.exitCode = 0;
      await runQueryCmd({
        root,
        configFile: undefined,
        sql: "SELECT COUNT(*) AS n FROM files",
        json: true,
      });
      exitCode = process.exitCode;
      expect(snapshotTree(stateDir)).toEqual(before);
    } finally {
      console.log = originalLog;
      console.error = originalError;
      // Bun ignores `process.exitCode = undefined`, so restore an absent
      // value as 0 or this run's failure leaks into the test process.
      process.exitCode = originalExitCode ?? 0;
    }
    const rows = JSON.parse(stdout.join("\n")) as { n: number }[];
    expect(exitCode ?? 0).toBe(0);
    expect(rows[0]?.n).toBeGreaterThan(0);
    expect(stderr.join("\n")).toContain("in memory; nothing written");
    closeEphemeralDatabase();
    rmSync(root, { recursive: true, force: true });
  }, 120_000);

  test("an invalid --changed-since fails before the in-memory index is built", async () => {
    const root = fixtureCopy();
    const stderr: string[] = [];
    const originalError = console.error;
    const originalExitCode = process.exitCode;
    let exitCode: typeof process.exitCode;
    console.error = (...args: unknown[]) => {
      stderr.push(args.map((arg) => String(arg)).join(" "));
    };
    try {
      process.exitCode = 0;
      await runQueryCmd({
        root,
        configFile: undefined,
        sql: "SELECT COUNT(*) AS n FROM files",
        ephemeral: true,
        changedSince: "no-such-ref",
      });
      exitCode = process.exitCode;
    } finally {
      console.error = originalError;
      // Bun ignores `process.exitCode = undefined`, so restore an absent
      // value as 0 or this run's failure leaks into the test process.
      process.exitCode = originalExitCode ?? 0;
    }
    const err = stderr.join("\n");
    // The argument checks run first: the ref is rejected, and the build line an
    // index would have printed ("… in memory; nothing written …") never appears.
    expect(exitCode).toBe(1);
    expect(err).toContain("no-such-ref");
    expect(err).not.toContain("in memory; nothing written");
    closeEphemeralDatabase();
    rmSync(root, { recursive: true, force: true });
  }, 120_000);

  test("refuses non-read SQL before the in-memory index is built", async () => {
    const root = fixtureCopy();
    try {
      // End to end, the exact shape the issue reports: a write statement must
      // be refused without paying for a full in-memory index first.
      const run = await runCli([
        "--root",
        root,
        "query",
        "--ephemeral",
        "DROP TABLE symbols",
      ]);
      expect(run.exitCode).toBe(1);
      expect(run.err).toContain("not allowed in queries");
      expect(run.err).not.toContain("in memory; nothing written");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);

  test("validates the statement before opening the in-memory handle", async () => {
    const root = fixtureCopy();
    const stderr: string[] = [];
    const originalError = console.error;
    const originalExitCode = process.exitCode;
    let exitCode: typeof process.exitCode;
    console.error = (...args: unknown[]) => {
      stderr.push(args.map((arg) => String(arg)).join(" "));
    };
    try {
      await runQueryCmd({
        root,
        configFile: undefined,
        sql: "DROP TABLE symbols",
        ephemeral: true,
      });
      exitCode = process.exitCode;
    } finally {
      console.error = originalError;
      // Bun ignores `process.exitCode = undefined`, so restore an absent
      // code as 0.
      process.exitCode = originalExitCode ?? 0;
    }
    expect(exitCode).toBe(1);
    expect(stderr.join("\n")).toContain("not allowed in queries");
    expect(stderr.join("\n")).not.toContain("in memory; nothing written");
    // Refused before the build: no in-memory handle was opened at all.
    expect(peekEphemeralDatabase()).toBeNull();
    closeEphemeralDatabase();
    rmSync(root, { recursive: true, force: true });
  }, 120_000);

  test("refuses --no-auto-index and the baseline flags in ephemeral mode", async () => {
    const root = fixtureCopy();
    const stderr: string[] = [];
    const originalError = console.error;
    const originalExitCode = process.exitCode;
    console.error = (...args: unknown[]) => {
      stderr.push(args.map((arg) => String(arg)).join(" "));
    };
    try {
      for (const extra of [
        { noAutoIndex: true },
        { saveBaseline: "pre" as const },
        { baseline: "pre" as const },
      ]) {
        process.exitCode = 0;
        stderr.length = 0;
        await runQueryCmd({
          root,
          configFile: undefined,
          sql: "SELECT COUNT(*) AS n FROM files",
          ephemeral: true,
          ...extra,
        });
        // A programmatic caller skips `parseQueryRest`, so the refusals live in
        // the helper too: no index is paid for, and nothing claims to persist.
        expect(process.exitCode).toBe(1);
        expect(stderr.join("\n")).toContain("--ephemeral");
        expect(stderr.join("\n")).not.toContain("in memory; nothing written");
      }
    } finally {
      console.error = originalError;
      // Bun ignores `process.exitCode = undefined`, so restore an absent
      // value as 0 or this run's failure leaks into the test process.
      process.exitCode = originalExitCode ?? 0;
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
