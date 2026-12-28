import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { createRenameProject } from "../test-helpers/rename-project";
import type { ImpactResult } from "./impact-answer";

const LIB = `export class Box { NAME() {} }
export const other = [1];`;

const CALLS: Record<string, [code: string, isNamed: boolean]> = {
  "an object from a package": [
    'import express from "express";\nnew Box();\nexpress[key()]();',
    false,
  ],
  "what a function of a package returns": [
    'import { create } from "kit";\nnew Box();\ncreate().inner[key()]();',
    false,
  ],
  "a global object": ["new Box();\nMath[key()]();", false],
  "what a function without the class returns": [
    "function list(): number[] { return other; }\nnew Box();\nlist()[key()]();",
    false,
  ],
  "what an own method without the class returns": [
    `class Uses {
  table() { return other; }
  run() { const table = this.table(); table[key()](); new Box(); }
}`,
    false,
  ],
  "an unknown object beside a type": [
    "let kept: Box;\nload(other).inner[key()]();",
    false,
  ],
  "what a function with the class returns": [
    "function make(): any { return new Box(); }\nmake()[key()]();",
    true,
  ],
  "an unknown object in a file that uses the class": [
    "const all: Set<any> = new Set([new Box()]);\nall.first[key()]();",
    true,
  ],
};

const cases = Object.entries(CALLS).map(([title, [code, isNamed]], index) => ({
  title,
  code,
  isNamed,
  index,
}));

let project: ReturnType<typeof createRenameProject>;

beforeAll(async () => {
  project = createRenameProject();
  await project.index({
    "package.json": '{"name":"app","dependencies":{"express":"5","kit":"1"}}',
    ...Object.fromEntries(
      cases.flatMap(({ code, index }) => [
        [`case${index}/lib.ts`, LIB.replace("NAME", `name${index}`)],
        [
          `case${index}/use.ts`,
          `import { Box, other } from "./lib";\n${code}\nexport {};\n`,
        ],
      ]),
    ),
  });
});

afterAll(() => project.remove());

describe("a call through a key of the run time", () => {
  it.each(cases)("on $title: $isNamed", async ({ index, isNamed }) => {
    const args = ["impact", `name${index}`, "--direction", "up", "--json"];
    const { possible_calls, answer } = JSON.parse(
      (await project.run(args)).out,
    ) as ImpactResult;
    expect(possible_calls?.places.map(({ file_path }) => file_path)).toEqual(
      isNamed ? [`case${index}/use.ts`] : undefined,
    );
    expect(answer.includes("codemap knows of no")).toBe(!isNamed);
  });
});
