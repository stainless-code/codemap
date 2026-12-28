import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { ImpactResult } from "../application/impact-answer";
import { createRenameProject } from "../test-helpers/rename-project";

const FILES: Record<string, string> = {
  "package.json": "{}",

  "parameter/engine.ts": "export class Engine { ignite() {} stop() {} }",
  "parameter/start.ts": `import { Engine } from "./engine";
interface Startable { ignite(): void; stop(): void; warmUp?(): void }
export function start(it: Startable) { it.ignite(); }
start(new Engine());`,

  "generic/plane.ts": "export class Plane { glide() {} }",
  "generic/glide.ts": `import { Plane } from "./plane";
interface Glides { glide(): void }
export function release<T extends Glides>(it: T) { it.glide(); }
release(new Plane());`,

  "returned/lamp.ts": "export class Lamp { shine() {} }",
  "returned/make.ts": `import { Lamp } from "./lamp";
interface Light { shine(): void }
export function makeLight(): Light { return new Lamp(); }`,
  "returned/use.ts": `import { makeLight } from "./make";
export function lightUp() { makeLight().shine(); }`,

  "elsewhere/bell.ts": "export class Bell { ring() {} }",
  "elsewhere/make.ts": `import { Bell } from "./bell";
export const makeBell = () => new Bell();`,
  "elsewhere/rings.ts": "export interface Rings { ring(): void }",
  "elsewhere/door.ts": `import type { Rings } from "./rings";
export function openDoor(it: Rings) { it.ring(); }`,
  "elsewhere/main.ts": `import { openDoor } from "./door";
import { makeBell } from "./make";
openDoor(makeBell());`,

  "class-itself/store.ts":
    "export class Store { static persist() {} private static key = 1; }",
  "class-itself/use.ts": `import { Store } from "./store";
interface Persists { persist(): void }
export function keep(it: Persists) { it.persist(); }
keep(Store);`,

  "inherited/base.ts": "export class Base { open() {} }",
  "inherited/door.ts": `import { Base } from "./base";
export class Door extends Base { shut() {} }`,
  "inherited/use.ts": `import { Door } from "./door";
interface Opens { open(): void }
interface Shuts extends Opens { shut(): void }
export function slam(it: Shuts) { it.shut(); }
slam(new Door());`,

  "misfit/drum.ts":
    "export class Drum { beat() {} private tune() {} static hit() {} }",
  "misfit/use.ts": `import { Drum } from "./drum";
interface Tuned { beat(): void; tune(): void }
interface Hits { beat(): void; hit(): void }
interface Larger { beat(): void; volume: number }
export function play(a: Tuned, b: Hits, c: Larger) { a.beat(); b.beat(); c.beat(); }
export const drum = new Drum();`,

  "unrelated/clock.ts": `export class Clock { tick() {} }
export const clock = new Clock();`,
  "unrelated/ticks.ts": `interface Ticks { tick(): void }
export function count(it: Ticks) { it.tick(); }`,

  "named/car.ts": `import type { Horn } from "./horn";
export class Car implements Horn { honk() {} }`,
  "named/horn.ts": `export interface Horn { honk(): void }
export function warn(horn: Horn) { horn.honk(); }`,

  "crowd/bird.ts": `import type { Sings } from "./sings";
export class Bird { sing() {} }
export const bird: Sings = new Bird();`,
  "crowd/sings.ts": `export interface Sings { sing(): void }
export function hear(it: Sings) { it.sing(); }`,
  "crowd/strangers.ts": Array.from(
    { length: 12 },
    (_, n) => `export function stranger${n}(x) { x.sing(); }`,
  ).join("\n"),

  "namespace/rule.ts": `export function Rule() {}
export namespace Rule { export function bare() {} }
export namespace Rule { export function unused() {} }`,
  "namespace/use.ts": `import { Rule } from "./rule";
export function useRule() { Rule.bare(); }`,
};

let project: ReturnType<typeof createRenameProject>;

