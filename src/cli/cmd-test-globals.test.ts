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

import type { ImpactResult } from "../application/impact-engine";
import type { CallPathHop } from "../application/trace-engine";

const indexTs = join(import.meta.dir, "..", "index.ts");
const LIMIT_MS = 60_000;

let root: string;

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

function write(files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), `${text}\n`);
  }
}

const callers = (target: string, ...args: string[]) =>
  (
    JSON.parse(
      codemap("impact", target, "--json", "--direction", "up", ...args),
    ) as ImpactResult
  ).matches
    .map((m) => `${m.name} ${m.file_path}`)
    .toSorted();

const paths = (from: string, to: string) =>
  (
    JSON.parse(codemap("trace", "--from", from, "--to", to)) as {
      path: CallPathHop[];
    }
  ).path;

const FRAMEWORK = "src/framework.ts";
const GLOBALS = "test/globals.js";

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-test-globals-")));
  write({
    "package.json": '{"name":"app"}',
    [FRAMEWORK]: [
      "export const describe = (name: string) => { leaf(); return name; };",
      "export function own() { return describe('own'); }",
      "export function leaf() { return 1; }",
      "export function format() { return 1; }",
      "export function expect(value: unknown) { return value; }",
      "export function bench(name: string) { return name; }",
    ].join("\n"),
    "src/framework.test.ts": [
      "describe('framework', () => { it('works', () => {}); });",
      "export function helper() { describe('nested'); format(); expect(1); bench('b'); }",
    ].join("\n"),
    "test/imported.ts": [
      "import { describe } from '../src/framework';",
      "export function imported() { describe('imported'); }",
    ].join("\n"),
    "src/auto-import.ts": "export function auto() { expect(1); }",
  });
}, LIMIT_MS);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("a bare call of a test framework's global", () => {
  const RIGHT = ["imported test/imported.ts", "own src/framework.ts"];

  it(
    "is no call of a project function in a test file",
    () => {
      expect(callers("describe")).toEqual(RIGHT);
      expect(callers("describe", "--in", FRAMEWORK)).toEqual(RIGHT);
      expect(callers("bench")).toEqual([]);
      expect(paths("helper", "leaf")).toEqual([]);
      expect(paths("imported", "leaf")).toHaveLength(2);
    },
    LIMIT_MS,
  );

  it(
    "stays a call where an auto-import can bring the name",
    () => {
      expect(callers("format")).toEqual(["helper src/framework.test.ts"]);
      expect(callers("expect")).toEqual(["auto src/auto-import.ts"]);
    },
    LIMIT_MS,
  );

  it(
    "is found by name when the project has no function of that name",
    () => {
      expect(callers("it")).toEqual(["<module> src/framework.test.ts"]);
    },
    LIMIT_MS,
  );

  it.each([
    ["a script file", GLOBALS, "function describe(name) { return name; }"],
    [
      "declare global",
      "src/globals.ts",
      "export {};\ndeclare global { function describe(name: string): string; }",
    ],
    [
      "a declaration file",
      "types/globals.d.ts",
      "import type { X } from './x';\ndeclare function describe(name: X): X;",
    ],
  ])(
    "can be a project function when %s declares the name for all files",
    (_, file, text) => {
      const tests = [
        "<module> src/framework.test.ts",
        "helper src/framework.test.ts",
      ];
      write({ [file]: text });
      expect(callers("describe")).toEqual([...tests, ...RIGHT].toSorted());
      rmSync(join(root, file));
      expect(callers("describe")).toEqual(RIGHT);
    },
    LIMIT_MS,
  );
});
