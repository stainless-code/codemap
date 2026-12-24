import { expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { tempDirs } from "../test-helpers/temp-dirs";
import { readConfigText } from "./config-text";

const makeDir = tempDirs();

function read(source: string) {
  const file = join(makeDir("codemap-config-text-"), "config.ts");
  writeFileSync(file, source);
  return readConfigText(file);
}

it("reads constants, defineConfig, type annotations and negative numbers", async () => {
  expect(
    await read(`import { defineConfig as define, type CodemapUserConfig } from "@stainless-code/codemap";
type Level = "error";
const level: Level = "error";
const gates = [
  { name: "a", sql: \`SELECT 1\`, level },
  { name: 'b', "recipe": "x", params: { row_limit: -1, all: true }, level: "note" as const },
];
export default define({ gates, fts5: false } satisfies CodemapUserConfig);
`),
  ).toEqual({
    gates: [
      { name: "a", sql: "SELECT 1", level: "error" },
      {
        name: "b",
        recipe: "x",
        params: { row_limit: -1, all: true },
        level: "note",
      },
    ],
    fts5: false,
  });
});

it.each([
  [
    "an imported value",
    `import { gates } from "./g";\nexport default { gates };`,
  ],
  ["a call", `export default { gates: make() };`],
  ["a function", `export default () => ({ gates: [] });`],
  ["a spread", `const a = {};\nexport default { gates: [], ...a };`],
  ["a template", "const n = 1;\nexport default { include: [`a${n}`] };"],
  [
    "a statement that changes a value",
    `const gates = [];\ngates.push(1);\nexport default { gates };`,
  ],
  [
    "a defineConfig from elsewhere",
    `import { defineConfig } from "./mine";\nexport default defineConfig({ gates: [] });`,
  ],
  ["a syntax error", `export default { gates: [ };`],
])("doesn't guess what %s means", async (_, source) => {
  expect(await read(source)).toBeUndefined();
});

it("refuses a setting that can't be valid", async () => {
  await expect(
    read(`export default { gates: [{ name: "a" }] };`),
  ).rejects.toThrow("Codemap config: gates.0");
});
