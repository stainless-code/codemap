import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import type { ImpactResult } from "../application/impact-answer";
import { createRenameProject } from "../test-helpers/rename-project";

const FILES = {
  "package.json": "{}",
  "lib/run.ts": "export function run() {}\nexport function hidden() {}\n",
  "lib/index.ts":
    'export { run, run as start } from "./run";\nexport default function main() {}\n',
  "lib/plain.cjs": "module.exports = { run() {} };\n",
  "uses.cjs": [
    'const lib = require("./lib");',
    "function direct() { lib.run(); }",
    "function renamed() { lib.start(); }",
    "function unknown() { lib.hidden(); }",
    "function shadowed(lib) { lib.run(); }",
    "function inner() {",
    '  const own = require("./lib/run");',
    "  own.run();",
    "}",
    'const plain = require("./lib/plain.cjs");',
    "function other() { plain.run(); }",
    'const made = wrap(require("./lib"));',
    "function wrapped() { made.run(); }",
  ].join("\n"),
};

let project: ReturnType<typeof createRenameProject>;

const callers = async () => {
  const { out } = await project.run([
    "impact",
    "run",
    "--in",
    "lib/run.ts",
    "--direction",
    "up",
    "--depth",
    "1",
    "--json",
  ]);
  return (JSON.parse(out) as ImpactResult).matches
    .map(({ name, edge }) => `${edge} ${name}`)
    .toSorted();
};

beforeAll(async () => {
  project = createRenameProject();
  await project.index(FILES);
});

afterAll(() => project.remove());

describe("a call on a required module", () => {
  const expected = ["called_by direct", "called_by inner", "called_by renamed"];

  it("leads to the export, also through a barrel and under another name", async () => {
    expect(await callers()).toEqual(expected);
  });

  it("still does after the module changed", async () => {
    writeFileSync(
      join(project.root, "lib/run.ts"),
      `\n\n${FILES["lib/run.ts"]}`,
    );
    expect(await callers()).toEqual(expected);
  });
});
