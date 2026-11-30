import { Database } from "bun:sqlite";
import { beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * End-to-end CLI coverage for the pre-#380 churn upgrade (#380): the opt-out has
 * to reach the `--files` route, and the auto-index path behind `codemap query`
 * has to print the recovery message instead of a stack trace.
 *
 * Every fixture is a non-Git project, so no pass can recompute a legacy row —
 * the state the refusal exists for.
 */
const repoRoot = join(import.meta.dir, "..", "..");
const indexTs = join(repoRoot, "src", "index.ts");
let bunBin: string | null = null;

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
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const exitCode = await proc.exited;
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  return { exitCode, out, err };
}

/** Fresh non-Git project with `a.ts` and `manual.ts`, indexed by the CLI. */
async function legacyProject(
  name: string,
): Promise<{ root: string; cleanup: () => void }> {
  const root = mkdtempSync(join(tmpdir(), `codemap-${name}-`));
  writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "manual.ts"), "export const m = 1;\n");
  const built = await runCli(root, ["--full"]);
  if (built.exitCode !== 0) {
    throw new Error(`fixture index failed: ${built.err}`);
  }
  // Pre-#380 state: no provenance column, one hand-ingested row nothing can
  // recompute, and an index version old enough that the next pass rebuilds.
  const db = new Database(join(root, ".codemap", "index.db"));
  try {
    db.run("DELETE FROM file_churn");
    db.run("ALTER TABLE file_churn DROP COLUMN source");
    db.run(
      "INSERT INTO file_churn (file_path, commit_count, weighted_commits, lines_added, lines_removed, last_commit_at, churn_trend, computed_at) VALUES ('manual.ts', 42, 40.5, 7, 2, NULL, NULL, '2026-06-10T00:00:00Z')",
    );
    db.run("UPDATE meta SET value = '40' WHERE key = 'schema_version'");
  } finally {
    db.close();
  }
  return {
    root,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function churnRows(root: string): Array<{ file_path: string }> {
  const db = new Database(join(root, ".codemap", "index.db"), {
    readonly: true,
  });
  try {
    return db
      .query("SELECT file_path FROM file_churn ORDER BY file_path")
      .all() as Array<{ file_path: string }>;
  } finally {
    db.close();
  }
}

describe("legacy churn upgrade on the CLI surface", () => {
  it("--discard-legacy-churn applies to a --files run that upgrades to a rebuild", async () => {
    const { root, cleanup } = await legacyProject("legacy-files");
    try {
      const refused = await runCli(root, ["--files", "a.ts"]);
      expect(refused.exitCode).toBe(1);
      expect(refused.err).toContain("codemap --full --discard-legacy-churn");
      // Stopped before dropping anything.
      expect(churnRows(root)).toEqual([{ file_path: "manual.ts" }]);

      const discarded = await runCli(root, [
        "--files",
        "a.ts",
        "--discard-legacy-churn",
      ]);
      expect(discarded.exitCode).toBe(0);
      expect(churnRows(root)).toEqual([]);
    } finally {
      cleanup();
    }
  }, 120_000);

  it("codemap query reports the refusal as a recovery message, not a stack trace", async () => {
    const { root, cleanup } = await legacyProject("legacy-query");
    try {
      const result = await runCli(root, ["query", "SELECT 1"]);
      expect(result.exitCode).toBe(1);
      // The whole recovery path, on one line.
      expect(result.err).toContain("codemap --full --discard-legacy-churn");
      expect(result.err).toContain("codemap ingest-churn <your file>");
      expect(result.err).not.toContain("\n    at ");
      expect(result.err).not.toContain("LegacyChurnRefusalError");
      // Nothing was dropped by the refused auto-index.
      expect(churnRows(root)).toEqual([{ file_path: "manual.ts" }]);
    } finally {
      cleanup();
    }
  }, 120_000);
});
