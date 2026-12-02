import { describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseVerifyRest, renderVerifyText } from "./cmd-verify";

/**
 * End-to-end contract for `codemap verify` (#338). Runs the real CLI against a
 * throwaway project: `query --surface` writes the artifact, then verify re-runs
 * its recipe on the current index and reports each citation.
 */
const ENTRY = join(import.meta.dir, "..", "index.ts");

const FABRICATED = `sig_${"0".repeat(32)}`;

function makeProject(): string {
  const root = mkdtempSync(join(tmpdir(), "codemap-verify-"));
  mkdirSync(join(root, "src"), { recursive: true });
  const recipes = join(root, ".codemap", "recipes");
  mkdirSync(recipes, { recursive: true });
  writeFileSync(
    join(recipes, "entry.sql"),
    "SELECT file_path, name, kind, line_start, line_end FROM symbols WHERE name = 'entry' ORDER BY file_path",
  );
  writeFileSync(
    join(recipes, "by-name.sql"),
    "SELECT file_path, name FROM symbols WHERE name = ? ORDER BY file_path",
  );
  writeFileSync(
    join(recipes, "by-name.md"),
    "---\nparams:\n  - name: name\n    type: string\n    required: true\n---\nSymbols by exact name.\n",
  );
  writeFileSync(
    join(root, "src", "entry.ts"),
    "export function entry() { return 1; }\n",
  );
  return root;
}

