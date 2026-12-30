import { execFile, spawnSync } from "node:child_process";
import {
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { deterministicGitEnv, initGitRepository } from "./git-repo";
import { tempDirs } from "./temp-dirs";

type RepeatedText = [text: string, times: number];
type Content = string | RepeatedText | { hex: string };

export interface Step {
  git?: string[];
  write?: Record<string, Content>;
  link?: Record<string, string>;
  delete?: string[];
  commitAllAt?: string;
}

export interface Answer {
  code: number | null;
  out: string;
  err: string;
}

const CLI = join(import.meta.dir, "../index.ts");

function toBytes(content: Content): string | Buffer {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content[0].repeat(content[1]);
  return Buffer.from(content.hex, "hex");
}

export const hasLinks = (steps: readonly Step[]): boolean =>
  steps.some(({ link }) => link !== undefined);

export function createProjects() {
  const makeFolder = tempDirs();
  return {
    makeProject(name: string, { hasNoGit = false } = {}): string {
      const folder = makeFolder(`codemap-${name.replaceAll(/\W+/g, "-")}-`);
      const top = realpathSync(folder);
      if (!hasNoGit) initGitRepository(top);
      return top;
    },
    applyStep,
  };
}

function applyStep(top: string, step: Step): void {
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

export function commandFor(root: string, args: readonly string[]) {
  return {
    command: [CLI, "--root", root, ...args],
    options: {
      cwd: root,
      encoding: "utf8",
      env: { ...deterministicGitEnv(), CODEMAP_STATE_DIR: undefined },
    } as const,
  };
}

export function runCodemap(root: string, args: readonly string[]): Answer {
  const { command, options } = commandFor(root, args);
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    command,
    options,
  );
  return { code: status, out: stdout, err: stderr };
}

export function startCodemap(
  root: string,
  args: readonly string[],
): Promise<Answer> {
  const { command, options } = commandFor(root, args);
  return new Promise((resolve) => {
    execFile(process.execPath, command, options, (error, out, err) =>
      resolve({ code: error === null ? 0 : Number(error.code), out, err }),
    );
  });
}
