import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { ImpactResult } from "../application/impact-answer";
import type {
  ExploreComposeResult,
  TraceComposeResult,
} from "../application/trace-engine";
import { askHttp, askMcp } from "../test-helpers/ask-server";
import { createRenameProject } from "../test-helpers/rename-project";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

const others = (count: number, member: string) =>
  [
    `export const Other0 = class implements ${member} { step() {} };`,
    ...Array.from(
      { length: count - 1 },
      (_, n) => `export class Other${n + 1} implements ${member} { step() {} }`,
    ),
  ].join("\n");

const stepper = (name: string, otherClasses: number) => ({
  [`${name}/base.ts`]: `export interface Stepper { step(): void; }
${others(otherClasses, "Stepper")}
export function takeStep(s: Stepper) { s.step(); }
export function walk(s: Stepper) { takeStep(s); }`,
  [`${name}/own.ts`]: `import type { Stepper } from "./base";
export class Own implements Stepper { step() {} }`,
  [`${name}/own.test.ts`]: `import type { Stepper } from "./base";
class FakeStepper implements Stepper { step() {} }
test("steps", () => { new FakeStepper(); });`,
});

const FILES: Record<string, string> = {
  "package.json": "{}",

  "handler.ts": "export interface Handler { archive(): void; }",
  "flow.ts": `import type { Handler } from "./handler";
export class Flow implements Handler { archive() {} }
export function direct(f: Flow) { f.archive(); }`,
  "folder.ts": `import type { Handler } from "./handler";
export function deleteFolder(h: Handler) { h.archive(); }
export function route(h: Handler) { deleteFolder(h); }`,
  "both.ts": `import { direct, Flow } from "./flow";
import type { Handler } from "./handler";
export function both(h: Handler) { h.archive(); farAway(new Flow()); }
export function farAway(f: Flow) { direct(f); }
export function behindBoth(h: Handler) { both(h); }`,
  "task.ts": `import { Flow } from "./flow";
export interface Task { run(): void; }
export class ArchiveTask implements Task {
  run() { new Flow().archive(); }
}
export function start(t: Task) { t.run(); }
export function main(t: Task) { start(t); }`,

  ...stepper("five-classes", 4),
  ...stepper("six-classes", 4),
  "six-classes/relay.ts": `import type { Stepper } from "./base";
export class Relay implements Stepper { step() { relay(); } }
export function relay() {}`,
  "six-classes/also-direct.ts": `import type { Stepper } from "./base";
import { Own } from "./own";
export function alsoDirect(s: Stepper) { s.step(); stepOwn(new Own()); }
export function stepOwn(own: Own) { own.step(); }
export function behindDirect(s: Stepper) { alsoDirect(s); }`,

  "animal.ts": `export class Animal {
  constructor() {}
  speak() {}
  greet() { this.speak(); }
}
export function hear(animal: Animal) { animal.speak(); }`,
  "dog.ts": `import { Animal } from "./animal";
export class Dog extends Animal {
  constructor() { super(); }
  speak() {}
  whisper() { super.speak(); }
}`,
  "fish.ts": `import { Animal } from "./animal";
export class Fish extends Animal { swim() { this.speak(); } }
export function watch(fish: Fish) { fish.speak(); }`,

  "app.ts": `export interface App { close(): void; }
export function shutDown(app: App) { app.close(); }`,
  "context.ts": "export class Context { close() {} }",
  "web-app.ts": `import type { App } from "./app";
import { Context } from "./context";
export class WebApp extends Context implements App {}`,

  "bird.ts": `export class Bird { sing() {} }
export interface Flyer { fly(): void; }
export function hear(bird: Bird) { bird.sing(); }
export function top(bird: Bird) { hear(bird); }
export function launch(flyer: Flyer) { flyer.fly(); }`,
  "crow.ts": `import { Bird, type Flyer } from "./bird";
export const Crow = class extends Bird { sing() {} };
export const Kite = class implements Flyer { fly() {} };`,
  "owl.ts": `import { Bird } from "./bird";
export const makeOwl = () => class extends Bird { sing() {} };`,
  "glider.ts": `import type { Flyer } from "./bird";
export class Frame { fly() {} }
export const Glider = class extends Frame implements Flyer {};`,
  "wing.ts": `import type { Flyer } from "./bird";
export class Shell { fly() {} }
export const Hull = class extends Shell {};
export class Wing extends Hull implements Flyer {}`,

  "lever.ts": `export interface Lever { pull(): void; }
export type Handle = Lever;
export function pullOnce(lever: Lever) { lever.pull(); }`,
  "crank.ts": "export const crank = { pull() {} };",
  "mixed.ts": `export const hidden = () => { const make = class { private pull() {} }; return make; };
export const make = () => { const crank = { pull() {} }; return crank; };
class Strong extends withGrip(Object) { pull() {} }
function withGrip(Base: typeof Object) { return class extends Base {}; }`,
  "arm.ts": `import type { Handle } from "./lever";
export class Arm implements Handle { pull() {} }
export class Tractor { pull() {} }`,
  "dial.ts": `export interface Dial { turn(): void; }
${Array.from({ length: 6 }, (_, n) => `export function turn${n}(dial: Dial) { dial.turn(); }`).join("\n")}`,
  "knob.ts": "export const knob = { turn() {} };",
  "solo.ts": `export class Solo { push() {} }
export function pushSolo(solo: Solo) { solo.push(); }`,
  "button.ts": "export const button = { push() {} };",

  "tap.ts": `export interface Tap { open(): void; }
export class Drain implements Tap { open() { leak(); } }
export function leak() {}
export function pour(tap: Tap) { tap.open(); }`,

  "idle.ts": `export interface Idle { rest(): void; }
export class Cat implements Idle { rest() {} }
export class Lynx extends Cat { rest() { super.rest(); } }`,
};

