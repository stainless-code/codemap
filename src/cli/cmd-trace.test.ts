import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { TraceComposeResult } from "../application/trace-engine";
import { askHttp, askMcp } from "../test-helpers/ask-server";
import { createRenameProject } from "../test-helpers/rename-project";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

const { root, run, index, remove } = createRenameProject();

beforeAll(async () => {
  await index({
    "package.json": "{}",
    "chain.ts": `import { last } from "./last";
export function first() { second(); }
export function second() { third(); }
export function third() { last(); }`,
    "last.ts": "export function last() { fetch('/'); }",
    "alone.ts": "export function alone() {}\nalone();",
  });
});

afterAll(remove);

describe("trace with a name that isn't in the index", () => {
  it.each([
    ["first", "nopeB", 'No indexed file defines "nopeB".'],
    ["nopeA", "last", 'No indexed file defines "nopeA".'],
    ["nopeA", "nopeB", 'No indexed file defines "nopeA" or "nopeB".'],
    ["nopeA", "nopeA", 'No indexed file defines "nopeA".'],
  ])("from %s to %s is an error", async (from, to, error) => {
    const cli = await run(["trace", "--from", from, "--to", to]);
    expect(cli.exitCode).toBe(1);
    expect(JSON.parse(cli.out)).toEqual({ error });
    const [mcp] = await askMcp(root, "trace", { from, to });
    expect(JSON.parse(mcp!)).toEqual({ error });
    const http = await askHttp(root, "trace", { from, to });
    expect(http.status).toBe(400);
    expect(JSON.parse(http.body)).toEqual({ error });
  });
});

describe("trace between known names", () => {
  const trace = async (from: string, to: string, ...more: string[]) => {
    const args = ["trace", "--from", from, "--to", to, ...more];
    const { out, exitCode } = await run(args);
    expect(exitCode).toBe(0);
    return JSON.parse(out) as TraceComposeResult;
  };

  it("adds no note to a path", async () => {
    const { path, note } = await trace("first", "last");
    expect(path).toHaveLength(3);
    expect(note).toBeUndefined();
  });

  it("knows a file's top level and a function of the platform", async () => {
    expect((await trace("<module>", "alone")).path).toHaveLength(1);
    expect((await trace("last", "fetch")).path).toHaveLength(1);
    expect((await trace("alone", "fetch")).path).toEqual([]);
  });

  const doubt =
    "It can't see every call or import, so this doesn't prove that there is none.";

  it.each([
    [
      [],
      `Codemap found no path from \`last\` to \`alone\` through calls with \`max_depth\` 10. ${doubt} \`via\` \`all\` looks through file imports too.`,
    ],
    [
      ["--via", "all", "--max-depth", "4"],
      `Codemap found no path from \`last\` to \`alone\` through calls or file imports with \`max_depth\` 4. ${doubt}`,
    ],
    [
      ["--via", "dependencies"],
      `Codemap found no path from \`last\` to \`alone\` through file imports with \`max_depth\` 10. ${doubt}`,
    ],
  ])("with %p says what it looked for", async (options, note) => {
    const answer = await trace("last", "alone", ...options);
    expect(answer.path).toEqual([]);
    expect(answer.note).toBe(note);
  });

  it("names the max_depth that a longer path needs", async () => {
    const cut = await trace("first", "last", "--max-depth", "2");
    expect(cut.path).toEqual([]);
    expect(cut.note).toBe(
      "`first` reaches `last` in 3 steps according to impact, more than `max_depth` 2. Try `max_depth` 3.",
    );
    const enough = await trace("first", "last", "--max-depth", "3");
    expect(enough.path).toHaveLength(3);
  });

  it("doesn't mention the length of a call path when it looks at imports", async () => {
    const options = ["--via", "dependencies", "--max-depth", "1"];
    const { path, note } = await trace("first", "third", ...options);
    expect(path).toEqual([]);
    expect(note).toStartWith("Codemap found no path");
  });

  it("says that it looks only for a direct call from a name to itself", async () => {
    expect((await trace("alone", "alone")).note).toBe(
      `Codemap found no direct call of \`alone\` to itself, and trace doesn't look for a longer way back. ${doubt}`,
    );
  });
});
