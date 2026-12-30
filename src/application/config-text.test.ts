import { expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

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

it("reads a config with many entries", () => {
  const rules = Array.from({ length: 200 }, (_, i) => [`rule ${i}`]);
  expect(read(`export default ${JSON.stringify({ rules })};`)).toEqual({
    rules,
  });
});

it.each([
  [14_000, "[", "]"],
  [7_000, "{a:", "}"],
  [20_000, "a=", ""],
])("doesn't parse %i times %s", (count, open, close) => {
  const nested = `${open.repeat(count)}1${close.repeat(count)}`;
  expect(read(`export default ${nested};`)).toBeUndefined();
});

it("gives up on code that nests deeper than the stack", () => {
  const code = `import { readConfigText } from ${JSON.stringify(join(import.meta.dir, "config-text.ts"))};
const text = "export default { gates: " + "- ".repeat(14_000) + "1 };";
console.log(readConfigText("config.ts", text));`;
  const { stdout, stderr } = spawnSync(process.execPath, ["-e", code], {
    encoding: "utf8",
    // External: Bun has a larger stack than Node, which runs the published command.
    env: { ...process.env, BUN_JSC_maxPerThreadStackUsage: "1000000" },
  });
  expect(stdout.trim(), stderr).toBe("undefined");
});