let project: ReturnType<typeof createRenameProject>;

const ask = async <T>(...args: string[]) => {
  const { out } = await project.run(args);
  return JSON.parse(out) as T;
};

const impact = (target: string, file: string, ...args: string[]) =>
  ask<ImpactResult>(
    "impact",
    target,
    "--in",
    file,
    "--direction",
    "up",
    "--depth",
    "0",
    "--json",
    ...args,
  );

const rows = ({ matches }: Pick<ImpactResult, "matches">) =>
  matches.map(({ depth, edge, name, via_base, not_followed }) =>
    [depth, edge, name, via_base && "*", not_followed && "end"]
      .filter(Boolean)
      .join(" "),
  );

const CERTAIN_CALLERS_OF_ARCHIVE = [
  "1 called_by direct",
  "1 called_by run",
  "2 called_by farAway",
  "3 called_by both",
  "4 called_by behindBoth",
];

beforeAll(async () => {
  project = createRenameProject();
  await project.index(FILES);
});

afterAll(() => project.remove());

describe("callers through an interface or a base class", () => {
  it("are marked with every caller behind them, after the certain ones of the same step", async () => {
    const { matches, base_members } = await impact("archive", "flow.ts");
    expect(rows({ matches })).toEqual([
      "1 called_by direct",
      "1 called_by run",
      "1 called_via_base deleteFolder *",
      "2 called_by farAway",
      "2 called_by route *",
      "2 called_via_base start *",
      "3 called_by both",
      "3 called_by main *",
      "4 called_by behindBoth",
    ]);
    expect(base_members).toEqual([
      { member: "Handler.archive", file_path: "handler.ts", line_start: 1 },
    ]);
  });

  it("make room for the certain ones of their step when the list is cut", async () => {
    const { matches, summary } = await impact(
      "archive",
      "flow.ts",
      "--limit",
      "4",
    );
    expect(rows({ matches })).toEqual([
      "1 called_by direct",
      "1 called_by run",
      "1 called_via_base deleteFolder *",
      "2 called_by farAway",
    ]);
    expect(summary.nodes).toBe(9);
  });

  it("have a mark in the printed list", async () => {
    const printed = async (target: string, file: string) => {
      const { out } = await project.run([
        "impact",
        target,
        "--in",
        file,
        "--direction",
        "up",
      ]);
      return out.split("\n");
    };
    expect(await printed("archive", "flow.ts")).toContain(
      "folder.ts route (via base)",
    );
    const ofStep = await printed("step", "six-classes/own.ts");
    expect(ofStep.join("\n")).toMatch(/^ {2}\d+ takeStep \(not followed\): /m);
  });

  it("aren't listed when the call can't run this class", async () => {
    const { matches, base_members } = await impact("speak", "dog.ts");
    expect(rows({ matches })).toEqual([
      "1 called_via_base greet *",
      "1 called_via_base hear *",
    ]);
    expect(base_members).toEqual([
      { member: "Animal.speak", file_path: "animal.ts", line_start: 3 },
    ]);
    expect(await impact("constructor", "dog.ts")).not.toHaveProperty(
      "base_members",
    );
  });

  it("are found when only a subclass implements the interface", async () => {
    expect(rows(await impact("close", "context.ts"))).toEqual([
      "1 called_via_base shutDown *",
    ]);
  });
});

