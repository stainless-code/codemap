import { describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { fixtureGitEnv } from "../test-helpers/git-env";
import { tempDirs } from "../test-helpers/temp-dirs";

const indexTs = join(import.meta.dir, "..", "index.ts");
const makeFolder = tempDirs();

function run(root: string, command: string[]) {
  const result = Bun.spawnSync(command, {
    cwd: root,
    env: fixtureGitEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

const codemap = (root: string, ...args: string[]) =>
  run(root, [process.execPath, indexTs, "--root", root, ...args]);

function write(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

function repository(files: Record<string, string>): string {
  const root = makeFolder("codemap-index-files-");
  write(root, files);
  for (const args of [
    ["init", "-q"],
    ["add", "-A"],
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-qm",
      "init",
    ],
  ]) {
    expect(run(root, ["git", ...args]).exitCode).toBe(0);
  }
  return root;
}

function column(root: string, sql: string): unknown[] {
  const result = codemap(root, "query", "--json", "--no-auto-index", sql);
  expect(result.exitCode).toBe(0);
  return (JSON.parse(result.stdout) as Record<string, unknown>[]).map(
    (row) => Object.values(row)[0],
  );
}

const symbols = (root: string) =>
  column(root, "SELECT name FROM symbols ORDER BY name");
const files = (root: string) =>
  column(root, "SELECT path || ' ' || language FROM files ORDER BY path");

describe("codemap --files", () => {
  it("indexes a file of the project given by its absolute path", () => {
    const root = repository({ "src/a.ts": "export function before() {}" });
    expect(codemap(root, "--full").exitCode).toBe(0);
    write(root, { "src/a.ts": "export function after() {}" });

    expect(codemap(root, "--files", join(root, "src/a.ts")).exitCode).toBe(0);

    expect(symbols(root)).toEqual(["after"]);
  });

  it("indexes a file of a subfolder project given by its repository-relative path", () => {
    const root = repository({
      "apps/web/src/a.ts": "export function before() {}",
      "apps/api/src/b.ts": "export function other() {}",
    });
    const web = join(root, "apps", "web");
    expect(codemap(web, "--full").exitCode).toBe(0);
    write(root, { "apps/web/src/a.ts": "export function after() {}" });

    const result = codemap(web, "--files", "apps/web/src/a.ts");

    expect(result.exitCode).toBe(0);
    expect(symbols(web)).toEqual(["after"]);
  });

  it("exits 0 and indexes nothing when no --files path belongs to the project", () => {
    const root = repository({
      "apps/web/src/a.ts": "export function before() {}",
      "apps/api/src/b.ts": "export function other() {}",
    });
    const web = join(root, "apps", "web");
    expect(codemap(web, "--full").exitCode).toBe(0);

    const result = codemap(web, "--files", "apps/api/src/b.ts");

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("none of the paths belongs to the project");
    expect(result.stderr).toContain("nothing was indexed");
    expect(result.stdout).not.toContain("Targeted reindex");
    expect(symbols(web)).toEqual(["before"]);
  });

  it("summarizes other-package paths in a mixed --files list instead of warning per path", () => {
    const root = repository({
      "apps/web/src/a.ts": "export function before() {}",
      "apps/api/src/b.ts": "export function other() {}",
      "packages/ui/src/c.ts": "export function third() {}",
    });
    const web = join(root, "apps", "web");
    expect(codemap(web, "--full").exitCode).toBe(0);
    write(root, { "apps/web/src/a.ts": "export function after() {}" });

    const result = codemap(
      web,
      "--files",
      "apps/web/src/a.ts",
      "apps/api/src/b.ts",
      "packages/ui/src/c.ts",
    );

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(
      "--files: skipped 2 path(s) outside this project",
    );
    expect(result.stderr).not.toContain("apps/api/src/b.ts");
    expect(result.stderr).not.toContain("packages/ui/src/c.ts");
    expect(symbols(web)).toEqual(["after"]);
  });

  it("exits 0 when the only --files path is a deleted file that was never indexed", () => {
    const root = repository({
      "apps/web/src/a.ts": "export function before() {}",
    });
    const web = join(root, "apps", "web");
    expect(codemap(web, "--full").exitCode).toBe(0);

    const result = codemap(web, "--files", "apps/web/src/gone.ts");

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("nothing was indexed");
    expect(result.stdout).not.toContain("Targeted reindex");
  });

  it("removes a deleted indexed file named by --files", () => {
    const root = repository({ "src/a.ts": "export function aSym() {}" });
    expect(codemap(root, "--full").exitCode).toBe(0);
    rmSync(join(root, "src", "a.ts"));

    const result = codemap(root, "--files", "src/a.ts");

    expect(result.exitCode).toBe(0);
    expect(files(root)).toEqual([]);
  });

  it("warns about an unmatched --files path and indexes the rest", () => {
    const root = repository({
      "apps/web/src/a.ts": "export function before() {}",
    });
    const web = join(root, "apps", "web");
    expect(codemap(web, "--full").exitCode).toBe(0);
    write(root, { "apps/web/src/a.ts": "export function after() {}" });

    const result = codemap(
      web,
      "--files",
      "apps/web/src/a.ts",
      "apps/web/src/gone.ts",
    );

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(
      'no project file matches "apps/web/src/gone.ts"',
    );
    expect(symbols(web)).toEqual(["after"]);
  });

  it("says that a path leads out of the project, and changes nothing", () => {
    const root = repository({ "src/a.ts": "export function before() {}" });
    expect(codemap(root, "--full").exitCode).toBe(0);
    write(root, { "src/a.ts": "export function after() {}" });
    const outside = join(tmpdir(), "elsewhere.ts");

    for (const path of [outside, "../elsewhere.ts", "."]) {
      const result = codemap(root, "--files", "src/a.ts", path);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(
        `"${path}" is not a file inside the project`,
      );
    }

    expect(symbols(root)).toEqual(["before"]);
  });

  it("says that a folder is not a file", () => {
    const root = repository({ "src/a.ts": "export function before() {}" });
    expect(codemap(root, "--full").exitCode).toBe(0);

    const result = codemap(root, "--files", "src");

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('"src" is a folder, not a file');
  });

  it.skipIf(process.platform === "win32")(
    "says that a file named like a folder can't be read",
    () => {
      const root = repository({ "src/a.ts": "export function before() {}" });
      expect(codemap(root, "--full").exitCode).toBe(0);

      const result = codemap(root, "--files", "src/a.ts/");

      expect(result.exitCode).toBe(1);
      expect(result.stderr.trim()).toBe(
        'codemap: "src/a.ts/" can\'t be read (ENOTDIR). Name the files to index.',
      );
    },
  );

  it("indexes a changed file once when it is given twice", () => {
    const root = repository({ "src/a.ts": "export function before() {}" });
    expect(codemap(root, "--full").exitCode).toBe(0);
    write(root, { "src/a.ts": "export function after() {}" });

    const result = codemap(
      root,
      "--files",
      "src/a.ts",
      "src/a.ts",
      "./src/a.ts",
      join(root, "src/a.ts"),
    );

    expect(result.exitCode).toBe(0);
    expect(symbols(root)).toEqual(["after"]);
  });

  it("knows the language of an upper-case extension", () => {
    const root = repository({ "src/B.TS": "export function b() {}" });
    expect(codemap(root, "--full").exitCode).toBe(0);
    const result = codemap(root, "--files", "src/B.TS");
    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toContain("non-standard extension");
    expect(files(root)).toEqual(["src/B.TS ts"]);
  });
});

describe("files with an upper-case extension", () => {
  const upperCase = {
    "src/B.TS": "export function b() {}",
    "src/C.Tsx": "export function c() {}",
    "styles/D.CSS": ".d { color: red }",
  };
  const indexed = ["src/B.TS ts", "src/C.Tsx tsx", "styles/D.CSS css"];

  it("are in a full index, and stay in the next runs", () => {
    const root = repository(upperCase);
    expect(codemap(root, "--full").exitCode).toBe(0);
    expect(files(root)).toEqual(indexed);

    write(root, { "src/E.MTS": "export function e() {}" });
    expect(codemap(root).exitCode).toBe(0);
    expect(symbols(root)).toEqual(["b", "c", "e"]);

    expect(codemap(root, "--full").exitCode).toBe(0);
    expect(symbols(root)).toEqual(["b", "c", "e"]);
  });

  it("are in a full index of a folder without Git", () => {
    const root = makeFolder("codemap-index-files-");
    write(root, upperCase);
    expect(codemap(root, "--full").exitCode).toBe(0);
    expect(files(root)).toEqual(indexed);
  });

  it("follow the spelling of an own include pattern", () => {
    const root = repository({
      ...upperCase,
      "src/a.ts": "export function a() {}",
      ".codemap/config.json": '{ "include": ["**/*.ts"] }',
    });
    for (const args of [["--full"], []]) {
      write(root, { "src/F.TS": `export function f${args.length}() {}` });
      expect(codemap(root, ...args).exitCode).toBe(0);
      expect(files(root)).toEqual(["src/a.ts ts"]);
    }
  });
});

describe("paths handed to a subfolder project", () => {
  it("file accepts repository-relative and absolute paths", () => {
    const root = repository({
      "apps/web/src/a.ts": "export function aSym() {}",
    });
    const web = join(root, "apps", "web");
    expect(codemap(web, "--full").exitCode).toBe(0);

    const byRepoPath = codemap(web, "file", "apps/web/src/a.ts");
    expect(byRepoPath.exitCode).toBe(0);
    expect(JSON.parse(byRepoPath.stdout).path).toBe("src/a.ts");

    const byAbsolute = codemap(web, "file", join(web, "src", "a.ts"));
    expect(byAbsolute.exitCode).toBe(0);
    expect(JSON.parse(byAbsolute.stdout).path).toBe("src/a.ts");
  });

  it("show --in accepts a repository-relative path", () => {
    const root = repository({
      "apps/web/src/a.ts": "export function aSym() {}",
    });
    const web = join(root, "apps", "web");
    expect(codemap(web, "--full").exitCode).toBe(0);

    const result = codemap(
      web,
      "show",
      "aSym",
      "--in",
      "apps/web/src/a.ts",
      "--json",
    );

    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(
      payload.matches.map((m: { file_path: string }) => m.file_path),
    ).toEqual(["src/a.ts"]);
  });
});
