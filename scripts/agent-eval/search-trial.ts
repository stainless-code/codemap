#!/usr/bin/env bun
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

import { repositories } from "../search-questions.json";
import trial from "./search-trial.json";

const USAGE = `usage: bun scripts/agent-eval/search-trial.ts <prepare|run|report> <folder> [task] [run]

The rules are in search-trial.md. <folder>/bin/a needs codemap and
<folder>/bin/c needs codegraph.

  prepare   one clone per arm and repository, set up by the tool's own installer
  run       asks the agents what has no log yet: all, one task, or one run of it
  report    judges the logs and prints the tables`;

const ARMS = ["a", "b", "c"] as const;
const RUNS = [1, 2, 3];
const AT_ONCE = 2;
const TIME_LIMIT_MS = 10 * 60_000;
const NODE = dirname(Bun.which("node") ?? process.execPath);
const TOOLS = ["Bash", "Read", "Grep", "Glob", "Skill", "ToolSearch"];

type Arm = (typeof ARMS)[number];
type Fields = Record<string, string[]>;

interface Task {
  id: string;
  repository: string;
  question: string;
  fields: Record<string, string>;
  answer: Record<string, string[][]>;
  allowed?: Fields;
}

interface Session {
  text: string;
  characters: number;
  calls: string[];
  ms: number;
  usd: number;
  failed: boolean;
}

const tasks = trial.tasks as unknown as Task[];
const [action, folderArgument, onlyTask, onlyRun] = process.argv.slice(2);
if (action === undefined || folderArgument === undefined) {
  console.error(USAGE);
  process.exit(2);
}
const folder = resolve(folderArgument);
const logs = join(folder, "logs");

function environment(arm: Arm): Record<string, string> {
  const { USER = "", CLAUDE_CONFIG_DIR } = process.env;
  const system = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
  return {
    HOME: homedir(),
    USER,
    PATH: [join(folder, "bin", arm), NODE, ...system].join(delimiter),
    ...(CLAUDE_CONFIG_DIR && { CLAUDE_CONFIG_DIR }),
  };
}

function prepare(): void {
  const pinned = { ...repositories, vite: trial.vite };
  for (const arm of ARMS) {
    for (const [name, { url, commit }] of Object.entries(pinned)) {
      const cwd = join(folder, "arms", arm, name);
      if (existsSync(cwd)) continue;
      mkdirSync(cwd, { recursive: true });
      const steps = [
        ["git", "init", "--quiet"],
        ["git", "fetch", "--quiet", "--depth", "1", url, commit],
        ["git", "checkout", "--quiet", commit],
      ];
      if (arm === "a") {
        steps.push(
          ["codemap", "agents", "install", "--agent", "claude-code"],
          ["codemap"],
        );
      } else if (arm === "c") {
        steps.push(
          // prettier-ignore
          ["codegraph", "install", "--target=claude", "--location=local", "--yes", "--init"],
        );
      }
      if (arm !== "c") {
        const codemap = { type: "stdio", command: "codemap", args: ["mcp"] };
        const mcpServers = arm === "a" ? { codemap } : {};
        writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers }));
      }
      for (const [program = "", ...args] of steps) {
        const { status } = spawnSync(program, args, {
          cwd,
          env: environment(arm),
          stdio: ["ignore", "ignore", "inherit"],
        });
        if (status !== 0) throw new Error(`${cwd}: ${program} ${args[0]}`);
      }
    }
  }
}

function promptOf({ question, fields }: Task): string {
  const shape = Object.fromEntries(
    Object.entries(fields).map(([name, item]) => [name, [`<${item}>`]]),
  );
  return `${question}

Answer from the files of this repository and change nothing. Paths start at the root of the repository. For a function give the innermost one that has a name. End with one JSON block of this shape and nothing after it:

\`\`\`json
${JSON.stringify(shape, null, 2)}
\`\`\``;
}

const logOf = (task: Task, arm: Arm, run: number) =>
  join(logs, `${task.id}.${run}.${arm}.jsonl`);

function ask(task: Task, arm: Arm, run: number): Promise<void> {
  // prettier-ignore
  const args = [
    "-p", promptOf(task),
    "--model", "claude-sonnet-5-6",
    "--strict-mcp-config", "--mcp-config", ".mcp.json",
    "--setting-sources", "project",
    "--no-session-persistence",
    "--tools", TOOLS.join(","),
    "--allowedTools", [...TOOLS, "mcp__codemap", "mcp__codegraph"].join(","),
    "--output-format", "stream-json", "--verbose", "--include-hook-events",
  ];
  const claude = Bun.which("claude");
  if (claude === null) throw new Error("claude isn't on the PATH");
  return new Promise((done) => {
    const child = spawn(claude, args, {
      cwd: join(folder, "arms", arm, task.repository),
      env: environment(arm),
      stdio: ["ignore", "pipe", "inherit"],
      timeout: TIME_LIMIT_MS,
    });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("close", () => {
      writeFileSync(logOf(task, arm, run), Buffer.concat(chunks));
      done();
    });
  });
}