describe("a class expression", () => {
  it("has the callers of its base class and its interface", async () => {
    for (const file of ["crow.ts", "owl.ts"]) {
      const bird = await impact("sing", file);
      expect(rows(bird)).toEqual([
        "1 called_via_base hear *",
        "2 called_by top *",
      ]);
      expect(bird.base_members).toEqual([
        { member: "Bird.sing", file_path: "bird.ts", line_start: 1 },
      ]);
    }
    expect(rows(await impact("fly", "crow.ts"))).toEqual([
      "1 called_via_base launch *",
    ]);
  });

  it("ties the method that it inherits to its interface", async () => {
    for (const file of ["glider.ts", "wing.ts"]) {
      expect(rows(await impact("fly", file))).toEqual([
        "1 called_via_base launch *",
      ]);
    }
  });
});

describe("a method that may stand in for a base member codemap can't name", () => {
  const openCalls = async (target: string, file: string) => {
    const { matches, summary, possible_calls, not_checked } = await impact(
      target,
      file,
    );
    expect(matches).toEqual([]);
    return {
      terminated_by: summary.terminated_by,
      places: possible_calls?.places.map(
        ({ caller_name, callee_name }) => `${caller_name} ${callee_name}`,
      ),
      same_name: not_checked?.same_name,
    };
  };

  it("names the calls of interface members with its name", async () => {
    expect(await openCalls("pull", "crank.ts")).toEqual({
      terminated_by: "callers_may_be_missing",
      places: ["pullOnce lever.pull"],
      same_name: undefined,
    });
    const mayCall = async (file: string) =>
      (await impact("pull", file)).possible_calls?.places[0]?.may_call;
    expect(await mayCall("arm.ts")).toEqual(["Arm.pull"]);
    expect(await mayCall("mixed.ts")).toEqual(["make.pull", "Strong.pull"]);
  });

  it("counts them when the name is common", async () => {
    expect(await openCalls("turn", "knob.ts")).toEqual({
      terminated_by: "not_everything_checked",
      places: undefined,
      same_name: [{ name: "turn", uses: 6 }],
    });
  });

  it("isn't tied to a class that nothing extends", async () => {
    expect((await openCalls("push", "button.ts")).terminated_by).toBe(
      "exhausted",
    );
  });
});

