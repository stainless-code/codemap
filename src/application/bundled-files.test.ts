import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveCodemapConfig } from "../config";
import { isBundledFile } from "./bundled-files";

const root = mkdtempSync(join(tmpdir(), "codemap-bundled-rule-"));
const config = resolveCodemapConfig(root, undefined);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const rule = (name: string, text: string) => {
  writeFileSync(join(root, name), text);
  return isBundledFile(config, name);
};

describe("isBundledFile", () => {
  it("counts the lines of a file, not the empty one after the last break", () => {
    const lines = `${"x".repeat(520)}\n`.repeat(8);

    expect(rule("ends-with-break.js", lines)).toBe(true);
    expect(rule("ends-without.js", lines.slice(0, -1))).toBe(true);
  });

  it("knows upper-case extensions, which are indexed too", () => {
    expect(isBundledFile(config, "lib/jquery.MIN.JS")).toBe(true);
    expect(rule("LEGACY.JS", "x".repeat(5000))).toBe(true);
  });

  it("leaves a small file alone however long its one line is", () => {
    expect(rule("small.js", "x".repeat(600))).toBe(false);
  });

  it("knows a path with backslashes", () => {
    expect(isBundledFile(config, ".yarn\\releases\\yarn.cjs")).toBe(true);
    expect(isBundledFile(config, "sub\\.pnp.cjs")).toBe(true);
  });
});
