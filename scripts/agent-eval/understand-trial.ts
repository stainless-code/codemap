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
import { join, resolve } from "node:path";

import trial from "./understand-trial.json";

const USAGE = `usage: bun scripts/agent-eval/understand-trial.ts <prepare|run|report|unknown> <folder>

The rules are in understand-trial.md. <folder>/tool-a needs codemap and
understand.mjs, <folder>/tool-c needs codegraph.

  prepare   one clone per arm and repository, set up by the tool's own installer
  run       asks the agents what has no log yet
  report    judges the logs and prints the tables
  unknown   answers that are not in the key, without their arm`;

const ARMS = ["a", "b", "c"] as const;
const ROUNDS = [
  { model: "haiku", run: 1 },
  { model: "sonnet", run: 1 },
  { model: "haiku", run: 2 },
] as const;
const MODELS = { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-6" };
const AT_ONCE = 3;
const TIME_LIMIT_MS = 10 * 60_000;
const MOST_DOLLARS = 20;
const DRAWS = 10_000;
const TOOLS = ["Bash", "Read", "Grep", "Glob", "Skill", "ToolSearch"];
const SERVERS = ["mcp__codemap", "mcp__understand", "mcp__codegraph"];
const FORBIDDEN =
  "Edit Write NotebookEdit WebFetch WebSearch Agent Task Workflow Artifact";

type Arm = (typeof ARMS)[number];
type Model = keyof typeof MODELS;

interface Task {
  id: string;
  repository: string;
  question: string;
  fields: Record<string, string>;
  answer: Record<string, string[]>;
}

interface Run {
  task: Task;
  arm: Arm;
  model: Model;
  run: number;
}

interface Session {
  text: string;
  calls: string[];
  characters: number;
  tokens: number;
  ms: number;
  usd: number;
  failed: boolean;
}

const tasks = trial.tasks as unknown as Task[];
const [action, folderArgument] = process.argv.slice(2);
if (action === undefined || folderArgument === undefined) {
  console.error(USAGE);
  process.exit(2);
}
const folder = resolve(folderArgument);
const logs = join(folder, "logs");
const programs = (arm: Arm) =>
  join(folder, `tool-${arm}`, "node_modules", ".bin");

function environment(arm: Arm): Record<string, string> {
  const { USER = "", CLAUDE_CONFIG_DIR } = process.env;
  return {
    HOME: homedir(),
    USER,
    PATH: `${programs(arm)}:/usr/bin:/bin`,
    DO_NOT_TRACK: "1",
    CODEGRAPH_TELEMETRY: "0",
    CODEGRAPH_NO_UPDATE_CHECK: "1",
    DISABLE_AUTOUPDATER: "1",
    ...(CLAUDE_CONFIG_DIR && { CLAUDE_CONFIG_DIR }),
  };
}

const SETUP: Record<Arm, string[][]> = {
  a: [
    ["codemap", "agents", "install", "--agent", "claude-code"],
    ["codemap", "--full"],
  ],
  b: [],
  c: [
    // prettier-ignore
    ["codegraph", "install", "--target=claude", "--location=local", "--yes", "--init"],
  ],
};

function prepare(): void {
  for (const arm of ARMS) {
    for (const [name, { url, commit }] of Object.entries(trial.repositories)) {
      const cwd = join(folder, "arms", arm, name);
      if (existsSync(cwd)) continue;
      mkdirSync(cwd, { recursive: true });
      const steps = [
        ["git", "init", "--quiet"],
        ["git", "fetch", "--quiet", "--depth", "1", url, commit],
        ["git", "checkout", "--quiet", commit],
        ...SETUP[arm],
      ];
      if (arm !== "c") {
        const mcpServers = {
          codemap: { type: "stdio", command: "codemap", args: ["mcp"] },
          understand: {
            type: "stdio",
            command: "node",
            args: [join(folder, "tool-a", "understand.mjs")],
          },
        };
        writeFileSync(
          join(cwd, ".mcp.json"),
          JSON.stringify({ mcpServers: arm === "a" ? mcpServers : {} }),
        );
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

function wall(arm: Arm): string {
  const config = process.env["CLAUDE_CONFIG_DIR"] ?? join(homedir(), ".claude");
  const inside = (path: string, kept: string[]) =>
    readdirSync(path)
      .filter((name) => !kept.includes(name))
      .map((name) => join(path, name));
  const hidden = [
    ...inside(folder, ["arms", `tool-${arm}`]),
    ...inside(join(folder, "arms"), [arm]),
    ...inside(homedir(), [config.slice(homedir().length + 1)]),
    ...inside(config, ["projects", "shell-snapshots"]),
  ];
  return JSON.stringify({
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      network: { allowedDomains: [] },
      filesystem: {
        denyRead: [homedir(), logs, ...hidden],
        allowRead: [join(config, "shell-snapshots")],
      },
    },
    permissions: {
      deny: hidden.flatMap((path) =>
        ["Read", "Grep", "Glob"].flatMap((tool) => [
          `${tool}(/${path})`,
          `${tool}(/${path}/**)`,
        ]),
      ),
    },
  });
}

function promptOf({ question, fields }: Task): string {
  const shape = Object.fromEntries(
    Object.keys(fields).map((name) => [name, "path#function"]),
  );
  const asked = Object.entries(fields).map(
    ([name, text]) => `- ${name}: ${text}`,
  );
  return `${question}

Name one function or method for each of these:
${asked.join("\n")}

Answer from the files of this repository and change nothing. Paths start at the root of the repository. For a function inside another one give the innermost one that has a name. End with one JSON block of this shape and nothing after it:

\`\`\`json
${JSON.stringify(shape, null, 2)}
\`\`\``;
}

const logOf = ({ task, arm, model, run }: Run) =>
  join(logs, `${task.id}.${model}.${run}.${arm}.jsonl`);

function ask(one: Run): Promise<void> {
  // prettier-ignore
  const args = [
    "-p", promptOf(one.task),
    "--model", MODELS[one.model],
    "--strict-mcp-config", "--mcp-config", ".mcp.json",
    "--setting-sources", "project",
    "--settings", wall(one.arm),
    "--permission-mode", "dontAsk",
    "--no-session-persistence",
    "--allowedTools", [...TOOLS, ...SERVERS].join(" "),
    "--disallowedTools", FORBIDDEN,
    "--output-format", "stream-json", "--verbose", "--include-hook-events",
  ];
  return new Promise((done) => {
    const child = spawn("/usr/bin/claude", args, {
      cwd: join(folder, "arms", one.arm, one.task.repository),
      env: environment(one.arm),
      stdio: ["ignore", "pipe", "inherit"],
      timeout: TIME_LIMIT_MS,
    });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("close", () => {
      writeFileSync(logOf(one), Buffer.concat(chunks));
      done();
    });
  });
}

const everyRun = (): Run[] =>
  ROUNDS.flatMap(({ model, run }, round) =>
    tasks.flatMap((task, index) =>
      ARMS.map((_, turn) => ({
        task,
        model,
        run,
        arm: ARMS[(turn + index + round) % ARMS.length]!,
      })),
    ),
  );

async function runAll(): Promise<void> {
  mkdirSync(logs, { recursive: true });
  const waiting = everyRun().filter((one) => !existsSync(logOf(one)));
  let spent = total(
    everyRun()
      .filter((one) => existsSync(logOf(one)))
      .map((one) => readSession(logOf(one)).usd),
  );
  const work = async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      await ask(next);
      const session = readSession(logOf(next));
      spent += session.usd;
      console.log(
        next.task.id,
        next.model,
        next.run,
        next.arm,
        session.failed ? "failed" : "ok",
        spent.toFixed(2),
      );
      if (session.failed || spent > MOST_DOLLARS) {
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
    calls: [],
    characters: 0,
    tokens: 0,
    ms: 0,
    usd: 0,
    failed: true,
  };
  for (const line of readFileSync(path, "utf8").split("\n").filter(Boolean)) {
    const event = JSON.parse(line);
    if (event.type === "result") {
      const { usage = {} } = event;
      session.text = event.result ?? "";
      session.ms = event.duration_ms;
      session.usd = event.total_cost_usd;
      session.failed = event.is_error;
      session.tokens =
        (usage.input_tokens ?? 0) +
        (usage.cache_creation_input_tokens ?? 0) +
        (usage.cache_read_input_tokens ?? 0) +
        (usage.output_tokens ?? 0);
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

function normalize(item: unknown): string {
  const plain = String(item).trim().replaceAll("`", "").replace(/\(\)$/, "");
  const [path = "", name = ""] = plain.split("#");
  return `${path.replace(/^\.?\//, "")}#${name.split(/\.|::/).at(-1)}`;
}

function answerOf(text: string): Record<string, unknown> {
  const json = [...text.matchAll(/```json\s*([\s\S]*?)```/g)].at(-1)?.[1];
  try {
    return JSON.parse(json ?? "{}") as Record<string, unknown>;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return {};
  }
}

function judge(task: Task, text: string) {
  const given = answerOf(text);
  const wrong = Object.entries(task.answer)
    .filter(
      ([field, accepted]) =>
        !accepted.map(normalize).includes(normalize(given[field] ?? "")),
    )
    .map(([field]) => ({ field, given: normalize(given[field] ?? "nothing") }));
  const asked = Object.keys(task.answer).length;
  return { asked, right: asked - wrong.length, wrong };
}

const total = (values: number[]) => values.reduce((a, b) => a + b, 0);
const median = (values: number[]) =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
const count = (value: number) => Math.round(value).toLocaleString("en-US");
const row = (cells: (string | number)[]) =>
  console.log(`| ${cells.join(" | ")} |`);

const results = () =>
  everyRun()
    .filter((one) => existsSync(logOf(one)))
    .map((one) => {
      const session = readSession(logOf(one));
      return { ...one, session, verdict: judge(one.task, session.text) };
    });
type Result = ReturnType<typeof results>[number];

const shareRight = (own: Result[]) =>
  total(own.map((r) => r.verdict.right)) /
  total(own.map((r) => r.verdict.asked));

function aheadShare(own: Result[], other: Arm): number {
  let state = 17;
  const next = (below: number) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % below;
  };
  const gaps = tasks.map((task) =>
    total(
      own
        .filter((r) => r.task === task && (r.arm === "a" || r.arm === other))
        .map((r) => (r.arm === "a" ? r.verdict.right : -r.verdict.right)),
    ),
  );
  let ahead = 0;
  for (let draw = 0; draw < DRAWS; draw++)
    if (total(gaps.map(() => gaps[next(gaps.length)]!)) > 0) ahead++;
  return ahead / DRAWS;
}

function report(): void {
  const all = results();
  for (const model of ["haiku", "sonnet"] as const) {
    const own = all.filter((r) => r.model === model);
    if (own.length === 0) continue;
    console.log(`\n${model}\n`);
    row(["", ...ARMS]);
    row(["---", ...ARMS.map(() => "---")]);
    const line = (name: string, of: (part: Result[]) => string | number) =>
      row([name, ...ARMS.map((arm) => of(own.filter((r) => r.arm === arm)))]);
    line("Runs", (part) => part.length);
    line(
      "Right functions",
      (part) =>
        `${total(part.map((r) => r.verdict.right))} of ${total(part.map((r) => r.verdict.asked))} (${(100 * shareRight(part)).toFixed(0)} %)`,
    );
    line(
      "Questions fully right",
      (part) => part.filter((r) => r.verdict.wrong.length === 0).length,
    );
    line("Tokens, median", (part) =>
      count(median(part.map((r) => r.session.tokens))),
    );
    line("Characters read, median", (part) =>
      count(median(part.map((r) => r.session.characters))),
    );
    line("Calls, median", (part) =>
      median(part.map((r) => r.session.calls.length)),
    );
    line("Seconds, median", (part) =>
      count(median(part.map((r) => r.session.ms / 1000))),
    );
    line("US dollars, all", (part) =>
      total(part.map((r) => r.session.usd)).toFixed(2),
    );
    line(
      "Runs that asked the tool",
      (part) =>
        part.filter((r) =>
          r.session.calls.some((name) => name.startsWith("mcp__")),
        ).length,
    );
    line(
      "Runs that asked `understand`",
      (part) =>
        part.filter((r) =>
          r.session.calls.includes("mcp__understand__understand"),
        ).length,
    );
    for (const other of ["b", "c"] as const)
      console.log(
        `\na ahead of ${other} in ${(100 * aheadShare(own, other)).toFixed(1)} % of the draws`,
      );
  }
  console.log("\nRight functions per question, all rounds\n");
  row([
    "Question",
    "asked",
    ...ARMS.flatMap((arm) => [`${arm} haiku`, `${arm} sonnet`]),
  ]);
  row(["---", "---", ...ARMS.flatMap(() => ["---", "---"])]);
  for (const task of tasks) {
    const cell = (arm: Arm, model: Model) =>
      all
        .filter((r) => r.task === task && r.arm === arm && r.model === model)
        .map((r) => r.verdict.right)
        .join("+");
    row([
      task.id,
      Object.keys(task.answer).length,
      ...ARMS.flatMap((arm) => [cell(arm, "haiku"), cell(arm, "sonnet")]),
    ]);
  }
}

function unknown(): void {
  const seen = new Map<string, number>();
  for (const { task, verdict } of results())
    for (const { field, given } of verdict.wrong) {
      const key = `${task.id} ${field}: ${given}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
  for (const [key, times] of [...seen].sort()) console.log(times, key);
}

if (action === "prepare") prepare();
else if (action === "run") await runAll();
else if (action === "report") report();
else if (action === "unknown") unknown();
else {
  console.error(USAGE);
  process.exit(2);
}
