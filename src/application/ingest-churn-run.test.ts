import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { closeDb, createSchema, insertFile, insertFileChurn } from "../db";
import { openCodemapDatabase } from "../sqlite-db";
import {
  createOutsidePayload,
  linkOutside,
} from "../test-helpers/outside-payload";
import { canCreateSymlinks } from "../test/symlink-capable";
import {
  ingestChurnFromJsonFile,
  parseChurnJsonPayload,
} from "./ingest-churn-run";

describe("ingestChurnFromJsonFile", () => {
  it("loads indexed paths and skips unindexed rows", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-ingest-churn-"));
    try {
      const jsonPath = join(root, "churn.json");
      writeFileSync(
        jsonPath,
        JSON.stringify([
          {
            file_path: "src/a.ts",
            commit_count: 5,
            weighted_commits: 4,
            lines_added: 10,
            lines_removed: 2,
            last_commit_at: "2026-06-01T00:00:00Z",
            churn_trend: "stable",
            computed_at: "2026-06-10T00:00:00Z",
          },
          {
            file_path: "src/missing.ts",
            commit_count: 1,
            weighted_commits: 1,
            lines_added: 1,
            lines_removed: 0,
            last_commit_at: null,
            churn_trend: null,
            computed_at: "2026-06-10T00:00:00Z",
          },
        ]),
      );

      const db = openCodemapDatabase(":memory:");
      try {
        createSchema(db);
        insertFile(db, {
          path: "src/a.ts",
          content_hash: "a",
          size: 10,
          line_count: 1,
          language: "typescript",
          last_modified: 1,
          indexed_at: 1,
        });
        const result = ingestChurnFromJsonFile(db, {
          projectRoot: root,
          path: "churn.json",
        });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.ingested).toBe(1);
        expect(result.preserved_unindexed).toBe(1);
        const n = db
          .query<{ c: number }>("SELECT COUNT(*) AS c FROM file_churn")
          .get()?.c;
        expect(n).toBe(1);
      } finally {
        closeDb(db);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("counts preserved rows a derived writer shadows", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-ingest-churn-shadow-"));
    try {
      const db = openCodemapDatabase(":memory:");
      try {
        createSchema(db);
        for (const path of ["src/a.ts", "src/manual.ts"]) {
          insertFile(db, {
            path,
            content_hash: path,
            size: 10,
            line_count: 1,
            language: "typescript",
            last_modified: 1,
            indexed_at: 1,
          });
        }
        // Git already owns src/a.ts; the hand-ingested value for it can never
        // apply, and the caller must be told.
        insertFileChurn(
          db,
          [
            {
              file_path: "src/a.ts",
              commit_count: 5,
              weighted_commits: 4,
              lines_added: 9,
              lines_removed: 1,
              last_commit_at: null,
              churn_trend: null,
              computed_at: "2026-06-10T00:00:00Z",
            },
          ],
          "git",
        );
        writeFileSync(
          join(root, "churn.json"),
          JSON.stringify(
            [
              ["src/a.ts", 42],
              ["src/manual.ts", 7],
            ].map(([file_path, commit_count]) => ({
              file_path,
              commit_count,
              weighted_commits: commit_count,
              lines_added: 1,
              lines_removed: 0,
              last_commit_at: null,
              churn_trend: null,
              computed_at: "2026-06-10T00:00:00Z",
            })),
          ),
        );

        const result = ingestChurnFromJsonFile(db, {
          projectRoot: root,
          path: "churn.json",
          manual: true,
        });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.ingested).toBe(2);
        expect(result.shadowed).toBe(1);
        expect(
          db
            .query(
              "SELECT file_path, commit_count, source FROM file_churn ORDER BY file_path",
            )
            .all(),
        ).toEqual([
          { file_path: "src/a.ts", commit_count: 5, source: "git" },
          { file_path: "src/manual.ts", commit_count: 7, source: "manual" },
        ]);
      } finally {
        closeDb(db);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("manual ingest preserves rows for paths outside the current index", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-ingest-churn-unindexed-"));
    try {
      const db = openCodemapDatabase(":memory:");
      try {
        createSchema(db);
        insertFile(db, {
          path: "src/a.ts",
          content_hash: "a",
          size: 10,
          line_count: 1,
          language: "typescript",
          last_modified: 1,
          indexed_at: 1,
        });
        writeFileSync(
          join(root, "churn.json"),
          JSON.stringify(
            [
              ["src/a.ts", 5],
              ["src/manual.ts", 42],
            ].map(([file_path, commit_count]) => ({
              file_path,
              commit_count,
              weighted_commits: 40.5,
              lines_added: 7,
              lines_removed: 2,
              last_commit_at: null,
              churn_trend: null,
              computed_at: "2026-06-10T00:00:00Z",
            })),
          ),
        );

        const result = ingestChurnFromJsonFile(db, {
          projectRoot: root,
          path: "churn.json",
          manual: true,
        });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        // At least one row has to match an indexed file: a payload that matches
        // nothing is refused (see the mis-pointed test), so the preserved-set
        // behaviour is exercised with a usable payload.
        expect(result.ingested).toBe(2);
        expect(result.preserved_unindexed).toBe(1);
        // Nothing was lost to normalization here.
        expect(result.dropped_paths).toBe(0);
        // Preserved but hidden: the gap fill filters to indexed paths.
        expect(
          db
            .query("SELECT 1 FROM file_churn WHERE file_path = 'src/manual.ts'")
            .get(),
        ).toBeNull();
        expect(
          db
            .query(
              "SELECT commit_count FROM file_churn_ingest WHERE file_path = 'src/manual.ts'",
            )
            .get(),
        ).toEqual({ commit_count: 42 });
      } finally {
        closeDb(db);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("normalizes payload paths to project-relative POSIX keys", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-ingest-churn-paths-"));
    try {
      const db = openCodemapDatabase(":memory:");
      try {
        createSchema(db);
        for (const path of ["src/a.ts", "src/b.ts", "src/c.ts"]) {
          insertFile(db, {
            path,
            content_hash: path,
            size: 10,
            line_count: 1,
            language: "typescript",
            last_modified: 1,
            indexed_at: 1,
          });
        }
        const row = (file_path: string, commit_count: number) => ({
          file_path,
          commit_count,
          weighted_commits: commit_count,
          lines_added: 1,
          lines_removed: 0,
          last_commit_at: null,
          churn_trend: null,
          computed_at: "2026-06-10T00:00:00Z",
        });
        writeFileSync(
          join(root, "churn.json"),
          JSON.stringify([
            // Absolute path under the root, a `./` prefix and a Windows-style
            // path: all three name indexed files, so all three must apply.
            row(join(root, "src/a.ts"), 1),
            row("./src/b.ts", 2),
            row("src\\c.ts", 3),
            // Escapes the project root: it can never be an indexed path and
            // must be dropped, never stored.
            row("../outside.ts", 4),
            // Same file as the first row after normalization: one PK, kept once.
            row("src/a.ts", 5),
          ]),
        );

        const result = ingestChurnFromJsonFile(db, {
          projectRoot: root,
          path: "churn.json",
          manual: true,
        });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.ingested).toBe(3);
        expect(result.preserved_unindexed).toBe(0);
        // Reported, not silent: `../outside.ts` escapes the root and
        // `src/a.ts` collapsed onto an earlier row.
        expect(result.dropped_paths).toBe(2);
        expect(
          db
            .query(
              "SELECT file_path, commit_count FROM file_churn ORDER BY file_path",
            )
            .all(),
        ).toEqual([
          { file_path: "src/a.ts", commit_count: 1 },
          { file_path: "src/b.ts", commit_count: 2 },
          { file_path: "src/c.ts", commit_count: 3 },
        ]);
        expect(
          db
            .query("SELECT file_path FROM file_churn_ingest ORDER BY file_path")
            .all(),
        ).toEqual([
          { file_path: "src/a.ts" },
          { file_path: "src/b.ts" },
          { file_path: "src/c.ts" },
        ]);
      } finally {
        closeDb(db);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a payload that matches no indexed path without wiping the set", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-ingest-churn-refuse-"));
    try {
      const db = openCodemapDatabase(":memory:");
      try {
        createSchema(db);
        insertFile(db, {
          path: "src/a.ts",
          content_hash: "a",
          size: 10,
          line_count: 1,
          language: "typescript",
          last_modified: 1,
          indexed_at: 1,
        });
        const row = (file_path: string, commit_count: number) => ({
          file_path,
          commit_count,
          weighted_commits: commit_count,
          lines_added: 1,
          lines_removed: 0,
          last_commit_at: null,
          churn_trend: null,
          computed_at: "2026-06-10T00:00:00Z",
        });

        // A working manual ingest first.
        writeFileSync(
          join(root, "good.json"),
          JSON.stringify([row("src/a.ts", 42)]),
        );
        expect(
          ingestChurnFromJsonFile(db, {
            projectRoot: root,
            path: "good.json",
            manual: true,
          }).ok,
        ).toBe(true);

        // A payload pointed at another checkout's paths: every row misses the
        // non-empty index, so replacing the preserved set would only destroy
        // the values that work today.
        writeFileSync(
          join(root, "mispointed.json"),
          JSON.stringify([row("/elsewhere/src/b.ts", 1), row("other/c.ts", 2)]),
        );
        const result = ingestChurnFromJsonFile(db, {
          projectRoot: root,
          path: "mispointed.json",
          manual: true,
        });
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error).toContain("no row matching an indexed file");
        expect(result.error).toContain("project-relative");
        expect(
          db
            .query(
              "SELECT file_path, commit_count FROM file_churn_ingest ORDER BY file_path",
            )
            .all(),
        ).toEqual([{ file_path: "src/a.ts", commit_count: 42 }]);
        expect(
          db
            .query(
              "SELECT commit_count FROM file_churn WHERE file_path = 'src/a.ts'",
            )
            .get(),
        ).toEqual({ commit_count: 42 });

        // A payload whose rows all escape the root is refused for the same
        // reason, with the set still intact.
        writeFileSync(
          join(root, "escaping.json"),
          JSON.stringify([row("../outside.ts", 1)]),
        );
        const escaping = ingestChurnFromJsonFile(db, {
          projectRoot: root,
          path: "escaping.json",
          manual: true,
        });
        expect(escaping.ok).toBe(false);
        if (escaping.ok) return;
        expect(escaping.error).toContain("outside the project root");
        expect(
          db
            .query<{ n: number }>("SELECT COUNT(*) AS n FROM file_churn_ingest")
            .get(),
        ).toEqual({ n: 1 });
      } finally {
        closeDb(db);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects invalid churn_trend values", () => {
    expect(() =>
      parseChurnJsonPayload([
        {
          file_path: "src/a.ts",
          commit_count: 1,
          weighted_commits: 1,
          churn_trend: "spiking",
        },
      ]),
    ).toThrow(/churn_trend must be accelerating/);
  });

  it("rejects empty JSON without wiping file_churn", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-ingest-churn-empty-"));
    try {
      const jsonPath = join(root, "empty.json");
      writeFileSync(jsonPath, "[]");
      const db = openCodemapDatabase(":memory:");
      try {
        createSchema(db);
        insertFile(db, {
          path: "src/a.ts",
          content_hash: "a",
          size: 10,
          line_count: 1,
          language: "typescript",
          last_modified: 1,
          indexed_at: 1,
        });
        const result = ingestChurnFromJsonFile(db, {
          projectRoot: root,
          path: "empty.json",
        });
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error).toContain("at least one row");
        const n = db
          .query<{ c: number }>("SELECT COUNT(*) AS c FROM file_churn")
          .get()?.c;
        expect(n).toBe(0);
      } finally {
        closeDb(db);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("manual re-ingest replaces the ingested set without stale rows", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-ingest-churn-set-"));
    try {
      const db = openCodemapDatabase(":memory:");
      try {
        createSchema(db);
        for (const path of ["src/a.ts", "src/b.ts"]) {
          insertFile(db, {
            path,
            content_hash: path,
            size: 10,
            line_count: 1,
            language: "typescript",
            last_modified: 1,
            indexed_at: 1,
          });
        }
        const writeChurn = (name: string, filePath: string) => {
          writeFileSync(
            join(root, name),
            JSON.stringify([
              {
                file_path: filePath,
                commit_count: 3,
                weighted_commits: 2,
                lines_added: 1,
                lines_removed: 0,
                last_commit_at: null,
                churn_trend: null,
                computed_at: "2026-06-10T00:00:00Z",
              },
            ]),
          );
        };

        writeChurn("a.json", "src/a.ts");
        expect(
          ingestChurnFromJsonFile(db, {
            projectRoot: root,
            path: "a.json",
            manual: true,
          }).ok,
        ).toBe(true);

        writeChurn("b.json", "src/b.ts");
        expect(
          ingestChurnFromJsonFile(db, {
            projectRoot: root,
            path: "b.json",
            manual: true,
          }).ok,
        ).toBe(true);

        expect(
          db.query("SELECT file_path FROM file_churn ORDER BY file_path").all(),
        ).toEqual([{ file_path: "src/b.ts" }]);
        expect(
          db
            .query("SELECT file_path FROM file_churn_ingest ORDER BY file_path")
            .all(),
        ).toEqual([{ file_path: "src/b.ts" }]);
      } finally {
        closeDb(db);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("ingestChurnFromJsonFile — confineToRoot (#397)", () => {
  function seededDb() {
    const db = openCodemapDatabase(":memory:");
    createSchema(db);
    insertFile(db, {
      path: "src/a.ts",
      content_hash: "a",
      size: 10,
      line_count: 1,
      language: "typescript",
      last_modified: 1,
      indexed_at: 1,
    });
    return db;
  }

  function churnRows(db: ReturnType<typeof seededDb>): number {
    return (
      db.query<{ c: number }>("SELECT COUNT(*) AS c FROM file_churn").get()
        ?.c ?? 0
    );
  }

  const validPayload = JSON.stringify([
    { file_path: "src/a.ts", commit_count: 3, weighted_commits: 2 },
  ]);

  it("refuses a ../ escape without reading the file", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-churn-confine-"));
    const outside = createOutsidePayload(
      root,
      "churn.json",
      "SECRET CHURN BYTES — not json",
    );
    const db = seededDb();
    try {
      const result = ingestChurnFromJsonFile(db, {
        projectRoot: root,
        path: outside.escapePath,
        confineToRoot: true,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toMatch(/project root/);
      expect(result.error).not.toMatch(/not valid JSON/);
      expect(result.error).not.toContain("SECRET CHURN BYTES");
      expect(churnRows(db)).toBe(0);
    } finally {
      closeDb(db);
      rmSync(outside.dir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses an absolute path outside the project root", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-churn-confine-"));
    const outside = createOutsidePayload(root, "churn.json", validPayload);
    const db = seededDb();
    try {
      const result = ingestChurnFromJsonFile(db, {
        projectRoot: root,
        path: outside.absPath,
        confineToRoot: true,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toMatch(/project root/);
      expect(churnRows(db)).toBe(0);
    } finally {
      closeDb(db);
      rmSync(outside.dir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(!canCreateSymlinks())(
    "refuses a symlink inside the root that points outside",
    () => {
      const root = mkdtempSync(join(tmpdir(), "codemap-churn-confine-"));
      const outside = createOutsidePayload(root, "churn.json", validPayload);
      linkOutside(root, "linked-churn.json", outside.absPath);
      const db = seededDb();
      try {
        const result = ingestChurnFromJsonFile(db, {
          projectRoot: root,
          path: "linked-churn.json",
          confineToRoot: true,
        });
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error).toMatch(/project root|symlink/i);
        expect(churnRows(db)).toBe(0);
      } finally {
        closeDb(db);
        rmSync(outside.dir, { recursive: true, force: true });
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("reads a confined payload that lives inside the root", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-churn-confine-"));
    writeFileSync(join(root, "churn.json"), validPayload);
    const db = seededDb();
    try {
      const result = ingestChurnFromJsonFile(db, {
        projectRoot: root,
        path: "churn.json",
        confineToRoot: true,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.ingested).toBe(1);
    } finally {
      closeDb(db);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("parse errors never echo file content", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-churn-confine-"));
    writeFileSync(join(root, "bad.json"), "SECRET CHURN BYTES — not json");
    const db = seededDb();
    try {
      const result = ingestChurnFromJsonFile(db, {
        projectRoot: root,
        path: "bad.json",
        confineToRoot: true,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toMatch(/not valid JSON/);
      expect(result.error).toContain("bad.json");
      expect(result.error).not.toContain("SECRET CHURN BYTES");
    } finally {
      closeDb(db);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("without confineToRoot (CLI) still reads an outside path", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-churn-cli-"));
    const outside = createOutsidePayload(root, "churn.json", validPayload);
    const db = seededDb();
    try {
      const result = ingestChurnFromJsonFile(db, {
        projectRoot: root,
        path: outside.escapePath,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.ingested).toBe(1);
    } finally {
      closeDb(db);
      rmSync(outside.dir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });
});
