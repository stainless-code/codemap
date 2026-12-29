import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { ImpactResult } from "../application/impact-answer";
import { askHttp, askMcp } from "../test-helpers/ask-server";
import { createRenameProject } from "../test-helpers/rename-project";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

const FILES: Record<string, string> = {
  "package.json": "{}",
  ".gitignore": ".codemap",

  "core/wrapper.ts": `export class Wrapper {
  scope = 1;
  isOpen() { return this.scope === 1; }
}`,
  "core/read.ts": `import { Wrapper } from "./wrapper";
export function read(wrapper: Wrapper) { return wrapper.scope; }
export function write() {
  const made = new Wrapper();
  made.scope = 2;
}
export function take(wrapper: Wrapper) {
  const { scope } = wrapper;
  const { scope: other } = wrapper;
  return [scope, other];
}`,
  "core/guess.ts": `export const guess = (thing) => thing.scope;
export const call = (thing) => thing.scope();
export const build = (scope) => ({ scope });
export const hidden = { scope: 1 };`,
  "core/guess.test.ts": `test("guess", () => { expect(made.scope).toBe(1); });`,
  "other/head.ts": `export class Head { scope = "x"; }
export function first(head: Head) { return head.scope; }
export function second(head: Head) {
  const { scope } = head;
  return scope;
}`,
  "other/bare.ts": `export function bare(items) { return items.map((scope) => scope()); }`,

  "family/base.ts": `export class Base { level = 1; }
export class Child extends Base { level = 2; }
export class Stranger { level = 3; }
export const ofChild = (child: Child) => child.level;
export const ofStranger = (stranger: Stranger) => stranger.level;`,

  "statics/config.ts": `export class Config {
  static timeout = 1;
  title = "a";
}
export const wait = () => Config.timeout;
export const label = () => Config.title;`,

  "held/job.ts": `export interface Job { done?: () => void }
export function finish(job: Job) { job.done?.(); }
export function end(job) { job.done(); }
export const make = () => ({ done() {} });
export class Task { done = () => {}; }
export function stop(task: Task) { task.done(); }`,

  "access/box.ts": `export class Box {
  get size() { return 1; }
  set size(value) {}
  get width() { return 1; }
  set height(value) {}
}
export const grow = (box: Box) => { box.size = 2; };`,

  "made/service.ts": `export class Service {
  constructor(
    private readonly store: Store,
    private readonly unused: number,
  ) {
    store.open();
  }
}`,

  "typed/target.ts": `export class Target { mark = 1; }
export function makeTarget(): Target { return new Target(); }
export const ofFunction = () => makeTarget.mark;`,

  "typed/again.ts": `export class Alpha { v = 1; }
export class Beta { v = 2; }
export function swap() {
  let x = new Alpha();
  x = new Beta();
  return x.v;
}
export function typed(once: Alpha) {
  once = other;
  return once.v;
}`,

  "typed/pair.ts": `export class Pair {
  get metric() { return 1; }
  set metric(value) {}
}
export function read(pair: Pair) {
  ${"pair.metric;\n  ".repeat(260)}
}
export const make = () => ({ get metric() { return 1; } });`,

  "crowd/one.ts": "export class Crowded { crowd = 1; }",
  "crowd/other.ts": `export class Loud { crowd = 1; }
export function many(loud: Loud) {
  ${"loud.crowd;\n  ".repeat(1100)}
}`,
  "crowd/two.ts": "export const last = (any) => any.crowd;",

  "shapes/given.ts": `export interface Named { label: string }
export class Tag { label = "a"; }
export class Sign { label = "b"; }
export const viaInterface = (named: Named) => named.label;
export const viaTag = (tag: Tag) => tag.label;`,
  "shapes/heir.ts": `export class HasRank { rank = 0; }
export class Officer { rank = 1; }
export class Captain extends Officer implements HasRank {}
export const viaOfficer = (officer: Officer) => officer.rank;`,
  "shapes/mixed.ts": `export class Root { depth = 1; }
export class Other { depth = 1; }
export const ofRoot = (root: Root) => root.depth;`,

  "literal/own.ts":
    "export const make = () => ({ get ownGetter() { return 1; } });",

  "token/open.ts": "export class Open { token = 1; }",
  "token/hidden.ts": "export class Hidden { #token = 1; }",

  "secret/pin.ts": `export class Safe {
  #pin = 1;
  pin = 2;
  #code = 3;
  #open() { return this.#pin; }
  use() { return this.#open() + this.#code; }
}
export const show = (safe: Safe) => safe.pin;
export const other = (any) => any.code;`,

  "view/props.tsx": `export interface PanelProps { heading: string }
export const Panel = ({ heading }: PanelProps) => <b>{heading}</b>;
export const page = () => <Panel heading="Hi" />;`,

  "both/method.ts": `export class Timer { run() {} }
export class Report { run = 1; }
export function start(timer: Timer) { timer.run(); }`,

  "unused/lonely.ts": "export class Lonely { nobody = 1; }",

  "many/item.ts": "export class Item { code = 1; }",
  ...Object.fromEntries(
    Array.from({ length: 7 }, (_, file) => [
      `many/use${file}.ts`,
      Array.from({ length: 100 }, () => "use(any.code);").join("\n"),
    ]),
  ),
  "many/zz-near.ts": `import { Item } from "./item";
export const near = (item: Item) => item.code;`,
};

