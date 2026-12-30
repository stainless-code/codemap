import { expect } from "bun:test";
import { join } from "node:path";

import { commitProjectFiles, gitRun, initGitRepository } from "./git-repo";

const CLI = join(import.meta.dir, "..", "index.ts");

export type Files = Record<string, string>;
export type Row = Record<string, string | number>;

export interface GateAnswer {
  status: string;
  count: number;
  counted?: string;
  grown_cycles?: object[];
  rows: Row[];
}

export function runCli(root: string, ...args: string[]): string {
  return Bun.spawnSync([process.execPath, CLI, "--root", root, ...args], {
    cwd: root,
    env: { ...process.env },
  })
    .stdout.toString()
    .trimEnd();
}

export interface Change {
  before: Files;
  after?: Files;
  deleted?: string[];
  moved?: Files;
}

export function commitChange(
  root: string,
  gates: object[],
  { before, after = {}, deleted = [], moved = {} }: Change,
): void {
  initGitRepository(root);
  commitProjectFiles(root, "base", {
    ".codemap/config.json": JSON.stringify({ gates }),
    ...before,
  });
  if (deleted.length > 0) gitRun(root, "rm", "-q", ...deleted);
  for (const [from, to] of Object.entries(moved)) gitRun(root, "mv", from, to);
  commitProjectFiles(root, "head", after);
}

export function introducedGate(
  root: string,
  gate: object,
  change: Change,
): GateAnswer {
  commitChange(
    root,
    [{ name: "g", level: "error", scope: "introduced", ...gate }],
    change,
  );
  const answer = JSON.parse(runCli(root, "gate", "--json", "--base", "main~1"));
  expect(answer.error).toBeUndefined();
  return answer.gates[0];
}
