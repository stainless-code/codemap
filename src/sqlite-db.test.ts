import { expect, test } from "bun:test";
import { join } from "node:path";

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
