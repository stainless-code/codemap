import { afterAll, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const indexTs = join(import.meta.dir, "..", "index.ts");
const roots: string[] = [];
const ignoresCase = existsSync(
  join(import.meta.dir, "CMD-CASE-RENAME.TEST.TS"),
);

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function run(root: string, command: string, ...args: string[]): string {
  const proc = Bun.spawnSync([command, ...args], {
    cwd: root,
    env: process.env,
  });
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  return proc.stdout.toString();
}

function git(root: string, ...args: string[]): void {
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  run(root, "git", ...identity, ...args);
}

function codemap(root: string, ...args: string[]): string {
  return run(root, process.execPath, indexTs, "--root", root, ...args);
}

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function commit(root: string): void {
  git(root, "add", "-A");
  git(root, "commit", "-qm", "c", "--allow-empty");
}

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "codemap-case-"));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  write(root, ".gitignore", ".codemap/\nother/\n");
  for (const [path, content] of Object.entries(files)) {
    write(root, path, content);
  }
  commit(root);
  return root;
}

/** Rename in two steps, like a user or an editor has to. */
function rename(root: string, from: string, to: string): void {
  renameSync(join(root, from), join(root, `${from}-tmp`));
  renameSync(join(root, `${from}-tmp`), join(root, to));
}

function onDisk(root: string, folder = "src"): string[] {
  return readdirSync(join(root, folder))
    .flatMap((name) => {
      const path = `${folder}/${name}`;
      return statSync(join(root, path)).isDirectory()
        ? onDisk(root, path)
        : [path];
    })
    .sort();
}

const FILES = "SELECT path FROM files WHERE path LIKE 'src/%' ORDER BY path";
const EDGES =
  "SELECT from_path, to_path FROM dependencies ORDER BY from_path, to_path";
const CHURN = "SELECT file_path, commit_count FROM file_churn ORDER BY 1";

function answers(root: string, ...options: string[]) {
  const query = (sql: string) =>
    JSON.parse(codemap(root, "query", "--json", ...options, sql)) as object[];
  const files = query(FILES) as { path: string }[];
  return {
    files: files.map((row) => row.path),
    edges: query(EDGES),
    churn: query(CHURN),
  };
}

function expectDiskSpelling(root: string): void {
  const incremental = answers(root);
  expect(incremental.files).toEqual(onDisk(root));
  expect(incremental.edges).toHaveLength(2);
  codemap(root, "--state-dir", join(root, "other"), "--full");
  const full = answers(root, "--state-dir", join(root, "other"));
  rmSync(join(root, "other"), { recursive: true });
  expect(incremental).toEqual(full);
  expect(answers(root, "--ephemeral")).toEqual(full);
}

const files = {
  "src/frontMatter.test.ts": "export const matter = 1;\n",
  "src/Components/Deep/Card.ts": "export const card = 1;\n",
  "src/Components/List.ts": 'export { card } from "./Deep/Card";\n',
  "src/app.ts":
    'import { card } from "./Components/List";\nexport const x = card;\n',
};

describe.skipIf(!ignoresCase)("a rename that only changes case", () => {
  it.each([
    ["a folder", "src/Components", "src/components"],
    ["a nested folder", "src/Components/Deep", "src/Components/deep"],
    ["one file", "src/Components/List.ts", "src/Components/list.ts"],
    [
      "one file with several dots",
      "src/frontMatter.test.ts",
      "src/FRONTmATTER.TEST.ts",
    ],
  ])(
    "of %s keeps every file and edge",
    (_name, from, to) => {
      const root = project(files);
      codemap(root, "--full");
      rename(root, from, to);
      expect(onDisk(root).some((path) => path.startsWith(to))).toBe(true);
      expectDiskSpelling(root);

      write(root, `${dirname(to)}/new.ts`, "export const added = 1;\n");
      write(
        root,
        "src/Components/List.ts",
        `${files["src/Components/List.ts"]}//\n`,
      );
      expectDiskSpelling(root);

      commit(root);
      expectDiskSpelling(root);
    },
    120_000,
  );

  it("is followed through git mv and a branch with the other spelling", () => {
    const root = project(files);
    codemap(root, "--full");
    git(root, "checkout", "-qb", "renamed");
    git(root, "mv", "src/Components", "src/tmp");
    git(root, "mv", "src/tmp", "src/components");
    expectDiskSpelling(root);
    commit(root);
    expectDiskSpelling(root);
    for (const branch of ["main", "renamed"]) {
      git(root, "checkout", "-q", branch);
      expectDiskSpelling(root);
    }
  }, 120_000);

  it("replaces the old spelling in a --files run with either name", () => {
    for (const folder of ["Components", "components"]) {
      const root = project(files);
      codemap(root, "--full");
      rename(root, "src/Components", "src/components");
      codemap(root, "--files", `src/${folder}/List.ts`);
      const paths = answers(root, "--no-auto-index").files;
      expect(paths).toContain("src/components/List.ts");
      expect(paths).not.toContain("src/Components/List.ts");
    }
  }, 60_000);

  it("reaches --changed-since and affected under the new name", () => {
    const root = project({
      ...files,
      "src/app.test.ts": 'import { x } from "./app";\ntest("x", () => x);\n',
    });
    rename(root, "src/Components", "src/components");
    write(root, "src/components/Deep/Card.ts", "export const card = 2;\n");
    const changed = codemap(
      root,
      "query",
      "--json",
      "--changed-since",
      "HEAD",
      FILES,
    );
    expect(JSON.parse(changed)).toEqual([
      { path: "src/components/Deep/Card.ts" },
    ]);
    for (const args of [[], ["src/Components/Deep/Card.ts"]]) {
      const tests = codemap(root, "affected", "--json", ...args);
      expect(tests).toContain("src/app.test.ts");
    }
  }, 60_000);
});

// Only macOS opens a file under both forms; elsewhere they are two names.
it.skipIf(process.platform !== "darwin").each(["NFC", "NFD"])(
  "indexes a file whose accent the disk stores as %s",
  (form) => {
    const name = "caf\u00e9".normalize(form);
    const root = project({
      [`src/${name}.ts`]: "export const cup = 1;\n",
      "src/a.ts": `import { cup } from "./${"caf\u00e9".normalize("NFC")}";\n`,
      "src/b.ts": `import { cup } from "./${"caf\u00e9".normalize("NFD")}";\n`,
    });
    codemap(root, "--full");
    expect(onDisk(root)).toContain(`src/${name}.ts`);
    expectDiskSpelling(root);
    write(root, `src/${name}.ts`, "export const cup = 2;\n");
    expectDiskSpelling(root);
    commit(root);
    expectDiskSpelling(root);
  },
  60_000,
);

it.skipIf(ignoresCase)(
  "keeps two files that differ only in case",
  () => {
    const root = project({
      "src/a.ts": "export const lower = 1;\n",
      "src/A.ts": "export const upper = 1;\n",
      "src/b.ts":
        'import { lower } from "./a";\nimport { upper } from "./A";\n',
    });
    codemap(root, "--full");
    write(root, "src/A.ts", "export const upper = 2;\n");
    expectDiskSpelling(root);
  },
  60_000,
);

it.skipIf(process.platform === "win32")(
  "indexes a project with a link to itself at the top",
  () => {
    const root = project({ "src/a.ts": "export const a = 1;\n" });
    symlinkSync("!loop", join(root, "!loop"));
    codemap(root, "--full");
    expect(answers(root).files).toEqual(["src/a.ts"]);
  },
  60_000,
);
