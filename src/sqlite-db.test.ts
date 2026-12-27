import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Glob } from "bun";

import {
  beginJoinedTransaction,
  endJoinedTransaction,
  openCodemapDatabase,
} from "./sqlite-db";

test.each(["INSERT INTO t VALUES (1)", "INSERT INTO t VALUES (1);"])(
  "retries %s under a held write lock",
  async (sql) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
          import { mkdtempSync, rmSync } from "node:fs";
          import { tmpdir } from "node:os";
          import { join } from "node:path";
          import { openCodemapDatabase } from "./src/sqlite-db";
          const root = mkdtempSync(join(tmpdir(), "codemap-sqlite-retry-"));
          try {
            const path = join(root, "index.db");
            const writer = openCodemapDatabase(path);
            try {
              writer.run("CREATE TABLE t (value INTEGER)");
              const contender = openCodemapDatabase(path);
              try {
                writer.run("BEGIN IMMEDIATE");
                contender.run(${JSON.stringify(sql)});
              } finally {
                contender.close();
              }
            } finally {
              writer.close();
            }
          } finally {
            rmSync(root, { recursive: true, force: true });
          }
        `,
      ],
      {
        cwd: join(import.meta.dir, ".."),
        env: { ...process.env, NODE_DEBUG: "codemap-sqlite" },
        stderr: "pipe",
      },
    );
    const [code, stderr] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
    ]);
    expect(code).toBe(1);
    expect(stderr).toContain("after 4 attempts");
    expect(
      stderr.match(/SQLITE_BUSY retry \d\/3 during statement execution/g),
    ).toEqual([
      "SQLITE_BUSY retry 1/3 during statement execution",
      "SQLITE_BUSY retry 2/3 during statement execution",
      "SQLITE_BUSY retry 3/3 during statement execution",
    ]);
  },
);

test("reads a WAL index read-only from a directory nobody can write", () => {
  const root = mkdtempSync(join(tmpdir(), "codemap-sqlite-ro-"));
  const path = join(root, "index.db");
  try {
    const writer = openCodemapDatabase(path);
    writer.run("CREATE TABLE t (value INTEGER)");
    writer.run("INSERT INTO t VALUES (7)");
    writer.run("PRAGMA wal_checkpoint(TRUNCATE)");
    writer.close();
    // Apple's build keeps them. Remove them so both see the same state.
    for (const sidecar of [`${path}-wal`, `${path}-shm`])
      rmSync(sidecar, { force: true });
    expect(existsSync(`${path}-wal`)).toBe(false);
    chmodSync(root, 0o555);
    const reader = openCodemapDatabase(path, true);
    try {
      expect(
        reader.query<{ value: number }>("SELECT value FROM t").all(),
      ).toEqual([{ value: 7 }]);
    } finally {
      reader.close();
    }
  } finally {
    chmodSync(root, 0o755);
    rmSync(root, { recursive: true, force: true });
  }
});

test("a joined transaction whose commit fails can still be rolled back", () => {
  const dir = mkdtempSync(join(tmpdir(), "codemap-joined-"));
  const db = openCodemapDatabase(join(dir, "test.db"));
  try {
    db.run("PRAGMA foreign_keys = ON");
    db.run("CREATE TABLE parent (id INTEGER PRIMARY KEY)");
    db.run(
      "CREATE TABLE child (id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)",
    );
    beginJoinedTransaction(db);
    db.run("INSERT INTO child VALUES (1)");
    expect(() => endJoinedTransaction(db, "COMMIT")).toThrow();
    endJoinedTransaction(db, "ROLLBACK");

    beginJoinedTransaction(db);
    db.run("INSERT INTO parent VALUES (2)");
    endJoinedTransaction(db, "COMMIT");
    expect(db.query("SELECT * FROM child").all()).toEqual([]);
    expect(db.query("SELECT id FROM parent").all()).toEqual([{ id: 2 }]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("creates the parent directory of a new index file", () => {
  const dir = mkdtempSync(join(tmpdir(), "codemap-sqlite-parent-"));
  const path = join(dir, "nested", "deeper", "index.db");
  try {
    const db = openCodemapDatabase(path);
    db.close();
    expect(existsSync(path)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no SQL has numbered parameters, which better-sqlite3 refuses", async () => {
  const root = join(import.meta.dir, "..");
  const files = [
    ...new Glob("src/**/!(*.test).ts").scanSync(root),
    ...new Glob("templates/recipes/*.sql").scanSync(root),
  ];
  expect(files.length).toBeGreaterThan(300);
  const texts = await Promise.all(
    files.map(async (file) => [file, await Bun.file(join(root, file)).text()]),
  );
  expect(
    texts
      .filter(([, text]) => /[=(,\s]\?[1-9]/.test(text!))
      .map(([file]) => file),
  ).toEqual([]);
});
