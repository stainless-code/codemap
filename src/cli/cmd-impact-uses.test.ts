import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { ImpactResult } from "../application/impact-answer";
import { askHttp, askMcp } from "../test-helpers/ask-server";
import { createRenameProject } from "../test-helpers/rename-project";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

const FILES: Record<string, string> = {
  "package.json": "{}",
  ".gitignore": ".codemap",

  "ui/box.tsx": `export function Box() { return null; }
export function draw() { return Box(); }
Box.displayName = "Box";`,
  "ui/index.ts": 'export { Box } from "./box";',
  "ui/patch.ts": `import { Box } from "./box";
Box.displayName = "Patched";`,
  "ui/page.tsx": `import { Box } from "./box";
export const Page = (wide) => {
  const Shown = wide ? Box : Page;
  return <Box><Shown />
  </Box>;
};`,
  "app/home.tsx": `import * as ui from "../ui";
export const Home = () => <ui.Box>
</ui.Box>;`,
  "app/box.test.tsx": `import { Box } from "../ui/box";
test("shows", () => { render(<Box />); });`,

  "lazy/tab.tsx": `export default function Tab() { return null; }
export function Row() { return null; }`,
  "lazy/barrel.ts": 'export { default } from "./tab";',
  "lazy/react.tsx": `import React, { lazy as load } from "react";
export const A = load(() => import("./tab"));
export const B = React.lazy(async () => {
  return import("./tab");
});
export const C = load(() => import("./tab").then((m) => ({ default: m.Row })));`,
  "lazy/next.tsx": `import dynamic from "next/dynamic";
export const tabs = {
  one: dynamic<Props>(() => import("./barrel"), { ssr: false }),
  two: dynamic(() => import("./other"), { loading: () => import("./tab") }),
};`,
  "lazy/loadable.tsx": `import loadable from "@loadable/component";
export default loadable(() => import("./tab"));`,
  "lazy/other.tsx": "export default function Other() { return null; }",
  "lazy/wrapped.tsx": `import { lazy } from "react";
import { onDemand } from "./on-demand";
export const D = onDemand(() => import("./tab"));
export const E = onDemand(() => import("./tab"));
export const F = lazy(async () => ({ default: (await import("./tab")).Row }));
export const G = lazy(() => import("./tab").then(pickOne));
export const H = lazy(async () => { await import("./tab"); return import("./other"); });
export const I = lazy(() => retry(() => import("./tab")));
export const J = lazy(loadOther);
export const L = onDemand(() => import("./tab"));`,
  "lazy/own-lazy.tsx": `const lazy = (load) => load;
export const K = lazy(() => import("./tab"));`,

  "many/icon.tsx": "export function Icon() { return null; }",
  ...Object.fromEntries(
    Array.from({ length: 300 }, (_, n) => [
      `many/use${n}.tsx`,
      `import { Icon } from "./icon";\nexport const Use${n} = () => <Icon />;`,
    ]),
  ),
  "many/calls.ts": `import { Icon } from "./icon";
${Array.from({ length: 5 }, (_, n) => `export function call${n}() { Icon(); }`).join("\n")}`,

  "wide/loaded.ts": "export function loaded() {}",
  ...Object.fromEntries(
    Array.from({ length: 400 }, (_, n) => [
      `wide/loads-loaded-somewhere-${n}.ts`,
      'start(() => import("./loaded"));\nstart(() => import("./loaded"));',
    ]),
  ),

  "wrap/memo.tsx": `import { styled } from "some-package";
export const Card = styled(Base);`,
  "wrap/uses.tsx": `import { Card } from "./memo";
export const Cards = () => <Card />;`,

  "keys/save.ts": "export function save() {}",
  "keys/use.ts": `import * as own from "./save";
export function viaKey() { own["save"](); }
export function taken() { const { save } = own; return save; }`,

  "alone/panel.tsx": `export default function Panel() { return null; }
export function beside() {}`,
  "alone/load.tsx": `import { lazy } from "react";
export const LazyPanel = lazy(() => import("./panel"));`,

  "picked/panel.tsx": `export function Panel() { return null; }
export default function Whole() { return null; }`,
  "picked/load.tsx": `import loadable from "@loadable/component";
export const Lazy = loadable(() => import("./panel"), { resolveComponent: (m) => m.Panel });`,

  "names/total.ts": `export function total() {}
export const handlers = [total];`,
  "names/local.ts": `export function local(items) {
  const total = items.length;
  return [total];
}`,
  "names/store.ts": `export function hook(store) {
  const { total } = store;
  return [total];
}`,

  "deep/bottom.ts": `export function bottom() { below(); }
function below() {}
export const kept = [bottom];`,
  "deep/chain.ts": `import { bottom } from "./bottom";
export function one() { bottom(); }
export function two() { one(); }`,

  "steps/first.ts": `export function first() {}
export function second() { first(); }
export const list = [first, second];`,
};

