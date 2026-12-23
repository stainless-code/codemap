/**
 * End-to-end CLI coverage for recipe-recency, including the `--ci` path
 * (recipe succeeds, exit=1 is the gating signal — recency must still record).
 * Per-test temp project + full-index so `--recipe` calls return real rows.
 */

import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..");
const indexTs = join(repoRoot, "src", "index.ts");
let bunBin: string | null = null;

async function runCli(
  args: string[],
  envOverride: Record<string, string> = {},
): Promise<{ exitCode: number; out: string; err: string }> {
  if (bunBin === null) {
    throw new Error("cmd-query-recency: bunBin not initialised by beforeAll.");
  }
  const proc = Bun.spawn([bunBin, indexTs, ...args], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...envOverride },
  });
  const exitCode = await proc.exited;
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  return { exitCode, out, err };
}

let projectRoot: string;

// Minimal indexable project: one TS file with two symbols + an import
// graph so dependency / symbol / import recipes have rows to return.
const tinySource = `import { helper } from "./helper";

export function entry(): number {
  return helper() + 1;
}

export const VALUE = "x";
`;
const helperSource = `export function helper(): number {
  return 42;
}
`;

beforeAll(() => {
  bunBin = Bun.which("bun");
  if (!bunBin || !existsSync(indexTs)) {
    throw new Error(
      `cmd-query-recency: cannot locate Bun (${bunBin}) or src entry (${indexTs}).`,
    );
  }
});

