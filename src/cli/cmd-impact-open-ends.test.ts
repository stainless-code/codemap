import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import type { ImpactResult } from "../application/impact-answer";
import { createRenameProject } from "../test-helpers/rename-project";

const others = (name: string, count: number) =>
  Array.from(
    { length: count },
    (_, n) => `export function ${name}${n}(x) { x.${name}(); }`,
  ).join("\n");

const FILES: Record<string, string> = {
  "package.json": '{"name":"@acme/own"}',

  "store.ts": `function leaf() {}
export const store = { zap() { leaf(); } };`,
  "taken.ts": `import { store } from "./store";
export function taken() { const { zap } = store; zap(); }
export function given({ zap }) { zap(); }`,

  "panel.ts": `function draw() {}
export class Panel { onClick = () => { draw(); }; }`,
  "unused.ts": `function dim() {}
class Unused { onClick = () => { dim(); }; }`,
  "use-panel.ts": `import { Panel } from "./panel";
export function usePanel() { return new Panel(); }`,

  "plain.ts": `export function save() {}
export function callsSave() { save(); }`,
  "unrelated.ts": `export function other(db, save) { db.save(); save(); }
export function another(save) { save(); }`,

  "shown.ts": `export function shown() {}
export class Cart { pay() {} }`,

  "behind-barrel.ts": "export function behind() {}",
  "barrel.ts": 'export { behind } from "./behind-barrel";',

  "packages/kit/package.json":
    '{"name":"@acme/kit","exports":{".":"./src/index.ts"}}',
  "packages/kit/src/index.ts": "export function packed() {}",
  "packages/app/hands-over.ts": `import { packed } from "@acme/kit";
export const list = [packed];`,

  "handed.ts": `export function tick() {}
export function start(list) { list.forEach(tick); }`,
  "app.tsx": `export function Badge() { return null; }
export const App = () => <Badge />;`,

  "dialog.tsx": `export function Root() { return null; }
export default function Page() { return null; }`,
  "ui.ts": `export * from "./dialog";
export { default as Main } from "./dialog";
export * as parts from "./dialog";`,
  "through-star.tsx": `import * as Dialog from "./dialog";
export const Shown = () => <Dialog.Root />;`,
  "open.ts": "export function open() {}",
  "opens.ts": `import * as own from "./open";
export function opens() { own.open(); }`,
  "through-barrel.tsx": `import * as ui from "./ui";
export const Barrel = () => <ui.Main />;
export const Deep = () => <ui.parts.Root />;`,
  "through-name.tsx": `import { parts } from "./ui";
export const Named = () => <parts.Root />;`,
  "late.tsx": `function Late() { return null; }
export { Late as default };`,
  "loads-late.tsx": `import { lazy } from "react";
export const Loaded = lazy(() => import("./late"));`,
  "lazy.tsx": `import { lazy } from "react";
export const Late = lazy(() => import("./dialog"));
export const Part = lazy(() => import("./dialog").then((m) => ({ default: m.Root })));`,

  "mask.ts": `export function mask() {}
export function hide(list) { list.forEach(mask); }`,
  "masked.ts": "export function masked(mask) { mask(); }",

  "module.ts": "export function pick() {}",
  "takes-module.ts": `import * as mod from "./module";
export function viaObject() { const own = wrap(mod); own.pick(); }`,
  "loads-module.ts": `export async function viaImport() { const m = await import("./module"); wrap(m).pick(); }`,

  "packed.ts": "export function pack() {}",
  "required.js": `function required() {}
module.exports = { required };`,
  "requires.js": `const { required } = require("./required");
function requires() { required(); }`,
  "loaded.ts": "export function loaded() {}",
  "loads-as.ts": `export async function loadsAs() {
  const { loaded: loads } = await import("./loaded");
  loads();
  (await import("./loaded")).loaded();
}`,
  "required-too.ts": "export function required() {}",

  "renamed.ts": `import { pack as wrapUp } from "@acme/own";
export function renamed() { wrapUp(); }`,

  "object.ts": 'import * as store from "./kept";\nexport default store;',
  "kept.ts": "export function keeps() {}",
  "button.ts": `import api from "./object";
export function pressed() { return api.keeps(); }`,
  "requires-as.js": `const { keeps: renamed } = require("./kept");
exports.kept = function kept() { return renamed(); };`,

  "job.ts": "export class Job { stops() {} }",
  "ends.ts": `import type { Job } from "./job";
export function ends({ stops: end }: Job) { end(); }`,
  "hands-on.ts": `import type { Job } from "./job";
export function handsOn(job: Job) { const { stops } = job; [1].map(stops); }`,

  "unit.ts": "export namespace Unit { export function runs() {} }",
  "unit-key.ts": `import { Unit } from "./unit";
export function viaKey(key: "runs") { return Unit[key](); }`,
  "unit-load.js": `const { Unit } = require("./unit");
exports.viaLoad = (key) => Unit[key]();`,

  "registry.ts": "export class Registry { register() {} }",
  "shared.ts": `import { Registry } from "./registry";
export const registry = create(Registry);`,
  "observer.ts": `import { registry } from "./shared";
export function observer() { registry.register(); }`,
  "far.ts": others("register", 12),

  "model.ts": "export class Model { drop() {} }",
  "pin.ts": `import { Model } from "./model";
export class Pin extends Model {}`,
  "unpin.ts": `import { Pin } from "./pin";
export function unpin(pins) { first(Pin, pins).drop(); }`,
  "far-drop.ts": others("drop", 12),

  "kind.ts": `export class Kind { flip() {} }
export function kindOf() {}`,
  "kinds.ts": 'export * from "./kind";',
  "flips.ts": `import { kindOf } from "./kinds";
export function flips(all) { all.find(kindOf).flip(); }`,
  "far-flip.ts": others("flip", 12),

  "holds.ts": `export function toLock() { return { unlock() {} }; }
export const lock = toLock();`,

  "routes.ts": `export const routes = { visit() {} };
export const others = { leave() {}, names: {} };
export class Tour { static guide() {} }`,
  "all-routes.tsx": `import * as all from "./routes";
import { others, routes, Tour } from "./routes";
export function eachRoute() {
  Object.values(routes).forEach((show: any) => show());
  for (const [name, show] of Object.entries(
    all.routes,
  )) show();
}
export const copy = Object.assign({}, routes);
register(routes);
export const app = [{ methods: routes }, { ...routes }, routes];
export const Shown = () => <Router routes={routes} {...routes} />;
export { others as again };
export type Routes = typeof others;
export const { names } = others;
if (typeof others === "object") Object.keys(others);
others?.names;
others["names"];
for (const key in others) others.names[key];
others
  .names;
export const made = create({ skip() {} });
register(made);
export const guides = Object.values(Tour);`,

  "plugin.ts": "export function boot() {}\nexport function halt() {}",
  "loads-plugin.js": `function start(path) { const plugin = require(path); plugin.boot(); }
module.exports = start;`,
  "halts.ts": `import { halt } from "./plugin";
export function stops() { halt(); }`,

  "common.ts": `export class First { run() {} }
export class Second { run() { new First().run(); } }`,
  "far-run.ts": others("run", 12),
};

