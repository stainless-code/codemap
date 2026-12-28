import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";

import {
  commitProjectFiles,
  deterministicGitEnv,
  gitRun,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { serverClients } from "../test-helpers/server-clients";
import { tempDirs } from "../test-helpers/temp-dirs";

const CLI = join(import.meta.dir, "../index.ts");
const TIMEOUT = 60_000;
const tempDir = tempDirs();
const { startMcp, startHttp } = serverClients();

const EXAMPLE = {
  "one.ts":
    'import { two } from "./packages/x/two";\nexport const one = two();\n',
  "packages/x/two.ts": "export function two() {\n  return 2;\n}\n",
};

function folder(): string {
  return realpathSync.native(tempDir("codemap-project-root-"));
}

function repository(files: Record<string, string> = EXAMPLE): string {
  const root = folder();
  initGitRepository(root);
  commitProjectFiles(root, "start", files);
  return root;
}

function run(
  cwd: string,
  args: string[],
  {
    env = {},
    stdin = "",
  }: { env?: Record<string, string>; stdin?: string } = {},
) {
  const { CODEMAP_ROOT: _, ...inherited } = deterministicGitEnv();
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    [process.execPath, CLI, ...args],
    { cwd, env: { ...inherited, ...env }, stdin: Buffer.from(stdin) },
  );
  return {
    exitCode,
    stdout: stdout.toString(),
    stderr: stderr.toString(),
  };
}

function json(...args: Parameters<typeof run>) {
  const { stdout, stderr } = run(...args);
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error(`no JSON: ${stdout}\n${stderr}`);
  }
}

function rootSeenFrom(
  cwd: string,
  args: string[] = [],
  env?: Record<string, string>,
): string {
  const { project } = json(cwd, [...args, "context", "--compact"], { env });
  return project.root;
}

function indexesIn(root: string): string[] {
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith("index.db"))
    .map((path) => path.replaceAll("\\", "/"))
    .sort();
}

const CALLERS_OF_TWO = {
  recipe: "find-call-sites",
  params: { callee: "two" },
};
const callerFiles = (rows: { file_path: string }[]) =>
  rows.map(({ file_path }) => file_path);

describe("the example of issue #769 has the same answer from both folders", () => {
  test(
    "on the command line, with the project on stderr and no second index",
    () => {
      const root = repository();
      const args = "query --json --recipe find-call-sites --params callee=two";
      const fromRoot = run(root, args.split(" "));
      const fromX = run(join(root, "packages/x"), args.split(" "));

      expect(callerFiles(JSON.parse(fromRoot.stdout))).toEqual(["one.ts"]);
      expect(fromX.stdout).toBe(fromRoot.stdout);
      expect(fromRoot.stderr).not.toContain("the project is");
      const line = `codemap: the project is ${root}. For this folder alone, add --root .\n`;
      expect(fromX.stderr.split(line)).toHaveLength(2);
      expect(indexesIn(root)).toEqual([".codemap/index.db"]);
    },
    TIMEOUT,
  );

  test(
    "over MCP, whose start text names the project",
    async () => {
      const root = repository();
      const fromX = await startMcp({ cwd: join(root, "packages/x") });
      const rows = JSON.parse(await fromX("query_recipe", CALLERS_OF_TWO));
      expect(callerFiles(rows.rows ?? rows)).toEqual(["one.ts"]);
      expect(fromX.instructions).toStartWith(
        `The project is ${root}, a folder`,
      );
      const { project } = JSON.parse(await fromX("context", { compact: true }));
      expect(project.root).toBe(root);

      const fromRoot = await startMcp({ cwd: root });
      expect(fromRoot.instructions).toStartWith("# Codemap");
      expect(indexesIn(root)).toEqual([".codemap/index.db"]);
    },
    TIMEOUT,
  );

  test(
    "over HTTP, whose first line names the project",
    async () => {
      const root = repository();
      const fromX = await startHttp({ cwd: join(root, "packages/x") });
      const rows = JSON.parse(await fromX("query_recipe", CALLERS_OF_TWO));
      expect(callerFiles(rows.rows ?? rows)).toEqual(["one.ts"]);
      expect(fromX.stderr()).toStartWith(`codemap: the project is ${root}.`);
      const { project } = JSON.parse(await fromX("context", { compact: true }));
      expect(project.root).toBe(root);
      expect(indexesIn(root)).toEqual([".codemap/index.db"]);
    },
    TIMEOUT,
  );
});

