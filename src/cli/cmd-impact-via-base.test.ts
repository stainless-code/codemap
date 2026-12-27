import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { ImpactResult } from "../application/impact-engine";
import type {
  ExploreComposeResult,
  TraceComposeResult,
} from "../application/trace-engine";
import { askHttp, askMcp } from "../test-helpers/ask-server";
import { createRenameProject } from "../test-helpers/rename-project";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

const others = (count: number, member: string) =>
  Array.from(
    { length: count },
    (_, n) => `export class Other${n} implements ${member} { step() {} }`,
  ).join("\n");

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
  it("are marked with every caller behind them, after the certain ones", async () => {
    const { matches, base_members } = await impact("archive", "flow.ts");
    expect(rows({ matches })).toEqual([
      ...CERTAIN_CALLERS_OF_ARCHIVE,
      "1 called_via_base deleteFolder *",
      "2 called_by route *",
      "2 called_via_base start *",
      "3 called_by main *",
    ]);
    expect(base_members).toEqual([
      { member: "Handler.archive", file_path: "handler.ts", line_start: 1 },
    ]);
  });

  it("make room for the certain ones when the list is cut", async () => {
    const { matches, summary } = await impact(
      "archive",
      "flow.ts",
      "--limit",
      "6",
    );
    expect(rows({ matches })).toEqual([
      ...CERTAIN_CALLERS_OF_ARCHIVE,
      "1 called_via_base deleteFolder *",
    ]);
    expect(summary.terminated_by).toBe("limit");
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
      return out.split("\n").filter((line) => line.startsWith("  ["));
    };
    expect(await printed("archive", "flow.ts")).toContain(
      "  [2] up called_by route (folder.ts) (via base)",
    );
    expect(await printed("step", "six-classes/own.ts")).toContain(
      "  [1] up called_via_base takeStep (six-classes/base.ts) (via base) (not followed)",
    );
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
      "2 called_by alsoDirect",
      "3 called_by behindDirect",
      "1 called_via_base takeStep * end",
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
    note: answer.note,
  });

  const SKIPPED: ReturnType<typeof summaryOf> = {
    rows: CERTAIN_CALLERS_OF_ARCHIVE,
    terminated_by: "not_everything_checked",
    note: "Callers that call an interface or a base class are left out (`skip_via_base`).",
  };

  it("leaves these callers out and says so, on every surface", async () => {
    const args = {
      target: "archive",
      in: "flow.ts",
      direction: "up",
      depth: 0,
      skip_via_base: true,
    };
    const [mcp] = await askMcp(project.root, "impact", args);
    const http = await askHttp(project.root, "impact", args);
    const cli = await impact("archive", "flow.ts", "--skip-via-base");
    expect(summaryOf(cli)).toEqual(SKIPPED);
    expect(summaryOf(JSON.parse(mcp!))).toEqual(SKIPPED);
    expect(summaryOf(JSON.parse(http.body))).toEqual(SKIPPED);
  });

  it("changes nothing for a function without a base member", async () => {
    const { summary } = await impact("direct", "flow.ts", "--skip-via-base");
    expect(summary.terminated_by).toBe("exhausted");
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

  it("trace says that it doesn't go through a base member", async () => {
    const trace = (from: string) =>
      ask<TraceComposeResult>("trace", "--from", from, "--to", "archive");
    const { path, note } = await trace("start");
    expect(path).toEqual([]);
    expect(note).toBe(
      "trace doesn't go from a call of an interface or a base class to the method that may run. impact for the last name with direction up does, and marks those callers with `via_base`.",
    );
    expect(await trace("run")).not.toHaveProperty("note");
  });
});
