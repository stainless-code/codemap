import { expect, it } from "bun:test";

import { readConfigText } from "./config-text";

const read = (text: string) => readConfigText("config.ts", text);

it("reads literals, defineConfig and satisfies", () => {
  expect(
    read(`import { defineConfig, type CodemapUserConfig } from "@stainless-code/codemap";
export default defineConfig({
  gates: [{ name: 'a', "recipe": \`x\`, params: { row_limit: -1, all: true }, level: "note" }],
  autoIndex: false,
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
    autoIndex: false,
  });
});

it("reads module.exports", () => {
  expect(read(`module.exports = { autoIndex: false };`)).toEqual({
    autoIndex: false,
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
  [`module.exports = { gates: make() };`],
  [`module.exports ||= {};`],
  [`module[exports] = {};`],
  [`other.exports = {};`],
  [`module.exports.gates = [];`],
  [`module.exports = {};\nexport default {};`],
  [``],
])("doesn't guess what this means: %s", (text) => {
  expect(read(text)).toBeUndefined();
});