describe("a version of the method in another class", () => {
  const FILES_OF_VERSIONS: Record<string, string> = {
    "shelf.ts": `export abstract class Shelf {
  abstract list(): void;
  sort(): void {}
  clear(): void {}
  static make(): void {}
  own(): void {}
  load(count: number): void;
  load(name: string): void;
  load(what: unknown): void {}
}
export interface Rack { fill(): void; }`,
    "wood.ts": `import { Shelf, type Rack } from "./shelf";
export class Wood extends Shelf implements Rack {
  list(): void {}
  sort(): void {}
  clear(): void { super.clear(); }
  fill(): void {}
  make(): void {}
  #own(): void {}
  useOwn(): void { this.#own(); }
  load(count: number): void;
  load(name: string): void;
  load(what: unknown): void {}
}
export class Oak extends Wood { list(): void {} }`,
    "shop.ts": `import type { Shelf } from "./shelf";
import type { Oak, Wood } from "./wood";
export function lists(wood: Wood) { wood.list(); }
export function listsTwice(oak: Oak) { oak.list(); oak.list(); }
export function sorts(wood: Wood) { wood.sort(); wood.sort(); }
export function clears(wood: Wood) { wood.clear(); }
export function fills(wood: Wood) { wood.fill(); }
export function makes(wood: Wood) { wood.make(); }
export function both(shelf: Shelf, wood: Wood) { shelf.sort(); wood.sort(); }
export function loads(wood: Wood) { wood.load(1); }`,
    "wood.test.ts": `import { Shelf } from "./shelf";
class FakeShelf extends Shelf { list(): void {} sort(): void {} }
test("sorts", () => { const fake = new FakeShelf(); fake.sort(); fake.list(); });`,
  };
  let versions: ReturnType<typeof createRenameProject>;
  beforeAll(async () => {
    versions = createRenameProject();
    await versions.index({ "package.json": "{}", ...FILES_OF_VERSIONS });
  });
  afterAll(() => versions.remove());

  const ask = async (target: string, ...args: string[]) => {
    const { out } = await versions.run(
      ["impact", target, "--in", "shelf.ts", "--direction", "up"].concat(args),
    );
    return out;
  };
  const up = async (target: string) =>
    JSON.parse(await ask(target, "--json")) as ImpactResult;

  it("has calls that don't run this one, and the answer says where", async () => {
    const { answer, matches, note, summary, not_checked } = await up("sort");
    expect(answer).toBe("`sort` has 1 direct caller in 1 file.");
    expect(matches.map(({ name }) => name)).toEqual(["both"]);
    expect(note).toBe(
      "No missing caller was found, but 3 calls of its version `Wood.sort` in wood.ts:4 aren't listed, first shop.ts:5 (`not_checked`).",
    );
    expect(summary.terminated_by).toBe("not_everything_checked");
    expect(not_checked).toEqual({
      own_versions: [
        {
          name: "Wood.sort",
          file_path: "wood.ts",
          line_start: 4,
          calls: 3,
          first_call: "shop.ts:5",
        },
      ],
    });
  });

  it("is named for an abstract method, also below another version", async () => {
    const { note, not_checked } = await up("list");
    expect(note).toBe(
      "No missing caller was found, but the calls of its versions in 2 classes aren't listed, such as `Wood.list` in wood.ts:3 (`not_checked`).",
    );
    expect(not_checked?.own_versions).toMatchObject([
      { name: "Wood.list", calls: 1, first_call: "shop.ts:3" },
      { name: "Oak.list", calls: 2, first_call: "shop.ts:4" },
    ]);
    expect(await ask("list")).toContain(
      "\nOak.list (wood.ts:14) is a version of its own, called 2x, first in shop.ts:4: run impact for it\n",
    );
  });

  it("counts once for each class, however many signatures it has", async () => {
    const { note, not_checked } = await up("load");
    expect(note).toBe(
      "No missing caller was found, but 1 call of its version `Wood.load` in wood.ts:12 isn't listed, first shop.ts:10 (`not_checked`).",
    );
    expect(not_checked?.own_versions).toHaveLength(1);
  });

  it("is named for a member of an interface", async () => {
    expect((await up("fill")).not_checked?.own_versions).toMatchObject([
      { name: "Wood.fill", calls: 1, first_call: "shop.ts:7" },
    ]);
  });

  it("leads here when it calls this one", async () => {
    const { matches, summary } = await up("clear");
    expect(matches.map(({ depth, name }) => `${depth} ${name}`)).toEqual([
      "1 clear",
      "2 clears",
    ]);
    expect(summary.terminated_by).toBe("exhausted");
  });

  it.each(["make", "own"])(
    "isn't a static or #private member with the same name: %s",
    async (target) => {
      expect((await up(target)).not_checked).toBeUndefined();
    },
  );
});

describe("a base member that many classes implement", () => {
  it("is followed up to five classes, without test doubles", async () => {
    const { matches, summary, warning } = await impact(
      "step",
      "five-classes/own.ts",
    );
    expect(rows({ matches })).toEqual([
      "1 called_via_base takeStep *",
      "2 called_by walk *",
    ]);
    expect(summary.terminated_by).toBe("exhausted");
    expect(warning).toBeUndefined();
  });

  it("ends the walk at its callers, unless another way leads on", async () => {
    const { matches, summary, warning } = await impact(
      "step",
      "six-classes/own.ts",
    );
    expect(rows({ matches })).toEqual([
      "1 called_by stepOwn",
      "1 called_via_base takeStep * end",
      "2 called_by alsoDirect",
      "3 called_by behindDirect",
    ]);
    expect(summary.terminated_by).toBe("callers_may_be_missing");
    expect(warning).toBe(
      "The walk ends at `takeStep` in six-classes/base.ts, see `not_followed`: more than 5 classes implement what it calls, so the call says little about this one. For the callers behind such a row, run impact for it.",
    );
  });

  it("isn't named when the depth ends the walk", async () => {
    const { matches, warning } = await impact(
      "step",
      "six-classes/own.ts",
      "--depth",
      "1",
    );
    expect(rows({ matches })).toEqual([
      "1 called_by stepOwn",
      "1 called_via_base alsoDirect *",
      "1 called_via_base takeStep *",
    ]);
    expect(warning).toBeUndefined();
  });
});

