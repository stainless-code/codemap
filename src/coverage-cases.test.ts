import { expect, test } from "bun:test";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { runIngestCoverageOnDb } from "./application/ingest-coverage-run";
import { createTables } from "./db";
import { openCodemapDatabase } from "./sqlite-db";
import { tempDirs } from "./test-helpers/temp-dirs";

const FILE = join(
  import.meta.dir,
  "../rust/crates/codemap_coverage/tests/cases.json",
);

type FunctionOfIndex = [
  path: string,
  name: string,
  lineStart: number,
  lineEnd: number,
];

interface CoverageCase {
  name: string;
  write: Record<string, unknown>;
  link?: Record<string, string>;
  indexed: string[];
  functions?: FunctionOfIndex[];
  ask: { path: string; runtime?: boolean; confineToRoot?: boolean };
  is?: { says: unknown; rows: unknown };
}

const makeFolder = tempDirs();

function prepare({ write, link = {} }: CoverageCase): string {
  const top = realpathSync(makeFolder("codemap-coverage-case-"));
  const placeFor = (path: string): string => {
    mkdirSync(dirname(join(top, path)), { recursive: true });
    return join(top, path);
  };
  for (const [path, content] of Object.entries(write)) {
    const text =
      typeof content === "string" ? content : JSON.stringify(content);
    writeFileSync(placeFor(path), text.replaceAll("<top>", top));
  }
  for (const [path, target] of Object.entries(link)) {
    symlinkSync(target, placeFor(path));
  }
  return top;
}

async function ingest(one: CoverageCase): Promise<CoverageCase["is"]> {
  const top = prepare(one);
  const db = openCodemapDatabase(":memory:");
  try {
    createTables(db);
    for (const path of one.indexed) {
      db.run(
        `INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at)
         VALUES (?, '', 0, 0, 'ts', 0, 0)`,
        [path],
      );
    }
    for (const values of one.functions ?? []) {
      db.run(
        `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, body_line_count)
         VALUES (?, ?, 'function', ?, ?, '', 1)`,
        values,
      );
    }
    db.run("INSERT INTO coverage VALUES ('gone.ts', 'old', 1, 0, 0, 1)");
    const outcome = await runIngestCoverageOnDb(db, {
      projectRoot: join(top, "project"),
      ...one.ask,
      path: one.ask.path.replaceAll("<top>", top),
    });
    const rows = db
      .query(
        `SELECT file_path, name, line_start, hit_statements, total_statements, coverage_pct
         FROM coverage UNION ALL
         SELECT key, value, NULL, NULL, NULL, NULL FROM meta
         WHERE key IN ('coverage_last_ingested_path', 'coverage_last_ingested_format')
         ORDER BY 1, 2, 3`,
      )
      .all()
      .map((row) => Object.values(row as object));
    const says = outcome.ok ? outcome.result : outcome.error;
    return JSON.parse(
      JSON.stringify({ says, rows }).replaceAll(top, "<top>"),
    ) as CoverageCase["is"];
  } finally {
    db.close();
  }
}

const cases = JSON.parse(readFileSync(FILE, "utf8")) as CoverageCase[];
if (process.env["UPDATE_CASES"]) {
  for (const one of cases) one.is = await ingest(one);
  writeFileSync(FILE, `${JSON.stringify(cases, null, 2)}\n`);
}

test.each(cases)(
  "the Rust version has to store the same coverage: $name",
  async (one) => {
    if (process.platform === "win32") return;
    expect(await ingest(one)).toEqual(one.is!);
  },
);