let project: ReturnType<typeof createRenameProject>;

const ask = async (target: string, ...args: string[]) =>
  JSON.parse(
    (await project.run(["impact", target, "--json", ...args])).out,
  ) as ImpactResult;

const usesOf = async (target: string, ...args: string[]) =>
  (await ask(target, ...args)).matches
    .filter(({ edge }) => edge === "used_by")
    .map(({ file_path, line_start }) => `${file_path}:${line_start}`);

beforeAll(async () => {
  project = createRenameProject();
  await project.index(FILES);
}, 60_000);

afterAll(() => project.remove());

const BOX = `\`Box\` has 1 direct caller in 1 file. It is used without a call in 5 lines of 4 files, 1 of them a test file.

Direct callers:
ui/box.tsx
  2 draw: export function draw() { return Box(); }

Used without a call:
ui/page.tsx
  3: const Shown = wide ? Box : Page;
  4: return <Box><Shown />
ui/patch.ts
  2: Box.displayName = "Patched";
app/home.tsx
  2: export const Home = () => <ui.Box>
app/box.test.tsx
  2: test("shows", () => { render(<Box />); });`;

describe("uses without a call", () => {
  it("are rows after the callers, with the code, on every surface", async () => {
    const args = { target: "Box", direction: "up" };
    const { out } = await project.run(["impact", "Box", "--direction", "up"]);
    expect(out.trimEnd()).toBe(BOX);
    expect((await askMcp(project.root, "impact", args))[0]).toBe(BOX);
    expect((await askHttp(project.root, "impact", args)).body).toBe(BOX);
  });

  it("are counted on their own, and in all rows", async () => {
    const { matches, summary, ...rest } = await ask("Box", "--direction", "up");
    expect(matches[1]).toEqual({
      depth: 1,
      direction: "up",
      edge: "used_by",
      kind: "symbol",
      file_path: "ui/page.tsx",
      line_start: 3,
      code: "const Shown = wide ? Box : Page;",
    });
    expect(summary).toEqual({
      nodes: 6,
      uses_without_call: 5,
      max_depth_reached: 1,
      by_kind: { symbol: 6 },
      terminated_by: "not_everything_checked",
    });
    expect(rest).not.toHaveProperty("not_checked");
    expect(rest).not.toHaveProperty("note");
    expect((await ask("Box", "--summary")).matches).toEqual([]);
  });

  it("aren't followed, and come before the steps behind the callers", async () => {
    const { answer, matches, not_checked } = await ask("first");
    expect(matches.map(({ edge, name, depth }) => [depth, edge, name])).toEqual(
      [
        [1, "called_by", "second"],
        [1, "used_by", undefined],
      ],
    );
    expect(answer).toBe(
      "`first` has 1 direct caller in 1 file. It is used without a call in 1 line of 1 file.",
    );
    expect(not_checked).toEqual({
      passed_on: [{ name: "second", first_use: "steps/first.ts:3", uses: 1 }],
    });
  });

  it("belong to the callers: none downwards, some at every depth", async () => {
    expect(await usesOf("Box", "--direction", "down")).toEqual([]);
    expect(await usesOf("Box", "--depth", "1")).toHaveLength(5);
    expect(await usesOf("Box", "--in", "ui/box.tsx")).toHaveLength(5);
    expect((await ask("Box", "--depth", "2")).summary.terminated_by).toBe(
      "not_everything_checked",
    );
  });

  it("give way to the callers when the limit cuts, and the answer says so", async () => {
    const { answer, matches, summary } = await ask("Icon", "--limit", "7");
    expect(matches.map(({ edge }) => edge)).toEqual([
      ...Array(5).fill("called_by"),
      ...Array(2).fill("used_by"),
    ]);
    expect([summary.nodes, summary.uses_without_call]).toEqual([305, 300]);
    expect(answer).toBe(
      "`Icon` has 5 direct callers in 1 file. It is used without a call in 300 lines of 300 files. Shown: the nearest 7 of 305 rows, `limit` 305 shows all.",
    );
    const { out } = await project.run(["impact", "Icon"]);
    expect(out.length).toBeLessThan(4_000);
  });

  it("don't push out a caller further up, but what the function calls", async () => {
    const shown = async (limit: number) =>
      (await ask("bottom", "--limit", `${limit}`)).matches.map(
        ({ depth, edge }) => `${depth} ${edge}`,
      );
    expect(await shown(4)).toEqual([
      "1 called_by",
      "1 used_by",
      "1 calls",
      "2 called_by",
    ]);
    expect(await shown(3)).toEqual(["1 called_by", "1 used_by", "2 called_by"]);
    expect(await shown(2)).toEqual(["1 called_by", "1 used_by"]);
  });

  it("aren't those of a local variable that has the name of the function", async () => {
    const { matches } = await ask("total");
    expect(
      matches.map(({ file_path, line_start, by_name }) => [
        `${file_path}:${line_start}`,
        by_name,
      ]),
    ).toEqual([
      ["names/total.ts:2", undefined],
      ["names/store.ts:3", true],
    ]);
    const { out } = await project.run(["impact", "total"]);
    expect(out).toContain("  3: return [total]; (by name)");
  });

  it("don't include a call through a key", async () => {
    const { matches } = await ask("save");
    expect(matches.map(({ edge, line_start }) => [edge, line_start])).toEqual([
      ["called_by", 2],
      ["used_by", 3],
    ]);
  });

  it("are listed for a constant that may hold a component", async () => {
    const { answer, matches, note } = await ask("Card");
    expect(answer).toBe(
      "`Card` is a constant, and codemap knows of no call of it. It is used without a call in 1 line of 1 file.",
    );
    expect(matches.map(({ code }) => code)).toEqual([
      "export const Cards = () => <Card />;",
    ]);
    expect(note).toBeUndefined();
  });
});

