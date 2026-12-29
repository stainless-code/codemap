import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { askHttp, askMcp } from "../test-helpers/ask-server";
import { createRenameProject } from "../test-helpers/rename-project";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

const FILES = {
  "package.json": "{}",
  ".gitignore": ".codemap",
  "src/c.ts": `export class C {
  size = 0;
  lonely = 1;
  #pin = 1;
  save() {}
}
export const used = 1;
export function unused() {}`,
  "often/made.ts": `export class Made {
  constructor(readonly often: number) {}
}`,
  "often/both.ts": `export class Both { twice = 1; }
export function sum(twice) { return twice; }`,
  "often/uses.ts": "any.often;\nany.twice;\n".repeat(600),
  "src/use.ts": `import { C, used } from "./c";
export function reads(c: C) { return c.size + used; }
export function saves(c: C) { c.save(); }
export function guesses(any) { any.save(); }`,
  "src/d.ts": `export class D {
  close() {}
  open() {}
}
export function inHere(d: D) { const { open } = d; open(); }`,
  "src/taken.ts": `import type { D } from "./d";
export function closes(d: D) { d.close(); }
export function takes(d: D) {
  const { close } = d;
  close();
}`,
  "src/only.ts": "export class Only { flush() {} }",
  "src/flushes.ts": `import type { Only } from "./only";
export function flushes(only: Only) {
  const { flush } = only;
  flush();
}`,
};

let project: ReturnType<typeof createRenameProject>;

beforeAll(async () => {
  project = createRenameProject();
  await project.index(FILES);
}, 60_000);

afterAll(() => project.remove());

async function ask(params: Record<string, string>) {
  const given = { file_path: "src/c.ts", ...params };
  const { out, err } = await project.run([
    "query",
    "--json",
    "--recipe",
    "find-symbol-references",
    "--params",
    Object.entries(given)
      .map(([name, value]) => `${name}=${value}`)
      .join(","),
  ]);
  const notice = err
    .split("\n")
    .filter((line) => !line.startsWith("@codemap/actions"));
  return { rows: JSON.parse(out).length, notice: notice.join("\n").trim() };
}

const SIZE =
  "Codemap can't tie any use to `size` of src/c.ts. `impact` for `size` finds 1 place, first in src/use.ts.";

describe("find-symbol-references", () => {
  it("says how many uses of a property it can't place, on every surface", async () => {
    expect(await ask({ name: "size" })).toEqual({ rows: 0, notice: SIZE });
    const args = {
      recipe: "find-symbol-references",
      params: { name: "size", file_path: "src/c.ts" },
    };
    expect(await askMcp(project.root, "query_recipe", args)).toContain(
      `@codemap/warning\n${SIZE}`,
    );
    const { warning } = await askHttp(project.root, "query_recipe", args);
    expect(warning).toBe(SIZE);
  });

  it.each([
    ["often", "often/made.ts"],
    ["twice", "often/both.ts"],
  ])("stops at 500 uses of the property %s", async (name, file_path) => {
    expect((await ask({ name, file_path })).notice).toContain(
      "At least 500 places use something with that name",
    );
  });

  it("says of a private property which search finds its uses", async () => {
    expect((await ask({ name: "pin" })).notice).toBe(
      'Codemap can\'t tie any use to `pin` of src/c.ts. `#pin` is a private property. Only its class can use it, and codemap doesn\'t list its uses. To find them: `codemap search "#pin" --in "src/c.ts"`.',
    );
  });

  it("names the calls that a list of a method leaves out", async () => {
    expect(await ask({ name: "save" })).toEqual({
      rows: 1,
      notice:
        "This list can miss uses of `save`. 1 more place may call it, codemap can't tell: `any.save` in src/use.ts:4. Look at it.",
    });
  });

  it("names a call through a variable taken out of the object", async () => {
    const place = (at: string) =>
      `1 place uses something with that name that codemap can't resolve, so it may be something else: ${at}. Look at it.`;
    expect(await ask({ name: "close", file_path: "src/d.ts" })).toEqual({
      rows: 1,
      notice: `This list can miss uses of \`close\`. ${place("src/taken.ts:5")}`,
    });
    expect(await ask({ name: "flush", file_path: "src/only.ts" })).toEqual({
      rows: 0,
      notice: `Codemap can't tie any use to \`flush\` of src/only.ts. ${place("src/flushes.ts:4")}`,
    });
    const elsewhere = { file_path: "src/only.ts", path_prefix: "lib/" };
    expect((await ask({ name: "flush", ...elsewhere })).notice).not.toContain(
      "src/flushes.ts",
    );
  });

  it("doesn't warn of a place that is in the list", async () => {
    expect(await ask({ name: "open", file_path: "src/d.ts" })).toEqual({
      rows: 2,
      notice: "",
    });
  });

  it("is never empty without a sentence", async () => {
    const none = (name: string) =>
      `Codemap can't tie any use to \`${name}\` of src/c.ts. It knows of no place that may use it.`;
    expect((await ask({ name: "lonely" })).notice).toBe(none("lonely"));
    expect((await ask({ name: "unused" })).notice).toBe(none("unused"));
    expect((await ask({ name: "save", file_path: "src/use.ts" })).notice).toBe(
      "src/use.ts defines no `save`, so this list is empty. Defined in: src/c.ts.",
    );
    expect((await ask({ name: "nobody" })).notice).toBe(
      "src/c.ts defines no `nobody`, so this list is empty.",
    );
    expect((await ask({ name: "used", path_prefix: "lib/" })).notice).toBe(
      "No file under lib/ uses `used` of src/c.ts. Without `path_prefix` this list has 3 uses.",
    );
  });

  it("says nothing about a complete list", async () => {
    expect(await ask({ name: "used" })).toEqual({ rows: 3, notice: "" });
  });
});
