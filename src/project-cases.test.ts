import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import {
  deterministicGitEnv,
  initGitRepository,
} from "./test-helpers/git-repo";
import { tempDirs } from "./test-helpers/temp-dirs";

type RepeatedText = [text: string, times: number];
type Content = string | RepeatedText | { hex: string };

interface Step {
  git?: string[];
  write?: Record<string, Content>;
  link?: Record<string, string>;
  delete?: string[];
  commitAllAt?: string;
}

interface ProjectCase {
  name: string;
  projectFolder?: string;
  hasNoGit?: boolean;
  steps: Step[];
  args: string[];
  queries?: string[][];
  is?: Result;
}

interface Result {
  code: number | null;
  says: string[];
  rows: unknown;
  answers: ReturnType<typeof run>[];
}

// External: the words depend on the version of Git.
const REASON_OF_GIT = /git log failed \(fatal[^]*?\[<file>\.\.\.\]'\)/;

const CLI = join(import.meta.dir, "index.ts");
const FOLDER = join(import.meta.dir, "../rust/apps/codemap/tests");
const FILE = join(FOLDER, "projects.json");
const ROWS = readFileSync(join(FOLDER, "rows.sql"), "utf8");
const cases = JSON.parse(readFileSync(FILE, "utf8")) as ProjectCase[];
const makeFolder = tempDirs();

function toBytes(content: Content): string | Buffer {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content[0].repeat(content[1]);
  return Buffer.from(content.hex, "hex");
}

function prepare({
  name,
  projectFolder = "",
  hasNoGit,
  steps,
}: ProjectCase): string {
  const top = realpathSync(makeFolder(`codemap-${name.replaceAll(" ", "-")}-`));
  if (hasNoGit !== true) initGitRepository(top);
  const git = (args: string[], date = "2026-01-01T00:00:00Z") => {
    const env = {
      ...deterministicGitEnv(),
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    };
    const { status, stderr } = spawnSync("git", args, { cwd: top, env });
    if (status !== 0) throw new Error(stderr.toString());
  };
  const placeFor = (path: string): string => {
    mkdirSync(dirname(join(top, path)), { recursive: true });
    return join(top, path);
  };
  for (const step of steps) {
    for (const [path, content] of Object.entries(step.write ?? {})) {
      writeFileSync(placeFor(path), toBytes(content));
    }
    for (const [path, target] of Object.entries(step.link ?? {})) {
      symlinkSync(target, placeFor(path));
    }
    for (const path of step.delete ?? []) rmSync(join(top, path));
    if (step.git !== undefined) git(step.git);
    if (step.commitAllAt !== undefined) {
      git(["add", "-A"]);
      git(["commit", "-q", "-m", "change"], step.commitAllAt);
    }
  }
  return join(top, projectFolder);
}

function run(root: string, args: readonly string[]) {
  const command = [CLI, "--root", root, ...args];
  const { status, stdout, stderr } = spawnSync(process.execPath, command, {
    cwd: root,
    encoding: "utf8",
    env: { ...deterministicGitEnv(), CODEMAP_STATE_DIR: undefined },
  });
  return { code: status, out: stdout, err: stderr };
}

function index(one: ProjectCase): Result {
  const root = prepare(one);
  const { code, out, err } = run(root, one.args);
  const beforeCounts = out.split("\n\n  Codemap (full")[0]!;
  const says = `${beforeCounts}\n${err}`
    .replaceAll(root, "<root>")
    .replace(REASON_OF_GIT, "git log failed")
    .split("\n")
    .filter((line) => line.trim() !== "");
  const answer = run(root, ["query", "--no-auto-index", "--json", ROWS]);
  const answers = (one.queries ?? []).map((query) =>
    run(root, ["query", "--no-auto-index", ...query]),
  );
  return { code, says, rows: JSON.parse(answer.out), answers };
}

if (process.env["UPDATE_CASES"]) {
  for (const one of cases) one.is = index(one);
  writeFileSync(FILE, `${JSON.stringify(cases, null, 2)}\n`);
}

test.each(cases)(
  "the Rust version has to index the same: $name",
  (one) => {
    if (process.platform === "win32" && one.steps.some(({ link }) => link)) {
      return;
    }
    expect(index(one)).toEqual(one.is!);
  },
  30_000,
);
