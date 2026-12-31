import { expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  createProjects,
  hasLinks,
  startCodemap,
} from "./test-helpers/project-steps";
import type { Answer, Step } from "./test-helpers/project-steps";
import { CODEMAP_VERSION } from "./version";

const FOLDER = join(import.meta.dir, "../rust/apps/codemap/tests/commands");

const AT_THE_SAME_TIME = 8;

interface BetterInRust {
  before: string;
  after: string;
}

interface Run {
  args: string[];
  is?: Answer;
  better?: BetterInRust[];
  also_says?: string;
}

interface CommandStep extends Step {
  index?: boolean;
  runs?: Run[];
}

interface CommandCase {
  name: string;
  projectFolder?: string;
  hasNoGit?: boolean;
  steps: CommandStep[];
}

const { makeProject, applyStep } = createProjects();

const DISTURBED_BY_THE_OTHERS = ["SQLITE_BUSY", "removing stale index lock"];

async function askUndisturbed(root: string, args: string[]): Promise<Answer> {
  const answer = await startCodemap(root, args);
  const said = `${answer.out}${answer.err}`;
  return DISTURBED_BY_THE_OTHERS.some((sign) => said.includes(sign))
    ? askUndisturbed(root, args)
    : answer;
}

async function run(one: CommandCase): Promise<CommandCase> {
  const top = makeProject(one.name, one);
  const root = join(top, one.projectFolder ?? "");
  const shown = (text: string) =>
    text
      .replaceAll(root, "<root>")
      .replaceAll(top, "<top>")
      .replaceAll(`"${CODEMAP_VERSION}"`, '"<version>"')
      .replaceAll(/ in \d+ms\b/g, " in <time>")
      .replaceAll(/"created_at":\d+/g, '"created_at":0');
  const steps: CommandStep[] = [];
  for (const step of one.steps) {
    applyStep(top, step);
    if (step.index) expect((await startCodemap(root, ["--full"])).code).toBe(0);
    if (step.runs === undefined) {
      steps.push(step);
      continue;
    }
    const runs: Run[] = [];
    for (let at = 0; at < step.runs.length; at += AT_THE_SAME_TIME) {
      const some = step.runs.slice(at, at + AT_THE_SAME_TIME);
      const answers = some.map(async ({ args, ...others }) => {
        const { code, out, err } = await askUndisturbed(root, args);
        const is = { code, out: shown(out), err: shown(err) };
        return { ...others, args, is };
      });
      runs.push(...(await Promise.all(answers)));
    }
    steps.push({ ...step, runs });
  }
  return { ...one, steps };
}

const files = readdirSync(FOLDER).map((name) => {
  const path = join(FOLDER, name);
  return {
    path,
    cases: JSON.parse(readFileSync(path, "utf8")) as CommandCase[],
  };
});

if (process.env["UPDATE_CASES"]) {
  for (const file of files) {
    const cases: CommandCase[] = [];
    for (const one of file.cases) cases.push(await run(one));
    file.cases = cases;
    writeFileSync(file.path, `${JSON.stringify(file.cases, null, 2)}\n`);
  }
}

test.each(files.flatMap(({ cases }) => cases))(
  "the Rust version has to print the same: $name",
  async (one) => {
    if (process.platform === "win32" && hasLinks(one.steps)) return;
    expect(await run(one)).toEqual(one);
  },
  60_000,
);
