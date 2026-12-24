import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

import { resolveCodemapConfig } from "../config";
import { closeDb, createIndexes, openDb } from "../db";
import type { CodemapDatabase } from "../db";
import { configureResolver } from "../resolver";
import {
  getCodemapConfig,
  getProjectRoot,
  getTsconfigPath,
  initCodemap,
} from "../runtime";
import * as workerPool from "../worker-pool";
import { collectFiles, indexFiles, runtimeIndexContext } from "./index-engine";
import { indexLockPath, readIndexLock } from "./index-lock";
import { PhaseRecorder } from "./phase-recorder";

const CLI = join(import.meta.dir, "../index.ts");
const canHideFiles = process.platform !== "win32" && process.getuid?.() !== 0;

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codemap-batches-"));
  mkdirSync(join(root, "src"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(path: string, source: string): void {
  writeFileSync(join(root, path), source);
}

/** Files that import, re-export and load files of earlier and later batches. */
function writeLinkedProject(count: number): void {
  const name = (i: number) =>
    `f${String((i + count) % count).padStart(4, "0")}`;
  for (let i = 0; i < count; i++) {
    write(
      `src/${name(i)}.ts`,
      `import { v${name(i + 7)} as next } from "./${name(i + 7)}";
export * from "./${name(i - 5)}";
export class C${i} {}
export class D${i} extends C${i} {}
export const v${name(i)} = () => next();
void import("./${name(i + 11)}"); // TODO batch ${i}
`,
    );
  }
  write("src/a.css", '@import "./z.css";\n.a { --x: 1px; }\n');
  write("src/z.css", ".z { color: red; }\n");
  write("src/broken.ts", "export const broken = ;\n");
  write(
    "src/wide.ts",
    Array.from({ length: 333 }, (_, i) => `export const w${i} = ${i};`).join(
      "\n",
    ),
  );
}

function init(): void {
  initCodemap(
    resolveCodemapConfig(root, { fts5: true, clones: { enabled: true } }),
  );
  configureResolver(getProjectRoot(), getTsconfigPath());
}

async function rebuild(
  db: CodemapDatabase,
  batchFiles: number,
  phases?: PhaseRecorder,
) {
  return indexFiles(db, collectFiles(runtimeIndexContext()), true, undefined, {
    quiet: true,
    commit: "test",
    batchFiles,
    phases,
  });
}

const TIME_COLUMNS = new Set(["indexed_at", "created_at", "computed_at"]);

function allRows(db: CodemapDatabase): Record<string, unknown[]> {
  const tables = db
    .query<{ name: string }>(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'source_fts_%'",
    )
    .all();
  return Object.fromEntries(
    tables.map(({ name }) => [
      name,
      db
        .query<Record<string, unknown>>(`SELECT * FROM "${name}"`)
        .all()
        .filter((row) => row.key !== "indexed_at")
        .map((row) =>
          Object.fromEntries(
            Object.entries(row).filter(([column]) => !TIME_COLUMNS.has(column)),
          ),
        ),
    ]),
  );
}

describe("a full rebuild in batches", () => {
  it("writes the same rows for one and for many batches", async () => {
    writeLinkedProject(60);
    init();
    const stderr = spyOn(console, "error").mockImplementation(() => {});
    const db = openDb();
    try {
      await rebuild(db, 1000);
      const once = allRows(db);
      expect(once.files).toHaveLength(64);
      for (const table of [
        "dependencies",
        "dynamic_imports",
        "bindings",
        "calls",
        "type_heritage",
        "css_variables",
        "clone_token_streams",
        "source_fts",
        "parse_errors",
        "markers",
      ]) {
        expect({ table, rows: once[table]!.length > 0 }).toEqual({
          table,
          rows: true,
        });
      }
      expect(
        once.symbols!.filter(
          (row) => (row as { file_path: string }).file_path === "src/wide.ts",
        ),
      ).toHaveLength(333);
      for (const batchFiles of [1, 7, 20]) {
        await rebuild(db, batchFiles);
        expect(allRows(db)).toEqual(once);
      }
    } finally {
      closeDb(db);
      stderr.mockRestore();
    }
  }, 60_000);

  it("leaves no index out", async () => {
    write("src/a.ts", "export const a = 1;\n");
    init();
    const db = openDb();
    const indexes = () =>
      db
        .query("SELECT name FROM sqlite_schema WHERE type = 'index' ORDER BY 1")
        .all();
    try {
      await rebuild(db, 1000);
      const rebuilt = indexes();
      createIndexes(db);
      expect(rebuilt).toEqual(indexes());
    } finally {
      closeDb(db);
    }
  });

  it("never holds more than three batches", async () => {
    for (let i = 0; i < 50; i++)
      write(`src/f${i}.ts`, `export const n = ${i};\n`);
    init();
    const stderr = spyOn(console, "error").mockImplementation(() => {});
    const db = openDb();
    const { parseFilesParallel } = workerPool;
    const inserted: number[] = [];
    const parse = spyOn(workerPool, "parseFilesParallel").mockImplementation(
      (...args) => {
        const { n } = db
          .query<{ n: number }>("SELECT count(*) AS n FROM files")
          .get()!;
        inserted.push(n);
        return parseFilesParallel(...args);
      },
    );
    try {
      await rebuild(db, 10);
      expect(inserted).toEqual([0, 0, 0, 10, 20]);
    } finally {
      parse.mockRestore();
      closeDb(db);
      stderr.mockRestore();
    }
  });

  it.skipIf(!canHideFiles)(
    "keeps no edge to a file that a later batch can't read",
    async () => {
      write(
        "src/a.ts",
        'import { z } from "./z";\nexport * from "./z";\nexport const a = z;\nvoid import("./z");\nexport { m } from "./m";\n',
      );
      write("src/m.ts", "export const m = 1;\n");
      write("src/z.ts", "export const z = 1;\n");
      chmodSync(join(root, "src/z.ts"), 0);
      init();
      for (const batchFiles of [1, 1000]) {
        const db = openDb();
        try {
          await rebuild(db, batchFiles);
          expect(db.query("SELECT path FROM files").all()).toEqual([
            { path: "src/a.ts" },
            { path: "src/m.ts" },
          ]);
          expect(
            db.query("SELECT from_path, to_path FROM dependencies").all(),
          ).toEqual([{ from_path: "src/a.ts", to_path: "src/m.ts" }]);
          expect(
            db
              .query(
                "SELECT re_export_source AS source, re_export_resolved_path AS target FROM exports WHERE is_re_export = 1 ORDER BY source",
              )
              .all(),
          ).toEqual([
            { source: "./m", target: "src/m.ts" },
            { source: "./z", target: null },
          ]);
        } finally {
          closeDb(db);
        }
      }
    },
  );

  it.skipIf(!canHideFiles)(
    "warns once about unreadable files of several batches",
    async () => {
      for (const name of ["a", "b", "c", "d"]) {
        write(`src/${name}.ts`, `export const ${name} = 1;\n`);
      }
      chmodSync(join(root, "src/a.ts"), 0);
      chmodSync(join(root, "src/d.ts"), 0);
      init();
      const stderr = spyOn(console, "error").mockImplementation(() => {});
      const db = openDb();
      try {
        await rebuild(db, 1);
        const lines = stderr.mock.calls.map(([line]) => String(line));
        expect(lines.filter((line) => line.includes("src/"))).toEqual([
          "Warning: 2 file(s) could not be read (permission denied): src/a.ts, src/d.ts",
        ]);
      } finally {
        closeDb(db);
        stderr.mockRestore();
      }
    },
  );

  it("reports the slowest files and the phases of all batches", async () => {
    writeLinkedProject(30);
    init();
    const stderr = spyOn(console, "error").mockImplementation(() => {});
    const db = openDb();
    const phases = new PhaseRecorder();
    let elapsedMs = 0;
    try {
      ({ elapsedMs } = await rebuild(db, 4, phases));
    } finally {
      closeDb(db);
      stderr.mockRestore();
      phases.stop();
    }
    const perf = phases.finish(elapsedMs);
    const times = perf.slowest_files.map((file) => file.parse_ms);
    expect(times).toHaveLength(10);
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(new Set(perf.slowest_files.map((file) => file.path)).size).toBe(10);
    expect(perf.parse_ms + perf.insert_ms).toBeLessThanOrEqual(
      perf.total_ms + 2,
    );
  });

  it("keeps the previous index when it is killed between batches", async () => {
    write("src/old.ts", "export const old = 1;\n");
    const args = [process.execPath, CLI, "--root", root, "--full"];
    const quiet = { stdout: "ignore", stderr: "ignore" } as const;
    expect(await Bun.spawn(args, quiet).exited).toBe(0);
    for (let i = 0; i < 2500; i++) {
      write(`src/n${i}.ts`, `export const n${i} = () => ${i};\n`.repeat(4));
    }
    initCodemap(resolveCodemapConfig(root, undefined));
    const lock = indexLockPath(getCodemapConfig().stateDir);
    const run = Bun.spawn(args, quiet);
    const deadline = Date.now() + 20_000;
    let progress = 0;
    while (progress < 1000 && Date.now() < deadline) {
      const files = readIndexLock(lock)?.files;
      if (files !== undefined) {
        expect(files.total).toBe(2501);
        progress = files.done;
      }
      await Bun.sleep(1);
    }
    run.kill("SIGKILL");
    await run.exited;
    expect(progress).toBeGreaterThanOrEqual(1000);
    const count = () => {
      const db = openDb();
      const row = db
        .query<{ n: number }>("SELECT count(*) AS n FROM files")
        .get()!;
      closeDb(db);
      return row.n;
    };
    expect(count()).toBe(1);
    expect(await Bun.spawn(args, quiet).exited).toBe(0);
    expect(count()).toBe(2501);
  }, 60_000);
});