describe("which folder is the project", () => {
  test(
    "--root wins over CODEMAP_ROOT, which wins over the project around",
    () => {
      const root = repository();
      const x = join(root, "packages/x");
      const other = folder();
      expect(rootSeenFrom(x, [], { CODEMAP_ROOT: other })).toBe(other);
      expect(rootSeenFrom(x, ["--root", "."], { CODEMAP_ROOT: other })).toBe(x);
      expect(run(x, ["--root", ".", "schema"]).stderr).not.toContain(
        "the project is",
      );
    },
    TIMEOUT,
  );

  const DEEP = { ...EXAMPLE, "packages/x/src/deep/a.ts": "" };

  test.each([
    ["an index", ".codemap/index.db", ""],
    ["a config", ".codemap/config.json", "{}"],
  ])(
    "a package with a config is the project, below a folder with %s",
    (_, file, text) => {
      const root = repository({
        ...DEEP,
        [file]: text,
        "packages/x/.codemap/config.json": "{}",
      });
      const x = join(root, "packages/x");
      expect(rootSeenFrom(join(x, "src/deep"))).toBe(x);
      expect(rootSeenFrom(join(root, "packages"))).toBe(root);
    },
    TIMEOUT,
  );

  test(
    "a package indexed alone is the project",
    () => {
      const x = join(repository(DEEP), "packages/x");
      run(x, ["--root", "."]);
      expect(rootSeenFrom(x)).toBe(x);
      expect(rootSeenFrom(join(x, "src/deep"))).toBe(x);
    },
    TIMEOUT,
  );

  test.each(["an index", "a config"])(
    "an index left behind in a subfolder is not used below %s",
    (above) => {
      const root = repository(DEEP);
      const x = join(root, "packages/x");
      run(x, ["--root", "."]);
      if (above === "an index") run(root, []);
      else writeProjectFiles(root, { ".codemap/config.json": "{}" });

      const { stdout } = run(x, [
        "query",
        "--json",
        "-r",
        "find-call-sites",
        "--params",
        "callee=two",
      ]);
      expect(callerFiles(JSON.parse(stdout))).toEqual(["one.ts"]);
      expect(rootSeenFrom(join(x, "src/deep"))).toBe(root);
    },
    TIMEOUT,
  );

  test(
    "a .codemap without index and config is no project",
    () => {
      const root = repository({
        ...EXAMPLE,
        "packages/x/.codemap/surfaces/a.json": "{}",
      });
      expect(rootSeenFrom(join(root, "packages/x"))).toBe(root);
    },
    TIMEOUT,
  );

  test(
    "a configured state folder counts instead of .codemap",
    () => {
      const root = repository({
        ...EXAMPLE,
        ".codemap/config.json": "{}",
        "packages/.state/config.json": "{}",
      });
      const x = join(root, "packages/x");
      const packages = join(root, "packages");
      expect(rootSeenFrom(x, ["--state-dir", ".state"])).toBe(packages);
      expect(rootSeenFrom(x, [], { CODEMAP_STATE_DIR: ".state" })).toBe(
        packages,
      );
      const elsewhere = folder();
      for (const indexes of [0, 1]) {
        expect(indexesIn(elsewhere)).toHaveLength(indexes);
        expect(rootSeenFrom(x, ["--state-dir", elsewhere])).toBe(root);
      }
      writeProjectFiles(elsewhere, { "config.json": "{}" });
      expect(rootSeenFrom(x, ["--state-dir", elsewhere])).toBe(root);
    },
    TIMEOUT,
  );

  test(
    "a worktree, a submodule and a repository in a repository have their own root",
    () => {
      const root = repository({ ...EXAMPLE, ".codemap/config.json": "{}" });

      const worktree = join(root, "trees/feature");
      gitRun(root, "worktree", "add", "-q", worktree);
      expect(rootSeenFrom(join(worktree, "packages/x"))).toBe(worktree);

      const inner = join(root, "inner");
      mkdirSync(inner);
      initGitRepository(inner);
      commitProjectFiles(inner, "start", { "src/a.ts": "" });
      expect(rootSeenFrom(join(inner, "src"))).toBe(inner);

      gitRun(
        root,
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "-q",
        repository({ "src/b.ts": "" }),
        "sub",
      );
      expect(rootSeenFrom(join(root, "sub/src"))).toBe(join(root, "sub"));
    },
    TIMEOUT,
  );

  test(
    "without Git, the current folder is the project",
    () => {
      const root = folder();
      writeProjectFiles(root, { ...EXAMPLE, ".codemap/config.json": "{}" });
      const x = join(root, "packages/x");
      expect(rootSeenFrom(x)).toBe(x);
    },
    TIMEOUT,
  );

  test(
    "a folder where Git tracks nothing, such as a project in a home folder with dotfiles, stays the project",
    () => {
      const home = repository({ ".bashrc": "" });
      writeProjectFiles(home, { "work/app/a.ts": "export const a = 1;\n" });
      const app = join(home, "work/app");
      expect(rootSeenFrom(app)).toBe(app);
    },
    TIMEOUT,
  );

  test(
    "createCodemap() without a root finds it too",
    () => {
      const root = repository();
      const api = JSON.stringify(join(import.meta.dir, "../api.ts"));
      const script = `import { createCodemap } from ${api};
        console.log((await createCodemap()).root);`;
      writeProjectFiles(root, { "packages/x/ask.ts": script });
      const ask = (env: Record<string, string>) =>
        Bun.spawnSync([process.execPath, "ask.ts"], {
          cwd: join(root, "packages/x"),
          env: { ...deterministicGitEnv(), CODEMAP_ROOT: "", ...env },
        })
          .stdout.toString()
          .trim();
      expect(ask({})).toBe(root);

      writeProjectFiles(root, { "packages/.state/config.json": "{}" });
      expect(ask({ CODEMAP_STATE_DIR: ".state" })).toBe(join(root, "packages"));
    },
    TIMEOUT,
  );

  test(
    "many tracked files are enough to take the repository",
    () => {
      const names = Array.from({ length: 500 }, (_, i) => `many/file-${i}.ts`);
      const root = repository(Object.fromEntries(names.map((n) => [n, ""])));
      expect(rootSeenFrom(join(root, "many"))).toBe(root);
    },
    TIMEOUT,
  );

  test(
    "a current folder behind a link belongs to the project it leads to",
    () => {
      const root = repository();
      const link = join(folder(), "link");
      const type = process.platform === "win32" ? "junction" : "dir";
      symlinkSync(join(root, "packages/x"), link, type);
      const { path } = json(link, ["file", "two.ts"]);
      expect(path).toBe("packages/x/two.ts");
    },
    TIMEOUT,
  );

  test(
    "commands that answer nothing about the project don't name it",
    () => {
      const x = join(repository(), "packages/x");
      for (const args of [["--help"], ["--version"], ["show", "-h"], ["skill"]])
        expect(run(x, args).stderr).toBe("");
      expect(run(x, ["search", "--", "--help"]).stderr).toContain(
        "the project is",
      );
    },
    TIMEOUT,
  );

  test(
    "`agents install` writes to the project, --dir counts from the current folder",
    () => {
      const root = repository();
      const x = join(root, "packages/x");
      expect(run(x, ["agents", "install"]).stderr).toContain(root);
      expect(existsSync(join(root, ".agents/skills/codemap/SKILL.md"))).toBe(
        true,
      );
      expect(run(x, ["agents", "status"]).exitCode).toBe(0);
      expect(run(root, ["agents", "status"]).exitCode).toBe(0);

      run(x, ["agents", "install", "--dir", "skills"]);
      expect(readdirSync(x).sort()).toEqual(["skills", "two.ts"]);
    },
    TIMEOUT,
  );
});

