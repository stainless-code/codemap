import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

import {
  commandFor,
  createProjects,
  startCodemap,
} from "./test-helpers/project-steps";
import type { Step } from "./test-helpers/project-steps";
import { CODEMAP_VERSION } from "./version";

const FILE = join(import.meta.dir, "../rust/apps/codemap/tests/tools.json");

interface Call {
  tool?: string;
  args?: Record<string, unknown>;
  resourceUri?: string;
  is?: string[];
  whyRustDiffers?: string;
}

interface ToolStep extends Step {
  runsBefore?: string[][];
  calls?: Call[];
  filesAfter?: Record<string, string>;
}

interface ToolCase {
  name: string;
  steps: ToolStep[];
}

const { makeProject, applyStep } = createProjects();

function startServer(root: string) {
  const { command, options } = commandFor(root, ["mcp", "--no-watch"]);
  const child = spawn(process.execPath, command, options);
  const letTalkativeServerGoOn = () => child.stderr.resume();
  letTalkativeServerGoOn();
  const waiting: ((line: string) => void)[] = [];
  createInterface({ input: child.stdout }).on("line", (line) =>
    waiting.shift()?.(line),
  );
  return {
    async ask({ tool, args, resourceUri }: Call): Promise<string[]> {
      const answer = new Promise<string>((resolve) => waiting.push(resolve));
      const message =
        resourceUri === undefined
          ? { method: "tools/call", params: { name: tool, arguments: args } }
          : { method: "resources/read", params: { uri: resourceUri } };
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, ...message })}\n`,
      );
      const { result, error } = JSON.parse(await answer);
      if (error !== undefined) return [`error ${error.code}`, error.message];
      const texts = (result.content ?? result.contents).map(
        ({ text }: { text: string }) => text,
      );
      return result.isError ? ["isError", ...texts] : texts;
    },
    async end(): Promise<void> {
      const ended = new Promise((resolve) => child.once("close", resolve));
      child.stdin.end();
      await ended;
    },
  };
}

async function run(one: ToolCase): Promise<ToolCase> {
  const root = makeProject(one.name);
  const shown = (text: string) =>
    text
      .replaceAll(root, "<root>")
      .replaceAll(`"${CODEMAP_VERSION}"`, '"<version>"')
      .replaceAll(/("(?:elapsed_ms|created_at|last_run_at)":\s*)\d+/g, "$10")
      .replaceAll(/"[0-9a-f]{40}"/g, '"<commit>"')
      .replaceAll(/ (at|is) [0-9a-f]{7}\b/g, " $1 <commit>");
  let server: ReturnType<typeof startServer> | undefined;
  const steps: ToolStep[] = [];
  for (const step of one.steps) {
    applyStep(root, step);
    for (const args of step.runsBefore ?? []) {
      expect((await startCodemap(root, args)).code).toBe(0);
    }
    const startAfterFirstCommit = () => (server ??= startServer(root));
    const running = startAfterFirstCommit();
    const done = { ...step };
    if (step.calls !== undefined) {
      done.calls = [];
      for (const call of step.calls) {
        const is = (await running.ask(call)).map(shown);
        done.calls.push({ ...call, is });
      }
    }
    if (step.filesAfter !== undefined) {
      const read = (path: string) => readFileSync(join(root, path), "utf8");
      done.filesAfter = Object.fromEntries(
        Object.keys(step.filesAfter).map((path) => [path, read(path)]),
      );
    }
    steps.push(done);
  }
  await server?.end();
  return { ...one, steps };
}

let cases = JSON.parse(readFileSync(FILE, "utf8")) as ToolCase[];

if (process.env["UPDATE_CASES"]) {
  cases = await Promise.all(cases.map(run));
  writeFileSync(FILE, `${JSON.stringify(cases, null, 2)}\n`);
}

test.each(cases)(
  "the Rust version has to answer the same: $name",
  async (one) => {
    expect(await run(one)).toEqual(one);
  },
  60_000,
);
