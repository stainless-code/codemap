/**
 * Every file switches between these texts. Within one file they differ in what
 * others can see of it, or only in what they can't.
 */
export const WORKSPACE_VARIANTS: Record<string, string[]> = {
  "package.json": [
    '{ "name": "@w/root", "workspaces": ["packages/*"] }',
    '{ "name": "@w/root" }',
  ],
  "packages/core/src/engine.ts": [
    "export class Part { turn() {} }\nexport class Engine { part = new Part(); start() {} }",
    "// a comment\nfunction hidden() {}\nexport class Part { turn() { hidden(); } }\nexport class Engine { part = new Part(); start() { const turn = 1; return turn; } }",
    "export class Part { turn() {} spin() {} }\nexport class Engine { part = new Part(); start() {} static start() {} }",
    "export class Part { spin() {} }\nexport class Engine { part: unknown; start() {} }",
    "class Part { turn() {} }\nexport class Engine { #start() {} start() { this.#start(); } part = new Part(); }",
    "export interface Part { turn(): void }\nexport class Engine { part!: Part; start() {} }",
    "class Part { turn() {} }\nexport class Engine { part = new Part(); start() {} }",
    "class Part { spin() {} }\nexport class Engine { part = new Part(); start() {} }",
    "class Part { turn() {} }\nexport class Engine { part: unknown; start() {} }",
    'import { Part } from "./part";\nexport class Engine { part = new Part(); start() {} }',
    'import { Other as Part } from "./part";\nexport class Engine { part = new Part(); start() {} }',
    "class Part { turn() {} }\nexport class Engine { part = new Part(); static start() {} }",
    "export class Part { turn() {} }\nexport class Engine { part = new Part(); #start() {} }",
    "export class Part { turn() {} }\nexport class Engine { part = new Part(); start() {} }",
  ],
  "packages/core/src/base.ts": [
    "export class Base { save() {} static make() {} }\nexport function helper() {}",
    "export class Base { save() { helper(); } static make() {} }\nexport function helper() { return () => { class Base {} return Base; }; }",
    "export function helper() {}\nexport class Base { save() {} static make() {} }",
    "export class Base { static make() {} }\nexport function helper() {}\nfunction save() {}",
    "export class Root { save() {} }\nexport class Base extends Root { static make() {} }\nexport const helper = () => {};",
    "class Hidden { save() {} }\nexport { Hidden as Base };\nexport function helper(): void;\nexport function helper(a: number): void;\nexport function helper(a?: number) {}",
    "class Root { save() {} }\nexport class Base extends Root { static make() {} }\nexport function helper() {}",
    "class Root { load() {} }\nexport class Base extends Root { static make() {} }\nexport function helper() {}",
    "class Root { save() {} }\nexport class Base { static make() {} }\nexport function helper() {}",
    "class Root { save() {} }\nclass Other { save() {} }\nexport class Base extends Root { static make() {} }\nexport function helper() {}",
    "class Root { save() {} }\nclass Other { save() {} }\nexport class Base extends Other { static make() {} }\nexport function helper() {}",
  ],
  "packages/core/src/part.ts": [
    "export class Part { turn() {} }\nexport class Other { turn() {} }",
    "class Part { turn() {} }\nexport class Other { turn() {} }",
  ],
  "packages/core/src/store.ts": [
    'import { Base } from "./base";\nimport { Engine } from "./engine";\nexport class Store extends Base { engine = new Engine(); load() { this.save(); this.engine.start(); } }',
    'import { Base } from "./base";\nimport { Engine } from "./engine";\nconst local = 1;\nexport class Store extends Base { engine = new Engine(); load() { const load = local; this.save(); this.engine.start(); return load; } }',
    'import { Base as Store0 } from "./base";\nimport * as parts from "./engine";\nexport class Store extends Store0 { engine = new parts.Engine(); load() {} }',
    'import type { Engine } from "./engine";\nexport class Store { constructor(readonly engine: Engine) {} load() { this.engine.part.turn(); } }',
    'import { Engine } from "./types";\nimport { Base } from "./base";\nexport class Store extends Base { engine!: Engine; load() {} save() { super.save(); } }',
    'import { Base } from "./base";\nimport type { Reader } from "./types";\nexport const Store = class extends Base implements Reader { load() { this.save(); } read() {} };',
  ],
  "packages/core/src/types.ts": [
    'export interface Reader { read(): void }\nexport interface Users extends Reader { find(id: number): void; find(id: string): void }\nexport type { Engine } from "./engine";',
    "export interface Reader { read(): void }\nexport interface Users extends Reader { find(id: number): void; find(id: string): void }\nexport interface Engine { start(): void }\ninterface Unseen { read(): void }",
    "export interface Users { find(id: number): void }\nexport interface Users { read(): void }",
    "export namespace Users { export function find() {} }\nexport interface Reader { read(): void }",
  ],
  "packages/core/src/main.ts": [
    "export default function main() {}\nexport const settings = { save() {} };",
    "function other() {}\nexport default function main() { other(); }\nexport const settings = { save() { other(); } };",
    "function main() {}\nclass Main {}\nexport default Main;\nexport const settings = 1;",
    "export default class Main { save() {} }",
  ],
  "packages/core/src/index.ts": [
    'export * from "./base";\nexport * from "./store";\nexport { Engine, Part as Piece } from "./engine";\nexport type { Users, Reader } from "./types";\nexport { default as main } from "./main";',
    '// a comment\nexport * from "./base";\nexport * from "./store";\nexport { Engine, Part as Piece } from "./engine";\nexport type { Users, Reader } from "./types";\nexport { default as main } from "./main";',
    'export * from "./store";\nexport * from "./engine";\nexport * from "./types";\nexport * as core from "./base";',
    'export { Base as Store, helper } from "./base";\nexport { Store as Base } from "./store";',
    'import { Store } from "./store";\nexport { Store };\nexport class Engine { start() {} }',
  ],
  "packages/core/package.json": [
    '{ "name": "@w/core", "main": "./src/index.ts" }',
    '{ "name": "@w/core", "exports": { ".": "./src/index.ts", "./*": "./src/*.ts" } }',
  ],
  "app/use.ts": [
    'import { Store, Engine, helper, main } from "@w/core";\nexport function use(store: Store, engine?: Engine) { store.save(); store.load(); store.engine.start(); store.engine.part.turn(); engine?.start(); helper(); main(); Store.make(); new Store().load(); }',
    'import * as lib from "../packages/core/src";\nexport function use() { const store = new lib.Store(); store.save(); store.engine.start(); lib.helper(); }',
    'import { use as again } from "./child";\nexport function use() { again(); }',
  ],
  "app/child.ts": [
    'import { Store } from "../packages/core/src/index";\nexport class Child extends Store { save() { super.save(); } run() { this.load(); this.save(); } }\nexport function use() { new Child().run(); }',
    'import { Base as Parent } from "../packages/core/src/base";\nexport class Child extends Parent { run() { this.save(); Child.make(); } }\nexport const use = () => {};',
    'import main, { settings } from "../packages/core/src/main";\nexport class Child extends main { run() { this.save(); settings.save(); } }\nexport function use() { main(); }',
  ],
  "app/service.ts": [
    'import type { Users } from "../packages/core/src/types";\nimport { Child } from "./child";\nexport class Service implements Users { constructor(private users: Users, private child: Child) {} find() { this.users.find(1); this.child.save(); } read() { this.users.read(); this.child.engine.part.turn(); } }',
    'import type { Users } from "@w/core";\nimport { late } from "./late";\nexport class Service { users!: Users; find() { this.users.find(1); this.users.read(); late(); } }',
  ],
  "app/late.ts": [
    'export function late() {}\nexport { helper } from "../packages/core/src/base";',
    'import { use } from "./use";\nexport function late() { use(); }',
  ],
  "app/legacy.js": [
    'const { helper } = require("../packages/core/src/base");\nconst late = require("./late");\nmodule.exports = function legacy() { helper(); late.late(); };',
    'exports.legacy = function () {};\nimport("./late");',
  ],
  // `Part` of both.ts is a class, or nothing while the constant hides it.
  "app/hide/left.ts": [
    "export const other = 1;",
    "export const other = 1;\nexport const Part = 1;",
  ],
  "app/hide/right.ts": ["export class Part { turn() {} }"],
  "app/hide/both.ts": [
    'export * from "./left";\nexport * from "./right";',
    'export * from "./left";\nexport * from "./right";\nexport const Part = 1;',
  ],
  "app/hide/holder.ts": [
    'import { Part } from "./both";\nexport class Holder { part!: Part; }',
  ],
  "app/hide/use.ts": [
    'import { other } from "./left";\nimport { Holder } from "./holder";\nexport function use(h: Holder) { h.part.turn(); return other; }',
  ],
  "app/round/draw.ts": [
    'import { Shape } from "./barrel";\nexport const draw = (shape: Shape) => shape.size;',
    'import { Shape, area } from "./barrel";\nexport const draw = (shape: Shape) => area(shape);',
  ],
  "app/round/barrel.ts": [
    'export { area } from "./area";\nexport * from "./shape";\nexport * from "./other";',
    'export { area } from "./area";\nexport { Shape } from "./shape";',
    'export { area, type Shape } from "./area";\nexport { Other as Shape } from "./other";',
  ],
  "app/round/area.ts": [
    'import { draw } from "./draw";\nimport { Shape } from "./shape";\nexport const area = (shape: Shape) => draw(shape);',
    'import { draw } from "./draw";\nimport { Shape } from "./shape";\nexport { Shape };\nexport const area = (shape: Shape) => draw(shape);',
  ],
  "app/round/shape.ts": [
    "export interface Shape { size: number }",
    "export interface Shape { size: number }\nexport const Shape = 1;",
    "interface Shape { size: number }\nexport type { Shape };",
    "export class Shape { size = 1; }",
  ],
  "app/round/other.ts": [
    "export type Other = { size: number };",
    "export class Other { size = 1; }",
    "export type Other = { size: number };\nexport const Shape = 1;",
  ],
  "app/form/size.ts": ["export type Size = number;", "export class Size {}"],
  "app/form/barrel.ts": [
    'import "./use";\nexport { Size as Width } from "./size";',
  ],
  "app/form/use.ts": [
    'import { Width } from "./barrel";\nexport const use = (width: Width) => width;',
  ],
  "app/blocks.ts": [
    "export namespace Blocks { export const g = 1; }\nexport namespace Blocks { export function f() {} }",
    "export namespace Blocks { export const g = 1; export function f() {} }\nexport namespace Blocks { export function f() {} }",
  ],
  "app/use-blocks.ts": [
    'import { Blocks } from "./blocks";\nimport * as base from "../packages/core/src/base";\nexport function use() { Blocks.f(); base.helper(); }',
  ],
  // The class hierarchy of great.ts leads through a barrel that it doesn't name.
  "app/named.ts": [
    'export { Child } from "./child";',
    "",
    'export { Base as Child } from "../packages/core/src/base";',
    'import { Child } from "./child";\nexport { Child };',
  ],
  "app/grand.ts": [
    'import { Child } from "./named";\nexport class Grand extends Child {}',
  ],
  "app/great.ts": [
    'import { Grand } from "./grand";\nexport class Great extends Grand { go() { this.save(); super.save(); } }\nexport function use(grand: Grand) { grand.save(); }',
  ],
  "app/page.tsx": [
    'import legacy = require("./legacy");\nimport { Service } from "./service";\nimport { Child } from "./child";\nexport const Page = (props: { service: Service }) => { props.service.find(); legacy(); return <Child />; };',
    'import { Page as Other } from "@w/core/main";\nexport function Page() { return <Other title="a" />; }',
  ],
  "packages/ui/package.json": [
    '{ "name": "@w/ui", "dependencies": { "eslint": "9" }, "scripts": { "lint": "eslint . && tsc" } }',
    '{ "name": "@w/ui", "devDependencies": { "eslint": "8", "typescript": "5", "eslint-plugin-react": "7" }, "scripts": { "lint": "tsc" } }',
    '{ "name": "@w/ui", "peerDependencies": { "typescript": "5" }, "eslintConfig": { "plugins": ["react"] } }',
    '{ "name": "@w/ui", "dependencies": {',
  ],
  "packages/ui/.eslintrc.json": [
    '{ "plugins": ["react"] }',
    '{\n  "extends": "typescript"\n}',
  ],
  "packages/ui/setup.ts": [
    'import "typescript";\nexport const plugins = ["eslint-plugin-react"];',
    'export const plugins = [\n  "eslint",\n];',
  ],
};

/** The same steps for the same seed. */
export function seededRandom(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
}
