import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const CLI = join(import.meta.dir, "../index.ts");

interface Neighbour {
  symbol?: string;
  name?: string;
  edge: string;
  depth: number;
  kind?: string;
  file_path: string;
  line_start?: number;
  signature?: string;
}

interface Answer {
  rows: Neighbour[];
  neighborhood: Neighbour[];
  center: { matches: unknown[]; disambiguation?: { n: number } };
  snippets: { name: string; source: string }[];
  truncated: boolean;
  truncation?: { rows?: boolean; files?: boolean; message: string };
}

const CALL_EDGES = ["called_by", "calls", "created_by", "creates"];

describe("explore and node", () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "codemap-explore-"));
  const HUB_CALLERS = 400;

  function codemap(...args: string[]) {
    const result = spawnSync(process.execPath, [CLI, "--root", root, ...args], {
      encoding: "utf8",
    });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    return result.stdout;
  }
  const ask = (...args: string[]) =>
    JSON.parse(codemap(...args, "--compact")) as Answer;
  const impact = (...args: string[]) =>
    (
      JSON.parse(codemap("impact", ...args, "--json")) as {
        matches: Neighbour[];
      }
    ).matches;
  const callsIn = (rows: Neighbour[]) =>
    rows
      .filter(({ edge }) => CALL_EDGES.includes(edge))
      .map(({ name, edge, depth }) => `${depth} ${edge} ${name}`)
      .sort();

  beforeAll(() => {
    const files: Record<string, string> = {
      "util.ts": `import { log } from "./log";
export function isEmpty(value: unknown) { return log(value); }`,
      "log.ts": "export function log(value: unknown) { return !value; }",
      "other.ts": "export function sibling() {}",
      "check.ts": `import { isEmpty } from "./util";
import { sibling } from "./other";
sibling();
export function next(value: string) { return isEmpty(value); }
isEmpty("at the top level");`,
      // Has a parameter with the name of a caller, but calls nothing.
      "homonym.ts": `export function unrelated(next: string) { return next; }`,
      "second.ts": `export function isEmpty(list: string[]) { return list.length === 0; }
export function local() { return isEmpty([]); }`,
      "deep.ts": `import { next } from "./check";
export function outer() { return next(""); }`,
      "store.ts": `import { log } from "./log";
export function makeStore() { return { save() { log(1); } }; }`,
      "foo-class.ts": `export class Foo { run() {} }
export function makeFoo() { return new Foo(); }`,
      "foo-user.ts": `import { Foo } from "./foo-class";
export const user = new Foo();`,
      "foo-function.ts": `export function Foo() { return leaf(); }
export function leaf() { return 1; }
export function callsFoo() { return Foo(); }`,
      "hub.ts": "export function hub() {}",
      "wide.ts": `export function wide(${Array.from({ length: 99 }, (_, i) => `option${i}?: string`).join(", ")}) { return 1; }
export function callsWide() { wide(); }`,
    };
    for (let i = 0; i < HUB_CALLERS; i++) {
      files[`callers/c${i}.ts`] =
        `import { hub } from "../hub";\nexport function caller${i}() { hub(); }`;
    }
    for (const [file, source] of Object.entries(files)) {
      const path = join(root, "src", file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${source}\n`);
    }
    codemap("--full");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it.each(["isEmpty", "log", "save", "makeStore", "next", "local"])(
    "have the callers and callees that impact has for %s",
    (name) => {
      const expected = callsIn(impact(name, "--depth", "1"));
      expect(expected).not.toBeEmpty();
      expect(callsIn(ask("node", name).neighborhood)).toEqual(expected);
      expect(callsIn(ask("explore", name).rows)).toEqual(expected);
      expect(callsIn(ask("explore", name, "--depth", "3").rows)).toEqual(
        callsIn(impact(name, "--depth", "3")),
      );
    },
  );

  it("narrow to one definition as impact does", () => {
    const only = ["isEmpty", "--in", "src/second.ts"];
    expect(callsIn(ask("node", ...only).neighborhood)).toEqual(
      callsIn(impact(...only, "--depth", "1")),
    );
  });

  it("node follows only definitions of the asked kind", () => {
    const { center, neighborhood } = ask("node", "Foo", "--kind", "function");
    expect(center.matches).toHaveLength(1);
    expect(neighborhood.map(({ edge, name }) => `${edge} ${name}`)).toEqual([
      "called_by callsFoo",
      "calls leaf",
    ]);
    expect(neighborhood).toEqual(
      ask("node", "Foo", "--in", "src/foo-function.ts").neighborhood,
    );
    const none = ask("node", "Foo", "--kind", "interface");
    expect(none).toMatchObject({ neighborhood: [], truncated: false });
    expect(none.center.matches).toEqual([]);
  });

  it("show the definition of a caller, and none for the top level", () => {
    const { rows } = ask("explore", "isEmpty");
    const row = (name: string) => rows.find((each) => each.name === name);
    expect(row("next")).toMatchObject({
      symbol: "isEmpty",
      kind: "function",
      file_path: "src/check.ts",
      line_start: 4,
      signature: "next(value)",
    });
    expect(row("<module>")).toEqual({
      symbol: "isEmpty",
      name: "<module>",
      edge: "called_by",
      depth: 1,
      file_path: "src/check.ts",
    });
    expect(rows.some(({ file_path }) => file_path === "src/homonym.ts")).toBe(
      false,
    );
  });

  it("show where a callee in another file is defined", () => {
    const { neighborhood, snippets } = ask(
      "node",
      "isEmpty",
      "--in",
      "src/util.ts",
      "--include-snippets",
    );
    expect(neighborhood.find(({ name }) => name === "log")).toMatchObject({
      edge: "calls",
      file_path: "src/log.ts",
      line_start: 1,
    });
    expect(snippets.map(({ name }) => name)).toEqual([
      "isEmpty",
      "log",
      "next",
    ]);
  });

  it("list the files next to the definition, not their exports", () => {
    const { neighborhood } = ask("node", "log");
    expect(neighborhood.filter(({ kind }) => kind === "file")).toEqual([
      {
        edge: "depended_on_by",
        depth: 1,
        kind: "file",
        file_path: "src/store.ts",
      },
      {
        edge: "depended_on_by",
        depth: 1,
        kind: "file",
        file_path: "src/util.ts",
      },
    ]);
  });

  it("filter neighbours, not the walk, by kind", () => {
    const { rows } = ask("explore", "isEmpty", "--kind", "function");
    expect(rows.map(({ name }) => name).sort()).toEqual([
      "local",
      "log",
      "next",
    ]);
  });

  it.each([
    ["explore", ["hub"]],
    ["node", ["hub"]],
    ["node", ["hub", "--include-snippets"]],
    ["explore", ["hub", "isEmpty"]],
  ])("%s %p stays in the budget and says what is missing", (verb, args) => {
    for (const budget of [2_000, 20_000]) {
      const answer = ask(verb, ...args, "--budget-chars", String(budget));
      expect(JSON.stringify(answer).length).toBeLessThan(budget + 1_000);
      expect(answer.truncated).toBe(true);
      expect(answer.truncation?.rows).toBe(true);
      expect(answer.truncation?.message).toMatch(
        /\d+ of 4\d\d callers and callees/,
      );
      expect(answer.truncation?.message).toContain("impact");
    }
  });

  it("cut every name of a survey, not only the last", () => {
    const { rows } = ask("explore", "hub", "isEmpty", "--budget-chars", "4000");
    expect(new Set(rows.map(({ symbol }) => symbol))).toEqual(
      new Set(["hub", "isEmpty"]),
    );
    expect(callsIn(rows.filter(({ symbol }) => symbol === "isEmpty"))).toEqual(
      callsIn(impact("isEmpty", "--depth", "1")),
    );
  });

  it("have a limit without a budget", () => {
    const answer = ask("explore", "hub");
    expect(answer.rows.length).toBeGreaterThan(50);
    expect(answer.truncated).toBe(true);
    expect(JSON.stringify(answer).length).toBeLessThan(50_000);
  });

  it("don't say that a whole answer is cut", () => {
    const answer = ask("node", "log");
    expect(answer.truncated).toBe(false);
    expect(answer.truncation).toBeUndefined();
  });

  it("shorten a long signature", () => {
    const { neighborhood } = ask("node", "callsWide");
    const wide = neighborhood.find(({ name }) => name === "wide");
    expect(wide?.signature?.length).toBeLessThanOrEqual(200);
    expect(wide?.signature).toEndWith("…");
  });
});