function run(root: string, ...args: string[]) {
  const result = Bun.spawnSync(
    [process.execPath, ENTRY, "--root", root, ...args],
    { env: { ...process.env } },
  );
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function readJson<T = Record<string, unknown>>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

/** Write a surface for the `entry` recipe and return its path + first signal id. */
function surfaceEntry(root: string): { path: string; signalId: string } {
  const path = join(root, ".codemap", "surfaces", "entry.json");
  const written = run(
    root,
    "query",
    "--json",
    "--recipe",
    "entry",
    "--surface",
    path,
  );
  expect(written.exitCode, written.stderr).toBe(0);
  const doc = readJson<{ rows: { signal_id: string }[] }>(path);
  return { path, signalId: doc.rows[0]!.signal_id };
}

function verify(root: string, ...args: string[]) {
  const result = run(root, "verify", ...args);
  const json =
    args.includes("--json") && result.stdout.trim() !== ""
      ? (JSON.parse(result.stdout) as Record<string, unknown>)
      : undefined;
  return { ...result, json };
}

describe("codemap verify", () => {
  it("reports a citation valid when the row and evidence are unchanged", () => {
    const root = makeProject();
    try {
      const { path, signalId } = surfaceEntry(root);

      const verified = verify(
        root,
        "--surface",
        path,
        "--cite",
        signalId,
        "--json",
      );
      // stderr carries the auto-index line (same contract as `query`).
      expect(verified.stderr).not.toContain("codemap:");
      expect(verified.exitCode, verified.stdout).toBe(0);

      expect(verified.json?.ok).toBe(true);
      expect(verified.json?.counts).toEqual({
        total: 1,
        valid: 1,
        stale: 0,
        unknown: 0,
      });
      const citations = verified.json?.citations as Record<string, unknown>[];
      expect(citations).toHaveLength(1);
      expect(citations[0]).toMatchObject({
        signal_id: signalId,
        status: "valid",
        recipe_id: "entry",
        sources: ["--cite"],
      });
      expect(citations[0]?.row_key).toBe(
        '{"file_path":"src/entry.ts","kind":"function","name":"entry"}',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("stays valid across a re-index that leaves the evidence unchanged", () => {
    const root = makeProject();
    try {
      const { path, signalId } = surfaceEntry(root);
      expect(run(root, "--full").exitCode).toBe(0);

      const verified = verify(
        root,
        "--surface",
        path,
        "--cite",
        signalId,
        "--json",
      );
      expect(verified.exitCode, verified.stdout).toBe(0);
      expect(verified.json?.counts).toEqual({
        total: 1,
        valid: 1,
        stale: 0,
        unknown: 0,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports stale when the cited file's content changes", () => {
    const root = makeProject();
    try {
      const { path, signalId } = surfaceEntry(root);
      writeFileSync(
        join(root, "src", "entry.ts"),
        "export function entry() { return 2; }\n",
      );

      const verified = verify(
        root,
        "--surface",
        path,
        "--cite",
        signalId,
        "--json",
      );
      expect(verified.exitCode).toBe(1);
      expect(verified.json?.ok).toBe(false);
      expect(verified.json?.counts).toEqual({
        total: 1,
        valid: 0,
        stale: 1,
        unknown: 0,
      });
      const citations = verified.json?.citations as Record<string, unknown>[];
      expect(citations[0]).toMatchObject({
        signal_id: signalId,
        status: "stale",
      });
      expect(citations[0]).not.toHaveProperty("reason");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports stale on a line shift: the id survives, the evidence does not", () => {
    const root = makeProject();
    try {
      const { path, signalId } = surfaceEntry(root);
      // Same function, moved two lines down: `row_key` drops positions so the
      // id is stable, but the file's content hash changed, so evidence did too.
      writeFileSync(
        join(root, "src", "entry.ts"),
        `\n\nexport function entry() { return 1; }\n`,
      );

      const verified = verify(
        root,
        "--surface",
        path,
        "--cite",
        signalId,
        "--json",
      );
      expect(verified.exitCode).toBe(1);
      const citations = verified.json?.citations as Record<string, unknown>[];
      expect(citations[0]).toMatchObject({
        signal_id: signalId,
        status: "stale",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports unknown for a fabricated id that is not in the surface", () => {
    const root = makeProject();
    try {
      const { path } = surfaceEntry(root);

      const verified = verify(
        root,
        "--surface",
        path,
        "--cite",
        FABRICATED,
        "--json",
      );
      expect(verified.exitCode).toBe(1);
      const citations = verified.json?.citations as Record<string, unknown>[];
      expect(citations[0]).toEqual({
        signal_id: FABRICATED,
        status: "unknown",
        reason: "not-in-surface",
        sources: ["--cite"],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports unknown for a row that is no longer returned (missing)", () => {
    const root = makeProject();
    try {
      const { path, signalId } = surfaceEntry(root);
      writeFileSync(
        join(root, "src", "entry.ts"),
        "export function renamed() { return 1; }\n",
      );

      const verified = verify(
        root,
        "--surface",
        path,
        "--cite",
        signalId,
        "--json",
      );
      expect(verified.exitCode).toBe(1);
      const citations = verified.json?.citations as Record<string, unknown>[];
      expect(citations[0]).toMatchObject({
        signal_id: signalId,
        status: "unknown",
        reason: "missing",
        recipe_id: "entry",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("scans markdown documents for citation tokens and dedupes against --cite", () => {
    const root = makeProject();
    try {
      const { path, signalId } = surfaceEntry(root);
      const doc = join(root, ".codemap", "review.md");
      writeFileSync(
        doc,
        `# Review\n\nThe dead export [codemap:${signalId}] is safe to delete.\n\nAlso flagged: ${FABRICATED}.\n`,
      );

      const verified = verify(
        root,
        "--surface",
        path,
        "--cite",
        signalId,
        "--doc",
        doc,
        "--json",
      );
      expect(verified.exitCode).toBe(1);
      expect(verified.json?.counts).toEqual({
        total: 2,
        valid: 1,
        stale: 0,
        unknown: 1,
      });
      const citations = verified.json?.citations as Record<string, unknown>[];
      // The id cited twice is one citation carrying both sources.
      expect(citations[0]).toMatchObject({
        signal_id: signalId,
        status: "valid",
        sources: ["--cite", doc],
      });
      expect(citations[1]).toMatchObject({
        signal_id: FABRICATED,
        status: "unknown",
        reason: "not-in-surface",
        sources: [doc],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports a broken id in --doc as unknown (malformed) and exits 1", () => {
    const root = makeProject();
    try {
      const { path, signalId } = surfaceEntry(root);
      const broken = "sig_0000000000000000";
      const doc = join(root, ".codemap", "review.md");
      writeFileSync(doc, `Good: ${signalId}.\nBroken: ${broken}.\n`);

      const verified = verify(root, "--surface", path, "--doc", doc, "--json");
      expect(verified.exitCode).toBe(1);
      expect(verified.json?.ok).toBe(false);
      expect(verified.json?.counts).toEqual({
        total: 2,
        valid: 1,
        stale: 0,
        unknown: 1,
      });
      const citations = verified.json?.citations as Record<string, unknown>[];
      expect(citations[1]).toEqual({
        signal_id: broken,
        status: "unknown",
        reason: "malformed",
        sources: [doc],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports truncated and uppercased ids in --doc as malformed", () => {
    const root = makeProject();
    try {
      const { path, signalId } = surfaceEntry(root);
      const truncated = signalId.slice(0, -1);
      const upper = `sig_${signalId.slice(4).toUpperCase()}`;
      const doc = join(root, ".codemap", "review.md");
      writeFileSync(doc, `Truncated ${truncated} upper ${upper}.\n`);

      const verified = verify(root, "--surface", path, "--doc", doc, "--json");
      expect(verified.exitCode).toBe(1);
      expect(verified.json?.counts).toEqual({
        total: 2,
        valid: 0,
        stale: 0,
        unknown: 2,
      });
      const citations = verified.json?.citations as Record<string, unknown>[];
      expect(citations[0]).toMatchObject({
        signal_id: truncated,
        status: "unknown",
        reason: "malformed",
      });
      expect(citations[1]).toMatchObject({
        signal_id: upper,
        status: "unknown",
        reason: "malformed",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports a document with only a broken id as unknown, not a usage error", () => {
    const root = makeProject();
    try {
      const { path } = surfaceEntry(root);
      const broken = "sig_0000000000000000";
      const doc = join(root, ".codemap", "review.md");
      writeFileSync(doc, `Broken: ${broken}.\n`);

      const verified = verify(root, "--surface", path, "--doc", doc, "--json");
      expect(verified.exitCode).toBe(1);
      expect(verified.json?.counts).toEqual({
        total: 1,
        valid: 0,
        stale: 0,
        unknown: 1,
      });
      const citations = verified.json?.citations as Record<string, unknown>[];
      expect(citations[0]).toMatchObject({
        signal_id: broken,
        status: "unknown",
        reason: "malformed",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("exits 2 when the document has no id-like token", () => {
    const root = makeProject();
    try {
      const { path } = surfaceEntry(root);
      const doc = join(root, ".codemap", "review.md");
      writeFileSync(doc, "sig_made_up sig_handler my_sig_00000000 sig_\n");

      const verified = verify(root, "--surface", path, "--doc", doc, "--json");
      expect(verified.exitCode).toBe(2);
      expect(String(verified.json?.error)).toContain("no citation tokens");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keys ad-hoc SQL surfaces on the statement text", () => {
    const root = makeProject();
    try {
      const first = join(root, ".codemap", "surfaces", "adhoc-1.json");
      const second = join(root, ".codemap", "surfaces", "adhoc-2.json");
      // Ad-hoc SQL takes the rest of argv, so flags precede the statement.
      const sql = "SELECT file_path, name FROM symbols WHERE name = 'entry'";
      expect(
        run(root, "query", "--json", "--surface", first, sql).exitCode,
      ).toBe(0);
      expect(
        run(
          root,
          "query",
          "--json",
          "--surface",
          second,
          `${sql} ORDER BY name`,
        ).exitCode,
      ).toBe(0);
      const firstId = readJson<{ rows: { signal_id: string }[] }>(first)
        .rows[0]!.signal_id;
      const secondId = readJson<{ rows: { signal_id: string }[] }>(second)
        .rows[0]!.signal_id;
      expect(secondId).not.toBe(firstId);

      // Against the surface it came from, the citation is valid.
      const againstFirst = verify(
        root,
        "--surface",
        first,
        "--cite",
        firstId,
        "--json",
      );
      expect(againstFirst.exitCode).toBe(0);

      // Against the surface built from the edited statement, it is unknown.
      const againstSecond = verify(
        root,
        "--surface",
        second,
        "--cite",
        firstId,
        "--json",
      );
      expect(againstSecond.exitCode).toBe(1);
      const citations = againstSecond.json?.citations as Record<
        string,
        unknown
      >[];
      expect(citations[0]).toMatchObject({
        status: "unknown",
        reason: "not-in-surface",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("prints a table with statuses and a counts line", () => {
    const root = makeProject();
    try {
      const { path, signalId } = surfaceEntry(root);
      const verified = verify(root, "--surface", path, "--cite", signalId);
      expect(verified.exitCode).toBe(0);
      expect(verified.stdout).toContain("STATUS");
      expect(verified.stdout).toContain(signalId);
      expect(verified.stdout).toContain("valid");
      expect(verified.stdout).toContain(
        "1 citation(s): 1 valid, 0 stale, 0 unknown.",
      );

      const failing = verify(root, "--surface", path, "--cite", FABRICATED);
      expect(failing.exitCode).toBe(1);
      expect(failing.stdout).toContain("unknown");
      expect(failing.stdout).toContain("not in this surface");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("exits 2 when the surface's params no longer bind", () => {
    const root = makeProject();
    try {
      const path = join(root, ".codemap", "surfaces", "by-name.json");
      expect(
        run(
          root,
          "query",
          "--json",
          "--recipe",
          "by-name",
          "--params",
          "name=entry",
          "--surface",
          path,
        ).exitCode,
      ).toBe(0);
      const doc = readJson<{
        params: Record<string, string>;
        rows: { signal_id: string }[];
      }>(path);
      const signalId = doc.rows[0]!.signal_id;

      doc.params = { bogus: "entry" };
      writeFileSync(path, JSON.stringify(doc));
      const unknownParam = verify(
        root,
        "--surface",
        path,
        "--cite",
        signalId,
        "--json",
      );
      expect(unknownParam.exitCode).toBe(2);
      expect(String(unknownParam.json?.error)).toContain(
        'unknown param "bogus"',
      );

      doc.params = {};
      writeFileSync(path, JSON.stringify(doc));
      const missingRequired = verify(
        root,
        "--surface",
        path,
        "--cite",
        signalId,
        "--json",
      );
      expect(missingRequired.exitCode).toBe(2);
      expect(String(missingRequired.json?.error)).toContain(
        'missing required param "name"',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a tampered surface whose recorded SQL writes, without writing any file", () => {
    const root = makeProject();
    try {
      const { path } = surfaceEntry(root);
      // The replay runs the recorded statement read-only. A user-supplied
      // surface that records a writing statement must be refused before
      // anything is written: exit 2, and the target never appears.
      const probe = join(root, ".codemap", "probe.db");
      const doc = readJson<{ recipe: { sql: string } }>(path);
      const writing = [
        [`VACUUM INTO '${probe}'`, "not allowed in queries"],
        [`ATTACH DATABASE '${probe}' AS probe`, "not allowed in queries"],
        // A CTE-prefixed write passes the first-keyword allow-list, so only
        // the read-only connection keeps it from executing.
        ["WITH x AS (SELECT 1) DELETE FROM symbols", "readonly"],
      ] as const;
      for (const [sql, expectedError] of writing) {
        doc.recipe.sql = sql;
        writeFileSync(path, JSON.stringify(doc));
        const refused = verify(
          root,
          "--surface",
          path,
          "--cite",
          FABRICATED,
          "--json",
        );
        expect(refused.exitCode, sql).toBe(2);
        expect(String(refused.json?.error), sql).toContain(expectedError);
        expect(existsSync(probe), sql).toBe(false);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("replays a two-parameter surface in the recorded order after the declaration changes", () => {
    const root = makeProject();
    try {
      const recipes = join(root, ".codemap", "recipes");
      writeFileSync(
        join(recipes, "by-two.sql"),
        "SELECT file_path, name FROM symbols WHERE name = ? AND file_path = ? ORDER BY file_path",
      );
      const frontmatter = (first: string, second: string): string =>
        `---\nparams:\n  - name: ${first}\n    type: string\n    required: true\n  - name: ${second}\n    type: string\n    required: true\n---\nSymbols by name and file.\n`;
      writeFileSync(
        join(recipes, "by-two.md"),
        frontmatter("name", "file_path"),
      );

      const path = join(root, ".codemap", "surfaces", "by-two.json");
      const written = run(
        root,
        "query",
        "--json",
        "--recipe",
        "by-two",
        "--params",
        "name=entry,file_path=src/entry.ts",
        "--surface",
        path,
      );
      expect(written.exitCode, written.stderr).toBe(0);
      const doc = readJson<{
        param_order?: string[];
        rows: { signal_id: string }[];
      }>(path);
      // The writer records the binding order of the `?` placeholders — the
      // replay below uses it as written, with no hand-edit.
      expect(doc.param_order).toEqual(["name", "file_path"]);
      const signalId = doc.rows[0]!.signal_id;

      // The declaration order swaps after the surface was written. Binding in
      // the new order would swap the values and lose the row; the recorded
      // order keeps the replay correct.
      writeFileSync(
        join(recipes, "by-two.md"),
        frontmatter("file_path", "name"),
      );
      const verified = verify(
        root,
        "--surface",
        path,
        "--cite",
        signalId,
        "--json",
      );
      expect(verified.exitCode, verified.stdout).toBe(0);
      expect(verified.json?.counts).toEqual({
        total: 1,
        valid: 1,
        stale: 0,
        unknown: 0,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("verifies a multi-parameter surface end to end, with no hand-edited order", () => {
    const root = makeProject();
    try {
      const recipes = join(root, ".codemap", "recipes");
      writeFileSync(
        join(recipes, "by-two.sql"),
        "SELECT file_path, name FROM symbols WHERE name = ? AND file_path = ? ORDER BY file_path",
      );
      writeFileSync(
        join(recipes, "by-two.md"),
        "---\nparams:\n  - name: name\n    type: string\n    required: true\n  - name: file_path\n    type: string\n    required: true\n---\nSymbols by name and file.\n",
      );
      const path = join(root, ".codemap", "surfaces", "by-two.json");
      const written = run(
        root,
        "query",
        "--json",
        "--recipe",
        "by-two",
        "--params",
        "name=entry,file_path=src/entry.ts",
        "--surface",
        path,
      );
      expect(written.exitCode, written.stderr).toBe(0);
      const doc = readJson<{
        param_order?: string[];
        rows: { signal_id: string }[];
      }>(path);
      // The writer records the binding order of the `?` placeholders.
      expect(doc.param_order).toEqual(["name", "file_path"]);
      const signalId = doc.rows[0]!.signal_id;

      const verified = verify(
        root,
        "--surface",
        path,
        "--cite",
        signalId,
        "--json",
      );
      expect(verified.exitCode, verified.stdout).toBe(0);
      expect(verified.json?.counts).toEqual({
        total: 1,
        valid: 1,
        stale: 0,
        unknown: 0,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("exits 2 for a multi-parameter surface without a recorded parameter order", () => {
    const root = makeProject();
    try {
      const recipes = join(root, ".codemap", "recipes");
      writeFileSync(
        join(recipes, "by-two.sql"),
        "SELECT file_path, name FROM symbols WHERE name = ? AND file_path = ? ORDER BY file_path",
      );
      writeFileSync(
        join(recipes, "by-two.md"),
        "---\nparams:\n  - name: name\n    type: string\n    required: true\n  - name: file_path\n    type: string\n    required: true\n---\nSymbols by name and file.\n",
      );
      const path = join(root, ".codemap", "surfaces", "by-two.json");
      const written = run(
        root,
        "query",
        "--json",
        "--recipe",
        "by-two",
        "--params",
        "name=entry,file_path=src/entry.ts",
        "--surface",
        path,
      );
      expect(written.exitCode, written.stderr).toBe(0);
      // Simulate a surface written before the field existed (or hand-cut):
      // strip the recorded order the writer now always writes.
      const doc = readJson<{
        param_order?: string[];
        rows: { signal_id: string }[];
      }>(path);
      const signalId = doc.rows[0]!.signal_id;
      delete doc.param_order;
      writeFileSync(path, JSON.stringify(doc));
      const verified = verify(
        root,
        "--surface",
        path,
        "--cite",
        signalId,
        "--json",
      );
      expect(verified.exitCode).toBe(2);
      expect(String(verified.json?.error)).toContain("parameter order");
      expect(String(verified.json?.error)).toContain("codemap query --surface");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("exits 2 when the surface's index schema is from another build", () => {
    const root = makeProject();
    try {
      const { path, signalId } = surfaceEntry(root);
      const doc = readJson<{ index: { schema_version: number } }>(path);
      doc.index.schema_version = 1;
      writeFileSync(path, JSON.stringify(doc));

      const verified = verify(
        root,
        "--surface",
        path,
        "--cite",
        signalId,
        "--json",
      );
      expect(verified.exitCode).toBe(2);
      expect(String(verified.json?.error)).toContain("index schema");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("exits 2 on an unreadable or malformed surface", () => {
    const root = makeProject();
    try {
      const missing = join(root, ".codemap", "surfaces", "nope.json");
      const notFound = verify(
        root,
        "--surface",
        missing,
        "--cite",
        FABRICATED,
        "--json",
      );
      expect(notFound.exitCode).toBe(2);
      expect(notFound.json?.error).toBeDefined();

      const broken = join(root, ".codemap", "surfaces", "broken.json");
      mkdirSync(join(root, ".codemap", "surfaces"), { recursive: true });
      writeFileSync(broken, "{ not json");
      const malformed = verify(
        root,
        "--surface",
        broken,
        "--cite",
        FABRICATED,
        "--json",
      );
      expect(malformed.exitCode).toBe(2);
      expect(malformed.json?.error).toBeDefined();

      const { path } = surfaceEntry(root);
      const doc = readJson<{ version: number }>(path);
      doc.version = 99;
      writeFileSync(path, JSON.stringify(doc));
      const wrongVersion = verify(
        root,
        "--surface",
        path,
        "--cite",
        FABRICATED,
        "--json",
      );
      expect(wrongVersion.exitCode).toBe(2);
      expect(String(wrongVersion.json?.error)).toContain("version 99");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("exits 2 on usage errors", () => {
    const root = makeProject();
    try {
      const { path } = surfaceEntry(root);

      // Parse-level usage errors follow the repo convention: stderr, exit 2.
      const noCitations = verify(root, "--surface", path, "--json");
      expect(noCitations.exitCode).toBe(2);
      expect(noCitations.stderr).toContain("nothing to check");

      const noSurface = verify(root, "--cite", FABRICATED, "--json");
      expect(noSurface.exitCode).toBe(2);
      expect(noSurface.stderr).toContain("--surface");

      const badId = verify(
        root,
        "--surface",
        path,
        "--cite",
        "sig_nope",
        "--json",
      );
      expect(badId.exitCode).toBe(2);
      expect(badId.stderr).toContain("not a signal_id");

      const unknownFlag = verify(root, "--surface", path, "--bogus", "--json");
      expect(unknownFlag.exitCode).toBe(2);
      expect(unknownFlag.stderr).toContain("--bogus");

      const missingDoc = verify(
        root,
        "--surface",
        path,
        "--doc",
        join(root, "nope.md"),
        "--json",
      );
      expect(missingDoc.exitCode).toBe(2);
      expect(String(missingDoc.json?.error)).toContain("cannot read --doc");

      const emptyDoc = join(root, ".codemap", "empty.md");
      writeFileSync(emptyDoc, "no citations here\n");
      const noTokens = verify(
        root,
        "--surface",
        path,
        "--doc",
        emptyDoc,
        "--json",
      );
      expect(noTokens.exitCode).toBe(2);
      expect(String(noTokens.json?.error)).toContain("no citation tokens");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("exits 2 on a malformed decision surface file", () => {
    const root = makeProject();
    try {
      const { path, signalId } = surfaceEntry(root);
      const doc = readJson<Record<string, unknown>>(path);
      const malformed = join(root, ".codemap", "surfaces", "malformed.json");
      writeFileSync(malformed, JSON.stringify({ ...doc, rows: [null] }));

      const result = verify(
        root,
        "--surface",
        malformed,
        "--cite",
        signalId,
        "--json",
      );
      expect(result.exitCode).toBe(2);
      const error = String(result.json?.error);
      expect(error).toContain("codemap verify:");
      expect(error).not.toContain("Cannot read");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("documents its exit codes in --help", () => {
    const result = Bun.spawnSync([process.execPath, ENTRY, "verify", "--help"]);
    expect(result.exitCode).toBe(0);
    const help = result.stdout.toString();
    expect(help).toContain("codemap verify --surface <file>");
    expect(help).toContain("--cite <signal_id>");
    expect(help).toContain("--doc <path>");
    expect(help).toContain("Exit codes:");
    expect(help).toContain("1  at least one citation is stale or unknown");
    expect(help).toContain("2  usage or config error");
  });
});

describe("parseVerifyRest", () => {
  const ID = `sig_${"a".repeat(32)}`;

  it("parses repeatable --cite / --doc with --json and --no-auto-index", () => {
    expect(
      parseVerifyRest([
        "verify",
        "--surface",
        "surface.json",
        "--cite",
        ID,
        "--cite",
        `sig_${"b".repeat(32)}`,
        "--doc",
        "a.md",
        "--doc",
        "b.md",
        "--json",
        "--no-auto-index",
      ]),
    ).toEqual({
      kind: "run",
      surface: "surface.json",
      cites: [ID, `sig_${"b".repeat(32)}`],
      docs: ["a.md", "b.md"],
      json: true,
      noAutoIndex: true,
    });
  });

  it("returns help before touching flags", () => {
    expect(parseVerifyRest(["verify", "--help"])).toEqual({ kind: "help" });
  });

  it("rejects a missing surface, a malformed id, an empty doc and stray tokens", () => {
    const cases: [string[], string][] = [
      [["verify", "--cite", ID], "--surface"],
      [["verify", "--surface", "s.json"], "nothing to check"],
      [["verify", "--surface", "s.json", "--cite", "sig_nope"], "signal_id"],
      [["verify", "--surface", "s.json", "--doc", ""], "--doc"],
      [["verify", "--surface", "s.json", "--bogus"], "--bogus"],
      [["verify", "--surface", "s.json", "stray"], "stray"],
    ];
    for (const [rest, expected] of cases) {
      const parsed = parseVerifyRest(rest);
      expect(parsed.kind).toBe("error");
      if (parsed.kind === "error") expect(parsed.message).toContain(expected);
    }
  });
});

describe("renderVerifyText", () => {
  it("renders a malformed id in plain words", () => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: string) => {
      lines.push(line);
    };
    try {
      renderVerifyText({
        surface: "surface.json",
        surface_version: 1,
        ok: false,
        counts: { total: 1, valid: 0, stale: 0, unknown: 1 },
        citations: [
          {
            signal_id: `sig_${"0".repeat(16)}`,
            status: "unknown",
            reason: "malformed",
            sources: ["review.md"],
          },
        ],
      });
    } finally {
      console.log = original;
    }
    const text = lines.join("\n");
    expect(text).toContain("malformed");
    expect(text).not.toContain("not in this surface");
    expect(text).toContain("1 citation(s): 0 valid, 0 stale, 1 unknown.");
  });

  it("renders every status with its detail and the counts line", () => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: string) => {
      lines.push(line);
    };
    try {
      renderVerifyText({
        surface: "surface.json",
        surface_version: 1,
        ok: false,
        counts: { total: 4, valid: 1, stale: 1, unknown: 2 },
        citations: [
          {
            signal_id: `sig_${"a".repeat(32)}`,
            status: "valid",
            recipe_id: "entry",
            row_key: '{"name":"entry"}',
            sources: ["--cite"],
          },
          {
            signal_id: `sig_${"b".repeat(32)}`,
            status: "stale",
            recipe_id: null,
            row_key: '{"name":"stale"}',
            sources: ["--cite"],
          },
          {
            signal_id: `sig_${"c".repeat(32)}`,
            status: "unknown",
            reason: "missing",
            recipe_id: "entry",
            row_key: '{"name":"gone"}',
            sources: ["--cite"],
          },
          {
            signal_id: `sig_${"d".repeat(32)}`,
            status: "unknown",
            reason: "not-in-surface",
            sources: ["review.md"],
          },
        ],
      });
    } finally {
      console.log = original;
    }
    const text = lines.join("\n");
    expect(text).toContain("Decision surface: surface.json (version 1)");
    expect(text).toContain("STATUS");
    expect(text).toContain('entry {"name":"entry"}');
    expect(text).toContain('(ad-hoc SQL) {"name":"stale"} - evidence changed');
    expect(text).toContain('entry {"name":"gone"} - no longer in the index');
    expect(text).toContain("not in this surface");
    expect(text).toContain("4 citation(s): 1 valid, 1 stale, 2 unknown.");
  });
});
