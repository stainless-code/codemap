import { describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DecisionSurfaceDocument } from "../application/decision-surface";
import { runQueryCmd } from "./cmd-query";

/**
 * End-to-end contract for `codemap query --surface <file>` (#337). Runs the
 * real CLI against a throwaway project so the artifact, the index revision and
 * the refusals are exercised through the same path an agent uses.
 */
const ENTRY = join(import.meta.dir, "..", "index.ts");

function makeProject(): string {
  const root = mkdtempSync(join(tmpdir(), "codemap-surface-"));
  mkdirSync(join(root, "src"), { recursive: true });
  const recipes = join(root, ".codemap", "recipes");
  mkdirSync(recipes, { recursive: true });
  writeFileSync(
    join(recipes, "entry.sql"),
    "SELECT file_path, name, kind, line_start, line_end, name_column_start FROM symbols WHERE name = 'entry' ORDER BY file_path",
  );
  writeFileSync(
    join(root, "src", "entry.ts"),
    "export function entry() { return 1; }\n",
  );
  return root;
}

function run(root: string, ...args: string[]) {
  const result = Bun.spawnSync([
    process.execPath,
    ENTRY,
    "--root",
    root,
    ...args,
  ]);
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function readSurface(path: string): DecisionSurfaceDocument {
  return JSON.parse(readFileSync(path, "utf8")) as DecisionSurfaceDocument;
}

describe("codemap query --surface", () => {
  it("writes a versioned surface with ids, hashes, recipe, params and revision", () => {
    const root = makeProject();
    const surfacePath = join(root, ".codemap", "surfaces", "entry.json");
    try {
      const plain = run(root, "query", "--json", "--recipe", "entry");
      expect(plain.exitCode, plain.stderr).toBe(0);

      const withSurface = run(
        root,
        "query",
        "--json",
        "--recipe",
        "entry",
        "--surface",
        surfacePath,
      );
      expect(withSurface.exitCode, withSurface.stderr).toBe(0);
      // stdout is byte-identical with and without --surface
      expect(withSurface.stdout).toBe(plain.stdout);
      expect(withSurface.stderr).toContain("Wrote decision surface");

      const doc = readSurface(surfacePath);
      expect(doc.version).toBe(1);
      expect(doc.recipe.id).toBe("entry");
      expect(doc.recipe.identity).toBeNull();
      expect(doc.recipe.sql).toContain("FROM symbols");
      expect(doc.params).toEqual({});
      expect(doc.param_order).toEqual([]);
      expect(doc.index.schema_version).toBeGreaterThan(0);
      expect(doc.index).not.toHaveProperty("indexed_at");
      expect(doc.index).not.toHaveProperty("file_count");
      expect(doc.row_count).toBe(1);

      const row = doc.rows[0]!;
      expect(row.signal_id).toMatch(/^sig_[0-9a-f]{32}$/);
      expect(row.evidence_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(row.row_key).toBe(
        '{"file_path":"src/entry.ts","kind":"function","name":"entry"}',
      );
      expect(row.row.file_path).toBe("src/entry.ts");
      expect(row.row.line_start).toBe(1);
      expect(row.files).toEqual([
        {
          path: "src/entry.ts",
          content_hash: expect.stringMatching(
            /^[0-9a-f]{64}$/,
          ) as unknown as string,
        },
      ]);

      // atomic write: no temp sibling left behind
      expect(
        readdirSync(join(root, ".codemap", "surfaces")).filter((name) =>
          name.endsWith(".tmp"),
        ),
      ).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("re-running with no changes rewrites identical bytes", () => {
    const root = makeProject();
    const surfacePath = join(root, ".codemap", "surfaces", "entry.json");
    try {
      const first = run(
        root,
        "query",
        "--json",
        "--recipe",
        "entry",
        "--surface",
        surfacePath,
      );
      expect(first.exitCode, first.stderr).toBe(0);
      const firstBytes = readFileSync(surfacePath, "utf8");

      const second = run(
        root,
        "query",
        "--json",
        "--recipe",
        "entry",
        "--surface",
        surfacePath,
      );
      expect(second.exitCode, second.stderr).toBe(0);
      expect(readFileSync(surfacePath, "utf8")).toBe(firstBytes);

      const doc = readSurface(surfacePath);
      const third = run(
        root,
        "query",
        "--json",
        "--recipe",
        "entry",
        "--surface",
        surfacePath,
      );
      expect(third.exitCode, third.stderr).toBe(0);
      const again = readSurface(surfacePath);
      expect(again.rows[0]!.signal_id).toBe(doc.rows[0]!.signal_id);
      expect(again.rows[0]!.evidence_hash).toBe(doc.rows[0]!.evidence_hash);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps ids and row keys stable across a line shift", () => {
    const root = makeProject();
    const surfacePath = join(root, ".codemap", "surfaces", "entry.json");
    try {
      expect(
        run(
          root,
          "query",
          "--json",
          "--recipe",
          "entry",
          "--surface",
          surfacePath,
        ).exitCode,
      ).toBe(0);
      const before = readSurface(surfacePath).rows[0]!;

      writeFileSync(
        join(root, "src", "entry.ts"),
        `\n\nexport function entry() { return 1; }\n`,
      );
      expect(
        run(
          root,
          "query",
          "--json",
          "--recipe",
          "entry",
          "--surface",
          surfacePath,
        ).exitCode,
      ).toBe(0);
      const after = readSurface(surfacePath).rows[0]!;

      expect(after.row.line_start).toBe(Number(before.row.line_start) + 2);
      // The id survives the move; the evidence hash tracks content, and the
      // file's bytes did change (two leading newlines), so it moves with them.
      expect(after.signal_id).toBe(before.signal_id);
      expect(after.row_key).toBe(before.row_key);
      expect(after.evidence_hash).not.toBe(before.evidence_hash);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("changes the evidence hash when the cited file's content changes", () => {
    const root = makeProject();
    const surfacePath = join(root, ".codemap", "surfaces", "entry.json");
    try {
      expect(
        run(
          root,
          "query",
          "--json",
          "--recipe",
          "entry",
          "--surface",
          surfacePath,
        ).exitCode,
      ).toBe(0);
      const before = readSurface(surfacePath).rows[0]!;

      writeFileSync(
        join(root, "src", "entry.ts"),
        "export function entry() { return 2; }\n",
      );
      expect(
        run(
          root,
          "query",
          "--json",
          "--recipe",
          "entry",
          "--surface",
          surfacePath,
        ).exitCode,
      ).toBe(0);
      const after = readSurface(surfacePath).rows[0]!;

      expect(after.signal_id).toBe(before.signal_id);
      expect(after.evidence_hash).not.toBe(before.evidence_hash);
      expect(after.files[0]!.content_hash).not.toBe(
        before.files[0]!.content_hash,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("surfaces ad-hoc SQL, carrying the statement instead of a recipe id", () => {
    const root = makeProject();
    const surfacePath = join(root, "surface.json");
    const sql =
      "SELECT file_path, name, kind FROM symbols WHERE name = 'entry'";
    try {
      const result = run(
        root,
        "query",
        "--json",
        "--surface",
        surfacePath,
        sql,
      );
      expect(result.exitCode, result.stderr).toBe(0);
      const doc = readSurface(surfacePath);
      expect(doc.recipe).toEqual({ id: null, sql, identity: null });
      expect(doc.params).toEqual({});
      expect(doc.param_order).toEqual([]);
      expect(doc.rows[0]!.signal_id).toMatch(/^sig_[0-9a-f]{32}$/);
      expect(doc.rows[0]!.row).toEqual({
        file_path: "src/entry.ts",
        name: "entry",
        kind: "function",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("normalises params in the artifact", () => {
    const root = makeProject();
    const surfacePath = join(root, ".codemap", "surfaces", "p.json");
    try {
      const recipes = join(root, ".codemap", "recipes");
      writeFileSync(
        join(recipes, "by-name.sql"),
        "SELECT file_path, name FROM symbols WHERE name = ? AND kind = ?",
      );
      writeFileSync(
        join(recipes, "by-name.md"),
        "---\nparams:\n  - name: symbol_name\n    type: string\n    required: true\n  - name: symbol_kind\n    type: string\n---\nLook up a symbol.\n",
      );
      const result = run(
        root,
        "query",
        "--json",
        "--recipe",
        "by-name",
        "--params",
        "symbol_kind=function,symbol_name=entry",
        "--surface",
        surfacePath,
      );
      expect(result.exitCode, result.stderr).toBe(0);
      const doc = readSurface(surfacePath);
      expect(doc.params).toEqual({
        symbol_kind: "function",
        symbol_name: "entry",
      });
      // `params` is sorted for hashing; `param_order` keeps the `?` order.
      expect(doc.param_order).toEqual(["symbol_name", "symbol_kind"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads the query once, so stdout and the surface cannot disagree", () => {
    const root = makeProject();
    const surfacePath = join(root, "surface.json");
    // `random()` returns a different value on every execution, so a second run
    // of the statement shows up as stdout rows no surface row matches.
    const sql = "SELECT abs(random() % 1000000000000) AS r";
    try {
      const result = run(
        root,
        "query",
        "--json",
        "--surface",
        surfacePath,
        sql,
      );
      expect(result.exitCode, result.stderr).toBe(0);
      const stdoutRows = JSON.parse(result.stdout) as Record<string, unknown>[];
      expect(stdoutRows).toHaveLength(1);
      const doc = readSurface(surfacePath);
      expect(doc.rows.map((row) => row.row)).toEqual(stdoutRows);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses flags it would have to ignore", () => {
    const root = makeProject();
    try {
      const missing = run(root, "query", "--recipe", "entry", "--surface");
      expect(missing.exitCode).toBe(1);
      expect(missing.stderr).toContain('"--surface" requires a file path');

      const summary = run(
        root,
        "query",
        "--json",
        "--summary",
        "--recipe",
        "entry",
        "--surface",
        join(root, "s.json"),
      );
      expect(summary.exitCode).toBe(1);
      // --json routes parse refusals to the stdout error envelope.
      expect(JSON.parse(summary.stdout)).toEqual({
        error: expect.stringContaining(
          "does not compose with --summary",
        ) as unknown as string,
      });
      expect(existsSync(join(root, "s.json"))).toBe(false);

      const ephemeral = run(
        root,
        "query",
        "--json",
        "--ephemeral",
        "--recipe",
        "entry",
        "--surface",
        join(root, "e.json"),
      );
      expect(ephemeral.exitCode).toBe(1);
      expect(JSON.parse(ephemeral.stdout)).toEqual({
        error: expect.stringContaining(
          "does not compose with --ephemeral",
        ) as unknown as string,
      });
      expect(existsSync(join(root, "e.json"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("runQueryCmd — --surface refusals for direct callers", () => {
  /** `--surface` composes only with flags that leave the row set alone. */
  const REFUSED = [
    { offender: "--summary", extra: { summary: true } },
    { offender: "--group-by", extra: { groupBy: "directory" as const } },
    { offender: "--save-baseline", extra: { saveBaseline: "pre" as const } },
    { offender: "--baseline", extra: { baseline: "pre" as const } },
    { offender: "--ephemeral", extra: { ephemeral: true } },
  ];

  it("refuses them without writing a file, like the parser", async () => {
    // A direct caller skips `parseQueryRest`, so the refusals live in the
    // helper too: nothing is indexed, no rows print, nothing is written.
    const root = mkdtempSync(join(tmpdir(), "codemap-surface-direct-"));
    const surfacePath = join(root, "surface.json");
    const stdout: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    const originalExitCode = process.exitCode;
    console.log = (...args: unknown[]) => {
      stdout.push(args.map((arg) => String(arg)).join(" "));
    };
    console.error = (...args: unknown[]) => {
      stdout.push(args.map((arg) => String(arg)).join(" "));
    };
    try {
      for (const { offender, extra } of REFUSED) {
        process.exitCode = 0;
        stdout.length = 0;
        await runQueryCmd({
          root,
          configFile: undefined,
          sql: "SELECT 1 AS n",
          format: "json",
          surface: surfacePath,
          ...extra,
        });
        expect(process.exitCode, offender).toBe(1);
        expect(JSON.parse(stdout.join("\n")), offender).toEqual({
          error: expect.stringContaining(
            `does not compose with ${offender}`,
          ) as unknown as string,
        });
        expect(existsSync(surfacePath), offender).toBe(false);
      }
    } finally {
      console.log = originalLog;
      console.error = originalError;
      // Bun ignores `process.exitCode = undefined`, so restore an absent
      // value as 0 or this run's failure leaks into the test process.
      process.exitCode = originalExitCode ?? 0;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