const impact = async (target: string, file: string, ...args: string[]) => {
  const { out } = await project.run([
    "impact",
    target,
    "--in",
    file,
    "--direction",
    "up",
    "--json",
    ...args,
  ]);
  return JSON.parse(out) as ImpactResult;
};

const openCalls = async (target: string, file: string, ...args: string[]) => {
  const { summary, possible_calls } = await impact(target, file, ...args);
  return [
    summary.terminated_by,
    ...(possible_calls?.places ?? []).map(
      ({ file_path, line_start, caller_name, callee_name, may_call }) =>
        `${file_path}:${line_start} ${caller_name}: ${callee_name} > ${may_call.join()}`,
    ),
  ];
};

beforeAll(async () => {
  project = createRenameProject();
  await project.index(FILES);
});

afterAll(() => project.remove());

describe("an object that is passed as an interface its class doesn't name", () => {
  it("names the call in a function that takes it", async () => {
    expect(await openCalls("ignite", "parameter/engine.ts")).toEqual([
      "callers_may_be_missing",
      "parameter/start.ts:3 start: it.ignite > Engine.ignite",
    ]);
  });

  it("names the call on a type parameter", async () => {
    expect(await openCalls("glide", "generic/plane.ts")).toEqual([
      "callers_may_be_missing",
      "generic/glide.ts:3 release: it.glide > Plane.glide",
    ]);
  });

  it("names the call on what a function returns", async () => {
    expect(await openCalls("shine", "returned/lamp.ts")).toEqual([
      "callers_may_be_missing",
      "returned/use.ts:2 lightUp: makeLight().shine > Lamp.shine",
    ]);
  });

  it("names the call when a third file brings both together", async () => {
    expect(await openCalls("ring", "elsewhere/bell.ts")).toEqual([
      "callers_may_be_missing",
      "elsewhere/door.ts:2 openDoor: it.ring > Bell.ring",
    ]);
  });

  it("counts static methods for the class itself", async () => {
    expect(await openCalls("persist", "class-itself/store.ts")).toEqual([
      "callers_may_be_missing",
      "class-itself/use.ts:3 keep: it.persist > Store.persist",
    ]);
  });

  it("counts inherited members on both sides", async () => {
    expect(await openCalls("shut", "inherited/door.ts")).toEqual([
      "callers_may_be_missing",
      "inherited/use.ts:4 slam: it.shut > Door.shut",
    ]);
  });

  it("is counted on top of the calls of the same name on unknown objects", async () => {
    const { possible_calls, not_checked } = await impact(
      "sing",
      "crowd/bird.ts",
    );
    expect(possible_calls?.places.map((place) => place.caller_name)).toEqual([
      "hear",
    ]);
    expect(not_checked?.same_name).toEqual([{ name: "sing", uses: 12 }]);
  });
});

describe("a call of an interface isn't named", () => {
  it("when the class lacks a member of the interface", async () => {
    expect(await openCalls("beat", "misfit/drum.ts")).toEqual(["exhausted"]);
  });

  it("when no file brings the class and the interface together", async () => {
    expect(await openCalls("tick", "unrelated/clock.ts")).toEqual([
      "exhausted",
    ]);
  });

  it("when the class names the interface, also with these callers left out", async () => {
    expect(await openCalls("honk", "named/car.ts")).toEqual(["exhausted"]);
    expect(await openCalls("honk", "named/car.ts", "--skip-via-base")).toEqual([
      "not_everything_checked",
    ]);
  });
});

describe("a function in a namespace", () => {
  it("names a call through the namespace that codemap can't follow", async () => {
    expect(await openCalls("bare", "namespace/rule.ts")).toEqual([
      "callers_may_be_missing",
      "namespace/use.ts:2 useRule: Rule.bare > bare",
    ]);
    expect(await openCalls("unused", "namespace/rule.ts")).toEqual([
      "exhausted",
    ]);
  });
});
