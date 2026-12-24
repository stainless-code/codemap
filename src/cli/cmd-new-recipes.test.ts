import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { fixtureGitEnv } from "../test-helpers/git-env";

const indexTs = join(import.meta.dir, "..", "index.ts");

let root: string;

const write = (path: string, ...lines: string[]) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), `${lines.join("\n")}\n`);
};

function codemap(...args: string[]) {
  const proc = Bun.spawnSync([process.execPath, indexTs, ...args], {
    env: { ...process.env, CODEMAP_ROOT: root },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`${proc.stdout.toString()}${proc.stderr.toString()}`);
  }
  return { out: proc.stdout.toString(), err: proc.stderr.toString() };
}

function recipe(id: string, params?: string) {
  const flags = params ? ["--params", params] : [];
  const { out, err } = codemap("query", "--json", "--recipe", id, ...flags);
  return { rows: JSON.parse(out) as Record<string, unknown>[], err };
}

const column = (rows: Record<string, unknown>[], name: string) =>
  rows.map((row) => row[name]);

const copied = Array.from(
  { length: 12 },
  (_, i) => `  send_${i}(load_${i}(input, ${i}));`,
);

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-recipes-")));
  write(
    "package.json",
    JSON.stringify({
      name: "app",
    }),
  );
  write(
    "packages/kit/package.json",
    JSON.stringify({
      name: "@scope/kit",
      exports: {
        ".": "./src/index.ts",
        "./extra": "./src/extra.ts",
        "./icons/*": "./src/icons/*.ts",
      },
    }),
  );
  write(
    "packages/kit/src/index.ts",
    'export * from "./a";',
    'export * from "zod";',
    'export { extra as renamed } from "./extra";',
    "export const own = 1;",
  );
  write(
    "packages/kit/src/a.ts",
    "export const a = 1;",
    "export type T = string;",
    "export const own = 2;",
    "export default 3;",
  );
  write("packages/kit/src/icons/home.ts", "export const home = 1;");
  write("packages/kit/src/icons/nav/up.ts", "export const up = 1;");
  write(
    "packages/kit/src/shapes.ts",
    "// a comment",
    "export interface Merged {}",
    "export const Merged = 1;",
    'export * as all from "./extra";',
  );
  write("packages/kit/src/extra.ts", "export const extra = 1;");
  write("src/server.ts", 'import { a } from "../packages/kit/src/a";', "a;");
  write(
    "src/uses.ts",
    'import { z, ZodError } from "zod";',
    'import type { Config } from "@acme/tool/config";',
    'import * as fs from "node:fs";',
    'import { own } from "@scope/kit";',
    'export { debounce } from "lodash/fp";',
    'export const lazy = () => import("./lazy");',
    'const legacy = require("express");',
    "[z, ZodError, fs, own, legacy] as unknown as Config;",
  );
  write("src/lazy.ts", "export const lazy = 1;");
  write("src/orphan.ts", "export const orphan = 1;");
  write(
    "src/first.ts",
    "export function first(input: number) {",
    ...copied,
    "}",
  );
  write(
    "src/second.ts",
    "export function second(input: number) {",
    ...copied,
    "}",
  );
  write("next.config.js", "module.exports = {};");
  write("instrumentation.ts", "export function register() {}");
  write("src/instrumentation-client.ts", "export const client = 1;");
  write("src/lib/instrumentation.ts", "export const helper = 1;");
  write("src/text.html", "<p></p>");
  write("src/sheet.ts", "export const sheet = 1;");
  write("src/thread.ts", "export const thread = 1;");
  write(
    "src/queries.ts",
    'import text from "./text.html?raw";',
    'import source from "./sheet?raw";',
    'export const load = () => import("./thread?worker");',
    'export * from "./queries-again?url";',
    "[text, source];",
  );
  write("src/queries-again.ts", "export const again = 1;");
  write("src/server-queries.ts", 'import "./queries";');
  codemap("--full", "--with-clones");
}, 60_000);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("public-api", () => {
  const names = ["T", "a", "own", "renamed", "*"].sort();

  it("lists a file's exports through every re-export", () => {
    const { rows } = recipe("public-api", "entry=packages/kit/src/index.ts");

    expect(column(rows, "name").sort()).toEqual(names);
    const own = rows.find((row) => row["name"] === "own");
    expect(own?.["file_path"]).toBe("packages/kit/src/index.ts");
    const renamed = rows.find((row) => row["name"] === "renamed");
    expect(renamed?.["file_path"]).toBe("packages/kit/src/extra.ts");
  });

  it("takes the name or a subpath of a package", () => {
    expect(
      column(recipe("public-api", "entry=@scope/kit").rows, "name").sort(),
    ).toEqual(names);
    expect(
      column(recipe("public-api", "entry=@scope/kit/extra").rows, "name"),
    ).toEqual(["extra"]);
  });

  it("takes a subpath that a wildcard of the package covers", () => {
    const names = (entry: string) =>
      column(recipe("public-api", `entry=${entry}`).rows, "name");

    expect(names("@scope/kit/icons/home")).toEqual(["home"]);
    expect(names("@scope/kit/icons/nav/up")).toEqual(["up"]);
  });

  it("points at the export of a namespace, and shows a merged name as a value", () => {
    const file = "packages/kit/src/shapes.ts";
    const { rows } = recipe("public-api", `entry=${file}`);

    expect(
      rows.map((r) => [r["name"], r["kind"], r["file_path"], r["line_start"]]),
    ).toEqual([
      ["Merged", "value", file, 3],
      ["all", "re-export", file, 4],
    ]);
  });
});

