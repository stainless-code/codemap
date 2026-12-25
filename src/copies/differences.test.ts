import { expect, it } from "bun:test";

import { differencesIn } from "../test-helpers/copies";
import type { OnlyHere } from "./differences";

const CODE = [
  "function run(queue) {",
  ...Array.from(
    { length: 8 },
    (_, at) => `  queue.step${at}(queue.first, "text ${at}", queue.next);`,
  ),
  "  return queue;",
  "}",
];

const withLines = (from: number, count: number, ...lines: string[]): string =>
  CODE.toSpliced(from, count, ...lines).join("\n");

const A = CODE.join("\n");

it("lists changed names and values once, as they are written", () => {
  const b = A.replaceAll("queue", "list").replace("text 3", "other");
  const { a, names, values } = differencesIn({ "a.ts": A, "b.ts": b });
  expect(names).toEqual([["queue", "list"]]);
  expect(values).toEqual([["text 3", "other"]]);
  expect(a).toEqual({
    start: 0,
    end: A.length,
    startLine: 1,
    endLine: 11,
    onlyHere: [],
    linesOnlyHere: 0,
  });
});

it("lists code that only one place has", () => {
  const line = "  audit.push(queue.first);";
  const b = withLines(4, 0, line);
  const said = differencesIn({ "a.ts": A, "b.ts": b });
  const start = b.indexOf("audit");
  expect(said.a.onlyHere).toEqual([]);
  expect(said.b.onlyHere).toEqual([
    { start, end: start + line.trim().length, except: [] },
  ]);
  expect(said.b.linesOnlyHere).toBe(1);
});

it("lists code around equal lines without these lines", () => {
  const b = withLines(4, 1, "  if (queue.isOpen) {", CODE[4]!, "  }");
  const { onlyHere, linesOnlyHere } = differencesIn({ "a.ts": A, "b.ts": b }).b;
  const [start, inner] = [b.indexOf("if ("), b.indexOf(CODE[4]!.trim())];
  expect(onlyHere).toEqual([
    {
      start,
      end: b.indexOf("  }") + 3,
      except: [{ start: inner, end: inner + CODE[4]!.trim().length }],
    },
  ]);
  expect(linesOnlyHere).toBe(2);
});

it("doesn't list short lines that are equal next to a change", () => {
  const { a, b } = differencesIn({
    "a.ts": A,
    "b.ts": withLines(9, 0, "  stop(1, 2, 3, 4);"),
  });
  expect(a.onlyHere).toEqual([]);
  expect(b.linesOnlyHere).toBe(1);
});

it("doesn't list equal text whose name comes from outside", () => {
  const [inside, outside] = ["  const LIMIT = 5;", "const LIMIT = 5;"];
  const uses = "  check(LIMIT, queue.first);";
  const { a, b } = differencesIn({
    "a.ts": withLines(1, 0, inside, uses),
    "b.ts": `${outside}\n${withLines(1, 0, uses)}`,
  });
  expect([a.linesOnlyHere, b.linesOnlyHere]).toEqual([1, 0]);
});

it("tries the next equal line when the first one belongs to another block", () => {
  const code = (first: string, more: string) => `function run(state, options) {
    switch (state.type) {
      case "text": ${first} break;
      ${more}
      case "message": {
        life.start(options.first, options.second, options.third);
        state.visible = options.posted;
        break;
      }
      case "error":
        life.stop(options.first, options.second, options.third);
        state.reply = options.failed;
        state.report(options.first, options.last);
        break;
    }
  }`;
  const { a, b } = differencesIn({
    "a.ts": code("send(state.delta);", 'case "end": flush(); break;'),
    "b.ts": code("state.buffer += 1;", ""),
  });
  expect(a.onlyHere).toHaveLength(2);
  expect(b.onlyHere).toHaveLength(1);
});

it("doesn't list an item that only moved in its list", () => {
  const event = (name: string) =>
    `new Change("${name}", old.${name}, now.${name}, true, 1)`;
  const expected = (...names: string[]) =>
    withLines(
      4,
      0,
      `  expect(events).toEqual([${names.map(event).join(", ")}]);`,
    );
  const [a, b] = [expected("first", "second"), expected("second", "first")];
  const said = differencesIn({ "a.ts": a, "b.ts": b });
  const inCode = (code: string, { start, end }: OnlyHere) =>
    code.slice(start, end);
  expect(said.a.onlyHere.map((piece) => inCode(a, piece))).toEqual([
    event("first"),
  ]);
  expect(said.b.onlyHere.map((piece) => inCode(b, piece))).toEqual([
    event("first"),
  ]);
});