beforeEach(async () => {
  projectRoot = mkdtempSync(join(tmpdir(), "codemap-cli-recency-"));
  mkdirSync(join(projectRoot, "src"), { recursive: true });
  writeFileSync(join(projectRoot, "src", "entry.ts"), tinySource, "utf8");
  writeFileSync(join(projectRoot, "src", "helper.ts"), helperSource, "utf8");
  writeFileSync(join(projectRoot, "package.json"), "{}\n", "utf8");
  // Full index so subsequent --recipe calls have real data.
  const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
  expect(idx.exitCode).toBe(0);
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

async function loadRunCount(recipeId: string): Promise<number> {
  const r = await runCli(
    [
      "query",
      "--json",
      `SELECT run_count FROM recipe_recency WHERE recipe_id = '${recipeId}'`,
    ],
    { CODEMAP_ROOT: projectRoot },
  );
  expect(r.exitCode).toBe(0);
  const rows = JSON.parse(r.out) as Array<{ run_count: number }>;
  return rows[0]?.run_count ?? 0;
}

describe("runQueryCmd — recipe-recency CLI write site", () => {
  it("records recency on plain --recipe + --json", async () => {
    const before = await loadRunCount("fan-out");
    const r = await runCli(["query", "--recipe", "fan-out", "--json"], {
      CODEMAP_ROOT: projectRoot,
    });
    expect(r.exitCode).toBe(0);
    expect(await loadRunCount("fan-out")).toBe(before + 1);
  });

  it("records recency on --ci + --format sarif WITH findings (CI gate exits 1, recipe succeeded)", async () => {
    // Regression: don't undercount when --ci's gate-exit (1) collides
    // with the success-detection logic. `unimported-exports` reliably
    // returns rows on this fixture so the gate fires.
    const before = await loadRunCount("unimported-exports");
    const r = await runCli(
      ["query", "--recipe", "unimported-exports", "--format", "sarif", "--ci"],
      { CODEMAP_ROOT: projectRoot },
    );
    expect(r.exitCode).toBe(1); // CI gate fired (findings present)
    expect(await loadRunCount("unimported-exports")).toBe(before + 1); // run STILL recorded
  });

  it("records recency on --ci with NO findings (recipe ran cleanly, no gate fired)", async () => {
    // `deprecated-symbols` returns 0 rows on a fixture with no `@deprecated`.
    const before = await loadRunCount("deprecated-symbols");
    const r = await runCli(
      ["query", "--recipe", "deprecated-symbols", "--format", "sarif", "--ci"],
      { CODEMAP_ROOT: projectRoot },
    );
    expect(r.exitCode).toBe(0);
    expect(await loadRunCount("deprecated-symbols")).toBe(before + 1);
  });

  it("does NOT record recency on a recipe failure (deterministic — unknown recipe id)", async () => {
    // Unknown recipe id is the most stable forced-failure trigger
    // (param-validation rules can evolve; the "unknown recipe" error
    // is fundamental to the catalog lookup).
    const r = await runCli(
      ["query", "--recipe", "recipe-does-not-exist", "--json"],
      { CODEMAP_ROOT: projectRoot },
    );
    expect(r.exitCode).toBe(1);
    const total = await runCli(
      ["query", "--json", "SELECT COUNT(*) AS n FROM recipe_recency"],
      { CODEMAP_ROOT: projectRoot },
    );
    const n = (JSON.parse(total.out) as Array<{ n: number }>)[0]?.n;
    expect(n).toBe(0);
  });

  it("does NOT record recency on ad-hoc SQL (recipeId undefined)", async () => {
    const before = await loadRunCount("fan-out");
    const r = await runCli(
      ["query", "--json", "SELECT name FROM symbols LIMIT 1"],
      { CODEMAP_ROOT: projectRoot },
    );
    expect(r.exitCode).toBe(0);
    const all = await runCli(
      ["query", "--json", "SELECT COUNT(*) AS n FROM recipe_recency"],
      { CODEMAP_ROOT: projectRoot },
    );
    const totalRows = (JSON.parse(all.out) as Array<{ n: number }>)[0]?.n;
    expect(await loadRunCount("fan-out")).toBe(before);
    expect(totalRows).toBeDefined();
  });

  it("does NOT record recency when recipeRecency: false in user config", async () => {
    mkdirSync(join(projectRoot, ".codemap"), { recursive: true });
    writeFileSync(
      join(projectRoot, ".codemap", "config.json"),
      JSON.stringify({ recipeRecency: false }, null, 2),
      "utf8",
    );
    const r = await runCli(["query", "--recipe", "fan-out", "--json"], {
      CODEMAP_ROOT: projectRoot,
    });
    expect(r.exitCode).toBe(0);
    const total = await runCli(
      ["query", "--json", "SELECT COUNT(*) AS n FROM recipe_recency"],
      { CODEMAP_ROOT: projectRoot },
    );
    const n = (JSON.parse(total.out) as Array<{ n: number }>)[0]?.n;
    expect(n).toBe(0);
  });
});

it("builds a missing recipe index and honors both opt-outs", async () => {
  rmSync(join(projectRoot, ".codemap"), { recursive: true, force: true });
  const args = [
    "--root",
    projectRoot,
    "query",
    "--json",
    "-r",
    "find-references",
    "--params",
    "name=VALUE",
  ];
  const optedOut = await runCli([...args, "--no-auto-index"]);
  expect(optedOut.exitCode).toBe(1);
  mkdirSync(join(projectRoot, ".codemap"), { recursive: true });
  const config = join(projectRoot, ".codemap", "config.json");
  writeFileSync(config, JSON.stringify({ autoIndex: false }));
  expect((await runCli(args)).exitCode).toBe(1);
  rmSync(config);
  const indexed = await runCli(args);
  expect(indexed.exitCode).toBe(0);
  expect(indexed.err).toMatch(
    /^Auto-indexed \(scoped\) 1 file\(s\) in \d+ms\.\nIndex coverage: partial — 1 of 3 files indexed \(scoped to VALUE\)\.\n@codemap\/actions .+\n$/,
  );
  expect(JSON.parse(indexed.out)).toMatchObject([
    { file_path: "src/entry.ts" },
  ]);
  expect((await runCli(["--root", projectRoot, "--full"])).exitCode).toBe(0);
  writeFileSync(
    join(projectRoot, "src", "entry.ts"),
    "export function replacement() {}",
  );
  const sql = [
    "--root",
    projectRoot,
    "query",
    "--json",
    "SELECT name FROM symbols WHERE file_path = 'src/entry.ts' AND kind = 'function'",
  ];
  const old = await runCli([
    ...sql.slice(0, -1),
    "--no-auto-index",
    sql.at(-1)!,
  ]);
  expect(old.exitCode).toBe(0);
  expect(old.out).toBe('[{"name":"entry"}]\n');
  expect(old.err).toBe("");
  const refreshed = await runCli(sql);
  expect(refreshed.exitCode).toBe(0);
  expect(refreshed.out).toBe('[{"name":"replacement"}]\n');
  expect(refreshed.err).toMatch(
    /^Auto-indexed \(incremental\) 1 file\(s\) in \d+ms\.\n$/,
  );
  const fresh = await runCli(sql);
  expect(fresh.exitCode).toBe(0);
  expect(fresh.out).toBe(refreshed.out);
  expect(fresh.err).toBe("");
});
