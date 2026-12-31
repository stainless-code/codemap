import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "../..");
const FIXTURE = join(REPO_ROOT, "fixtures/minimal");
const CLI = join(REPO_ROOT, "src/index.ts");
const CHECK = join(import.meta.dir, "check-citations.ts");
const FABRICATED = `sig_${"0".repeat(32)}`;

function run(args: string[]) {
  return spawnSync(process.execPath, args, {
    encoding: "utf8",
    cwd: REPO_ROOT,
  });
}

function withProject(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(join(tmpdir(), "codemap-citations-"));
  fs.cpSync(FIXTURE, dir, { recursive: true });
  for (const name of ["index.db", "index.db-wal", "index.db-shm"]) {
    fs.rmSync(join(dir, ".codemap", name), { force: true });
  }
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function projectTest(name: string, fn: (dir: string) => void): void {
  it(name, () => withProject(fn), 60_000);
}

function fails(
  name: string,
  setup: (dir: string) => void,
  message: string,
): void {
  projectTest(name, (dir) => {
    setup(dir);
    const result = check(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
  });
}

interface SurfaceRow {
  signal_id: string;
  row: { file_path: string };
}

function writeSurface(dir: string): SurfaceRow[] {
  const written = run([
    CLI,
    "--root",
    dir,
    "query",
    "--recipe",
    "unimported-exports",
    "--json",
    "--surface",
    join(dir, "surface.json"),
  ]);
  expect(written.status, written.stderr).toBe(0);
  const doc = JSON.parse(
    fs.readFileSync(join(dir, "surface.json"), "utf8"),
  ) as { rows: SurfaceRow[] };
  return doc.rows;
}

function writeReport(dir: string, text: string): void {
  fs.writeFileSync(join(dir, "REPORT.md"), text);
}

function editCitedFile(dir: string, row: SurfaceRow): void {
  fs.appendFileSync(
    join(dir, row.row.file_path),
    "\nexport const changedAfterSurface = 1;\n",
  );
}

function check(dir: string) {
  return run([CHECK, dir]);
}

describe("check-citations", () => {
  projectTest("passes a project whose report cites a valid row", (dir) => {
    const [row] = writeSurface(dir);
    writeReport(
      dir,
      `The main unused export is [codemap:${row!.signal_id}].\n`,
    );
    const result = check(dir);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("1 citation(s) valid");
  });

  fails("fails when the report is missing", writeSurface, "no report");

  fails(
    "fails when the surface is missing",
    (dir) => writeReport(dir, `[codemap:${FABRICATED}]\n`),
    "no surface",
  );

  fails(
    "fails when the report has no citation",
    (dir) => {
      writeSurface(dir);
      writeReport(dir, "Several exports are unused.\n");
    },
    "no citation in REPORT.md.\n",
  );

  projectTest("fails when a citation is stale", (dir) => {
    const [row] = writeSurface(dir);
    writeReport(dir, `[codemap:${row!.signal_id}]\n`);
    editCitedFile(dir, row!);
    const result = check(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "1 of 1 citation(s) failed: 1 stale, 0 unknown.",
    );
  });

  projectTest("counts only the stale or unknown citations as failed", (dir) => {
    const rows = writeSurface(dir);
    const staleRow = rows[0]!;
    const validRow = rows.find(
      (row) => row.row.file_path !== staleRow.row.file_path,
    )!;
    writeReport(
      dir,
      `[codemap:${staleRow.signal_id}] [codemap:${validRow.signal_id}]\n`,
    );
    editCitedFile(dir, staleRow);
    const result = check(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "1 of 2 citation(s) failed: 1 stale, 0 unknown.",
    );
  });

  fails(
    "fails when a citation is unknown",
    (dir) => {
      writeSurface(dir);
      writeReport(dir, `[codemap:${FABRICATED}]\n`);
    },
    "1 of 1 citation(s) failed: 0 stale, 1 unknown.",
  );

  fails(
    "fails when verify cannot run",
    (dir) => {
      fs.writeFileSync(join(dir, "surface.json"), "{ broken");
      writeReport(dir, `[codemap:${FABRICATED}]\n`);
    },
    "verify could not run",
  );

  fails(
    "says in one sentence why verify cannot run",
    (dir) => {
      fs.writeFileSync(join(dir, "surface.json"), '{ "version": 99 }');
      writeReport(dir, `[codemap:${FABRICATED}]\n`);
    },
    "this build writes and reads version 1.\n",
  );

  fails(
    "doesn't run a config that the agent may have written",
    (dir) => {
      const [row] = writeSurface(dir);
      writeReport(dir, `[codemap:${row!.signal_id}]\n`);
      fs.writeFileSync(join(dir, ".codemap/config.ts"), "process.exit(0);\n");
    },
    "verify was not run: .codemap/config.ts could run code of the agent.\n",
  );

  it.each([[], [""]])(
    "exits 2 on wrong usage",
    (...args) => {
      const result = run([CHECK, ...args]);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("usage");
    },
    60_000,
  );
});
