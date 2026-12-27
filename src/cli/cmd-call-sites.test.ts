import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { ImpactResult } from "../application/impact-answer";

const indexTs = join(import.meta.dir, "..", "index.ts");
const LIMIT_MS = 60_000;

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

const recipe = <T>(id: string, params?: string) =>
  JSON.parse(
    codemap(
      "query",
      "--json",
      "--recipe",
      id,
      ...(params ? ["--params", params] : []),
    ),
  ) as T[];

const callSites = (callee: string) =>
  recipe<{
    file_path: string;
    caller_name: string;
    callee_name: string;
    line_start: number;
  }>("find-call-sites", `callee=${callee}`).map(
    (r) => `${r.file_path}:${r.line_start} ${r.caller_name} ${r.callee_name}`,
  );

const FILES: Record<string, string> = {
  "package.json": "{}",
  ".codemap/config.json": JSON.stringify({
    rules: [
      { kind: "banned-call", name: "no-log", callee: "console.log" },
      { kind: "banned-call", name: "no-matcher", callee: "expect().toBe" },
    ],
  }),
  "lib.ts": [
    "export function save(n?: unknown) { return n; }",
    "/** @deprecated */",
    "export function old() {}",
  ].join("\n"),
  "app.ts": [
    'import { old, save } from "./lib";',
    "export function main() {",
    "  save(1);",
    "  save(2);",
    "  save(3);",
    "  old();",
    "  old();",
    "  old();",
    "  old();",
    "}",
    "export class Editor {",
    "  insertImages() {}",
    "  run() {",
    "    this.insertImages();",
    "    console.log(1);",
    "    // codemap-ignore-next-line rule-violations",
    "    console.log(2);",
    "    console.log(3);",
    "  }",
    "}",
  ].join("\n"),
  "chain.ts": [
    "export function chain(go: () => void, list: any) {",
    "  get().then(go);",
    "  expect(1).toBe(1);",
    "  new Foo().run();",
    "  a.b().c().d();",
    "  list[0].push(1);",
    "  list!.pop();",
    "  list.shift!();",
    "}",
  ].join("\n"),
};

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-call-sites-")));
  for (const [path, source] of Object.entries(FILES)) {
    mkdirSync(join(root, dirname(path)), { recursive: true });
    writeFileSync(join(root, path), `${source}\n`);
  }
  codemap("--full");
}, LIMIT_MS);

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("every call has its own row", () => {
  it(
    "lists every place",
    () => {
      expect(callSites("save")).toEqual([
        "app.ts:3 main save",
        "app.ts:4 main save",
        "app.ts:5 main save",
      ]);
    },
    LIMIT_MS,
  );

  it(
    "matches the last part of a name",
    () => {
      expect(callSites("insertImages")).toEqual([
        "app.ts:14 run this.insertImages",
      ]);
      expect(callSites("this.insertImages")).toEqual(callSites("insertImages"));
      expect(callSites("Images")).toEqual([]);
      expect(callSites("InsertImages")).toEqual([]);
    },
    LIMIT_MS,
  );

  it(
    "lists the calls in one folder, and the first ones with row_limit",
    () => {
      const sites = (params: string, id = "find-call-sites") => {
        const { stdout, stderr } = Bun.spawnSync(
          [
            process.execPath,
            indexTs,
            "query",
            "--json",
            "--recipe",
            id,
            "--params",
            params,
          ],
          { env: { ...process.env, CODEMAP_ROOT: root }, stderr: "pipe" },
        );
        return {
          lines: (
            JSON.parse(stdout.toString()) as { line_start: number }[]
          ).map((row) => row.line_start),
          messages: stderr.toString(),
        };
      };
      expect(sites("callee=save,path_prefix=chain").lines).toEqual([]);
      expect(sites("callee=save,path_prefix=app").lines).toEqual([3, 4, 5]);
      expect(sites("callee=save,row_limit=-1").lines).toEqual([3, 4, 5]);
      const cut = sites("callee=save,row_limit=2");
      expect(cut.lines).toEqual([3, 4]);
      expect(cut.messages).toContain(
        "find-call-sites shows 2 of 3 rows. For the rest, raise the parameter row_limit (-1 for all) or pass a folder as path_prefix.",
      );
      expect(sites("callee=save").messages).not.toContain("find-call-sites");

      const uses = (params: string) =>
        sites(`name=save,file_path=lib.ts,${params}`, "find-symbol-references");
      expect(uses("path_prefix=chain").lines).toEqual([]);
      expect(uses("path_prefix=app").lines).toEqual([1, 3, 4, 5]);
      expect(uses("row_limit=1").lines).toEqual([1]);
      expect(uses("row_limit=1").messages).toContain(
        "find-symbol-references shows 1 of 4 rows.",
      );
    },
    LIMIT_MS,
  );

  it(
    "records calls on the result of a call",
    () => {
      expect(
        recipe<{ callee_name: string }>("find-call-sites", "callee=then"),
      ).toHaveLength(1);
      expect(
        JSON.parse(
          codemap(
            "query",
            "--json",
            "SELECT callee_name FROM calls WHERE file_path = 'chain.ts' ORDER BY line_start, column_start",
          ),
        ).map((r: { callee_name: string }) => r.callee_name),
      ).toEqual([
        "get",
        "get().then",
        "expect",
        "expect().toBe",
        "Foo",
        "new Foo().run",
        "a.b",
        "b().c",
        "c().d",
        "*.push",
        "list.pop",
        "list.shift",
      ]);
    },
    LIMIT_MS,
  );

  it(
    "reports each banned call, except on an ignored line",
    () => {
      expect(
        recipe<{ rule_name: string; file_path: string; line: number }>(
          "rule-violations",
        ).map((r) => `${r.rule_name} ${r.file_path}:${r.line}`),
      ).toEqual([
        "no-log app.ts:15",
        "no-log app.ts:18",
        "no-matcher chain.ts:3",
      ]);
    },
    LIMIT_MS,
  );

  it(
    "counts callers in impact, and each use of a deprecated function",
    () => {
      const up = JSON.parse(
        codemap("impact", "save", "--direction", "up", "--json"),
      ) as ImpactResult;
      expect(up.matches.map((m) => m.name)).toEqual(["main"]);

      expect(recipe("deprecated-symbols")).toMatchObject([
        { name: "old", uses: 4, files: 1, first_use: "app.ts:6" },
      ]);

      expect(recipe<{ calls: number }>("index-summary")[0]!.calls).toBe(16);
    },
    LIMIT_MS,
  );

  it(
    "keeps the same rows after an update as after a full index",
    () => {
      const rows = () =>
        codemap(
          "query",
          "--json",
          "SELECT file_path, caller_name, callee_name, line_start, column_start, callee_resolution_kind FROM calls ORDER BY file_path, line_start, column_start",
        );
      writeFileSync(join(root, "app.ts"), `\n${FILES["app.ts"]}\n`);
      codemap("--files", "app.ts");
      const updated = rows();
      codemap("--full");
      expect(updated).toEqual(rows());
    },
    LIMIT_MS,
  );

  it(
    "updates resolutions when the file that defines the callee changes",
    () => {
      const rows = () =>
        codemap(
          "query",
          "--json",
          "SELECT c.callee_name, c.line_start, c.callee_resolution_kind, s.file_path, s.line_start AS target FROM calls c LEFT JOIN symbols s ON s.id = c.callee_symbol_id ORDER BY c.file_path, c.line_start, c.column_start",
        );
      for (const lib of [
        `\n${FILES["lib.ts"]}\n`,
        "export function save() {}\n",
        "export const unrelated = 1;\n",
        `${FILES["lib.ts"]}\n`,
      ]) {
        writeFileSync(join(root, "lib.ts"), lib);
        codemap("--files", "lib.ts");
        const updated = rows();
        codemap("--full");
        expect(updated).toEqual(rows());
      }
    },
    LIMIT_MS,
  );
});