describe("a default export that loads on demand", () => {
  it("is used where lazy, dynamic or loadable loads it, also through a barrel", async () => {
    expect(await usesOf("Tab")).toEqual([
      "lazy/loadable.tsx:2",
      "lazy/next.tsx:3",
      "lazy/react.tsx:2",
      "lazy/react.tsx:4",
    ]);
    expect(await usesOf("Row")).toEqual(["lazy/react.tsx:6"]);
  });

  it("counts as used in the lists of unused code, and what is beside it doesn't", async () => {
    const { out } = await project.run([
      "query",
      "--json",
      "--recipe",
      "unimported-exports",
      "--params",
      "path_prefix=alone/panel",
    ]);
    const rows = JSON.parse(out) as { name: string }[];
    expect(rows.map(({ name }) => name)).toEqual(["beside"]);
  });

  it("isn't the only one that loadable can pick", async () => {
    for (const name of ["Panel", "Whole"]) {
      expect((await ask(name)).not_checked?.module_passed_on).toEqual([
        { name, uses: 1, places: ["picked/load.tsx:2"] },
      ]);
    }
    for (const recipe of [
      "unimported-exports",
      "exported-functions-without-callers",
    ]) {
      const { out } = await project.run([
        "query",
        "--json",
        "--recipe",
        recipe,
        "--params",
        "path_prefix=picked/panel",
      ]);
      expect(JSON.parse(out)).toEqual([]);
    }
  });

  it("stays a place to look at when something else takes the module", async () => {
    const { note, not_checked } = await ask("Tab");
    expect(not_checked).toEqual({
      module_passed_on: [
        {
          name: "Tab",
          uses: 9,
          places: [
            "lazy/next.tsx:4",
            "lazy/own-lazy.tsx:2",
            "lazy/wrapped.tsx:3,4,5,6,7,8,10",
          ],
        },
      ],
    });
    expect(note).toBe(
      "No missing caller was found, but the whole module or object with `Tab` is passed on in 9 lines, first lazy/next.tsx:4 (`not_checked`).",
    );
    const { out } = await project.run(["impact", "Tab"]);
    expect(out).toContain(
      "Tab: its whole module or object passed on 9x: lazy/next.tsx:4, lazy/own-lazy.tsx:2,",
    );
  });

  it("says how many places it doesn't name", async () => {
    const [entry] = (await ask("loaded")).not_checked!.module_passed_on!;
    const named = entry!.places.length;
    expect(entry).toMatchObject({ uses: 800, more_uses: 800 - 2 * named });
    expect(named).toBeGreaterThan(100);
    const { out } = await project.run(["impact", "loaded"]);
    expect(out).toContain(` and ${800 - 2 * named} more\n`);
    expect(out.length).toBeLessThan(6_000);
  });
});
