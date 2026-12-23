import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const indexTs = join(import.meta.dir, "..", "index.ts");
const LIMIT_MS = 60_000;

/** `r` / `w` per row of the name: `w` alone is a write that reads nothing. */
const FORMS: [source: string, expected: Record<string, string>][] = [
  ["this.ready = true;", { ready: "w" }],
  ["o.x = 1;", { o: "r", x: "w" }],
  ["a.b.c = 1;", { a: "r", b: "r", c: "w" }],
  ["a.b[k].c = 1;", { a: "r", b: "r", k: "r", c: "w" }],
  ["o.list[k] = 1;", { o: "r", list: "r", k: "r" }],
  ["make().x = y.z;", { make: "r", x: "w", y: "r", z: "r" }],
  ["a.x = b.x = 1;", { a: "r", b: "r", x: "ww" }],
  ["o.x += 1;", { o: "r", x: "rw" }],
  ["o.x ??= 1;", { o: "r", x: "rw" }],
  ["ref.value++;", { ref: "r", value: "rw" }],
  ["--o.x;", { o: "r", x: "rw" }],
  ["-o.x;", { o: "r", x: "r" }],
  ["delete o.x;", { o: "r", x: "rw" }],
  ["delete o?.x;", { o: "r", x: "rw" }],
  ["void o.x;", { o: "r", x: "r" }],
  ["(o.x as any) = 1;", { o: "r", x: "w" }],
  ["(<any>o.x) = 1;", { o: "r", x: "w" }],
  ["(o.x satisfies any) = 1;", { o: "r", x: "w" }],
  ["o.x! += 1;", { o: "r", x: "rw" }],
  ["(o as any).x = 1;", { o: "r", x: "w" }],
  ["(n as any) = 1;", { n: "w" }],
  ["n!++;", { n: "rw" }],
  ["({ a: this.x } = o);", { x: "w", o: "r" }],
  ["({ a: this.x = d.e } = o);", { x: "w", d: "r", e: "r", o: "r" }],
  ["({ a: { b: p.x }, ...p.rest } = o);", { p: "rr", x: "w", rest: "w" }],
  ["[this.y, ...p.z] = list;", { y: "w", p: "r", z: "w", list: "r" }],
  ["for (const x of list) x;", { x: "wr", list: "r" }],
  ["for (let x in list) x;", { x: "wr", list: "r" }],
  ["for (n of list);", { n: "w", list: "r" }],
  ["for (this.x of list);", { x: "w", list: "r" }],
  ["for (o.x in list);", { o: "r", x: "w", list: "r" }],
  ["for ([o.x] of list);", { o: "r", x: "w", list: "r" }],
  ["for (let i = 0; i < 1; );", { i: "wr" }],
  ["let u;", { u: "" }],
];

let root: string;

function codemap(...args: string[]): string {
  const proc = Bun.spawnSync([process.execPath, indexTs, ...args], {
    env: { ...process.env, CODEMAP_ROOT: root },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `codemap ${args.join(" ")} exited ${proc.exitCode}: ${proc.stderr.toString()}`,
    );
  }
  return proc.stdout.toString();
}

