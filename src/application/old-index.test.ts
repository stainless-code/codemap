import { Database } from "bun:sqlite";
import { beforeEach, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { resolveCodemapConfig } from "../config";
import {
  closeDb,
  createSchema,
  eraseOldIndex,
  getMeta,
  openDb,
  SCHEMA_VERSION,
  setMeta,
} from "../db";
import type { CodemapDatabase } from "../db";
import { configureResolver } from "../resolver";
import { initCodemap } from "../runtime";
import {
  gitRun,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import {
  installCodemapTestTeardown,
  resetRuntimeForTest,
} from "../test-helpers/runtime-reset";
import { tempDirs } from "../test-helpers/temp-dirs";
import { withBaseIndex } from "./base-index";
import { readIndexCoverage } from "./index-coverage";
import { indexProject, refreshStaleIndex, runCodemapIndex } from "./run-index";
import { handleAffected, handleImpact, handleShow } from "./tool-handlers";

const makeDir = tempDirs();
const WORD = "zqxonlyinthetext";
const TEXT = `// ${WORD} `.repeat(2_000);
const OLD_BASE = ".codemap/audit-cache/v45.3-abc/.codemap/index.db";

let root: string;
let indexFile: string;

installCodemapTestTeardown();

beforeEach(() => {
  root = makeDir("codemap-old-index-");
  indexFile = join(root, ".codemap", "index.db");
  writeProjectFiles(root, {
    "a.ts": "export const a = 1;\n",
    [OLD_BASE]: WORD,
  });
  use(root);
  writeIndexOf015();
});

function use(project: string): void {
  resetRuntimeForTest();
  initCodemap(resolveCodemapConfig(project, undefined));
  configureResolver(project, null);
}

function addTextTable(db: CodemapDatabase): void {
  db.run(
    "CREATE VIRTUAL TABLE source_fts USING fts5(file_path UNINDEXED, content)",
  );
  const insert = "INSERT INTO source_fts (file_path, content) VALUES (?, ?)";
  for (const path of ["a.ts", "deleted.ts"]) db.run(insert, [path, TEXT]);
}

function writeIndexOf015(): void {
  const db = openDb();
  createSchema(db);
  addTextTable(db);
  db.run("DELETE FROM source_fts WHERE file_path = 'deleted.ts'");
  db.run("INSERT INTO recipe_recency VALUES ('fan-in', ?, 7)", [Date.now()]);
  db.run("INSERT INTO coverage VALUES ('a.ts', 'a', 1, 50, 1, 2)");
  db.run(
    "INSERT INTO query_baselines VALUES ('mine', NULL, 'SELECT 1', '[]', 0, NULL, 1)",
  );
  setMeta(db, "schema_version", "45");
  closeDb(db);
}

function filesWithWord(project = root): string[] {
  const state = join(project, ".codemap");
  return readdirSync(state, { recursive: true, encoding: "utf8" })
    .filter((path) => statSync(join(state, path)).isFile())
    .filter((path) => readFileSync(join(state, path)).includes(WORD));
}

async function update(): Promise<void> {
  const db = openDb();
  try {
    await runCodemapIndex(db, { quiet: true });
  } finally {
    closeDb(db);
  }
  expect(filesWithWord()).toEqual([]);
}

function expectOnlyNewIndex(): void {
  expect(filesWithWord()).toEqual([]);
  expect(existsSync(join(root, OLD_BASE))).toBe(false);
  const db = openDb();
  try {
    expect(getMeta(db, "schema_version")).toBe(String(SCHEMA_VERSION));
    expect(
      db
        .query(
          `SELECT (SELECT run_count FROM recipe_recency) AS runs,
             (SELECT coverage_pct FROM coverage) AS coverage,
             (SELECT name FROM query_baselines) AS baseline,
             (SELECT path FROM files) AS path`,
        )
        .get(),
    ).toEqual({ runs: 7, coverage: 50, baseline: "mine", path: "a.ts" });
  } finally {
    closeDb(db);
  }
}

it("leaves no text of a file behind, and keeps what only the index has", async () => {
  expect(filesWithWord().sort()).toEqual([
    join("audit-cache", "v45.3-abc", ".codemap", "index.db"),
    "index.db",
  ]);

  await update();

  expectOnlyNewIndex();
});

it.each([
  ["affected", () => handleAffected({ paths: ["a.ts"] }, root)],
  ["show", () => handleShow({ name: "a" }, root)],
  ["show with source", () => handleShow({ name: "a", source: true }, root)],
])("%s replaces an old index of a few files", async (_, call) => {
  writeProjectFiles(root, { "b.ts": "export const other = 1;\n" });
  const old = openDb();
  setMeta(old, "index_coverage", "partial");
  setMeta(old, "index_fingerprint", "old");
  closeDb(old);

  expect(await call()).toMatchObject({ ok: true });

  expectOnlyNewIndex();
  const db = openDb();
  try {
    expect(readIndexCoverage(db)).toMatchObject({
      coverage: "partial",
      indexed_files: 1,
      include_set_files: 2,
    });
  } finally {
    closeDb(db);
  }
});

it.each([
  ["affected", () => handleAffected({ paths: ["a.ts"] }, root)],
  ["impact", () => handleImpact({ target: "a" })],
  ["show", () => handleShow({ name: "a" }, root)],
])("%s works after a rebuild that was stopped", async (_, call) => {
  const old = openDb();
  eraseOldIndex(old);
  closeDb(old);

  expect(await call()).toMatchObject({ ok: true });

  expectOnlyNewIndex();
});

const readTables = (db: CodemapDatabase) =>
  db
    .query(
      `SELECT (SELECT COUNT(*) FROM files WHERE path = 'a.ts') AS files,
         (SELECT COUNT(*) FROM sqlite_schema WHERE name LIKE 'source_fts%') AS text_tables`,
    )
    .get();
const NEW_TABLES = { files: 1, text_tables: 0 };

function readOwnTables(): unknown {
  const db = openDb();
  try {
    return readTables(db);
  } finally {
    closeDb(db);
  }
}

it("gives a base, a new worktree and an update no text from an old index", async () => {
  writeProjectFiles(root, { ".gitignore": ".codemap/\n" });
  initGitRepository(root);
  gitRun(root, "add", "-A");
  gitRun(root, "commit", "-qm", "first");
  await indexProject({ mode: "full", quiet: true });
  const db = openDb();
  addTextTable(db);
  setMeta(db, "schema_version", "45");
  closeDb(db);

  const sha = gitRun(root, "rev-parse", "HEAD");
  expect(await withBaseIndex({ sha, userConfig: {} }, readTables)).toEqual(
    NEW_TABLES,
  );
  expect(filesWithWord()).toEqual(["index.db"]);

  const worktree = join(makeDir("codemap-old-index-"), "copy");
  gitRun(root, "worktree", "add", "-q", "--detach", worktree);
  use(worktree);
  await refreshStaleIndex();
  expect(readOwnTables()).toEqual(NEW_TABLES);
  expect(filesWithWord(worktree)).toEqual([]);

  use(root);
  await refreshStaleIndex();
  expect(readOwnTables()).toEqual(NEW_TABLES);
  expect(filesWithWord()).toEqual([]);
});

it("says so while another program reads the old index, and the next run removes it", async () => {
  const reader = new Database(indexFile, { readonly: true });
  reader.run("BEGIN");
  reader.query("SELECT COUNT(*) FROM source_fts").get();
  try {
    await expect(update()).rejects.toThrow("another program is reading it");
  } finally {
    reader.close();
  }

  await update();
}, 30_000);
