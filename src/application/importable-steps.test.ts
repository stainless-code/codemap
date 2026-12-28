import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { createRenameProject } from "../test-helpers/rename-project";
import type { ImpactResult } from "./impact-answer";

const FILES = {
  "package.json": '{"name":"app","dependencies":{"@site/kit":"1"}}',
  "src/save.ts": `export function save() {}
export default function start() {}
export function page() {}
export function join() {}
export function theme() {}
export function shape() {}
export const box = { open() {} };`,
  "src/near.ts": 'import { save } from "./save";\nsave();',
  "src/far.ts": 'import { save } from "@/save";\nsave();',
  "src/again.ts": 'export { save as store } from "~/save";',
  "src/parts/box.ts": 'import { box } from "$lib/save";\nbox.open();',
  "src/begins.ts": 'import begin from "@/save";\nbegin();',
  "src/other.ts": `import start from "@/other/start";
import { join } from "node:path";
import { page } from "$app/stores";
import { theme } from "@site/kit";
import { shape as other } from "lodash";
import type { shape } from "@/save";
import * as all from "@/save";
all.shape();`,

  "web/nuxt.config.ts": "export default {};",
  "web/composables/name.ts": `export function useName() { return helper(); }
function helper() { return 1; }`,
  "lib/name.ts": "export function useOther() {}",
  "auto/package.json": '{"devDependencies":{"unplugin-auto-import":"1"}}',
  "auto/src/time.ts": "export function useTime() {}",
};

let project: ReturnType<typeof createRenameProject>;

beforeAll(async () => {
  project = createRenameProject();
  await project.index(FILES);
});

afterAll(() => project.remove());

const up = async (target: string): Promise<ImpactResult> => {
  const args = ["impact", target, "--direction", "up", "--json"];
  return JSON.parse((await project.run(args)).out) as ImpactResult;
};

describe("an import of the name that leads to no file", () => {
  it.each([
    ["save", "src/again.ts:1", 2],
    ["start", "src/begins.ts:1", 1],
    ["open", "src/parts/box.ts:1", 1],
  ])("is named for %s", async (name, first_import, files) => {
    const { answer, summary, not_checked } = await up(name);
    expect(not_checked?.imports_to_no_file).toEqual([
      { name, first_import, files },
    ]);
    expect(answer).not.toContain("codemap knows of no");
    expect(summary.terminated_by).not.toBe("exhausted");
  });

  it("is put into words", async () => {
    expect((await up("save")).note).toBe(
      "No missing caller was found, but 2 files import its name from a path that leads to no file, first src/again.ts:1 (`not_checked`).",
    );
  });

  it.each([
    ["a module of Node", "join"],
    ["a module that a framework makes up", "page"],
    ["a declared package", "theme"],
    ["another package, a type or the whole module", "shape"],
  ])("isn't %s", async (_, name) => {
    const { answer, summary } = await up(name);
    expect(answer).toContain("codemap knows of no place that may call it.");
    expect(summary.terminated_by).toBe("exhausted");
  });
});

describe("a function that a tool imports by itself", () => {
  it.each(["useName", "useTime"])("may have more uses: %s", async (name) => {
    const { answer, note, summary } = await up(name);
    expect(answer).not.toContain("codemap knows of no");
    expect(note).toBe(
      `Nuxt or \`unplugin-auto-import\` can make \`${name}\` known without an import, and codemap doesn't see such uses.`,
    );
    expect(summary.terminated_by).toBe("not_everything_checked");
  });

  it.each([
    ["isn't exported", "helper"],
    ["is in a package without one", "useOther"],
  ])("isn't one that %s", async (_, name) => {
    const { answer, note } = await up(name);
    expect(answer).toContain("codemap knows of no");
    expect(note).toBeUndefined();
  });
});
