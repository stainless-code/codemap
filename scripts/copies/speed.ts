import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CopyLines } from "../../src/copies/copy-lines";
import {
  COMMON_FROM,
  findCopies,
  possibleStarts,
} from "../../src/copies/find-copies";
import type { Place } from "../../src/copies/find-copies";
import { groupCopies } from "../../src/copies/group-copies";
import { CopiesOfProject } from "../../src/copies/project-copies";
import type { ChangeableCopyIndex } from "../../src/copies/project-copies";
import { extractCopyLines } from "../../src/extractors/copy-lines";
import { buildLineMap } from "../../src/extractors/offsets";
import { isListed, parse } from "./corpus";
import type { Corpus } from "./corpus";

const COLUMNS = {
  hashes: Float64Array,
  texts: Uint32Array,
  tokens: Uint32Array,
  logic: Uint32Array,
  parents: Int32Array,
  slots: Uint32Array,
  lastInside: Uint32Array,
  startLines: Uint32Array,
  endLines: Uint32Array,
  nameOffsets: Uint32Array,
  declaredCounts: Uint32Array,
  names: Uint32Array,
  valueOffsets: Uint32Array,
  values: Uint32Array,
} satisfies Record<keyof CopyLines, unknown>;
const NAMES = Object.keys(COLUMNS) as (keyof CopyLines)[];
const IS_HASH = new Set<keyof CopyLines>([
  "hashes",
  "texts",
  "names",
  "values",
]);

function pack(lines: CopyLines): Uint8Array {
  const isSmall = NAMES.every(
    (name) => IS_HASH.has(name) || lines[name].every((at) => at < 2 ** 15),
  );
  const Small = isSmall ? Int16Array : Int32Array;
  const columns = NAMES.map((name) =>
    IS_HASH.has(name) ? lines[name] : Small.from(lines[name]),
  );
  const header = Uint32Array.from([
    Number(isSmall),
    0,
    ...columns.map(({ length }) => length),
  ]);
  return Buffer.concat(
    [header, ...columns].map(({ buffer, byteOffset, byteLength }) =>
      Buffer.from(buffer, byteOffset, byteLength),
    ),
  );
}

function unpack(blob: Uint8Array): CopyLines {
  const header = new Uint32Array(blob.slice(0, 4 * (NAMES.length + 2)).buffer);
  const Small = header[0] === 1 ? Int16Array : Int32Array;
  let offset = header.byteLength;
  const columns = NAMES.map((name, at) => {
    const Stored = IS_HASH.has(name) ? COLUMNS[name] : Small;
    const end = offset + header[at + 2]! * Stored.BYTES_PER_ELEMENT;
    const stored = new Stored(blob.slice(offset, end).buffer);
    offset = end;
    return [name, COLUMNS[name].from(stored)];
  });
  return Object.fromEntries(columns) as CopyLines;
}