function write(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

interface Row {
  file_path: string;
  line_start: number;
  column_start: number;
  kind: string;
  is_write: number;
}

const references = (params: string) =>
  JSON.parse(
    codemap(
      "query",
      "--json",
      "--recipe",
      "find-references",
      "--params",
      params,
    ),
  ) as Row[];

const at = (rows: Row[]) =>
  rows.map((r) => `${r.file_path}:${r.line_start}:${r.column_start} ${r.kind}`);

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "codemap-property-writes-"));
  write("package.json", "{}");
  FORMS.forEach(([source], i) => write(`forms/${i}.ts`, `${source}\n`));
  write(
    "store.ts",
    [
      "export class Store {",
      "  isReady = false;",
      "  start() { this.isReady = true; }",
      "  stop() { delete this.isReady; }",
      "  get() { return this.isReady; }",
      "}",
      "for (const isReady of [true]) console.log(isReady);",
    ].join("\n"),
  );
}, LIMIT_MS);

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("find-references with writes_only", () => {
  const writes = [
    "store.ts:3:17 member",
    "store.ts:4:23 member",
    "store.ts:7:11 value",
  ];

  // Runs before the first full index.
  it(
    "lists only the writes, also without an index",
    () => {
      const rows = references("name=isReady,writes_only=true");
      expect(at(rows)).toEqual(writes);
      expect(rows.every((row) => row.is_write === 1)).toBe(true);
    },
    LIMIT_MS,
  );

  it(
    "lists reads too by default",
    () => {
      codemap("--full");
      expect(at(references("name=isReady,writes_only=true"))).toEqual(writes);
      const all = references("name=isReady");
      expect(all).toEqual(references("name=isReady,writes_only=false"));
      expect(at(all.filter((row) => row.is_write === 0))).toEqual([
        "store.ts:4:23 member",
        "store.ts:5:22 member",
        "store.ts:7:42 value",
      ]);
    },
    LIMIT_MS,
  );
});

describe("reads and writes per form", () => {
  let rows: { file_path: string; name: string; rw: string }[];

  beforeAll(() => {
    codemap("--full");
    rows = JSON.parse(
      codemap(
        "query",
        "--json",
        `SELECT file_path, name, group_concat(iif(is_write, 'w', 'r'), '') AS rw
         FROM (SELECT * FROM "references" ORDER BY line_start, column_start, is_write)
         GROUP BY file_path, name`,
      ),
    ) as typeof rows;
  }, LIMIT_MS);

  it.each(FORMS.map(([source, expected], i) => ({ source, expected, i })))(
    "$source",
    ({ expected, i }) => {
      const found = Object.fromEntries(
        rows
          .filter((row) => row.file_path === `forms/${i}.ts`)
          .map((row) => [row.name, row.rw]),
      );
      for (const [name, rw] of Object.entries(expected)) {
        expect(`${name}: ${found[name] ?? ""}`).toBe(`${name}: ${rw}`);
      }
    },
  );
});

describe("names that depend on the new rows", () => {
  it(
    "binds a loop variable to its own declaration",
    () => {
      expect(
        JSON.parse(
          codemap(
            "query",
            "--json",
            `SELECT r.line_start, r.is_write, b.resolution_kind, s.name, s.line_start AS declared
             FROM "references" r JOIN bindings b ON b.reference_id = r.id
             LEFT JOIN symbols s ON s.id = b.resolved_symbol_id
             WHERE r.file_path = 'store.ts' AND r.name = 'isReady'
             ORDER BY r.is_write DESC`,
          ),
        ),
      ).toEqual(
        [1, 0].map((is_write) => ({
          line_start: 7,
          is_write,
          resolution_kind: "same-file",
          name: "isReady",
          declared: 7,
        })),
      );
    },
    LIMIT_MS,
  );

  it(
    "renames each place once",
    () => {
      write("lib.ts", "export let total = 0;\n");
      write(
        "use.ts",
        [
          'import * as lib from "./lib";',
          "declare const o: { total: number };",
          "(lib as any).total = 1;",
          "lib.total++;",
          "o.total = 2;",
          "for (const total of [1]) console.log(total);",
        ].join("\n"),
      );
      const rows = JSON.parse(
        codemap(
          "query",
          "--json",
          "--recipe",
          "rename-preview",
          "--params",
          "old=total,new=sum,define_in=lib.ts",
        ),
      ) as { file_path: string; line_start: number; column_start: number }[];
      expect(
        rows.map((r) => `${r.file_path}:${r.line_start}:${r.column_start}`),
      ).toEqual(["lib.ts:1:11", "use.ts:4:0"]);
    },
    LIMIT_MS,
  );
});
