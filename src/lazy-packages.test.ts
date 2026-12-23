import { beforeAll, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { tempDirs } from "./test-helpers/temp-dirs";

const tempDir = tempDirs();
const repository = join(import.meta.dir, "..");
/** An installation of codemap whose packages can be taken away. */
let installation = "";

beforeAll(() => {
  installation = tempDir("codemap-installation-");
  cpSync(import.meta.dir, join(installation, "src"), {
    recursive: true,
    filter: (path) => !path.endsWith(".test.ts"),
  });
  for (const name of ["package.json", "templates"]) {
    cpSync(join(repository, name), join(installation, name), {
      recursive: true,
    });
  }
  mkdirSync(join(installation, "node_modules"));
  for (const name of readdirSync(join(repository, "node_modules"))) {
    if (!name.startsWith(".")) link(name);
  }
});

function link(name: string): void {
  symlinkSync(
    join(repository, "node_modules", name),
    join(installation, "node_modules", name),
    "junction",
  );
}

// More scripts than are parsed without a worker thread.
const SCRIPTS = 20;

test.each([
  ["oxc-parser", "ts", SCRIPTS],
  ["oxc-parser", "ts", 1],
  ["lightningcss", "css", 1],
  ["oxc-resolver", "ts", 1],
  ["tinyglobby", "ts", 1],
])(
  "without %s, a changed .%s file (%i) ends the run and leaves the index alone",
  (name, type, count) => {
    const root = tempDir("codemap-broken-installation-");
    const write = (text: string, extension = type, files = count) => {
      for (let i = 0; i < files; i++) {
        writeFileSync(join(root, `f${i}.${extension}`), text);
      }
    };
    const run = (...args: string[]) => {
      const { exitCode, stdout, stderr } = Bun.spawnSync(
        [process.execPath, join(installation, "src/cli-entry.ts"), ...args],
        { cwd: root, env: { ...process.env, CODEMAP_ROOT: root } },
      );
      return { exitCode, stdout: `${stdout}`, output: `${stdout}${stderr}` };
    };
    const names = () => {
      const sql =
        "SELECT name FROM symbols UNION SELECT name FROM css_variables ORDER BY 1";
      return run("query", "--no-auto-index", "--json", sql).stdout;
    };
    write('import "./f1";\nexport const before = 1;\n', "ts", SCRIPTS);
    write(":root { --before: 1px; }\n", "css", 1);
    expect(run("--full")).toMatchObject({ exitCode: 0 });
    const before = names();
    expect(before).toContain("before");
    expect(before).toContain("--before");

    write(
      type === "css"
        ? ":root { --after: 1px; }\n"
        : 'import "./f2";\nexport const after = 1;\n',
    );
    rmSync(join(installation, "node_modules", name));
    try {
      for (const args of [["--full"], [], ["show", "after"]]) {
        const { exitCode, output } = run(...args);
        expect([args, exitCode, output]).toEqual([
          args,
          1,
          expect.stringContaining(`Could not load the package "${name}"`),
        ]);
        // One clear line instead of a stack.
        expect(output).not.toMatch(/^\s+at /m);
      }
      expect(names()).toBe(before);
    } finally {
      link(name);
    }
    expect(run("show", "after").exitCode).toBe(type === "css" ? 1 : 0);
    expect(names()).toContain("after");
  },
  120_000,
);
