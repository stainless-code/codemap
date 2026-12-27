import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { askHttp, askMcp } from "../test-helpers/ask-server";
import { createRenameProject } from "../test-helpers/rename-project";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

const FILES = {
  "package.json": "{}",
  ".gitignore": ".codemap",
  "lib/cache.ts": `export class Cache {
  size = 0;
  #entries = new Map();
  get(key: string) { return this.#read(key); }
  #read(key: string) { return this.#entries.get(key); }
  clear() { this.size = 0; }
}
export class Queue { get() { return next(); } }
export function next() { return 1; }
export class Small extends Cache {}`,
  "lib/store.ts": "export const store = { load() { return 1; } };",
  "app/use.ts": `import { Cache, Queue } from "../lib/cache";
export function readsCache(cache: Cache) { return cache.get("a"); }
export function readsQueue(queue: Queue) { return queue.get(); }
export function wipes(cache: Cache) { cache.clear(); }
export function start(cache: Cache) { if (cache.size) readsCache(cache); }`,
};

const NOT_THERE = "`Cache` has no member `nope` of its own (lib/cache.ts:1).";

let project: ReturnType<typeof createRenameProject>;

beforeAll(async () => {
  project = createRenameProject();
  await project.index(FILES);
}, 60_000);

afterAll(() => project.remove());

const json = async (...args: string[]) =>
  JSON.parse((await project.run(args)).out);

describe("`Class.method` as a name", () => {
  it.each(["Cache.get", "Cache#get"])(
    "impact %s has the callers of this class only",
    async (asked) => {
      const { out, exitCode } = await project.run(["impact", asked]);
      expect(exitCode).toBe(0);
      expect(out).toStartWith("`Cache.get` has 1 direct caller in 1 file.");
      expect(out).toContain("readsCache");
      expect(out).not.toContain("readsQueue");
    },
  );

  it("impact follows what the method of this class calls", async () => {
    const down = (name: string) =>
      json("impact", name, "--direction", "down", "--json");
    const called = async (name: string) =>
      (await down(name)).matches.map((row: { name: string }) => row.name);
    expect(await called("Queue.get")).toEqual(["next"]);
    expect(await called("Cache.get")).toEqual(["read", "this.entries.get"]);
  });

  it("says in fields which class it is", async () => {
    const { target } = await json("impact", "Cache.get", "--json");
    expect(target).toEqual({
      kind: "symbol",
      name: "get",
      member_of: "Cache",
      matched_in: ["lib/cache.ts"],
    });
  });

  it("show and explore find the same definition", async () => {
    const { matches } = await json("show", "Cache.get", "--json");
    expect(matches).toMatchObject([{ parent_name: "Cache", line_start: 4 }]);
    const { rows, snippets } = await json("explore", "Queue.get");
    expect(rows.map((row: { name?: string }) => row.name)).toContain(
      "readsQueue",
    );
    expect(rows.map((row: { name?: string }) => row.name)).not.toContain(
      "readsCache",
    );
    expect(snippets[0]).toMatchObject({ parent_name: "Queue", name: "get" });
  });

  it("show finds it in a project without an index", async () => {
    const fresh = createRenameProject();
    try {
      fresh.write(FILES);
      const { out } = await fresh.run(["show", "Cache.get", "--json"]);
      expect(JSON.parse(out).matches).toMatchObject([{ line_start: 4 }]);
    } finally {
      fresh.remove();
    }
  });

  it("trace takes it when no other function has the name", async () => {
    const { path, to } = await json(
      "trace",
      "--from",
      "wipes",
      "--to",
      "Cache.clear",
    );
    expect(to).toBe("Cache.clear");
    expect(path).toHaveLength(1);
    const { error } = await json(
      "trace",
      "--from",
      "start",
      "--to",
      "Cache.get",
    );
    expect(error).toContain("lib/cache.ts:8 has another `get`");
    expect(error).toContain("`impact` for `Cache.get`");
  });

  it("says that the class is there but not the member", async () => {
    const small =
      "`Small` has no member `get` of its own (lib/cache.ts:10). Look in what it extends or implements: Cache.";
    expect((await project.run(["impact", "Cache.nope"])).err.trim()).toBe(
      NOT_THERE,
    );
    expect((await project.run(["impact", "Small.get"])).err.trim()).toBe(small);
    expect((await json("show", "Cache.nope", "--json")).error).toContain(
      NOT_THERE,
    );
    expect((await json("explore", "Cache.nope")).warning).toContain(NOT_THERE);
    expect(
      (await json("trace", "--from", "start", "--to", "Cache.nope")).error,
    ).toBe(NOT_THERE);
  });

  it("says that the members of an object are found by their own name", async () => {
    expect((await json("show", "store.load", "--json")).error).toContain(
      "lib/store.ts defines a `load`: ask for `load` alone.",
    );
  });

  it("claims nothing about a member that a filter leaves out", async () => {
    const { error } = await json(
      "show",
      "Cache.get",
      "--in",
      "app/use.ts",
      "--json",
    );
    expect(error).not.toContain("no member");
  });

  it("works the same over MCP and HTTP", async () => {
    const { root } = project;
    const [text] = await askMcp(root, "impact", { target: "Cache.get" });
    expect(text).toStartWith("`Cache.get` has 1 direct caller");
    expect((await askHttp(root, "impact", { target: "Cache.get" })).body).toBe(
      text!,
    );
    const [missing] = await askMcp(root, "impact", { target: "Cache.nope" });
    expect(JSON.parse(missing!).error).toBe(NOT_THERE);
    const [shown] = await askMcp(root, "show", { name: "Cache.nope" });
    expect(JSON.parse(shown!)).toMatchObject({ matches: [], note: NOT_THERE });
  });
});

describe("the sentence about callers further up", () => {
  const SENTENCE =
    "A caller further up need not run `Cache.get`: a function in between can stop at a condition before it.";

  it("is there only with callers of callers", async () => {
    const all = await project.run(["impact", "Cache.get"]);
    expect(all.out).toContain(SENTENCE);
    const direct = await project.run(["impact", "Cache.get", "--depth", "1"]);
    expect(direct.out).not.toContain("further up");
    const files = await project.run(["impact", "lib/cache.ts"]);
    expect(files.out).not.toContain("further up");
  });
});
