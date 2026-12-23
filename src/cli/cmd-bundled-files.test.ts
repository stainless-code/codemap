import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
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

const minified = (name: string) =>
  `/*! ${name} */\n${`var a=1;function b(){return a}`.repeat(300)}\n`;

const readable = (name: string) => `export const ${name} = 1;\n`.repeat(300);

const BUNDLED: Record<string, string> = {
  ".yarn/releases/yarn-4.0.0.cjs": "module.exports = 1;\n",
  ".pnp.cjs": "module.exports = 2;\n",
  ".pnp.loader.mjs": "export default 3;\n",
  "public/lib.min.js": "var four = 4;\n",
  "public/theme.min.css": ".a { color: red; }\n",
  "public/embed.js": minified("embed"),
  "public/all.css": `${".a{color:red}".repeat(600)}\n`,
};

const KEPT: Record<string, string> = {
  ".yarn/plugins.ts": "export const plugin = 1;\n",
  "src/admin.js": readable("admin"),
  "src/short.js": `export const long = "${"x".repeat(900)}";\n`,
  "src/data.json": `[${"1,".repeat(3000)}1]\n`,
};

let root: string;

const write = (path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};

function codemap(...args: string[]): string {
  const proc = Bun.spawnSync([process.execPath, indexTs, ...args], {
    env: { ...process.env, CODEMAP_ROOT: root },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `codemap ${args.join(" ")} exited ${proc.exitCode}: ${proc.stderr.toString()}`,
    );
  }
  return proc.stdout.toString();
}

const git = (...args: string[]) => {
  const proc = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd: root, env: fixtureGitEnv() },
  );
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
};

const setting = (value: boolean) =>
  write(".codemap/config.json", JSON.stringify({ skipBundledFiles: value }));

const indexed = () =>
  (
    JSON.parse(
      codemap(
        "query",
        "--json",
        "SELECT path FROM files WHERE path NOT LIKE '.codemap/%' AND path NOT IN ('package.json', '.gitignore') ORDER BY path",
      ),
    ) as { path: string }[]
  ).map((row) => row.path);

const sorted = (...files: Record<string, string>[]) =>
  files.flatMap((set) => Object.keys(set)).sort();

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-bundled-")));
  write("package.json", "{}");
  for (const [path, text] of Object.entries(KEPT)) write(path, text);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const addBundled = () => {
  for (const [path, text] of Object.entries(BUNDLED)) write(path, text);
};

describe.each([true, false])("bundled files, in Git: %p", (inGit) => {
  const commit = () => {
    if (!inGit) return;
    git("add", "-A");
    git("commit", "-q", "-m", "c");
  };
  beforeEach(() => {
    if (inGit) git("init", "-q");
    commit();
  });

  it("are left out of a full index, which says how many", () => {
    addBundled();
    commit();

    const out = codemap("--full");

    expect(out).toContain("Left out 7 bundled or minified files");
    expect(indexed()).toEqual(sorted(KEPT));
  }, 60_000);

  it("are left out of a later run", () => {
    codemap("--full");
    addBundled();
    commit();

    codemap();

    expect(indexed()).toEqual(sorted(KEPT));
  }, 60_000);

  it("leave the index when a file is minified later", () => {
    codemap("--full");
    write("src/admin.js", minified("admin"));
    commit();

    codemap();

    expect(indexed()).toEqual(
      sorted(KEPT).filter((path) => path !== "src/admin.js"),
    );
  }, 60_000);

  it("are indexed with the setting off, and leave with the next run when it is on", () => {
    addBundled();
    setting(false);
    commit();
    codemap("--full");
    expect(indexed()).toEqual(sorted(KEPT, BUNDLED));

    setting(true);
    codemap();

    expect(indexed()).toEqual(sorted(KEPT));
  }, 60_000);
});

describe("bundled files and the watcher", () => {
  it("are left out, also when a file is minified later", async () => {
    write(".codemap/config.json", '{ "autoIndex": false }');
    codemap("--full");
    const watcher = spawn(
      process.execPath,
      [indexTs, "--root", root, "watch", "--debounce", "50"],
      { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
    );
    let log = "";
    watcher.stdout.on("data", (chunk) => (log += chunk));
    watcher.stderr.on("data", (chunk) => (log += chunk));
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 100 && !done(); i++) await Bun.sleep(100);
      expect({ done: done(), log }).toEqual({ done: true, log });
    };
    try {
      await until(() => /watching/i.test(log));
      addBundled();
      write("src/admin.js", minified("admin"));
      write("src/added.ts", "export const added = 1;\n");

      const expected = [...sorted(KEPT), "src/added.ts"]
        .filter((path) => path !== "src/admin.js")
        .sort();
      await until(() => indexed().join() === expected.join());
      await Bun.sleep(300);
      expect(indexed()).toEqual(expected);
    } finally {
      watcher.kill("SIGKILL");
    }
  }, 60_000);
});
