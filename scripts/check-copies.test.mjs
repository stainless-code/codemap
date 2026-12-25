import { expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  hasMeaning,
  NODES_WITHOUT_MEANING,
  ONLY_AROUND_CODE,
} from "../src/extractors/without-meaning";
import { differencesIn } from "../src/test-helpers/copies";
import { EverySyntax } from "../src/test-helpers/every-syntax";
import { checkFinding, readProgram, sourcesIn } from "./check-copies";

const A = `function total(orders) {
  let sum = 0;
  for (const order of orders) sum += order.price;
  log("total", sum);
  return sum;
}`;
const B = `function total(items) {
  let sum = 0;
  if (items.isOpen) {
    for (const order of items) sum += order.price;
  }
  log("sum", sum);
  return sum;
}`;

const at = (source, text) => ({
  start: source.indexOf(text),
  end: source.indexOf(text) + text.length,
});

const TRUE = {
  a: {
    file: "a.ts",
    start: 0,
    end: A.length,
    startLine: 1,
    endLine: 6,
    onlyHere: [],
    linesOnlyHere: 0,
  },
  b: {
    file: "b.ts",
    start: 0,
    end: B.length,
    startLine: 1,
    endLine: 8,
    onlyHere: [
      {
        start: B.indexOf("if ("),
        end: B.indexOf("  log") - 1,
        except: [at(B, "for (const order of items) sum += order.price;")],
      },
    ],
    linesOnlyHere: 2,
  },
  names: [["orders", "items"]],
  values: [["total", "sum"]],
};

function problemsOf(...statements) {
  return problemsOfFinding({ otherPlaces: statements.length, statements });
}

function problemsOfFinding(finding, [a, b] = [A, B]) {
  const folder = mkdtempSync(join(tmpdir(), "check-copies-"));
  try {
    writeFileSync(join(folder, "a.ts"), a);
    writeFileSync(join(folder, "b.ts"), b);
    return checkFinding(finding, sourcesIn(folder));
  } finally {
    rmSync(folder, { recursive: true });
  }
}

it("confirms a true statement", () => {
  expect(problemsOf(TRUE)).toEqual([]);
});

it.each([
  ["a name is missing", { names: [] }, 'name not listed: ["orders","items"]'],
  [
    "a name is made up",
    { names: [...TRUE.names, ["sum", "all"]] },
    'name listed, but not there: ["sum","all"]',
  ],
  ["a text is missing", { values: [] }, 'value not listed: ["total","sum"]'],
  [
    "a text is listed twice",
    { values: [...TRUE.values, ...TRUE.values] },
    "value listed twice",
  ],
  [
    "code is missing",
    { b: { ...TRUE.b, onlyHere: [], linesOnlyHere: 0 } },
    "different code: body ForOfStatement in line 3 and body IfStatement in line 3",
  ],
  [
    "the number of lines is wrong",
    { b: { ...TRUE.b, linesOnlyHere: 3 } },
    "3 lines are said to be only here, but it is 2",
  ],
  [
    "the place has other lines",
    { a: { ...TRUE.a, endLine: 5 } },
    "the lines don't belong to the place",
  ],
  [
    "the place ends inside a statement",
    { a: { ...TRUE.a, end: A.length - 1 } },
    "the place cuts through BlockStatement in lines 1 to 6",
  ],
  [
    "a listed piece is no code",
    {
      a: {
        ...TRUE.a,
        onlyHere: [{ start: 24, end: 25, except: [] }],
      },
    },
    "a listed piece holds no code",
  ],
])("objects when %s", (_, change, problem) => {
  expect(problemsOf({ ...TRUE, ...change })).toContain(problem);
});

it("objects when equal code is listed as different", () => {
  const line = "return sum;";
  const problems = problemsOf({
    ...TRUE,
    a: {
      ...TRUE.a,
      onlyHere: [{ ...at(A, line), except: [] }],
      linesOnlyHere: 1,
    },
    b: {
      ...TRUE.b,
      onlyHere: [...TRUE.b.onlyHere, { ...at(B, line), except: [] }],
      linesOnlyHere: 3,
    },
  });
  expect(problems).toHaveLength(1);
  expect(problems[0]).toStartWith("listed as different, but equal");
});

it.each([
  ["arguments", (x, y) => `run(${x}, ${y})`, 1],
  ["later operands", (x, y) => `run(ok && ${x} && ${y})`, 1],
  ["branches of an expression", (x, y) => `run(ok ? ${x} : ${y})`, 2],
])("agrees with the engine about swapped %s", (_, code, piecesOnlyHere) => {
  const steps = Array.from({ length: 12 }, (_, n) => `store.step${n}(a, b);`);
  const sourceWith = (first, second) =>
    `function total(a, b) {\n${steps.join("\n")}\nreturn ${code(first, second)};\n}`;
  const [x, y] = ["x", "y"].map((name) => `${name}(a, b, c, d, e, f, 1)`);
  const sources = [sourceWith(x, y), sourceWith(y, x)];
  const said = differencesIn({ "a.ts": sources[0], "b.ts": sources[1] });
  expect(said.a.onlyHere).toHaveLength(piecesOnlyHere);
  const statement = {
    ...said,
    a: { file: "a.ts", ...said.a },
    b: { file: "b.ts", ...said.b },
  };
  const finding = { otherPlaces: 1, statements: [statement] };
  expect(problemsOfFinding(finding, sources)).toEqual([]);
});

it("objects when a finding has overlapping places or a wrong count", () => {
  expect(problemsOf(TRUE, TRUE)).toEqual(["two places of one finding overlap"]);
  expect(problemsOfFinding({ otherPlaces: 2, statements: [TRUE] })).toEqual([
    "2 other places said, 1 given",
  ]);
});

it("objects when the places of a finding have several references", () => {
  const loop = at(A, "for (const order of orders) sum += order.price;");
  const other = {
    a: { ...TRUE.a, ...loop, startLine: 3, endLine: 3 },
    b: {
      ...TRUE.b,
      ...at(B, "for (const order of items) sum += order.price;"),
      startLine: 4,
      endLine: 4,
      onlyHere: [],
      linesOnlyHere: 0,
    },
    names: TRUE.names,
    values: [],
  };
  expect(problemsOf(other)).toEqual([]);
  expect(problemsOf(TRUE, other)).toContain(
    "the places have several references",
  );
});

it("sees every kind of node and every property that has a meaning", () => {
  const syntax = new EverySyntax({
    isLeftOut: (kind) => NODES_WITHOUT_MEANING.has(kind),
    isOnlyAroundCode: (kind) => ONLY_AROUND_CODE.has(kind),
    hasMeaning,
  });
  const read = (program) =>
    JSON.stringify(
      readProgram(program, "x")
        .items.filter(({ isSilent }) => !isSilent)
        .map(({ key, label, name, value }) => [key, label, name, value]),
    );
  const missed = [];
  for (const { kind, property, programs, meanings } of syntax.changes()) {
    const different = new Set(programs.map(read));
    if (different.size !== meanings) missed.push(`${kind}.${property}`);
  }
  expect(missed).toEqual([]);
});
