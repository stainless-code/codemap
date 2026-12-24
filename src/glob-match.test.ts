import { describe, expect, it } from "bun:test";

import { compileSqliteGlob, globMatches } from "./glob-match";

describe("globMatches", () => {
  it("* matches any run, including slashes", () => {
    expect(globMatches("src/*.ts", "src/a/b.ts")).toBe(true);
    expect(globMatches("*.ts", "a.ts")).toBe(true);
    expect(globMatches("*.ts", "a.js")).toBe(false);
  });

  it("? matches exactly one character", () => {
    expect(globMatches("a?c", "abc")).toBe(true);
    expect(globMatches("a?c", "ac")).toBe(false);
    expect(globMatches("a?c", "abbc")).toBe(false);
  });

  it("matches a character class", () => {
    expect(globMatches("[ab]x", "ax")).toBe(true);
    expect(globMatches("[^ab]x", "ax")).toBe(false);
    expect(globMatches("[^ab]x", "cx")).toBe(true);
    expect(globMatches("[a-c]x", "bx")).toBe(true);
  });

  it("a leading ] is a literal, as in SQLite", () => {
    expect(globMatches("[]a]x", "]x")).toBe(true);
    expect(globMatches("[]a]x", "ax")).toBe(true);
    expect(globMatches("[]a]x", "bx")).toBe(false);
    expect(globMatches("[^]a]x", "bx")).toBe(true);
    expect(globMatches("[^]a]x", "]x")).toBe(false);
  });

  it("an unclosed [ is a literal [", () => {
    expect(globMatches("a[b", "a[b")).toBe(true);
    expect(globMatches("a[b", "ab")).toBe(false);
  });

  it("a pattern the dialect cannot express matches nothing", () => {
    expect(compileSqliteGlob("[z-a]")).toBeNull();
    expect(globMatches("[z-a]", "z")).toBe(false);
  });
});
