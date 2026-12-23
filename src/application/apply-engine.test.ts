import { describe, expect, it } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { hashContent } from "../hash";
import { tempDirs } from "../test-helpers/temp-dirs";
import { applyDiffPayload } from "./apply-engine";
import type { ApplyJsonPayload } from "./apply-engine";
import { computeEvidenceHash } from "./decision-surface";

const tempDir = tempDirs();

function tmpProject(): string {
  return tempDir("codemap-apply-test-");
}

function writeSource(root: string, relPath: string, content: string): void {
  const absPath = join(root, relPath);
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, content, "utf8");
}

function readSource(root: string, relPath: string): string {
  return readFileSync(join(root, relPath), "utf8");
}

describe("applyDiffPayload", () => {
  describe("happy paths", () => {
    it("returns a clean dry-run envelope for a single-row valid input", () => {
      const root = tmpProject();
      writeSource(root, "a.ts", "const foo = 1;\n");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "a.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "bar",
          },
        ],
        projectRoot: root,
        dryRun: true,
      });

      expect(result.mode).toBe("dry-run");
      expect(result.applied).toBe(false);
      expect(result.conflicts).toEqual([]);
      expect(result.files).toEqual([{ file_path: "a.ts", rows_applied: 0 }]);
      expect(result.summary).toEqual({
        files: 1,
        files_modified: 0,
        rows: 1,
        rows_applied: 0,
        conflicts: 0,
        files_with_conflicts: 0,
      });
    });

    it("collapses N rows targeting the same file into one ApplyFile entry", () => {
      const root = tmpProject();
      writeSource(root, "a.ts", "const foo = 1;\nconst foo2 = 2;\n");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "a.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "bar",
          },
          {
            file_path: "a.ts",
            line_start: 2,
            before_pattern: "foo2",
            after_pattern: "bar2",
          },
        ],
        projectRoot: root,
        dryRun: true,
      });

      expect(result.files).toEqual([{ file_path: "a.ts", rows_applied: 0 }]);
      expect(result.summary.files).toBe(1);
      expect(result.summary.rows).toBe(2);
    });

    it("sorts files[] by path for deterministic envelope output", () => {
      const root = tmpProject();
      writeSource(root, "z.ts", "const foo = 1;\n");
      writeSource(root, "a.ts", "const foo = 1;\n");
      writeSource(root, "m.ts", "const foo = 1;\n");

      const result = applyDiffPayload({
        rows: ["z.ts", "a.ts", "m.ts"].map((file_path) => ({
          file_path,
          line_start: 1,
          before_pattern: "foo",
          after_pattern: "bar",
        })),
        projectRoot: root,
        dryRun: true,
      });

      expect(result.files.map((f) => f.file_path)).toEqual([
        "a.ts",
        "m.ts",
        "z.ts",
      ]);
    });

    it("matches substrings inside lines (not whole-line exact) — mirrors buildDiffJson", () => {
      const root = tmpProject();
      writeSource(root, "a.ts", "  const foo = 1;\n");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "a.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "bar",
          },
        ],
        projectRoot: root,
        dryRun: true,
      });

      expect(result.conflicts).toEqual([]);
      expect(result.files).toHaveLength(1);
    });
  });

  describe("conflict reporting (Q3 scan-and-collect)", () => {
    it("reports `file missing` when the path doesn't exist", () => {
      const root = tmpProject();

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "ghost.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "bar",
          },
        ],
        projectRoot: root,
        dryRun: true,
      });

      expect(result.conflicts).toEqual([
        {
          file_path: "ghost.ts",
          line_start: 1,
          before_pattern: "foo",
          actual_at_line: "",
          reason: "file missing",
        },
      ]);
      expect(result.files).toEqual([]);
      expect(result.summary.conflicts).toBe(1);
      expect(result.summary.files_with_conflicts).toBe(1);
    });

    it("reports `line out of range` when line_start exceeds EOF", () => {
      const root = tmpProject();
      writeSource(root, "a.ts", "const foo = 1;\n");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "a.ts",
            line_start: 99,
            before_pattern: "foo",
            after_pattern: "bar",
          },
        ],
        projectRoot: root,
        dryRun: true,
      });

      expect(result.conflicts[0]).toMatchObject({
        file_path: "a.ts",
        line_start: 99,
        reason: "line out of range",
        actual_at_line: "",
      });
    });

    it("reports `line content drifted` with the actual disk content", () => {
      const root = tmpProject();
      writeSource(root, "a.ts", "const bar = 1;\n");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "a.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "baz",
          },
        ],
        projectRoot: root,
        dryRun: true,
      });

      expect(result.conflicts[0]).toEqual({
        file_path: "a.ts",
        line_start: 1,
        before_pattern: "foo",
        actual_at_line: "const bar = 1;",
        reason: "line content drifted",
      });
    });

    it("collects ALL conflicts (Q3 scan-and-collect, not fail-fast)", () => {
      const root = tmpProject();
      writeSource(root, "a.ts", "const a = 1;\n");
      writeSource(root, "b.ts", "const b = 2;\n");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "a.ts",
            line_start: 1,
            before_pattern: "FOO",
            after_pattern: "X",
          },
          {
            file_path: "b.ts",
            line_start: 1,
            before_pattern: "BAR",
            after_pattern: "Y",
          },
          {
            file_path: "ghost.ts",
            line_start: 1,
            before_pattern: "BAZ",
            after_pattern: "Z",
          },
        ],
        projectRoot: root,
        dryRun: true,
      });

      expect(result.conflicts).toHaveLength(3);
      expect(result.summary.files_with_conflicts).toBe(3);
      // Q2 (c) — any conflict aborts the run; nothing reported as applicable.
      expect(result.files).toEqual([]);
    });

    it("clears files[] entirely when ANY row conflicts (Q2 (c) all-or-nothing)", () => {
      const root = tmpProject();
      writeSource(root, "good.ts", "const foo = 1;\n");
      // bad.ts intentionally missing.

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "good.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "bar",
          },
          {
            file_path: "bad.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "bar",
          },
        ],
        projectRoot: root,
        dryRun: true,
      });

      expect(result.conflicts).toHaveLength(1);
      expect(result.files).toEqual([]);
    });
  });

  describe("row-shape validation", () => {
    it("silently skips rows missing required keys (mirrors buildDiffJson)", () => {
      const root = tmpProject();
      writeSource(root, "a.ts", "const foo = 1;\n");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "a.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "bar",
          },
          { file_path: "a.ts", line_start: 1, before_pattern: "foo" }, // missing after
          {
            file_path: "a.ts",
            line_start: 0,
            before_pattern: "foo",
            after_pattern: "bar",
          }, // line_start not positive
          { line_start: 1, before_pattern: "foo", after_pattern: "bar" }, // missing file_path
        ] as Record<string, unknown>[],
        projectRoot: root,
        dryRun: true,
      });

      expect(result.summary.rows).toBe(1);
      expect(result.conflicts).toEqual([]);
    });

    it("returns the empty envelope for an empty row set", () => {
      const root = tmpProject();

      const result: ApplyJsonPayload = applyDiffPayload({
        rows: [],
        projectRoot: root,
        dryRun: true,
      });

      expect(result).toEqual({
        mode: "dry-run",
        applied: false,
        files: [],
        conflicts: [],
        summary: {
          files: 0,
          files_modified: 0,
          rows: 0,
          rows_applied: 0,
          conflicts: 0,
          files_with_conflicts: 0,
        },
      });
    });
  });

  describe("apply-mode (phase-2 writes)", () => {
    it.skipIf(process.platform === "win32")(
      "preserves a rewritten script's 0755 mode",
      () => {
        const root = tmpProject();
        const scriptPath = join(root, "run.sh");
        writeSource(root, "run.sh", "#!/bin/sh\necho before\n");
        chmodSync(scriptPath, 0o755);

        const result = applyDiffPayload({
          rows: [
            {
              file_path: "run.sh",
              line_start: 2,
              before_pattern: "echo before",
              after_pattern: "echo after",
            },
          ],
          projectRoot: root,
          dryRun: false,
        });

        expect(result.applied).toBe(true);
        expect(readSource(root, "run.sh")).toBe("#!/bin/sh\necho after\n");
        expect(lstatSync(scriptPath).mode & 0o7777).toBe(0o755);
      },
    );

    it("writes the transformed content to disk and reports applied=true", () => {
      const root = tmpProject();
      writeSource(root, "a.ts", "const foo = 1;\n");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "a.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "bar",
          },
        ],
        projectRoot: root,
        dryRun: false,
      });

      expect(result.mode).toBe("apply");
      expect(result.applied).toBe(true);
      expect(result.files).toEqual([{ file_path: "a.ts", rows_applied: 1 }]);
      expect(result.summary).toEqual({
        files: 1,
        files_modified: 1,
        rows: 1,
        rows_applied: 1,
        conflicts: 0,
        files_with_conflicts: 0,
      });
      expect(readSource(root, "a.ts")).toBe("const bar = 1;\n");
    });

    it("applies multiple rows to the same file in descending line order", () => {
      const root = tmpProject();
      writeSource(
        root,
        "a.ts",
        "const foo = 1;\nconst bar = 2;\nconst baz = 3;\n",
      );

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "a.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "ONE",
          },
          {
            file_path: "a.ts",
            line_start: 2,
            before_pattern: "bar",
            after_pattern: "TWO",
          },
          {
            file_path: "a.ts",
            line_start: 3,
            before_pattern: "baz",
            after_pattern: "THREE",
          },
        ],
        projectRoot: root,
        dryRun: false,
      });

      expect(result.applied).toBe(true);
      expect(result.files[0]?.rows_applied).toBe(3);
      expect(readSource(root, "a.ts")).toBe(
        "const ONE = 1;\nconst TWO = 2;\nconst THREE = 3;\n",
      );
    });

    it("preserves CRLF line endings via raw `\\n` split + join", () => {
      const root = tmpProject();
      writeSource(root, "a.ts", "const foo = 1;\r\nconst bar = 2;\r\n");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "a.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "FOO",
          },
        ],
        projectRoot: root,
        dryRun: false,
      });

      expect(result.applied).toBe(true);
      expect(readSource(root, "a.ts")).toBe(
        "const FOO = 1;\r\nconst bar = 2;\r\n",
      );
    });

    it("escapes `$` in after_pattern per GetSubstitution (mirrors buildDiffJson)", () => {
      const root = tmpProject();
      writeSource(root, "a.ts", "const inject = 1;\n");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "a.ts",
            line_start: 1,
            before_pattern: "inject",
            after_pattern: "$inject",
          },
        ],
        projectRoot: root,
        dryRun: false,
      });

      expect(result.applied).toBe(true);
      expect(readSource(root, "a.ts")).toBe("const $inject = 1;\n");
    });

    it("does NOT write any file when conflicts abort phase 2 (Q2 (c))", () => {
      const root = tmpProject();
      writeSource(root, "good.ts", "const foo = 1;\n");
      // bad.ts intentionally missing.
      const goodBefore = readSource(root, "good.ts");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "good.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "bar",
          },
          {
            file_path: "bad.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "bar",
          },
        ],
        projectRoot: root,
        dryRun: false,
      });

      expect(result.mode).toBe("apply");
      expect(result.applied).toBe(false);
      expect(result.conflicts).toHaveLength(1);
      // good.ts must be untouched even though its row would have validated.
      expect(readSource(root, "good.ts")).toBe(goodBefore);
    });

    it("returns applied=false / mode=apply when no rows are applicable", () => {
      const root = tmpProject();

      const result = applyDiffPayload({
        rows: [],
        projectRoot: root,
        dryRun: false,
      });

      expect(result.mode).toBe("apply");
      expect(result.applied).toBe(false);
      expect(result.files).toEqual([]);
      expect(result.summary.rows_applied).toBe(0);
    });

    it("does NOT leave behind any `*.codemap-apply-*.tmp` siblings", () => {
      const root = tmpProject();
      writeSource(root, "a.ts", "const foo = 1;\n");

      applyDiffPayload({
        rows: [
          {
            file_path: "a.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "bar",
          },
        ],
        projectRoot: root,
        dryRun: false,
      });

      const siblings = readdirSync(root);
      expect(siblings.some((s) => s.includes("codemap-apply-"))).toBe(false);
    });
  });

  describe("path-containment guard (F1 — triangulated review 2026-05-06)", () => {
    it("rejects `..`-traversal and never writes outside the project root", () => {
      const root = join(tmpProject(), "project");
      writeSource(root, "in.ts", "const foo = 1;\n");
      // Sibling-of-root file the malicious row would otherwise hit.
      const outsidePath = join(root, "..", "outside.ts");
      writeFileSync(outsidePath, "const foo = 1;\n", "utf8");
      const before = readFileSync(outsidePath, "utf8");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "../outside.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "PWNED",
          },
        ],
        projectRoot: root,
        dryRun: false,
      });

      expect(result.applied).toBe(false);
      expect(result.conflicts).toEqual([
        {
          file_path: "../outside.ts",
          line_start: 1,
          before_pattern: "foo",
          actual_at_line: "",
          reason: "path escapes project root",
        },
      ]);
      expect(readFileSync(outsidePath, "utf8")).toBe(before);
    });

    it("rejects absolute file_path inputs", () => {
      const root = tmpProject();

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "/etc/passwd",
            line_start: 1,
            before_pattern: "root",
            after_pattern: "X",
          },
        ],
        projectRoot: root,
        dryRun: false,
      });

      expect(result.applied).toBe(false);
      expect(result.conflicts[0]).toMatchObject({
        reason: "path escapes project root",
      });
    });

    it("rejects nested traversal that resolves outside the root", () => {
      const root = tmpProject();

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "src/../../sibling.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "X",
          },
        ],
        projectRoot: root,
        dryRun: false,
      });

      expect(result.conflicts[0]?.reason).toBe("path escapes project root");
    });

    it("rejects symlinked file_path and leaves the symlink intact", () => {
      const root = tmpProject();
      writeSource(root, "real.ts", "const foo = 1;\n");
      symlinkSync(join(root, "real.ts"), join(root, "link.ts"));

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "link.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "bar",
          },
        ],
        projectRoot: root,
        dryRun: false,
      });

      expect(result.applied).toBe(false);
      expect(result.conflicts).toEqual([
        {
          file_path: "link.ts",
          line_start: 1,
          before_pattern: "foo",
          actual_at_line: "",
          reason: "path is a symlink",
        },
      ]);
      expect(lstatSync(join(root, "link.ts")).isSymbolicLink()).toBe(true);
      expect(readSource(root, "real.ts")).toBe("const foo = 1;\n");
    });
  });

  describe("overlap detection (F2 — triangulated review 2026-05-06)", () => {
    it("emits a conflict on duplicate (file_path, line_start) and writes nothing", () => {
      const root = tmpProject();
      writeSource(root, "a.ts", "const foo = 1;\n");
      writeSource(root, "b.ts", "const foo = 1;\n");
      const aBefore = readSource(root, "a.ts");
      const bBefore = readSource(root, "b.ts");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "a.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "AAA",
          },
          {
            file_path: "b.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "BBB",
          },
          // Duplicate on b.ts:1 — pre-fix triggered a phase-2 throw after a.ts had already renamed.
          {
            file_path: "b.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "CCC",
          },
        ],
        projectRoot: root,
        dryRun: false,
      });

      expect(result.applied).toBe(false);
      expect(result.conflicts).toHaveLength(1);
      expect(result.conflicts[0]).toMatchObject({
        file_path: "b.ts",
        line_start: 1,
        reason: "duplicate edit on same line",
      });
      // CRITICAL — neither file may have been touched; Q2 (c) holds.
      expect(readSource(root, "a.ts")).toBe(aBefore);
      expect(readSource(root, "b.ts")).toBe(bBefore);
    });

    it("dedups `a.ts` and `./a.ts` to the same canonical key", () => {
      const root = tmpProject();
      writeSource(root, "a.ts", "const foo = 1;\n");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "a.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "X",
          },
          // Same disk file via a different spelling — pre-fix this evaded
          // the overlap guard and racing writes clobbered each other.
          {
            file_path: "./a.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "Y",
          },
        ],
        projectRoot: root,
        dryRun: false,
      });

      expect(result.applied).toBe(false);
      expect(result.conflicts[0]?.reason).toBe("duplicate edit on same line");
      expect(readSource(root, "a.ts")).toBe("const foo = 1;\n");
    });
  });

  describe("after_pattern allows empty string (deletion)", () => {
    it("deletes the leftmost match of `before_pattern` when `after_pattern` is empty", () => {
      const root = tmpProject();
      writeSource(root, "a.ts", "// FIXME(team): this comment\nconst x = 1;\n");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "a.ts",
            line_start: 1,
            before_pattern: "FIXME(team): ",
            after_pattern: "",
          },
        ],
        projectRoot: root,
        dryRun: false,
      });

      expect(result.applied).toBe(true);
      expect(result.summary.rows_applied).toBe(1);
      expect(readSource(root, "a.ts")).toBe("// this comment\nconst x = 1;\n");
    });

    it("still rejects a row with empty `before_pattern`", () => {
      // Empty `before_pattern` would match anywhere on the line — a row
      // with `before: ""` is malformed, not a deletion intent.
      const root = tmpProject();
      writeSource(root, "a.ts", "const foo = 1;\n");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "a.ts",
            line_start: 1,
            before_pattern: "",
            after_pattern: "anything",
          },
        ],
        projectRoot: root,
        dryRun: true,
      });

      expect(result.summary.rows).toBe(0); // row silently dropped
      expect(result.summary.files).toBe(0);
      expect(result.files).toEqual([]);
    });
  });

  describe("same-line edits (column-addressed, applied right-to-left)", () => {
    it("renames two occurrences on one line when two rows target it", () => {
      // Pre-fix this aborted the whole run with `duplicate edit on same line`:
      // `import { foo } from "./m"; foo();` is a legitimate rename shape
      // (import specifier row + call-site row on the same line).
      const root = tmpProject();
      writeSource(root, "x.ts", 'import { foo } from "./m"; foo();\n');

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "x.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "barbar",
          },
          {
            file_path: "x.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "barbar",
          },
        ],
        projectRoot: root,
        dryRun: false,
      });

      expect(result.applied).toBe(true);
      expect(result.summary.rows_applied).toBe(2);
      expect(readSource(root, "x.ts")).toBe(
        'import { barbar } from "./m"; barbar();\n',
      );
    });

    it("renames distinct patterns on one line in either row order", () => {
      const root = tmpProject();
      writeSource(root, "a.ts", "const foo = helper();\n");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "a.ts",
            line_start: 1,
            before_pattern: "helper",
            after_pattern: "helperTwo",
          },
          {
            file_path: "a.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "bar",
          },
        ],
        projectRoot: root,
        dryRun: false,
      });

      expect(result.applied).toBe(true);
      expect(readSource(root, "a.ts")).toBe("const bar = helperTwo();\n");
    });

    it("uses an explicit column_start to pick the addressed occurrence", () => {
      // Two homonyms on one line: only the second is the target symbol.
      const root = tmpProject();
      writeSource(root, "b.ts", "other.fn() + mine.fn();\n");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "b.ts",
            line_start: 1,
            before_pattern: "fn",
            after_pattern: "run",
            column_start: 18,
          },
        ],
        projectRoot: root,
        dryRun: false,
      });

      expect(result.applied).toBe(true);
      expect(readSource(root, "b.ts")).toBe("other.fn() + mine.run();\n");
    });

    it("conflicts on a stale column instead of falling back to the pattern", () => {
      // R1: a row with column_start claims only at that exact column. When the
      // line no longer holds the pattern there it is `line content drifted` —
      // never a scan to another occurrence (wrong edit > no edit).
      const root = tmpProject();
      writeSource(root, "c.ts", "mine.fn();\n");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "c.ts",
            line_start: 1,
            before_pattern: "fn",
            after_pattern: "run",
            column_start: 0,
          },
        ],
        projectRoot: root,
        dryRun: false,
      });

      expect(result.applied).toBe(false);
      expect(result.conflicts[0]?.reason).toBe("line content drifted");
      expect(readSource(root, "c.ts")).toBe("mine.fn();\n");
    });

    it("conflicts on a stale column rather than editing a string literal elsewhere on the line", () => {
      // R1 string-literal case: the `L?.fn` row's column points at `L!.fn`
      // (no match at that column) while the same text appears inside a string.
      // The scan fallback used to rewrite the string; now it conflicts and
      // the string is unchanged.
      const root = tmpProject();
      writeSource(root, "a.ts", 'const r = L!.fn; const label = "L?.fn";\n');
      // Column of `L` in `L!.fn` (0-based): "const r = " is 10 chars.
      const result = applyDiffPayload({
        rows: [
          {
            file_path: "a.ts",
            line_start: 1,
            before_pattern: "L?.fn",
            after_pattern: "L?.renamed",
            column_start: 10,
          },
        ],
        projectRoot: root,
        dryRun: false,
      });

      expect(result.applied).toBe(false);
      expect(result.conflicts[0]?.reason).toBe("line content drifted");
      expect(readSource(root, "a.ts")).toBe(
        'const r = L!.fn; const label = "L?.fn";\n',
      );
    });

    it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
      "refuses an invalid column_start (%p) instead of scanning the line",
      (column) => {
        const root = tmpProject();
        writeSource(root, "a.ts", "const foo = 1; const foo = 2;\n");

        const result = applyDiffPayload({
          rows: [
            {
              file_path: "a.ts",
              line_start: 1,
              before_pattern: "foo",
              after_pattern: "bar",
              column_start: column,
            },
          ],
          projectRoot: root,
          dryRun: false,
        });

        expect(result.applied).toBe(false);
        expect(result.conflicts[0]?.reason).toBe("invalid column_start");
        expect(readSource(root, "a.ts")).toBe(
          "const foo = 1; const foo = 2;\n",
        );
      },
    );

    it("still reports drift when the pattern is gone from the line", () => {
      const root = tmpProject();
      writeSource(root, "e.ts", "mine.run();\n");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "e.ts",
            line_start: 1,
            before_pattern: "fn",
            after_pattern: "run",
            column_start: 5,
          },
        ],
        projectRoot: root,
        dryRun: false,
      });

      expect(result.conflicts[0]?.reason).toBe("line content drifted");
      expect(readSource(root, "e.ts")).toBe("mine.run();\n");
    });

    it("refuses truly overlapping edits and writes nothing", () => {
      const root = tmpProject();
      writeSource(root, "d.ts", "const foo = 1;\n");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "d.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "bar",
            column_start: 6,
          },
          {
            file_path: "d.ts",
            line_start: 1,
            before_pattern: "oo",
            after_pattern: "zz",
            column_start: 7,
          },
        ],
        projectRoot: root,
        dryRun: false,
      });

      expect(result.applied).toBe(false);
      expect(result.conflicts[0]?.reason).toBe("duplicate edit on same line");
      expect(readSource(root, "d.ts")).toBe("const foo = 1;\n");
    });

    it("resolves a column-hinted row before an unhinted row on the same line", () => {
      // Reviewer finding 2: the unhinted row must not steal the span the
      // later hinted row addresses; the unhinted row takes a free occurrence.
      const root = tmpProject();
      writeSource(root, "a.ts", "foo(); foo();\n");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "a.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "bar",
          },
          {
            file_path: "a.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "baz",
            column_start: 0,
          },
        ],
        projectRoot: root,
        dryRun: false,
      });

      expect(result.applied).toBe(true);
      expect(result.conflicts).toEqual([]);
      expect(readSource(root, "a.ts")).toBe("baz(); bar();\n");
    });

    it("conflicts when an explicit column is stale rather than renaming the second call", () => {
      // R1 stale-column case: `bar(); bar()` became `baz(); bar()`. A row for
      // column 0 must conflict, never silently rename the second call.
      const root = tmpProject();
      writeSource(root, "f.ts", "baz(); bar();\n");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "f.ts",
            line_start: 1,
            before_pattern: "bar",
            after_pattern: "qux",
            column_start: 0,
          },
        ],
        projectRoot: root,
        dryRun: false,
      });

      expect(result.applied).toBe(false);
      expect(result.conflicts[0]?.reason).toBe("line content drifted");
      expect(readSource(root, "f.ts")).toBe("baz(); bar();\n");
    });
  });

  describe("same-line ambiguity (F3 — documented limitation)", () => {
    it("rewrites only the first occurrence on a line — matches buildDiffJson", () => {
      // Pins current behaviour so a future engine change lands as a deliberate
      // breaking change. See module docstring § Same-line ambiguity.
      const root = tmpProject();
      writeSource(root, "x.ts", "const foo = foo();\n");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "x.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "bar",
          },
        ],
        projectRoot: root,
        dryRun: false,
      });

      expect(result.applied).toBe(true);
      expect(result.summary.rows_applied).toBe(1);
      // Declaration renamed; recursive call site untouched.
      expect(readSource(root, "x.ts")).toBe("const bar = foo();\n");
    });
  });

  describe("failure modes", () => {
    it.skipIf(process.platform === "win32")(
      "propagates the writeFileSync error when the file is read-only (chmod 0o444)",
      () => {
        const root = tmpProject();
        writeSource(root, "a.ts", "const foo = 1;\n");
        // Chmod the directory to read-only so the temp-file write fails.
        // (The file itself can still be `rename`d to, but writeFileSync of
        // the temp sibling needs write permission on the parent dir.)
        chmodSync(root, 0o555);

        try {
          expect(() =>
            applyDiffPayload({
              rows: [
                {
                  file_path: "a.ts",
                  line_start: 1,
                  before_pattern: "foo",
                  after_pattern: "bar",
                },
              ],
              projectRoot: root,
              dryRun: false,
            }),
          ).toThrow();
        } finally {
          chmodSync(root, 0o755);
        }
      },
    );

    it("is a no-op on disk when dry-run is requested even with valid rows", () => {
      const root = tmpProject();
      writeSource(root, "a.ts", "const foo = 1;\n");
      const before = readSource(root, "a.ts");

      const result = applyDiffPayload({
        rows: [
          {
            file_path: "a.ts",
            line_start: 1,
            before_pattern: "foo",
            after_pattern: "bar",
          },
        ],
        projectRoot: root,
        dryRun: true,
      });

      expect(result.mode).toBe("dry-run");
      expect(result.files).toEqual([{ file_path: "a.ts", rows_applied: 0 }]);
      expect(readSource(root, "a.ts")).toBe(before);
    });
  });
});