describe("package-usage", () => {
  it("lists the libraries, not built-ins or own packages", () => {
    expect(column(recipe("package-usage").rows, "package").sort()).toEqual([
      "@acme/tool",
      "express",
      "lodash",
      "zod",
    ]);
  });

  it("lists the names taken from one library", () => {
    const { rows } = recipe("package-usage", "package=zod");

    expect(column(rows, "name").sort()).toEqual(["*", "ZodError", "z"]);
  });
});

describe("a recipe without a file column", () => {
  it("answers with --changed-since too", () => {
    const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    const git = (...args: string[]) => {
      const { exitCode, stderr } = Bun.spawnSync(
        ["git", ...identity, "-c", "commit.gpgsign=false", ...args],
        { cwd: root, env: fixtureGitEnv() },
      );
      if (exitCode !== 0) throw new Error(stderr.toString());
    };
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "start");
    codemap("--full", "--with-clones");
    for (const flags of [
      ["package-usage"],
      ["copies-of-file", "--params", "target=src/first.ts"],
    ]) {
      const { out } = codemap(
        "query",
        "--json",
        "--changed-since",
        "HEAD",
        "--recipe",
        ...flags,
      );
      expect(JSON.parse(out)).not.toEqual([]);
    }
  });
});

describe("importers-of-file", () => {
  it("lists who imports a file and which names", () => {
    const { rows } = recipe(
      "importers-of-file",
      "target=packages/kit/src/a.ts",
    );

    expect(rows.map((row) => [row["file_path"], row["kind"]])).toEqual([
      ["packages/kit/src/index.ts", "re-export"],
      ["src/server.ts", "import"],
    ]);
    expect(rows[1]!["names"]).toBe("a");
    expect(
      column(recipe("importers-of-file", "target=src/lazy.ts").rows, "kind"),
    ).toEqual(["dynamic"]);
  });
});

describe("copies-of-file", () => {
  it("lists where else the code of a file is", () => {
    const { rows } = recipe("copies-of-file", "target=src/first.ts");

    expect(column(rows, "copy_file")).toEqual(["src/second.ts"]);
  });

  it("says when copied-code detection is off", () => {
    write(".codemap/config.json", '{ "clones": { "enabled": false } }');
    try {
      const { rows, err } = recipe("copies-of-file", "target=src/first.ts");

      expect(rows).toEqual([]);
      expect(err).toContain("Copied-code detection is off");
    } finally {
      rmSync(join(root, ".codemap/config.json"));
      codemap("--full", "--with-clones");
    }
  });
});

describe("instrumentation files of Next.js", () => {
  it("are entry files at the root of the app and in src", () => {
    const { rows } = recipe("unimported-exports", "row_limit=-1");
    const entry = (file: string) =>
      rows.find((row) => row["file_path"] === file)?.["is_entry_file"];

    expect([
      entry("instrumentation.ts"),
      entry("src/instrumentation-client.ts"),
      entry("src/lib/instrumentation.ts"),
    ]).toEqual([1, 1, 0]);
  });
});

describe("an import with a query", () => {
  it("leads to the file", () => {
    for (const file of ["sheet", "thread", "queries-again"]) {
      const { rows } = recipe("importers-of-file", `target=src/${file}.ts`);
      expect({ file, found: column(rows, "file_path") }).toEqual({
        file,
        found: ["src/queries.ts"],
      });
    }
  });
});

describe("files that codemap does not read", () => {
  it("make every no-caller list say that it is unsafe", () => {
    write("src/App.vue", '<script setup>import "./orphan";</script>');
    write("docs/page.mdx", 'import { a } from "../src/a";', "# Page");
    write("docs/plain.mdx", "# No imports");
    try {
      for (const id of [
        "unimported-exports",
        "exported-functions-without-callers",
      ]) {
        const { err } = recipe(id);
        expect(err).toContain("This list is unsafe");
        expect(err).toContain("1 .mdx file and 1 .vue file aren't read");
      }
    } finally {
      rmSync(join(root, "src/App.vue"));
      rmSync(join(root, "docs"), { recursive: true });
    }
    expect(recipe("unimported-exports").err).not.toContain("aren't read");
  });
});