let project: ReturnType<typeof createRenameProject>;

const up = async (target: string, ...more: string[]): Promise<ImpactResult> => {
  const args = ["--direction", "up", "--depth", "0", "--json"];
  const { out } = await project.run(["impact", target, ...args, ...more]);
  return JSON.parse(out) as ImpactResult;
};

const placesOf = async (target: string) => {
  const { summary, possible_calls } = await up(target);
  return [
    summary.terminated_by,
    ...(possible_calls?.places ?? []).map(
      (p) => `${p.file_path} ${p.caller_name} ${p.callee_name}`,
    ),
  ];
};

beforeAll(async () => {
  project = createRenameProject();
  await project.index(FILES);
});

afterAll(() => project.remove());

describe("impact names the place", () => {
  it("where a function was taken out of an object or a parameter", async () => {
    expect(await placesOf("leaf")).toEqual([
      "callers_may_be_missing",
      "taken.ts taken zap",
      "taken.ts given zap",
    ]);
  });

  it("where a parameter with the name of a passed function is called", async () => {
    expect(await placesOf("mask")).toEqual([
      "callers_may_be_missing",
      "masked.ts masked mask",
    ]);
  });

  it("where the object comes from a module that made it", async () => {
    expect(await placesOf("register")).toEqual([
      "callers_may_be_missing",
      "observer.ts observer registry.register",
    ]);
  });

  it("where the file knows a class that inherits the method", async () => {
    expect(await placesOf("drop")).toEqual([
      "callers_may_be_missing",
      "unpin.ts unpin first().drop",
    ]);
  });

  it("where the file imports something else from a barrel of the class", async () => {
    expect(await placesOf("flip")).toEqual([
      "callers_may_be_missing",
      "flips.ts flips find().flip",
    ]);
  });

  it("where a module is taken as an object", async () => {
    expect(await placesOf("pick")).toEqual([
      "callers_may_be_missing",
      "loads-module.ts viaImport wrap().pick",
      "takes-module.ts viaObject own.pick",
    ]);
  });

  it("where a module is called as an object that another file exports", async () => {
    expect(await placesOf("keeps")).toEqual([
      "callers_may_be_missing",
      "requires-as.js kept renamed",
      "button.ts pressed api.keeps",
    ]);
  });

  it("where a function of a namespace is called through a key", async () => {
    expect(await placesOf("runs")).toEqual([
      "callers_may_be_missing",
      "unit-key.ts viaKey Unit[key]",
      "unit-load.js viaLoad Unit[key]",
    ]);
  });

  it("where a module comes from a path that only the run time knows", async () => {
    expect(await placesOf("boot")).toEqual([
      "callers_may_be_missing",
      "loads-plugin.js start plugin.boot",
    ]);
  });

  it("where an import that can't be followed has another name", async () => {
    expect(await placesOf("pack")).toEqual([
      "callers_may_be_missing",
      "renamed.ts renamed wrapUp",
    ]);
  });
});