async function runAll(): Promise<void> {
  mkdirSync(logs, { recursive: true });
  const waiting = RUNS.flatMap((run) =>
    tasks.flatMap((task, index) =>
      ARMS.map((_, turn) => ({
        task,
        run,
        arm: ARMS[(turn + index + run) % ARMS.length]!,
      })),
    ),
  ).filter(
    ({ task, run, arm }) =>
      (onlyTask === undefined || task.id === onlyTask) &&
      (onlyRun === undefined || run === Number(onlyRun)) &&
      !existsSync(logOf(task, arm, run)),
  );
  const work = async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      await ask(next.task, next.arm, next.run);
      const session = readSession(logOf(next.task, next.arm, next.run));
      console.log(
        next.task.id,
        next.run,
        next.arm,
        session.failed ? "-" : "ok",
      );
      if (session.failed) {
        waiting.length = 0;
        console.log(`Stopped: ${session.text.slice(0, 300)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, work));
}

const lengthOf = (content: unknown): number =>
  typeof content === "string"
    ? content.length
    : Array.isArray(content)
      ? content.reduce<number>((sum, part) => sum + lengthOf(part.text), 0)
      : 0;

function readSession(path: string): Session {
  const session: Session = {
    text: "",
    characters: 0,
    calls: [],
    ms: 0,
    usd: 0,
    failed: true,
  };
  for (const line of readFileSync(path, "utf8").split("\n").filter(Boolean)) {
    const event = JSON.parse(line);
    if (event.type === "result") {
      session.text = event.result ?? "";
      session.ms = event.duration_ms;
      session.usd = event.total_cost_usd;
      session.failed = event.is_error;
    } else if (event.subtype === "hook_response") {
      session.characters += lengthOf(event.stdout);
    }
    const content = event.message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part.type === "tool_use") session.calls.push(part.name);
      if (part.type === "tool_result")
        session.characters += lengthOf(part.content);
    }
  }
  return session;
}

function normalize(item: string): string {
  const plain = item.trim().replaceAll("`", "").replace(/\(\)$/, "");
  const [path = "", name] = plain.split("#");
  const short = path.replace(/^\.\//, "");
  return name === undefined
    ? short
    : `${short}#${name.split(/\.|::|#/).at(-1)}`;
}

function judge(task: Task, text: string) {
  const json = [...text.matchAll(/```json\s*([\s\S]*?)```/g)].at(-1)?.[1];
  let given: Fields = {};
  try {
    given = JSON.parse(json ?? "{}") as Fields;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const missing: string[] = [];
  const wrong: string[] = [];
  for (const [field, expected] of Object.entries(task.answer)) {
    const items = [given[field] ?? []].flat().map(normalize);
    const known = [...expected.flat(), ...(task.allowed?.[field] ?? [])];
    missing.push(
      ...expected
        .filter((spellings) => !spellings.some((one) => items.includes(one)))
        .map(([first]) => `${field}: ${first}`),
    );
    wrong.push(
      ...items
        .filter((item) => !known.includes(item))
        .map((item) => `${field}: ${item}`),
    );
  }
  return { missing, wrong, isRight: missing.length + wrong.length === 0 };
}

const median = (values: number[]) =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
const total = (values: number[]) => values.reduce((a, b) => a + b, 0);
const count = (value: number) => Math.round(value).toLocaleString("en-US");
const row = (cells: (string | number)[]) => `| ${cells.join(" | ")} |`;

function report(): void {
  const done = new Set(readdirSync(logs));
  const results = tasks
    .flatMap((task) =>
      ARMS.flatMap((arm) =>
        RUNS.map((run) => ({ task, arm, run, path: logOf(task, arm, run) })),
      ),
    )
    .filter(({ path }) => done.has(path.slice(logs.length + 1)))
    .map((one) => {
      const session = readSession(one.path);
      return { ...one, session, verdict: judge(one.task, session.text) };
    });

  console.log(row(["", ...ARMS]));
  console.log(row(["---", ...ARMS.map(() => "---")]));
  const line = (name: string, of: (own: typeof results) => string | number) =>
    console.log(
      row([
        name,
        ...ARMS.map((arm) => of(results.filter((r) => r.arm === arm))),
      ]),
    );
  line("Runs", (own) => own.length);
  line("Right answers", (own) => own.filter((r) => r.verdict.isRight).length);
  line("Missing items", (own) =>
    total(own.map((r) => r.verdict.missing.length)),
  );
  line("Wrong claims", (own) => total(own.map((r) => r.verdict.wrong.length)));
  line("Characters read, median", (own) =>
    count(median(own.map((r) => r.session.characters))),
  );
  line("Characters read, all", (own) =>
    count(total(own.map((r) => r.session.characters))),
  );
  line("Calls, median", (own) =>
    median(own.map((r) => r.session.calls.length)),
  );
  line("Seconds, median", (own) =>
    count(median(own.map((r) => r.session.ms / 1000))),
  );
  line("US dollars, all", (own) =>
    total(own.map((r) => r.session.usd)).toFixed(2),
  );

  console.log("\nEach cell: right answers of 3; median characters\n");
  console.log(row(["Task", ...ARMS]));
  console.log(row(["---", ...ARMS.map(() => "---")]));
  for (const task of tasks) {
    const cells = ARMS.map((arm) => {
      const own = results.filter((r) => r.task === task && r.arm === arm);
      const right = own.filter((r) => r.verdict.isRight).length;
      return `${right}; ${count(median(own.map((r) => r.session.characters)))}`;
    });
    console.log(row([task.id, ...cells]));
  }

  console.log("\nTools called\n");
  for (const arm of ARMS) {
    const calls = new Map<string, number>();
    for (const { session } of results.filter((r) => r.arm === arm)) {
      for (const name of session.calls) {
        calls.set(name, (calls.get(name) ?? 0) + 1);
      }
    }
    const sorted = [...calls].sort((x, y) => y[1] - x[1]);
    console.log(`${arm}: ${sorted.map(([n, c]) => `${n} ${c}`).join(", ")}`);
  }

  console.log("\nNot right\n");
  for (const { task, verdict } of results) {
    if (verdict.isRight) continue;
    const { missing, wrong } = verdict;
    console.log(
      `${task.id} missing [${missing.join("; ")}] wrong [${wrong.join("; ")}]`,
    );
  }
}

if (action === "prepare") prepare();
else if (action === "run") await runAll();
else if (action === "report") report();
else {
  console.error(USAGE);
  process.exit(2);
}
