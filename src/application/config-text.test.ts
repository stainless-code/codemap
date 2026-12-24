import { expect, it } from "bun:test";

import { readConfigText } from "./config-text";

const read = (text: string) => readConfigText("config.ts", text);

it("reads literals, defineConfig and satisfies", async () => {
  expect(
    await read(`import { defineConfig, type CodemapUserConfig } from "@stainless-code/codemap";
export default defineConfig({
  gates: [{ name: 'a', "recipe": \`x\`, params: { row_limit: -1, all: true }, level: "note" }],
  fts5: false,
} satisfies CodemapUserConfig);
`),
  ).toEqual({
    gates: [
      {
        name: "a",
        recipe: "x",
        params: { row_limit: -1, all: true },
        level: "note",
      },
    ],
    fts5: false,
  });
});

it.each([
  [`import { gates } from "./g";\nexport default { gates };`],
  [`import { defineConfig } from "./g";\nexport default defineConfig({});`],
  [`export default { gates: make() };`],
  [`export default () => ({ gates: [] });`],
  [`export default { gates: [], ...a };`],
  ["export default { include: [`a${n}`] };"],
  [`export default { get gates() { return []; } };`],
  [`export default {};\nchange();`],
  [`export default { gates: [ };`],
])("doesn't guess what this means: %s", async (text) => {
  expect(await read(text)).toBeUndefined();
});

it("refuses a setting that can't be valid", async () => {
  await expect(
    read(`export default { gates: [{ name: "a" }] };`),
  ).rejects.toThrow("Codemap config: gates.0");
});
