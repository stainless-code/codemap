import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Values = Record<string, unknown>;

interface Step {
  id?: string;
  name: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Values;
  with?: Values;
  "working-directory"?: string;
}

interface Action {
  inputs: Record<string, { default?: string }>;
  outputs: Record<string, { value: string }>;
  runs: { steps: Step[] };
}

interface ActionRun {
  status: number;
  stdout: string;
  stderr: string;
  summary: string;
  outputs: Record<string, string>;
  usedActions: { name: string; with: Record<string, string> }[];
}

interface ActionRunOptions {
  temp: string;
  workspace: string;
  codemapCommand: string;
  inputs?: Record<string, string>;
  githubContext?: Values;
  env?: NodeJS.ProcessEnv;
}

const ACTION_PATH = join(import.meta.dir, "../..");
const USES_STATUS = /\b(?:cancelled|success)\(\)/;

export const readAction = (): Action =>
  Bun.YAML.parse(
    readFileSync(join(ACTION_PATH, "action.yml"), "utf8"),
  ) as Action;

export function runAction(options: ActionRunOptions): ActionRun {
  const action = readAction();
  const folder = mkdtempSync(join(options.temp, "run-"));
  const summary = join(folder, "summary.md");
  writeFileSync(summary, "");
  const inputs = Object.fromEntries(
    Object.entries(action.inputs).map(([name, input]) => [
      name,
      options.inputs?.[name] ?? input.default ?? "",
    ]),
  );
  const steps: Values = {};
  const run: ActionRun = {
    status: 0,
    stdout: "",
    stderr: "",
    summary: "",
    outputs: {},
    usedActions: [],
  };
  const evaluate = (expression: string): unknown =>
    evaluateAsJavaScript(
      expression,
      {
        github: { action_path: ACTION_PATH, ...options.githubContext },
        inputs,
        steps,
      },
      run.status === 0,
    );
  const fill = (values: Values = {}): Record<string, string> =>
    Object.fromEntries(
      Object.entries(values).map(([name, value]) => [
        name,
        String(value).replace(/\$\{\{(.+?)\}\}/g, (_, expression: string) =>
          String(evaluate(expression)),
        ),
      ]),
    );

  for (const step of action.runs.steps) {
    const condition = step.if ?? "success()";
    const isAsked = Boolean(
      evaluate(
        USES_STATUS.test(condition) ? condition : `success() && (${condition})`,
      ),
    );
    const state = {
      outputs: {} as Record<string, string>,
      outcome: isAsked ? "success" : "skipped",
    };
    if (step.id !== undefined) steps[step.id] = state;
    if (!isAsked) continue;
    if (step.uses !== undefined) {
      run.usedActions.push({ name: step.name, with: fill(step.with) });
      continue;
    }
    if (step.id === "detect-pm") {
      state.outputs = { exec: options.codemapCommand };
      continue;
    }
    const outputFile = join(folder, `output-${step.name}`);
    const { status, stdout, stderr } = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run ?? ""],
      {
        cwd: join(
          options.workspace,
          String(fill({ cwd: step["working-directory"] ?? "." })["cwd"]),
        ),
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_OUTPUT: outputFile,
          GITHUB_RUN_ID: "100",
          GITHUB_STEP_SUMMARY: summary,
          GITHUB_WORKSPACE: options.workspace,
          RUNNER_TEMP: folder,
          ...options.env,
          ...fill(step.env),
        },
      },
    );
    run.stdout += stdout;
    run.stderr += stderr;
    if (status !== 0) {
      state.outcome = "failure";
      run.status = status ?? 1;
    }
    if (existsSync(outputFile)) state.outputs = readOutputs(outputFile);
  }
  run.summary = readFileSync(summary, "utf8");
  run.outputs = fill(
    Object.fromEntries(
      Object.entries(action.outputs).map(([name, { value }]) => [name, value]),
    ),
  );
  return run;
}

const readOutputs = (path: string): Record<string, string> =>
  Object.fromEntries(
    readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .map((line) => {
        const at = line.indexOf("=");
        return [line.slice(0, at), line.slice(at + 1)];
      }),
  );

function evaluateAsJavaScript(
  expression: string,
  context: Values,
  isSuccess: boolean,
): unknown {
  const code = expression.replace(
    /'[^']*'|\b(?:github|inputs|steps)(?:\.[\w-]+)+/g,
    (part) => (part.startsWith("'") ? part : `value("${part}")`),
  );
  const value = (path: string): unknown =>
    path
      .split(".")
      .reduce<unknown>(
        (part, name) => (part as Values | undefined)?.[name],
        context,
      ) ?? "";
  return new Function("value", "success", "cancelled", `return (${code})`)(
    value,
    () => isSuccess,
    () => false,
  );
}
