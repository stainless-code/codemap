import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { ImpactResult } from "../application/impact-answer";
import { createRenameProject } from "../test-helpers/rename-project";

const FILES: Record<string, string> = {
  "package.json": "{}",

  "literal/box.ts": `export class Box { lid = new Lid(); open() {} #open() {} private seal() {} }
export class Lid { lift() {} }`,
  "literal/use.ts": `import { Box } from "./box";
export function quoted(box: Box) { box["open"](); }
export function inTemplate(box: Box) { box[\`open\`](); }
export function optional(box?: Box) { box?.["open"]?.(); }
export function created() { new Box()["open"](); }
export function hash(box: Box) { box["#open"](); }
export function sealed(box: Box) { box["seal"](); }
export function onTheWay(box: Box) { box["lid"].lift(); }
export function joined(box: Box) { box["op" + "en"](); }
export function escaped(box: Box) { box["ope\\u006e"](); }`,
  "literal/write.ts": `import { Box } from "./box";
export function replaced(box: Box) { box["open"] = noop; }`,

  "dotted/events.ts": `export class Events { "on.start"() {} start() {} }
export function fire(events: Events) { events["on.start"](); }`,

  "constant/bell.ts": `export class Bell { ring() {} mute() {} }
export class Alarm { ring() {} }`,
  "constant/names.ts": `export const RING = "ring";
export enum Sound { Ring = "ring", Mute = "mute", None }`,
  "constant/blocks.ts": `import { Bell } from "./bell";
if (Bell) { const SAME = "ring"; new Bell()[SAME](); }
const SAME = "ring";
export function sameValue(bell: Bell) { bell[SAME](); }
if (Bell) { const OTHER = "mute"; void OTHER; }
const OTHER = "ring";
export function twoValues(bell: Bell) { bell[OTHER](); }`,
  "constant/use.ts": `import { Alarm, Bell } from "./bell";
import { RING, Sound as S } from "./names";
const TOP = "ri" + "ng";
export function atTop(bell: Bell) { bell[TOP](); }
export function ofEnum(bell: Bell) { bell[S.Ring](); }
export function local(bell: Bell) { const key = "ring"; bell[key](); }
export function imported(bell: Bell) { bell[RING](); }
export function otherKey(bell: Bell) { const key = "mute"; bell[key](); }
export function otherClass(alarm: Alarm) { alarm[RING](); }
export function unknownObject(any) { any[RING](); }
export function unknownEnum(any) { any[S.Ring](); }`,

  "open/pump.ts": `export class Engine { warm() {} }
export class Pump extends Engine { start() {} stop() {} #start() {} }
export class Turbo extends Pump {}
export class Fan { start() {} }`,
  "open/use.ts": `import { Engine, Fan, Pump, Turbo } from "./pump";
export function loop(pump: Pump) { for (const key of ["start", "stop"] as const) pump[key](); }
export function computed(pump: Pump, name: string) { pump[\`st\${name}\`](); }
export function below(turbo: Turbo, key: "start") { turbo[key](); }
export function unrelated(fan: Fan, key: "start") { fan[key](); }
export function unknownBoth(any, key) { any[key](); }
export function numbers(pump: Pump, list, n) { pump[0](); list[0](); list[n](); list[n + 1](); }
export function iterated(pump: Pump) { pump[Symbol.iterator](); }`,

  "object/api.ts": `export const api = { save() {}, load() {} };
export const other = { save() {} };`,
  "object/local.ts": `export function local(key: string) {
  const steps = { prepare() {} };
  steps[key]();
}`,
  "object/use.ts": `import { api } from "./api";
export function each() { for (const key in api) api[key](); }`,

  "selectors/rules.ts": `export const rules = { "Block:exit"() {}, Block() {} };
export function leave() { rules["Block:exit"](); }`,

  "module/plugin.ts": `export function activate() {}
export function deactivate() {}`,
  "module/load.ts": `export async function load(name: string) {
  const plugin = await import(name);
  plugin.activate();
}`,
  "module/passed.ts": `export async function passed() {
  const { deactivate } = await import("./plugin");
  return deactivate;
}`,
};

let project: ReturnType<typeof createRenameProject>;

const impact = async (target: string, ...args: string[]) => {
  const { out } = await project.run([
    "impact",
    target,
    "--direction",
    "up",
    "--json",
    ...args,
  ]);
  return JSON.parse(out) as ImpactResult;
};

const callersOf = async (target: string, file: string) => {
  const { matches } = await impact(target, "--in", file);
  return matches.map(({ edge, name }) => `${edge} ${name}`);
};

const placesOf = async (target: string, file: string) => {
  const { summary, possible_calls } = await impact(target, "--in", file);
  return [
    summary.terminated_by,
    ...(possible_calls?.places ?? []).map(
      ({ caller_name, callee_name, may_call }) =>
        `${caller_name}: ${callee_name} > ${may_call.join()}`,
    ),
  ];
};

beforeAll(async () => {
  project = createRenameProject();
  await project.index(FILES);
});