describe("impact says that nothing is left out", () => {
  it("for a function that is only called, whatever else has its name", async () => {
    const result = await up("save");
    expect(result.summary.terminated_by).toBe("exhausted");
    expect(result.answer).toContain("codemap knows of no missing one.");
    expect(result).not.toHaveProperty("warning");
  });

  it.each([
    ["an object of which only another part is used", "leave"],
    ["an object that only a call gets, not what it returns", "skip"],
    ["a static method, which no list of a class has", "guide"],
    ["a function that is only called, beside a module of the run time", "halt"],
  ])("for %s", async (_, name) => {
    const { answer, summary } = await up(name);
    expect(summary.terminated_by).toBe("exhausted");
    expect(answer).toContain("codemap knows of no");
  });
});

describe("impact says in another word what it could not check", () => {
  it("names each line that hands on the object as a whole", async () => {
    const { note, not_checked } = await up("visit");
    expect(not_checked).toEqual({
      module_passed_on: [
        { name: "visit", uses: 6, places: ["all-routes.tsx:4,6,9,10,11,12"] },
      ],
    });
    expect(note).toBe(
      "No missing caller was found, but the whole module or object with `visit` is passed on in 6 lines, first all-routes.tsx:4 (`not_checked`).",
    );
  });

  it("counts a common name once, with the functions that have it", async () => {
    const { summary, warning, note, possible_calls, not_checked } =
      await up("run");
    expect(summary.terminated_by).toBe("not_everything_checked");
    expect(warning).toBeUndefined();
    expect(possible_calls).toBeUndefined();
    expect(not_checked).toEqual({ same_name: [{ name: "run", uses: 12 }] });
    expect(note).toBe(
      "No missing caller was found, but 12 uses of the name `run` are on objects codemap doesn't know (`not_checked`).",
    );
  });

  it("lists where a function is used without a call, also through its module", async () => {
    const usesOf = async (name: string) => {
      const { matches, summary, not_checked } = await up(name);
      expect(summary.terminated_by).toBe("not_everything_checked");
      expect(not_checked).toBeUndefined();
      return matches.map(
        ({ edge, file_path, line_start }) =>
          `${edge} ${file_path}:${line_start}`,
      );
    };
    expect(await usesOf("tick")).toEqual(["used_by handed.ts:2"]);
    expect(await usesOf("Badge")).toEqual(["used_by app.tsx:2"]);
    expect(await usesOf("Root")).toEqual([
      "used_by lazy.tsx:3",
      "used_by through-barrel.tsx:3",
      "used_by through-name.tsx:2",
      "used_by through-star.tsx:2",
    ]);
    expect(await usesOf("Page")).toEqual([
      "used_by lazy.tsx:2",
      "used_by through-barrel.tsx:2",
    ]);
    expect(await usesOf("Late")).toEqual(["used_by loads-late.tsx:2"]);
    expect((await up("open")).summary.terminated_by).toBe("exhausted");
  });

  it("counts a method that a pattern takes, also under a new name", async () => {
    const { answer, not_checked } = await up("stops", "--in", "job.ts");
    expect(answer).toBe("`stops` has no direct caller.");
    expect(not_checked).toEqual({ same_name: [{ name: "stops", uses: 2 }] });
  });

  it("doesn't take a call through require for a use without a call", async () => {
    const { matches, possible_calls } = await up(
      "required",
      "--in",
      "required.js",
    );
    expect(matches.map(({ code }) => code)).toEqual([
      "module.exports = { required };",
    ]);
    expect(possible_calls?.places).toMatchObject([
      { caller_name: "requires", file_path: "requires.js", line_start: 2 },
    ]);
  });

  it("doesn't warn of a line that a caller has", async () => {
    const { matches, not_checked } = await up("loaded");
    expect(matches.map(({ edge, call_lines }) => [edge, call_lines])).toEqual([
      ["called_by", [3, 4]],
    ]);
    expect(not_checked).toBeUndefined();
  });

  it("names the class that holds the function, when somebody uses it", async () => {
    const { summary, not_checked } = await up("draw");
    expect(summary.terminated_by).toBe("not_everything_checked");
    expect(not_checked).toEqual({
      creators: [{ name: "Panel", file_path: "panel.ts", line_start: 2 }],
    });
    expect((await up("dim")).summary.terminated_by).toBe("exhausted");
  });

  it.each([
    [
      "run",
      "`run` has no direct caller. Functions with that name also call one another or themselves.\nNo missing caller was found, but 12 uses of the name `run` are on objects codemap doesn't know (`not_checked`).",
    ],
    [
      "tick",
      "`tick` has no direct caller. It is used without a call in 1 line of 1 file.",
    ],
    [
      "Late",
      "2 files define `Late`: late.tsx, lazy.tsx. This covers all of them, `--in <file>` picks one (`in` over MCP and HTTP). `Late` has no direct caller. It is used without a call in 1 line of 1 file.",
    ],
    [
      "unlock",
      "`unlock` has no direct caller.\nNo missing caller was found, but `toLock` in holds.ts:1 creates an object with it, whose calls codemap doesn't follow (`not_checked`).",
    ],
    [
      "pick",
      "`pick` has no direct caller.\n2 more places may call it, codemap can't tell: `wrap().pick` in loads-module.ts:1, `own.pick` in takes-module.ts:2. Look at them.\nNot checked either: the whole module or object with `pick` is passed on in 2 lines, first loads-module.ts:1 (`not_checked`).",
    ],
  ])("doesn't call the list of %s complete", async (name, sentences) => {
    const { answer, warning, note } = await up(name);
    expect([answer, warning, note].filter(Boolean).join("\n")).toBe(sentences);
  });

  it("names the component files that import it, or the class that has it", async () => {
    const script = (code: string) => `<script setup>\n${code}\n</script>`;
    writeFileSync(
      join(project.root, "A.vue"),
      script('import { shown } from "./shown";\nshown();'),
    );
    writeFileSync(
      join(project.root, "b.svelte"),
      script('import { Cart } from "./shown";\nnew Cart().pay();'),
    );
    writeFileSync(
      join(project.root, "C.vue"),
      script('import { behind } from "./barrel";\nbehind();'),
    );
    const shown = await up("shown");
    expect(shown.summary.terminated_by).toBe("not_everything_checked");
    expect(shown.answer).toBe("`shown` has no direct caller.");
    expect(shown.note).toBe(
      "No missing caller was found, but 1 file whose calls codemap doesn't read imports it, first A.vue:2 (`not_checked`).",
    );
    expect(shown.not_checked).toEqual({
      in_components: [{ name: "shown", first_import: "A.vue:2", files: 1 }],
    });
    expect((await up("pay")).not_checked?.in_components).toEqual([
      { name: "pay", first_import: "b.svelte:2", files: 1 },
    ]);
    expect((await up("behind")).not_checked?.in_components).toEqual([
      { name: "behind", first_import: "C.vue:2", files: 1 },
    ]);
    expect((await up("save")).summary.terminated_by).toBe("exhausted");
  });

  it("names a use behind the package's name, also when the import leads nowhere", async () => {
    expect((await up("packed")).matches).toMatchObject([
      {
        edge: "used_by",
        file_path: "packages/app/hands-over.ts",
        line_start: 2,
      },
    ]);
  });
});

describe("impact in the terminal", () => {
  it("says it before the list", async () => {
    const { out } = await project.run(["impact", "leaf", "--direction", "up"]);
    expect(out.split("\n")[1]).toStartWith(
      "Further up, callers may be missing: ",
    );
  });

  it("refuses an empty --in", async () => {
    const { exitCode, err } = await project.run(["impact", "leaf", "--in", ""]);
    expect(exitCode).toBe(1);
    expect(err).toContain('"--in" requires a path prefix or file path.');
  });
});
