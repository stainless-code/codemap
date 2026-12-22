import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * End-to-end CLI coverage for upgrading an index that predates churn
 * provenance: no command may stop for it, and no churn may vanish silently.
 */
const repoRoot = join(import.meta.dir, "..", "..");
const indexTs = join(repoRoot, "src", "index.ts");
let bunBin: string | null = null;
const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

beforeAll(() => {
  bunBin = Bun.which("bun");
  if (!bunBin || !existsSync(indexTs)) {
    throw new Error(
      "cmd-legacy-churn.test: needs `bun` on PATH and src/index.ts.",
    );
  }
});

async function runCli(
  root: string,
  args: string[],
): Promise<{ exitCode: number; out: string; err: string }> {
  const proc = Bun.spawn([bunBin as string, indexTs, "--root", root, ...args], {
    cwd: repoRoot,
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const exitCode = await proc.exited;
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  return { exitCode, out, err };
}

interface ChurnRow {
  file_path: string;
  commit_count: number;
  source: string;
}

function git(root: string, ...args: string[]): void {
  const proc = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd: root, env: process.env },
  );
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
}

function project(): string {
  const root = mkdtempSync(join(tmpdir(), "codemap-legacy-churn-"));
  roots.push(root);
  writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(root, ".gitignore"), ".codemap/\n");
  return root;
}

/** Give the index the churn shape 0.11.7 writes: schema 40, no `source`. */
function ageIndex(root: string): void {
  const db = new Database(join(root, ".codemap", "index.db"));
  try {
    db.run("ALTER TABLE file_churn DROP COLUMN source");
    db.run("DROP TABLE file_churn_ingest");
    db.run("DROP TABLE file_churn_legacy");
    db.run("UPDATE meta SET value = '40' WHERE key = 'schema_version'");
  } finally {
    db.close();
  }
}

/** Indexed on `feat`, which adds `d.ts`, then switched back to `main`. */
async function switchedBranch(): Promise<string> {
  const root = project();
  git(root, "init", "-q", "-b", "main");
  git(root, "add", ".");
  git(root, "commit", "-qm", "init");
  git(root, "checkout", "-qb", "feat");
  writeFileSync(join(root, "d.ts"), "export const d = 1;\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "d");
  expect((await runCli(root, ["--full"])).exitCode).toBe(0);
  ageIndex(root);
  git(root, "checkout", "-q", "main");
  return root;
}

/** A project without Git whose only churn value was ingested by hand. */
async function ingestedByHand(): Promise<string> {
  const root = project();
  writeFileSync(
    join(root, "churn.json"),
    '[{"file_path":"a.ts","commit_count":42,"weighted_commits":40}]',
  );
  expect((await runCli(root, ["--full"])).exitCode).toBe(0);
  expect((await runCli(root, ["ingest-churn", "churn.json"])).exitCode).toBe(0);
  ageIndex(root);
  return root;
}

function churnRows(root: string): ChurnRow[] {
  const db = new Database(join(root, ".codemap", "index.db"));
  try {
    return db
      .query<ChurnRow, []>(
        "SELECT file_path, commit_count, source FROM file_churn ORDER BY file_path",
      )
      .all();
  } finally {
    db.close();
  }
}

const keptLine = "[churn] Kept 1 churn row from the older index";

describe("legacy churn upgrade on the CLI surface", () => {
  it.each([
    [
      "query",
      ["query", "--json", "SELECT path FROM files WHERE path = 'd.ts'"],
    ],
    ["affected", ["affected", "a.ts", "--json"]],
    ["rename", ["rename", "a", "b", "--dry-run", "--json"]],
    ["index", []],
    ["--full", ["--full"]],
    ["--files", ["--files", "a.ts"]],
  ])(
    "%s works after a branch switch",
    async (_name, args) => {
      const root = await switchedBranch();
      const result = await runCli(root, args);
      expect(result.err).toContain(keptLine);
      expect(result.exitCode).toBe(0);
      expect(churnRows(root)).toEqual([
        { file_path: "a.ts", commit_count: 1, source: "git" },
      ]);

      const again = await runCli(root, args);
      expect(again.exitCode).toBe(0);
      expect(again.err).not.toContain(keptLine);
    },
    120_000,
  );

  it("keeps a value ingested by hand and says so", async () => {
    const root = await ingestedByHand();
    const result = await runCli(root, ["query", "--json", "SELECT 1 AS one"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.out)).toEqual([{ one: 1 }]);
    expect(result.err).toContain(keptLine);
    const kept = [{ file_path: "a.ts", commit_count: 42, source: "manual" }];
    expect(churnRows(root)).toEqual(kept);

    for (let rebuild = 0; rebuild < 2; rebuild++) {
      expect((await runCli(root, ["--full"])).exitCode).toBe(0);
      expect(churnRows(root)).toEqual(kept);
    }
  }, 120_000);

  it("--discard-legacy-churn applies to a --files run that upgrades to a rebuild", async () => {
    const root = await ingestedByHand();
    const args = ["--files", "a.ts", "--discard-legacy-churn"];
    const result = await runCli(root, args);
    expect(result.exitCode).toBe(0);
    expect(result.err).not.toContain(keptLine);
    expect(churnRows(root)).toEqual([]);
  }, 120_000);
});