/**
 * Evidence anchors ([#341](https://github.com/stainless-code/codemap/issues/341)):
 * a row that carries `evidence_hash` from a decision surface is recomputed
 * against the current index before phase 2 runs. Rows without the column are
 * untouched — the same row shape applies today.
 */
describe("applyDiffPayload evidence anchors", () => {
  const content = "const foo = 1;\nconst bar = 2;\n";
  const signalId = "sig_0123456789abcdef0123456789abcdef";

  /** What `files.content_hash` holds for `a.ts` at some index revision. */
  function indexOf(hash: string): Map<string, string> {
    return new Map([["a.ts", hash]]);
  }

  function indexedContentHash(
    hashes: ReadonlyMap<string, string>,
  ): (filePath: string) => string | undefined {
    return (filePath) => hashes.get(filePath);
  }

  /** A row as it comes out of a surface: the diff columns plus the anchor. */
  function anchored(
    hashes: ReadonlyMap<string, string>,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    const row = {
      file_path: "a.ts",
      line_start: 1,
      before_pattern: "foo",
      after_pattern: "baz",
      ...overrides,
    };
    return {
      ...row,
      signal_id: signalId,
      evidence_hash: computeEvidenceHash({ row, fileHashes: hashes }),
    };
  }

  it("applies a row whose evidence still matches the index", () => {
    const root = tmpProject();
    writeSource(root, "a.ts", content);
    const hashes = indexOf(hashContent(content));

    const result = applyDiffPayload({
      rows: [anchored(hashes)],
      projectRoot: root,
      dryRun: false,
      indexedContentHash: indexedContentHash(hashes),
    });

    expect(result.conflicts).toEqual([]);
    expect(result.applied).toBe(true);
    expect(result.hint).toBeUndefined();
    expect(readSource(root, "a.ts")).toBe("const baz = 1;\nconst bar = 2;\n");
  });

  it("excludes the apply control if_hash from the recomputed evidence", () => {
    const root = tmpProject();
    writeSource(root, "a.ts", content);
    const hashes = indexOf(hashContent(content));
    // A surface row hashed without if_hash (recipe columns only); the
    // flattened apply row adds the control column on top.
    const row = {
      file_path: "a.ts",
      line_start: 1,
      before_pattern: "foo",
      after_pattern: "baz",
    };
    const flat = {
      ...row,
      if_hash: hashContent(content),
      signal_id: signalId,
      evidence_hash: computeEvidenceHash({ row, fileHashes: hashes }),
    };

    const result = applyDiffPayload({
      rows: [flat],
      projectRoot: root,
      dryRun: false,
      indexedContentHash: indexedContentHash(hashes),
    });

    expect(result.conflicts).toEqual([]);
    expect(result.applied).toBe(true);
    expect(readSource(root, "a.ts")).toBe("const baz = 1;\nconst bar = 2;\n");
  });

  it("applies an unchanged row whose recipe emits if_hash — excluded on both sides", () => {
    const root = tmpProject();
    writeSource(root, "a.ts", content);
    const hashes = indexOf(hashContent(content));
    // The surface hashed the row WITH its if_hash column (the recipe emits
    // it); apply must exclude it from the recomputation the same way, or
    // every unchanged row is falsely refused `evidence stale`.
    const row = {
      file_path: "a.ts",
      line_start: 1,
      before_pattern: "foo",
      after_pattern: "baz",
      if_hash: hashContent(content),
    };
    const flat = {
      ...row,
      signal_id: signalId,
      evidence_hash: computeEvidenceHash({ row, fileHashes: hashes }),
    };

    const result = applyDiffPayload({
      rows: [flat],
      projectRoot: root,
      dryRun: false,
      indexedContentHash: indexedContentHash(hashes),
    });

    expect(result.conflicts).toEqual([]);
    expect(result.applied).toBe(true);
    expect(readSource(root, "a.ts")).toBe("const baz = 1;\nconst bar = 2;\n");
  });

  it("refuses a row whose cited file changed in the index, writing nothing", () => {
    const root = tmpProject();
    writeSource(root, "a.ts", content);
    const atSurface = indexOf(hashContent(content));
    const edited = `${content}// local edit\n`;
    writeSource(root, "a.ts", edited);
    // Reindexed after the edit: disk and index agree, the surface's hash does not.
    const now = indexOf(hashContent(edited));

    const result = applyDiffPayload({
      rows: [anchored(atSurface)],
      projectRoot: root,
      dryRun: false,
      indexedContentHash: indexedContentHash(now),
    });

    expect(result.applied).toBe(false);
    expect(result.files).toEqual([]);
    expect(result.conflicts).toEqual([
      {
        file_path: "a.ts",
        line_start: 1,
        before_pattern: "foo",
        actual_at_line: "",
        reason: "evidence stale",
        signal_id: signalId,
      },
    ]);
    expect(result.hint).toContain("Re-run the recipe");
    expect(readSource(root, "a.ts")).toBe(edited);
  });

  it("refuses an anchored row when there is no index to check it against", () => {
    const root = tmpProject();
    writeSource(root, "a.ts", content);
    const hashes = indexOf(hashContent(content));

    const result = applyDiffPayload({
      rows: [anchored(hashes)],
      projectRoot: root,
      dryRun: false,
    });

    expect(result.conflicts).toEqual([
      {
        file_path: "a.ts",
        line_start: 1,
        before_pattern: "foo",
        actual_at_line: "",
        reason: "evidence unverifiable",
        signal_id: signalId,
      },
    ]);
    expect(result.hint).toContain("no index is available");
    expect(readSource(root, "a.ts")).toBe(content);
  });

  it("refuses a malformed evidence_hash instead of ignoring the anchor", () => {
    const root = tmpProject();
    writeSource(root, "a.ts", content);
    const hashes = indexOf(hashContent(content));

    const result = applyDiffPayload({
      rows: [
        {
          file_path: "a.ts",
          line_start: 1,
          before_pattern: "foo",
          after_pattern: "baz",
          evidence_hash: "not-a-hash",
        },
      ],
      projectRoot: root,
      dryRun: false,
      indexedContentHash: indexedContentHash(hashes),
    });

    expect(result.conflicts.map((c) => c.reason)).toEqual([
      "invalid evidence_hash",
    ]);
    expect(readSource(root, "a.ts")).toBe(content);
  });

  it("accepts a surface row verbatim — columns under `row`, anchor beside it", () => {
    const root = tmpProject();
    writeSource(root, "a.ts", content);
    const hashes = indexOf(hashContent(content));
    const flat = anchored(hashes);
    const surfaceRow = {
      signal_id: flat.signal_id,
      evidence_hash: flat.evidence_hash,
      row_key: JSON.stringify({ file_path: "a.ts" }),
      row: {
        file_path: "a.ts",
        line_start: 1,
        before_pattern: "foo",
        after_pattern: "baz",
      },
      files: [{ path: "a.ts", content_hash: hashes.get("a.ts") }],
    };

    const result = applyDiffPayload({
      rows: [surfaceRow],
      projectRoot: root,
      dryRun: false,
      indexedContentHash: indexedContentHash(hashes),
    });

    expect(result.conflicts).toEqual([]);
    expect(readSource(root, "a.ts")).toBe("const baz = 1;\nconst bar = 2;\n");
  });

  it("applies a flattened row carrying a metadata column named `row`", () => {
    const root = tmpProject();
    writeSource(root, "a.ts", content);
    const hashes = indexOf(hashContent(content));
    // A flattened row's recipe columns stay at the top level — a metadata
    // column that happens to be named `row` must not be taken for the nested
    // surface envelope. The evidence was computed over the top level
    // (including that column), so the row applies from there.
    const row = {
      file_path: "a.ts",
      line_start: 1,
      before_pattern: "foo",
      after_pattern: "baz",
      row: { name: "alpha", kind: "function" },
    };
    const flat = {
      ...row,
      signal_id: signalId,
      evidence_hash: computeEvidenceHash({ row, fileHashes: hashes }),
    };

    const result = applyDiffPayload({
      rows: [flat],
      projectRoot: root,
      dryRun: false,
      indexedContentHash: indexedContentHash(hashes),
    });

    expect(result.conflicts).toEqual([]);
    expect(result.applied).toBe(true);
    expect(readSource(root, "a.ts")).toBe("const baz = 1;\nconst bar = 2;\n");
  });

  it("leaves rows without an evidence_hash alone, even with a signal_id", () => {
    const root = tmpProject();
    writeSource(root, "a.ts", content);

    const result = applyDiffPayload({
      rows: [
        {
          file_path: "a.ts",
          line_start: 1,
          before_pattern: "foo",
          after_pattern: "baz",
          signal_id: signalId,
        },
      ],
      projectRoot: root,
      dryRun: false,
      // No index at all: an unanchored row never asks for one.
    });

    expect(result.conflicts).toEqual([]);
    expect(result.applied).toBe(true);
    expect(readSource(root, "a.ts")).toBe("const baz = 1;\nconst bar = 2;\n");
  });

  it("keeps a line shift out of the evidence — positions are not evidence", () => {
    const root = tmpProject();
    const shifted = "const bar = 2;\nconst foo = 1;\n";
    writeSource(root, "a.ts", shifted);
    const hashes = indexOf(hashContent(shifted));
    // Hashed at line 1; applied at line 2.
    const row = anchored(hashes, { line_start: 2 });

    const result = applyDiffPayload({
      rows: [row],
      projectRoot: root,
      dryRun: false,
      indexedContentHash: indexedContentHash(hashes),
    });

    expect(result.conflicts).toEqual([]);
    expect(readSource(root, "a.ts")).toBe("const bar = 2;\nconst baz = 1;\n");
  });

  it("refuses a cited path that is not an index key (./a.ts) as evidence unverifiable", () => {
    const root = tmpProject();
    writeSource(root, "a.ts", content);
    const hashes = indexOf(hashContent(content));
    // `query --surface` looks the raw row path up in the index, so `./a.ts`
    // never resolves to the indexed `a.ts` and hashes with a null file hash.
    // A null on both ends would match vacuously — fail closed instead:
    // apply cannot prove the cited file is unchanged, so it refuses.
    const row = {
      file_path: "./a.ts",
      line_start: 1,
      before_pattern: "foo",
      after_pattern: "baz",
    };
    const flat = {
      ...row,
      signal_id: signalId,
      evidence_hash: computeEvidenceHash({ row, fileHashes: hashes }),
    };

    const result = applyDiffPayload({
      rows: [flat],
      projectRoot: root,
      dryRun: false,
      indexedContentHash: indexedContentHash(hashes),
    });

    expect(result.applied).toBe(false);
    expect(result.files).toEqual([]);
    expect(result.conflicts).toEqual([
      {
        file_path: "a.ts",
        line_start: 1,
        before_pattern: "foo",
        actual_at_line: "",
        reason: "evidence unverifiable",
        signal_id: signalId,
      },
    ]);
    expect(result.hint).toContain("no index is available");
    expect(readSource(root, "a.ts")).toBe(content);
  });

  it("refuses a saved ./a.ts row after an unrelated edit and reindex — never applies on a vacuous match", () => {
    const root = tmpProject();
    writeSource(root, "a.ts", content);
    const atSurface = indexOf(hashContent(content));
    const row = {
      file_path: "./a.ts",
      line_start: 1,
      before_pattern: "foo",
      after_pattern: "baz",
    };
    const saved = {
      ...row,
      signal_id: signalId,
      evidence_hash: computeEvidenceHash({ row, fileHashes: atSurface }),
    };
    // Edit a different line and reindex: the index moved for `a.ts`, but the
    // saved `./a.ts` lookup still resolves to nothing, so a vacuous match
    // would let the stale row through.
    const edited = content.replace("bar", "qux");
    writeSource(root, "a.ts", edited);
    const now = indexOf(hashContent(edited));

    const result = applyDiffPayload({
      rows: [saved],
      projectRoot: root,
      dryRun: false,
      indexedContentHash: indexedContentHash(now),
    });

    expect(result.applied).toBe(false);
    expect(result.files).toEqual([]);
    expect(result.conflicts.map((c) => c.reason)).toEqual([
      "evidence unverifiable",
    ]);
    expect(readSource(root, "a.ts")).toBe(edited);
  });

  it("refuses the whole run when one anchored row is stale", () => {
    const root = tmpProject();
    writeSource(root, "a.ts", content);
    const atSurface = indexOf(hashContent(content));
    const edited = `${content}// local edit\n`;
    writeSource(root, "a.ts", edited);
    const now = indexOf(hashContent(edited));

    const result = applyDiffPayload({
      rows: [
        // Clean row, first — it must not be written either.
        {
          file_path: "a.ts",
          line_start: 2,
          before_pattern: "bar",
          after_pattern: "qux",
        },
        anchored(atSurface),
      ],
      projectRoot: root,
      dryRun: false,
      indexedContentHash: indexedContentHash(now),
    });

    expect(result.applied).toBe(false);
    expect(result.summary.rows_applied).toBe(0);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]?.reason).toBe("evidence stale");
    expect(readSource(root, "a.ts")).toBe(edited);
  });
});
