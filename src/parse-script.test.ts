import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mayBeTooDeep, parseScript } from "./parse-script";

const messagesOf = (file: string, text: string) =>
  parseScript(file, text).errors.map(({ message }) => message);

const LEVELS = 1_000_000;

describe("parseScript", () => {
  it.each([
    ["brackets", "a.ts", "[", "]"],
    ["brackets on lines of their own", "a.js", "[\n", "]\n"],
    ["brackets that never close", "a.ts", "[", ""],
    ["lists in lists", "a.ts", "[1,", "]"],
    ["operators", "a.ts", "!", ""],
    ["functions", "a.ts", "a=>", ""],
    ["conditions", "a.ts", "a?b:", ""],
    ["sums", "a.ts", "1+", ""],
    ["types", "a.ts", "<A<A", ">>"],
    ["elements", "a.tsx", "<a>", "</a>"],
    ["templates", "a.ts", "`${", "}`"],
  ])("survives nested %s", (_name, file, open, close) => {
    const text = `x = ${open.repeat(LEVELS)}1${close.repeat(LEVELS)};`;
    expect(messagesOf(file, text)).toEqual(["nested too deeply to parse"]);
  });

  it("survives nested statements", () => {
    const text = `if (a) {}${" else if (a) {}".repeat(LEVELS)}`;
    expect(messagesOf("a.ts", text)).toEqual(["nested too deeply to parse"]);
  });

  it("survives nesting when a preloaded script prints", () => {
    const folder = mkdtempSync(join(tmpdir(), "codemap-preload-"));
    const before = process.env["BUN_OPTIONS"];
    const hello = join(folder, "hello.js").replaceAll("\\", "/");
    writeFileSync(hello, 'console.log("hello");');
    process.env["BUN_OPTIONS"] = `--preload ${hello}`;
    try {
      const text = `x = ${"[".repeat(LEVELS)}${"]".repeat(LEVELS)};`;
      expect(messagesOf("a.ts", text)).toEqual(["nested too deeply to parse"]);
    } finally {
      if (before === undefined) delete process.env["BUN_OPTIONS"];
      else process.env["BUN_OPTIONS"] = before;
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("reads a file that only looks too deep", () => {
    const text = `export const a = "${"x".repeat(20_000)}";`;
    expect(mayBeTooDeep(text)).toBe(true);
    const { errors, program } = parseScript("a.ts", text);
    expect(errors).toEqual([]);
    expect(program.body).toHaveLength(1);
  });
});

describe("mayBeTooDeep", () => {
  it.each([
    ["entries", `x = [${"{ a: [1, 2], b: f(3) },\n".repeat(20_000)}];`],
    ["statements", "if (a) { f(b[0]); }\ng();\n".repeat(20_000)],
  ])("isn't misled by many %s", (_name, text) => {
    expect(mayBeTooDeep(text)).toBe(false);
  });
});
