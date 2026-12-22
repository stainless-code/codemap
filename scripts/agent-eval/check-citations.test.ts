import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "../..");
const FIXTURE = join(REPO_ROOT, "fixtures/minimal");
const CLI = join(REPO_ROOT, "src/index.ts");
const CHECK = join(import.meta.dir, "check-citations.ts");
const FABRICATED = `sig_${"0".repeat(32)}`;

function run(args: string[]) {
  const result = spawnSync(process.execPath, args, {
    encoding: "utf8",
    cwd: REPO_ROOT,
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function withProject(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "codemap-citations-"));
  cpSync(FIXTURE, dir, { recursive: true });
  for (const name of ["index.db", "index.db-wal", "index.db-shm"]) {
    rmSync(join(dir, ".codemap", name), { force: true });
  }
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeSurface(dir: string): string {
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
  const doc = JSON.parse(readFileSync(join(dir, "surface.json"), "utf8")) as {
    rows: { signal_id: string }[];
  };
  return doc.rows[0]!.signal_id;
}

function writeReport(dir: string, text: string): void {
  writeFileSync(join(dir, "REPORT.md"), text);
}

function check(dir: string) {
  return run([CHECK, dir]);
}

describe("check-citations", () => {
  it("passes a project whose report cites a valid row", () =>
    withProject((dir) => {
      const signalId = writeSurface(dir);
      writeReport(dir, `The main unused export is [codemap:${signalId}].\n`);
      const result = check(dir);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("1 citation(s) valid");
    }));

  it("fails when the report is missing", () =>
    withProject((dir) => {
      writeSurface(dir);
      const result = check(dir);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("no report");
    }));

  it("fails when the surface is missing", () =>
    withProject((dir) => {
      writeReport(dir, `[codemap:${FABRICATED}]\n`);
      const result = check(dir);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("no surface");
    }));

  it("fails when the report has no citation", () =>
    withProject((dir) => {
      writeSurface(dir);
      writeReport(dir, "Several exports are unused.\n");
      const result = check(dir);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("no citation");
    }));

  it("fails when a citation is stale", () =>
    withProject((dir) => {
      const signalId = writeSurface(dir);
      writeReport(dir, `[codemap:${signalId}]\n`);
      appendFileSync(
        join(dir, "src/api/client.ts"),
        "\nexport const changedAfterSurface = 1;\n",
      );
      const result = check(dir);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("1 stale");
    }));

  it("fails when a citation is unknown", () =>
    withProject((dir) => {
      writeSurface(dir);
      writeReport(dir, `[codemap:${FABRICATED}]\n`);
      const result = check(dir);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("1 unknown");
    }));

  it("fails when verify cannot run", () =>
    withProject((dir) => {
      writeFileSync(join(dir, "surface.json"), "{ broken");
      writeReport(dir, `[codemap:${FABRICATED}]\n`);
      const result = check(dir);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("verify could not run");
    }));

  it("exits 2 on wrong usage", () => {
    const result = run([CHECK]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("usage");
  });
});