describe("paths typed in a subfolder", () => {
  const FILES = {
    "package.json": '{ "name": "root" }',
    "src/a.ts": "export function same() {}\nexport const oldRoot = 1;\n",
    "src/a.test.ts": 'import { same } from "./a";\nsame();\n',
    "src/only-root.ts": "export function onlyRoot() {}\n",
    "packages/x/src/a.ts":
      "export function same() {}\nexport const needle = 1;\n",
    "packages/x/src/a.test.ts": 'import { same } from "./a";\nsame();\n',
    "packages/x/src/gone.ts": "export const gone = 1;\n",
    "packages/x/src/gone.test.ts":
      'import { gone } from "./gone";\nexport const seen = gone;\n',
  };
  const PATHS = {
    typed: "src/a.ts",
    copied: "packages/x/src/a.ts",
    absolute: "",
  };

  function setUp(files: Record<string, string> = FILES) {
    const root = repository(files);
    return { root, x: join(root, "packages/x") };
  }

  test(
    "show, impact, explore, file, search, query and find-text read them",
    () => {
      const { root, x } = setUp();
      PATHS.absolute = join(x, "src/a.ts");
      const inX = "packages/x/src/a.ts";
      for (const path of Object.values(PATHS)) {
        const { matches } = json(x, ["show", "same", "--in", path, "--json"]);
        expect(callerFiles(matches)).toEqual([inX]);
        expect(json(x, ["file", path]).path).toBe(inX);
        expect(
          json(x, ["impact", "same", "--in", path, "--json"]).target,
        ).toMatchObject({ matched_in: [inX] });
        expect(
          JSON.stringify(json(x, ["explore", "same", "--in", path])),
        ).not.toContain('"src/a.ts"');
        const query = `name:same path:"${path}"`;
        const found = json(x, ["show", "--query", query, "--json"]);
        expect(callerFiles(found.matches)).toEqual([inX]);
      }
      expect(json(x, ["impact", "src/a.ts", "--json"]).target.name).toBe(inX);
      expect(json(x, ["impact", "same", "--json"]).target.kind).toBe("symbol");
      expect(json(x, ["file", "src/only-root.ts"]).path).toBe(
        "src/only-root.ts",
      );
      expect(json(x, ["file", "../../src/a.ts"]).path).toBe("src/a.ts");

      const files = (args: string[]) =>
        new Set(callerFiles(json(x, ["query", "--json", ...args])));
      const hits = "SELECT file_path FROM hits";
      const xFiles = new Set([inX, "packages/x/src/a.test.ts"]);
      for (const place of ["src", "src/", "src/*.ts", "."]) {
        expect(files(["--text", "same", "--in", place, hits])).toEqual(xFiles);
        const params = `text=same,in=${place}`;
        expect(files(["-r", "find-text", "--params", params])).toEqual(xFiles);
        const { stdout } = run(x, ["search", "same", "--in", place]);
        expect(stdout).toContain(inX);
        expect(stdout).not.toMatch(/^src\/a\.ts/m);
      }
      expect(files(["--text", "same", "--in", "*.ts", hits]).size).toBe(4);
      expect(run(root, ["search", "same", "--in", "src"]).stdout).not.toContain(
        "packages/x",
      );
    },
    TIMEOUT * 2,
  );

  test(
    "recipe parameters are read, names and defaults stay",
    () => {
      const { x } = setUp();
      const rows = (id: string, params: string) =>
        json(x, ["query", "--json", "-r", id, "--params", params]);
      const importers = rows("importers-of-file", "target=src/a.ts");
      expect(JSON.stringify(importers)).toContain("packages/x/src/a.test.ts");
      expect(JSON.stringify(importers)).not.toContain('"src/a.test.ts"');
      for (const prefix of ["src/", "src/a", "packages/x/src/"]) {
        const calls = rows(
          "find-call-sites",
          `callee=same,path_prefix=${prefix}`,
        );
        expect(callerFiles(calls)).toEqual(["packages/x/src/a.test.ts"]);
      }
      expect(rows("find-call-sites", "callee=same")).toHaveLength(2);
      const imports = rows(
        "find-import-sites",
        "imported_name=same,module=./a",
      );
      expect(imports).toHaveLength(2);
    },
    TIMEOUT,
  );

  test(
    "affected reads arguments and a pipe, also deleted files",
    () => {
      const { root, x } = setUp();
      const tests = (args: string[], stdin?: string, cwd = x) =>
        json(cwd, ["affected", "--json", ...args], { stdin }).map(
          ({ test_path }: { test_path: string }) => test_path,
        );
      const inX = ["packages/x/src/a.test.ts"];
      expect(tests(["src/a.ts"])).toEqual(inX);
      expect(tests(["packages/x/src/a.ts"])).toEqual(inX);
      expect(tests(["../../src/a.ts"])).toEqual(["src/a.test.ts"]);

      const inRoot = ["src/a.test.ts"];
      writeProjectFiles(root, { "src/a.ts": "export function same() {}\n" });
      const changed = gitRun(root, "diff", "--name-only");
      expect(changed).toBe("src/a.ts");
      expect(tests(["--stdin"], changed)).toEqual(inRoot);
      expect(tests(["--stdin"], "packages/x/src/a.ts\n")).toEqual(inX);
      expect(tests(["--stdin"], "a.ts\n", join(x, "src"))).toEqual(inX);
      gitRun(root, "checkout", "-q", "src/a.ts");

      gitRun(root, "rm", "-q", "packages/x/src/gone.ts");
      const gone = ["packages/x/src/gone.test.ts"];
      expect(tests(["src/gone.ts"])).toEqual(gone);
      const diff = gitRun(root, "diff", "--name-only", "HEAD");
      expect(diff).toBe("packages/x/src/gone.ts");
      expect(tests(["--stdin"], diff)).toEqual(gone);
      expect(tests([])).toEqual(gone);
    },
    TIMEOUT,
  );

  test(
    "--files indexes them",
    () => {
      const { root, x } = setUp();
      run(x, []);
      writeProjectFiles(root, {
        "packages/x/src/a.ts": "export const fromX = 1;\n",
        "src/a.ts": "export const fromRoot = 1;\n",
      });
      run(x, ["--files", "src/a.ts"]);
      const names = json(x, [
        "query",
        "--json",
        "--no-auto-index",
        "SELECT name FROM symbols WHERE name LIKE 'from%'",
      ]);
      expect(names).toEqual([{ name: "fromX" }]);
    },
    TIMEOUT,
  );

  test(
    "rename and apply read where a name is defined and the file with rows",
    () => {
      const { root, x } = setUp();
      const renamed = run(
        x,
        "rename same other --define-in src/a.ts --yes --json".split(" "),
      );
      expect(renamed.exitCode, renamed.stderr + renamed.stdout).toBe(0);
      expect(readFileSync(join(x, "src/a.ts"), "utf8")).toContain("other()");
      expect(readFileSync(join(root, "src/a.ts"), "utf8")).toContain("same()");

      const row = {
        file_path: "src/a.ts",
        line_start: 2,
        before_pattern: "oldRoot",
        after_pattern: "newRoot",
      };
      writeProjectFiles(x, { "rows.json": JSON.stringify([row]) });
      const applied = run(x, ["apply", "--rows", "rows.json", "--yes"]);
      expect(applied.exitCode, applied.stderr).toBe(0);
      expect(readFileSync(join(root, "src/a.ts"), "utf8")).toContain("newRoot");
    },
    TIMEOUT,
  );

  test(
    "files to open and to write are read from there too",
    () => {
      const { root, x } = setUp();
      const surface = run(
        x,
        "query --json -r find-export-sites --params name=needle --surface out.json".split(
          " ",
        ),
      );
      expect(surface.exitCode, surface.stderr).toBe(0);
      expect(existsSync(join(x, "out.json"))).toBe(true);
      const { signals, rows } = JSON.parse(
        readFileSync(join(x, "out.json"), "utf8"),
      );
      const [{ signal_id }] = signals ?? rows;
      writeProjectFiles(root, {
        "packages/x/report.md": `[codemap:${signal_id}]`,
        "docs/report.md": `[codemap:${signal_id}]`,
        "report.md": "cites nothing",
        "packages/x/batch.json": '{"statements":["SELECT 1 AS n"]}',
        "packages/x/other.json": '{"include":["src/only-root.ts"]}',
        "packages/x/lcov.info":
          "SF:packages/x/src/a.ts\nDA:1,1\nend_of_record\n",
      });
      for (const doc of ["report.md", "docs/report.md"]) {
        const args = ["verify", "--surface", "out.json", "--doc", doc];
        expect(run(x, args).exitCode).toBe(0);
      }
      expect(json(x, ["query", "batch", "--file", "batch.json"])).toEqual([
        [{ n: 1 }],
      ]);
      expect(
        json(x, ["ingest-coverage", "lcov.info", "--json"]).ingested.files,
      ).toBe(1);

      writeProjectFiles(x, {
        "changes.json": run(x, ["changes", "--json"]).stdout,
      });
      const comment = run(x, ["pr-comment", "changes.json"]);
      expect(comment.exitCode, comment.stderr).toBe(0);
      const { project } = json(
        x,
        "--config other.json context --compact".split(" "),
      );
      expect(project.file_count).toBe(1);
    },
    TIMEOUT,
  );
});