function countKeys(lines: CopyLines): Map<number, number> {
  const counts = new Map<number, number>();
  for (const { key } of possibleStarts(lines)) {
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

class StandInForCopyTables implements ChangeableCopyIndex {
  readonly #db: Database;
  readonly #ids = new Map<string, number>();
  readonly #paths: string[] = [];
  readonly #cache = new Map<string, CopyLines>();
  readonly #selectLines;
  readonly #findFiles;
  readonly #countPlaces;
  readonly #filesWith;
  readonly #writeLines;
  readonly #writeKey;
  readonly #removeKey;
  readonly #forgetPlaces;
  readonly #rememberPlaces;

  constructor(path: string, files: ReadonlyMap<string, CopyLines>) {
    this.#db = new Database(path);
    this.#db.run("PRAGMA journal_mode = WAL");
    this.#db.run("PRAGMA synchronous = NORMAL");
    this.#db.run("CREATE TABLE copy_lines (file INTEGER PRIMARY KEY, lines)");
    this.#db.run(
      "CREATE TABLE copy_keys (key INTEGER, file INTEGER, count INTEGER, PRIMARY KEY (key, file)) WITHOUT ROWID",
    );
    this.#db.run(
      "CREATE TABLE repeated_copy_keys (key INTEGER PRIMARY KEY, places INTEGER)",
    );
    this.#selectLines = this.#db.query<{ lines: Uint8Array }, [number]>(
      "SELECT lines FROM copy_lines WHERE file = ?",
    );
    this.#findFiles = this.#db.query<{ key: number; file: number }, [string]>(
      `SELECT found.key, found.file
       FROM json_each(?) AS wanted
       CROSS JOIN repeated_copy_keys AS repeated ON repeated.key = wanted.value
       CROSS JOIN copy_keys AS found ON found.key = repeated.key
       WHERE repeated.places <= ${COMMON_FROM}`,
    );
    this.#countPlaces = this.#db.query<
      { key: number; places: number },
      [string]
    >(
      `SELECT key, sum(count) AS places FROM copy_keys
       WHERE key IN (SELECT value FROM json_each(?)) GROUP BY key`,
    );
    this.#filesWith = this.#db.query<{ file: number }, [number]>(
      "SELECT file FROM copy_keys WHERE key = ?",
    );
    this.#writeLines = this.#db.query(
      "INSERT OR REPLACE INTO copy_lines VALUES (?, ?)",
    );
    this.#writeKey = this.#db.query(
      "INSERT OR REPLACE INTO copy_keys VALUES (?, ?, ?)",
    );
    this.#removeKey = this.#db.query(
      "DELETE FROM copy_keys WHERE key = ? AND file = ?",
    );
    this.#forgetPlaces = this.#db.query(
      "DELETE FROM repeated_copy_keys WHERE key = ?",
    );
    this.#rememberPlaces = this.#db.query(
      `INSERT INTO repeated_copy_keys
       SELECT key, sum(count) FROM copy_keys WHERE key = ? GROUP BY key HAVING sum(count) > 1`,
    );
    this.#db.transaction(() => {
      for (const [file, lines] of files) {
        const id = this.#paths.push(file) - 1;
        this.#ids.set(file, id);
        this.#writeLines.run(id, pack(lines));
        for (const [key, count] of countKeys(lines)) {
          this.#writeKey.run(key, id, count);
        }
      }
      this.#db.run(
        `INSERT INTO repeated_copy_keys
         SELECT key, sum(count) FROM copy_keys GROUP BY key HAVING sum(count) > 1`,
      );
    })();
  }

  replace(file: string, lines: CopyLines): CopyLines {
    this.#cache.clear();
    const id = this.#ids.get(file)!;
    const linesBefore = this.lines(file);
    const before = countKeys(linesBefore);
    const after = countKeys(lines);
    this.#db.transaction(() => {
      this.#writeLines.run(id, pack(lines));
      for (const key of before.keys()) {
        if (!after.has(key)) this.#removeKey.run(key, id);
      }
      for (const [key, count] of after) {
        if (before.get(key) !== count) this.#writeKey.run(key, id, count);
      }
      for (const key of new Set([...before.keys(), ...after.keys()])) {
        if (before.get(key) === after.get(key)) continue;
        this.#forgetPlaces.run(key);
        this.#rememberPlaces.run(key);
      }
    })();
    this.#cache.set(file, lines);
    return linesBefore;
  }

  lines(file: string): CopyLines {
    let lines = this.#cache.get(file);
    if (lines === undefined) {
      lines = unpack(this.#selectLines.get(this.#ids.get(file)!)!.lines);
      this.#cache.set(file, lines);
    }
    return lines;
  }

  *findUncommon(keys: readonly number[]): Iterable<Place> {
    const found = this.#findFiles.all(JSON.stringify(keys));
    for (const [id, inFile] of Map.groupBy(found, ({ file }) => file)) {
      const file = this.#paths[id]!;
      const wanted = new Set(inFile.map(({ key }) => key));
      for (const start of possibleStarts(this.lines(file))) {
        if (wanted.has(start.key)) yield { ...start, file };
      }
    }
  }

  countPlaces(keys: readonly number[]): Map<number, number> {
    const counts = this.#countPlaces.all(JSON.stringify(keys));
    return new Map(counts.map(({ key, places }) => [key, places]));
  }

  filesWith(key: number): string[] {
    return this.#filesWith.all(key).map(({ file }) => this.#paths[file]!);
  }

  close(): void {
    this.#db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    this.#db.close();
  }
}

interface ChangedFile {
  file: string;
  parseMs: number;
  copiesMs: number;
}

function changeOneFile(
  index: StandInForCopyTables,
  project: CopiesOfProject,
  file: string,
  source: string,
): ChangedFile {
  const changed = `${source}\nexport const changedAt = Date.now();\n`;
  const start = performance.now();
  const program = parse(file, changed)!;
  const parsed = performance.now();
  const after = extractCopyLines(program, buildLineMap(changed));
  const before = index.replace(file, after);
  project.update(file, before, after);
  return {
    file,
    parseMs: parsed - start,
    copiesMs: performance.now() - parsed,
  };
}

export function measureSpeed(corpus: Corpus) {
  const start = performance.now();
  const copies = findCopies(corpus.lines);
  const findMs = performance.now() - start;
  const startOfGroups = performance.now();
  const linesOf = (file: string) => corpus.lines.get(file)!;
  const groups = groupCopies(copies, linesOf, isListed);
  const groupMs = performance.now() - startOfGroups;
  const memoryAfterBytes = process.memoryUsage().rss;
  const folder = mkdtempSync(join(tmpdir(), "codemap-copies-speed-"));
  try {
    const path = join(folder, "copies.db");
    const index = new StandInForCopyTables(path, corpus.lines);
    const project = new CopiesOfProject(index, copies, isListed);
    const changed = [...corpus.sources].map(([file, source]) =>
      changeOneFile(index, project, file, source),
    );
    index.close();
    return {
      copies,
      findMs,
      groups,
      groupMs,
      memoryAfterBytes,
      changed,
      indexBytes: statSync(path).size,
    };
  } finally {
    rmSync(folder, { recursive: true });
  }
}