describe("skip_via_base", () => {
  const summaryOf = (answer: ImpactResult) => ({
    rows: rows(answer),
    terminated_by: answer.summary.terminated_by,
    answer: answer.answer,
    note: answer.note,
  });

  const SKIPPED: ReturnType<typeof summaryOf> = {
    rows: CERTAIN_CALLERS_OF_ARCHIVE,
    terminated_by: "not_everything_checked",
    answer:
      "`archive` has 2 direct callers in 2 files. 3 more callers are behind these, up to 4 steps away. A caller further up need not run `archive`: a function in between can stop at a condition before it.",
    note: "Callers that call an interface or a base class are left out (`skip_via_base`).",
  };

  it("leaves these callers out and says so, on every surface", async () => {
    const args = {
      target: "archive",
      in: "flow.ts",
      direction: "up",
      depth: 0,
      skip_via_base: true,
      format: "json",
    };
    const [mcp] = await askMcp(project.root, "impact", args);
    const http = await askHttp(project.root, "impact", args);
    const cli = await impact("archive", "flow.ts", "--skip-via-base");
    expect(summaryOf(cli)).toEqual(SKIPPED);
    expect(summaryOf(JSON.parse(mcp!))).toEqual(SKIPPED);
    expect(summaryOf(JSON.parse(http.body))).toEqual(SKIPPED);
  });

  it("says nothing when no caller is left out", async () => {
    for (const [target, file] of [
      ["direct", "flow.ts"],
      ["rest", "idle.ts"],
    ] as const) {
      const answer = await impact(target, file, "--skip-via-base");
      expect(answer.summary.terminated_by).toBe("exhausted");
      expect(answer).not.toHaveProperty("note");
    }
  });
});

describe("the other walks over callers", () => {
  it("explore marks the same rows", async () => {
    const answer = await ask<ExploreComposeResult>(
      "explore",
      "archive",
      "--depth",
      "3",
    );
    const callers = answer.rows.filter(({ edge }) => edge.startsWith("called"));
    expect(
      callers.map(({ name, via_base }) => `${name}${via_base ? " *" : ""}`),
    ).toEqual([
      "both",
      "direct",
      "deleteFolder",
      "run",
      "behindBoth",
      "farAway",
      "route",
      "start *",
      "main *",
    ]);
  });

  it("explore says where the walk ends", async () => {
    const { warning } = await ask<ExploreComposeResult>(
      "explore",
      "relay",
      "--depth",
      "0",
    );
    expect(warning).toStartWith(
      "The walk ends at `alsoDirect` in six-classes/also-direct.ts, and 1 more like it, see `not_followed`:",
    );
  });

  it("trace says when only a base member leads there", async () => {
    const trace = (from: string, to: string, ...more: string[]) =>
      ask<TraceComposeResult>("trace", "--from", from, "--to", to, ...more);
    const { path, note } = await trace("main", "archive");
    expect(path).toEqual([]);
    expect(note).toBe(
      "`main` reaches `archive` only through a call of an interface or a base class, which trace doesn't follow. impact for `archive` with direction up does, and marks these callers with `via_base`.",
    );
    const imports = await trace("pour", "leak", "--via", "dependencies");
    expect(imports.note).toContain("through file imports");
    expect(await trace("run", "archive")).not.toHaveProperty("note");
    const unconnected = await trace("shutDown", "archive");
    expect(unconnected.note).toStartWith("Codemap found no path");
    const cut = await trace("behindDirect", "step", "--max-depth", "1");
    expect(cut.path).toEqual([]);
    expect((await trace("behindDirect", "step")).path).toHaveLength(2);
    expect(cut.note).toEndWith("Try `max_depth` 2.");
  });
});