let project: ReturnType<typeof createRenameProject>;

const askText = async (target: string, ...args: string[]) =>
  (
    await project.run(["impact", target, "--direction", "up", ...args])
  ).out.trimEnd();

const ask = async (target: string, ...args: string[]) =>
  JSON.parse(await askText(target, "--json", ...args)) as ImpactResult;

const usesOf = ({ matches }: ImpactResult) =>
  matches
    .filter(({ edge }) => edge === "used_by")
    .map(
      ({ file_path, line_start, by_name }) =>
        `${file_path}:${line_start}${by_name ? " by name" : ""}`,
    );

beforeAll(async () => {
  project = createRenameProject();
  await project.index(FILES);
}, 60_000);

afterAll(() => project.remove());

const WRAPPER_SCOPE = `\`Wrapper.scope\` is a property. The name is used in 9 lines of 4 files, 1 of them a test file. For 4 of them codemap knows that they use this one, for the others only the name fits.
2 more lines use the name \`scope\` for another class and are left out. Lines that build an object with \`scope: …\` are not listed. To find them: \`codemap search -w "scope:"\`.

Uses this one:
core/read.ts
  2: export function read(wrapper: Wrapper) { return wrapper.scope; }
  5: made.scope = 2;
  8: const { scope } = wrapper;
  9: const { scope: other } = wrapper;

Only the name fits, may use another one:
core/wrapper.ts
  3: isOpen() { return this.scope === 1; }
core/guess.ts
  1: export const guess = (thing) => thing.scope;
  2: export const call = (thing) => thing.scope();
  3: export const build = (scope) => ({ scope });
core/guess.test.ts
  1: test("guess", () => { expect(made.scope).toBe(1); });`;

