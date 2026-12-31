/**
 * Compares what the names and calls of Rust mean for codemap with what rust-analyzer
 * says about them.
 *
 *   bun rust/crates/codemap_crates/judge/compare.ts <codemap> <folder> <project.scip>
 *
 * `describe.ts` says how to get the last one. rust-analyzer sees one system and no
 * macros of other packages, so what only codemap knows is counted, and not judged.
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** A place in the code: `src/a.rs:3:4`, with lines from 1 and columns from 0. */
type Place = string;

/** The fields of a message, by their numbers. All that is needed of protobuf. */
function* fields(bytes: Uint8Array): Generator<[number, Uint8Array | number]> {
  let at = 0;
  const number = () => {
    let [value, shift] = [0, 1];
    for (;;) {
      const byte = bytes[at++]!;
      value += (byte & 127) * shift;
      shift *= 128;
      if (byte < 128) return value;
    }
  };
  while (at < bytes.length) {
    const key = number();
    const length = key % 8 === 2 ? number() : -1;
    if (length < 0) yield [key >> 3, number()];
    else yield [key >> 3, bytes.subarray(at, (at += length))];
  }
}

const text = (bytes: unknown) => new TextDecoder().decode(bytes as Uint8Array);

function read_scip(path: string) {
  const defined = new Map<string, Place[]>();
  const used = new Map<Place, string>();
  for (const [kind, document] of fields(readFileSync(path))) {
    if (kind !== 2) continue;
    const parts = [...fields(document as Uint8Array)];
    const file = text(parts.find(([kind]) => kind === 1)![1]);
    for (const [, occurrence] of parts.filter(([kind]) => kind === 2)) {
      const found = new Map(fields(occurrence as Uint8Array));
      const symbol = text(found.get(2));
      // A module is a file here, and no symbol.
      if (symbol.startsWith("local ") || symbol.endsWith("/")) continue;
      const range = [...numbers(found.get(1) as Uint8Array)];
      const place = `${file}:${range[0]! + 1}:${range[1]}`;
      if ((Number(found.get(3) ?? 0) & 1) === 0) used.set(place, symbol);
      else defined.set(symbol, [...(defined.get(symbol) ?? []), place]);
    }
  }
  return { defined, used };
}

function* numbers(bytes: Uint8Array): Generator<number> {
  for (let at = 0; at < bytes.length; at++) {
    let [value, shift] = [0, 1];
    while (bytes[at]! >= 128) {
      value += (bytes[at++]! & 127) * shift;
      shift *= 128;
    }
    yield value + bytes[at]! * shift;
  }
}

const SQL = `
  SELECT n.path || ':' || r.line_start || ':' || r.column_start AS place, r.name AS name, 'name' AS kind,
         s.file_path || ':' || s.name_line || ':' || s.name_column_start AS target
  FROM "references" r JOIN file_numbers n ON n.id = r.file
  JOIN files f ON f.path = n.path AND f.language = 'rust'
  LEFT JOIN bindings b ON b.reference_id = r.id LEFT JOIN symbols s ON s.id = b.resolved_symbol_id
  WHERE r.kind <> 'member'
  UNION ALL
  SELECT n.path || ':' || c.line_start || ':' || c.column_start, c.callee_name,
         CASE WHEN c.is_method_call THEN 'method call' ELSE 'call' END,
         s.file_path || ':' || s.name_line || ':' || s.name_column_start
  FROM calls c JOIN file_numbers n ON n.id = c.file
  JOIN files f ON f.path = n.path AND f.language = 'rust'
  LEFT JOIN symbols s ON s.id = c.callee_symbol_id`;

interface Row {
  place: Place;
  name: string;
  kind: string;
  target: Place | null;
}

/** Those of the project have no version. */
const is_own = (symbol: string) => symbol.split(" ")[3] === ".";

function is_of_trait(symbol: string, name: string, targets?: Place[]) {
  const last = name.split(/::|\./).pop()!;
  const is_member = new RegExp(`[A-Z]\\w*#${last}(\\(\\)\\.|#)$`).test(symbol);
  return (
    is_member && !symbol.includes("impl#") && (!targets || name.includes("::"))
  );
}

const [program, folder, scip] = process.argv.slice(2);
if (!program || !folder || !scip)
  throw new Error("usage: compare.ts <codemap> <folder> <project.scip>");
const state = mkdtempSync(join(tmpdir(), "codemap-crates-judge-"));
try {
  writeFileSync(
    join(state, "config.json"),
    '{ "rust": true, "include": ["**/*.rs"] }',
  );
  const args = ["--root", resolve(folder), "--state-dir", state, "--full"];
  const run = spawnSync(resolve(program), args, { encoding: "utf8" });
  if (run.status !== 0) throw new Error(run.stderr);
  const db = new Database(join(state, "index.db"));
  const rows = db.query(SQL).all() as Row[];
  db.close();
  const { defined, used } = read_scip(scip);
  for (const kind of ["name", "call", "method call"]) {
    const [wrong, missing]: [string[], string[]] = [[], []];
    let [right, only_here, of_impl] = [0, 0, 0];
    for (const row of rows.filter(
      (row) => row.kind === kind && row.name !== "Self",
    )) {
      const symbol = used.get(row.place);
      const targets = symbol && defined.get(symbol);
      // A file that several crates share has its symbols only in one of them.
      if (!symbol || (!targets && is_own(symbol)))
        only_here += row.target ? 1 : 0;
      // `From::from`, where codemap has that of the `impl`.
      else if (row.target && is_of_trait(symbol, row.name, targets))
        of_impl += 1;
      else if (!targets) {
        // Another package has it, so a target in the project is wrong.
        if (row.target)
          wrong.push(
            `${row.place} ${row.name} -> ${row.target}, not ${symbol}`,
          );
      } else if (row.target && targets.includes(row.target)) right += 1;
      else if (row.target)
        wrong.push(
          `${row.place} ${row.name} -> ${row.target}, not ${targets[0]}`,
        );
      else missing.push(`${row.place} ${row.name} is ${targets[0]}`);
    }
    const linked = right + wrong.length;
    const share = (part: number, all: number) =>
      `${((100 * part) / Math.max(all, 1)).toFixed(1)} %`;
    console.log(
      `${kind}s: ${right} right, ${wrong.length} wrong (${share(wrong.length, linked)} of the links), ` +
        `${missing.length} missing (${share(missing.length, right + missing.length)}), ` +
        `${of_impl} in the impl and not in its trait, ${only_here} that only codemap has`,
    );
    const shown = Number(process.env["SHOW"] ?? 10);
    const step = (items: string[]) =>
      Math.max(1, Math.floor(items.length / shown));
    for (const [title, items] of [
      ["wrong", wrong],
      ["missing", missing],
    ] as const)
      for (const item of items
        .filter((_, at) => at % step(items) === 0)
        .slice(0, shown))
        console.log(`  ${title}: ${item}`);
  }
} finally {
  rmSync(state, { recursive: true });
}