afterAll(() => project.remove());

describe("a call through a key that is written out", () => {
  it("is read like the property", async () => {
    expect(await callersOf("open", "literal/box.ts")).toEqual([
      "called_by quoted",
      "called_by inTemplate",
      "called_by optional",
      "called_by created",
      "called_by joined",
      "called_by escaped",
    ]);
    expect(await callersOf("seal", "literal/box.ts")).toEqual([
      "called_by sealed",
    ]);
    expect(await callersOf("lift", "literal/box.ts")).toEqual([
      "called_by onTheWay",
    ]);
    expect(await callersOf("Block:exit", "selectors/rules.ts")).toEqual([]);
    expect(await placesOf("Block:exit", "selectors/rules.ts")).toEqual([
      "callers_may_be_missing",
      "leave: rules.Block:exit > Block:exit",
    ]);
  });

  it("may have a dot, and then is no other member", async () => {
    expect(await placesOf("on.start", "dotted/events.ts")).toEqual([
      "exhausted",
    ]);
    expect(await callersOf("on.start", "dotted/events.ts")).toEqual([
      "called_by fire",
    ]);
    expect(await placesOf("start", "dotted/events.ts")).toEqual(["exhausted"]);
  });
});

describe("a call through a constant", () => {
  it("leads to the function, also with the constant of another file", async () => {
    const { matches } = await impact("ring", "--in", "constant/bell.ts");
    expect(matches.map(({ name }) => name)).toEqual([
      "<module>",
      "sameValue",
      "atTop",
      "ofEnum",
      "local",
      "imported",
      "otherClass",
    ]);
    expect(await callersOf("mute", "constant/bell.ts")).toEqual([
      "called_by otherKey",
    ]);
  });

  it("is a place to look at on an object of unknown class", async () => {
    expect(await placesOf("ring", "constant/bell.ts")).toEqual([
      "callers_may_be_missing",
      "twoValues: bell[OTHER] > Bell.ring",
      "unknownObject: any[RING] > Bell.ring,Alarm.ring",
      "unknownEnum: any[S.Ring] > Bell.ring,Alarm.ring",
    ]);
    expect(await placesOf("mute", "constant/bell.ts")).toEqual([
      "callers_may_be_missing",
      "twoValues: bell[OTHER] > Bell.mute",
    ]);
  });

  it("follows a change of the constant in an update", async () => {
    const names = "constant/names.ts";
    project.write({ [names]: FILES[names]!.replaceAll('"ring"', '"mute"') });
    expect(await callersOf("mute", "constant/bell.ts")).toEqual([
      "called_by ofEnum",
      "called_by imported",
      "called_by otherKey",
    ]);
    project.write({ [names]: FILES[names]! });
    expect(await callersOf("mute", "constant/bell.ts")).toEqual([
      "called_by otherKey",
    ]);
  });
});

describe("a call through a key that is only known at run time", () => {
  it("is a place to look at for the functions of the object, its bases and its subclasses", async () => {
    expect(await placesOf("start", "open/pump.ts")).toEqual([
      "callers_may_be_missing",
      "loop: pump[key] > Pump.start",
      "computed: pump[*] > Pump.start",
      "below: turbo[key] > Pump.start",
      "unrelated: fan[key] > Fan.start",
    ]);
    expect(await placesOf("warm", "open/pump.ts")).toEqual([
      "callers_may_be_missing",
      "loop: pump[key] > Engine.warm",
      "computed: pump[*] > Engine.warm",
      "below: turbo[key] > Engine.warm",
    ]);
  });

  it("is a place to look at for the functions of an object literal", async () => {
    const { possible_calls } = await impact("save", "--in", "object/api.ts");
    expect(
      possible_calls?.places.map(({ caller_name, callee_name }) => [
        caller_name,
        callee_name,
      ]),
    ).toEqual([["each", "api[key]"]]);
    expect(await placesOf("prepare", "object/local.ts")).toEqual([
      "callers_may_be_missing",
      "local: steps[key] > local.prepare",
    ]);
  });

  it("isn't recorded for numbers and symbols", async () => {
    const { out } = await project.run([
      "query",
      "--json",
      "SELECT callee_name FROM calls WHERE caller_name IN ('numbers', 'iterated') ORDER BY id",
    ]);
    expect(JSON.parse(out)).toEqual([
      { callee_name: "list[n]" },
      { callee_name: "list[*]" },
    ]);
  });
});

describe("a module with a name that is only known at run time", () => {
  it("is a place to look at where an exported name is called", async () => {
    expect(await placesOf("activate", "module/plugin.ts")).toEqual([
      "callers_may_be_missing",
      "load: plugin.activate > activate",
    ]);
  });

  it("has one row for a line that uses a name of two definitions", async () => {
    const { matches } = await impact("deactivate");
    expect(
      matches.map(({ edge, file_path, line_start }) => [
        edge,
        `${file_path}:${line_start}`,
      ]),
    ).toEqual([["used_by", "module/passed.ts:3"]]);
  });
});