describe("codemap impact Class.property", () => {
  it("says that it is a property and lists the lines", async () => {
    expect(await askText("Wrapper.scope")).toBe(WRAPPER_SCOPE);
  });

  it("says in the fields what is a guess", async () => {
    const { target, summary, matches, not_checked, possible_calls } =
      await ask("Wrapper.scope");
    expect(target).toEqual({
      kind: "symbol",
      name: "scope",
      member_of: "Wrapper",
      property_kind: "property",
      matched_in: ["core/wrapper.ts"],
    });
    expect(summary).toEqual({
      nodes: 9,
      uses: 9,
      uses_by_name: 5,
      max_depth_reached: 1,
      by_kind: { symbol: 9 },
      terminated_by: "not_everything_checked",
    });
    expect(matches[0]).toEqual({
      depth: 1,
      direction: "up",
      edge: "used_by",
      kind: "symbol",
      file_path: "core/read.ts",
      line_start: 2,
      code: "export function read(wrapper: Wrapper) { return wrapper.scope; }",
    });
    expect(matches.at(-1)?.by_name).toBe(true);
    expect([not_checked, possible_calls]).toEqual([undefined, undefined]);
  });

  it("gives the same answer over MCP and HTTP", async () => {
    const args = { target: "Wrapper.scope", direction: "up" };
    const [text] = await askMcp(project.root, "impact", args);
    expect(text).toBe(WRAPPER_SCOPE);
    const { body } = await askHttp(project.root, "impact", args);
    expect(body).toBe(WRAPPER_SCOPE);
  });

  it("counts what --limit and --summary leave out", async () => {
    const { answer, matches } = await ask("Wrapper.scope", "--limit", "2");
    expect(answer).toEndWith(
      "Shown: the nearest 2 of 9 rows, `limit` 9 shows all.",
    );
    expect(matches).toHaveLength(2);
    const summary = await ask("Wrapper.scope", "--summary");
    expect(summary.matches).toEqual([]);
    expect(summary.answer).toBe(
      "`Wrapper.scope` is a property. The name is used in 9 lines of 4 files, 1 of them a test file. For 4 of them codemap knows that they use this one, for the others only the name fits.",
    );
  });

  it("takes --in, and --direction both and down like for other targets", async () => {
    const inFile = await ask("Head.scope", "--in", "other/head.ts");
    expect(usesOf(inFile).slice(0, 2)).toEqual([
      "other/head.ts:2",
      "other/head.ts:4",
    ]);
    const both = await ask("Wrapper.scope", "--direction", "both");
    expect(usesOf(both)).toHaveLength(9);
    const down = await ask("Wrapper.scope", "--direction", "down");
    expect(down.answer).toBe("`Wrapper.scope` calls nothing in the index.");
  });

  it.each([
    [
      "a related class can stand in for it",
      "Base.level",
      ["family/base.ts:4 by name"],
    ],
    [
      "a static one is used on the class",
      "Config.timeout",
      ["statics/config.ts:5"],
    ],
    [
      "one of an object is hardly used on the class",
      "Config.title",
      ["statics/config.ts:6 by name"],
    ],
    [
      "JSX sets a property of an interface",
      "PanelProps.heading",
      ["view/props.tsx:2 by name", "view/props.tsx:3 by name"],
    ],
    ["a constructor parameter is one", "Service.store", ["made/service.ts:6"]],
    ["the declaration isn't a use", "Service.unused", []],
    [
      "a function isn't what it returns",
      "Target.mark",
      ["typed/target.ts:3 by name"],
    ],
    [
      "a variable that is written again can hold something else",
      "Alpha.v",
      ["typed/again.ts:10", "typed/again.ts:6 by name"],
    ],
    [
      "an object of a class can pass as an interface",
      "Named.label",
      ["shapes/given.ts:4", "shapes/given.ts:5 by name"],
    ],
    [
      "an interface can hold an object of a class",
      "Tag.label",
      ["shapes/given.ts:5", "shapes/given.ts:4 by name"],
    ],
    [
      "bases of one heir are related",
      "HasRank.rank",
      ["shapes/heir.ts:4 by name"],
    ],
    ["another class isn't this one", "Other.depth", []],
  ])("knows that %s", async (_rule, target, expected) => {
    expect(usesOf(await ask(target))).toEqual(expected);
  });

  it("counts a call through it as a use", async () => {
    const result = await ask("Job.done");
    expect(result.answer).toBe(
      "`Job.done` is a property. The name is used in 3 lines of 1 file. Only the name fits, so they may use another one. 1 function calls what it holds.",
    );
    expect(
      result.matches.map(({ edge, file_path, line_start, call_lines }) => [
        edge,
        file_path,
        call_lines?.[0] ?? line_start,
      ]),
    ).toEqual([
      ["called_by", "held/job.ts", 2],
      ["used_by", "held/job.ts", 3],
      ["used_by", "held/job.ts", 4],
      ["used_by", "held/job.ts", 6],
    ]);
  });

  it.each([
    ["Box.size", "a getter and a setter"],
    ["Box.width", "a getter"],
    ["Box.height", "a setter"],
  ])("says what %s is", async (target, kind) => {
    const { answer } = await ask(target);
    expect(answer).toStartWith(`\`${target}\` is ${kind}`);
  });

  it("says when it knows of no use", async () => {
    expect(await askText("Lonely.nobody")).toBe(
      '`Lonely.nobody` is a property, and codemap knows of no use of it.\nLines that build an object with `nobody: …` are not listed. To find them: `codemap search -w "nobody:"`.',
    );
  });

  it("keeps the callers of a method with the same name", async () => {
    const { answer, matches } = await ask("run");
    expect(answer).toContain("`run` has 1 direct caller in 1 file.");
    expect(matches.map(({ name }) => name)).toEqual(["start"]);
  });

  it("stops at 500 lines and starts with the files that name the class", async () => {
    const result = await ask("Item.code");
    expect(result.answer).toBe(
      "`Item.code` is a property. The name is used in at least 500 lines of 6 files. For 1 of them codemap knows that it uses this one, for the others only the name fits. Shown: the nearest 50 of at least 500 rows, a higher `limit` shows more.",
    );
    expect(usesOf(result)[0]).toBe("many/zz-near.ts:2");
    expect(result.summary.terminated_by).toBe("limit");
  });

  it("counts each use once, also for a getter with a setter", async () => {
    const { answer, note } = await ask("Pair.metric");
    expect(answer).toStartWith(
      "`Pair.metric` is a getter and a setter. The name is used in 261 lines of 1 file. For 260 of them",
    );
    expect(note).toBeUndefined();
  });

  it("reads on when many lines belong to another class", async () => {
    const result = await ask("Crowded.crowd");
    expect(usesOf(result)).toEqual(["crowd/two.ts:1 by name"]);
    expect(result.note).toStartWith(
      "1,100 more lines use the name `crowd` for another class and are left out.",
    );
    expect((await ask("Other.depth")).note).toStartWith(
      "1 line uses the name `depth` for another class and is left out.",
    );
  });

  it("says that it doesn't list the uses of a private property", async () => {
    const answer =
      '`Safe.#code` is a private property. Only its class can use it, and codemap doesn\'t list its uses.\nTo find them: `codemap search "#code" --in "secret/pin.ts"`.';
    expect(await askText("Safe.#code")).toBe(answer);
    expect(await askText("Safe.code")).toBe(answer);
    const { target, matches } = await ask("Safe.#pin");
    expect([target.is_private, matches]).toEqual([true, []]);
    expect(usesOf(await ask("Safe.pin"))).toEqual(["secret/pin.ts:8"]);
    const down = await ask("Safe.#code", "--direction", "down");
    expect(down.answer).toBe("`Safe.#code` calls nothing in the index.");
    const search = ["search", "#code", "--in", "secret/pin.ts"];
    expect((await project.run(search)).out).toStartWith("2 lines in 1 file");
  });

  it("doesn't list the declaration of a getter in an object", async () => {
    expect(usesOf(await ask("ownGetter"))).toEqual([]);
  });

  it("says that a private property of the same name isn't covered", async () => {
    const { target, note } = await ask("token");
    expect(target.matched_in).toEqual(["token/open.ts"]);
    expect(note).toStartWith(
      "The private `#token` in token/hidden.ts is another property and not covered.",
    );
  });

  it("lists the callers of a private method", async () => {
    const { answer, matches } = await ask("Safe.#open", "--depth", "1");
    expect(answer).toStartWith("`Safe.open` has 1 direct caller in 1 file.");
    expect(matches.map(({ name }) => name)).toEqual(["use"]);
  });
});
