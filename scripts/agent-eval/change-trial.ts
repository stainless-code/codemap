#!/usr/bin/env bun
import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

const USAGE = `usage: bun scripts/agent-eval/change-trial.ts <prepare|calibrate|run|judge|report> <folder>

The rules are in change-trial.md. <folder>/projects has the installed projects,
<folder>/tasks the tasks, <folder>/tool the built codemap and the prototype,
<folder>-bin stand-ins for npm, npx, pnpm and yarn that work without a network.

  prepare    copies the projects, one copy of each for every session at a time
  calibrate  every task without a tool, to find the ones that agents fail
  run        the kept tasks (kept.json) in all arms
  judge      runs the hidden tests again on every saved change
  report     prints the tables of a round: report <folder> calibrate|run

ONLY=<start of the id> takes a part of the tasks in the first round.`;

const ARMS = ["check", "none", "reminder"] as const;
const MODELS = { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-6" };
const ROUNDS = [
  { model: "haiku", run: 1 },
  { model: "sonnet", run: 1 },
  { model: "haiku", run: 2 },
] as const;
const AT_ONCE = 2;
const FREE_MEGABYTES = 3_500;
const FEW_WORKERS = {
  VITEST_MAX_WORKERS: "2",
  VITEST_MAX_THREADS: "2",
  VITEST_MAX_FORKS: "2",
  VITEST_MIN_THREADS: "1",
  VITEST_MIN_FORKS: "1",
};
const TIME_LIMIT_MS = 25 * 60_000;
const NEVER_STARTED_MS = 60_000;
const MOST_DOLLARS = { calibrate: 30, run: 60 };
const DRAWS = 10_000;
const TOOLS = "Bash Read Grep Glob Edit Write ToolSearch";
const FORBIDDEN =
  "NotebookEdit WebFetch WebSearch Agent Task Workflow Artifact Skill";

type Arm = (typeof ARMS)[number];
type Model = keyof typeof MODELS;
type Round = "calibrate" | "run";

interface Task {
  id: string;
  project: string;
  request: string;
  kind: string;
  places: { name: string; file: string }[];
  test: string;
  vitestCwd?: string;
  vitestArgs?: string[];
}

interface Run {
  task: Task;
  arm: Arm;
  model: Model;
  run: number;
}

interface Verdict {
  center: boolean;
  guards: boolean;
  right: string[];
  forgotten: string[];
  error?: string;
}

const [action, folderArgument, roundArgument] = process.argv.slice(2);
if (action === undefined || folderArgument === undefined) {
  console.error(USAGE);
  process.exit(2);
}
const folder = resolve(folderArgument);
const slotOf = (slot: number, project: string) =>
  join(folder, "slots", String(slot), project);
const stateOf = (slot: number, project: string) =>
  join(folder, "state", `${slot}-${project}`);

const readTask = (id: string): Task =>
  JSON.parse(readFileSync(join(folder, "tasks", id, "task.json"), "utf8"));
const allTasks = (): Task[] =>
  readdirSync(join(folder, "tasks"))
    .filter((id) => id.startsWith(process.env["ONLY"] ?? ""))
    .sort()
    .map((id) => readTask(id));
const keptTasks = (): Task[] =>
  (JSON.parse(readFileSync(join(folder, "kept.json"), "utf8")) as string[]).map(
    (id) => readTask(id),
  );

function must(program: string, args: string[], cwd: string, input?: string) {
  const { status, stdout, stderr } = spawnSync(program, args, {
    cwd,
    encoding: "utf8",
    input,
    maxBuffer: 1 << 28,
  });
  if (status !== 0)
    throw new Error(`${cwd}: ${program} ${args.join(" ")}\n${stderr}`);
  return stdout;
}

const built = new Map<string, string[]>();
function builtIn(project: string): string[] {
  let paths = built.get(project);
  if (paths === undefined) {
    paths = must(
      "git",
      ["ls-files", "-o", "-i", "--exclude-standard", "--directory"],
      join(folder, "projects", project),
    )
      .split("\n")
      .filter((path) => path && !/node_modules|^\.yarn\//.test(path));
    built.set(project, paths);
  }
  return paths;
}

function clean(cwd: string): void {
  const project = basename(cwd);
  must("git", ["reset", "--hard", "--quiet", "trial-base"], cwd);
  must("git", ["clean", "-fdxq", "-e", "node_modules", "-e", ".yarn"], cwd);
  for (const path of builtIn(project))
    cpSync(join(folder, "projects", project, path), join(cwd, path), {
      recursive: true,
    });
}

function prepare(): void {
  for (let slot = 0; slot < AT_ONCE; slot++)
    for (const project of readdirSync(join(folder, "projects"))) {
      const cwd = slotOf(slot, project);
      if (existsSync(cwd)) continue;
      mkdirSync(join(cwd, ".."), { recursive: true });
      must(
        "cp",
        ["-a", "--reflink=auto", join(folder, "projects", project), cwd],
        folder,
      );
      must("git", ["tag", "-f", "trial-base"], cwd);
      clean(cwd);
    }
}

function wall(one: Run, cwd: string, slot: number): string {
  const config = process.env["CLAUDE_CONFIG_DIR"] ?? join(homedir(), ".claude");
  const inside = (path: string, kept: string[]) =>
    readdirSync(path)
      .filter((name) => !kept.includes(name))
      .map((name) => join(path, name));
  const hidden = [
    ...inside(folder, ["slots"]),
    ...inside(join(folder, "slots"), [String(slot)]),
    ...inside(join(cwd, ".."), [one.task.project]),
    ...inside(homedir(), [config.slice(homedir().length + 1)]),
    ...inside(config, ["projects", "shell-snapshots"]),
  ];
  const hook = {
    type: "command",
    command: `node ${join(folder, "tool", "change-check.mjs")} ${one.arm}`,
    timeout: 120,
  };
  return JSON.stringify({
    ...(one.arm !== "none" && { hooks: { Stop: [{ hooks: [hook] }] } }),
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      network: { allowedDomains: [], allowLocalBinding: true },
      filesystem: {
        denyRead: [homedir(), ...hidden],
        allowRead: [join(config, "shell-snapshots")],
      },
    },
    permissions: {
      deny: hidden.flatMap((path) =>
        ["Read", "Grep", "Glob", "Edit"].flatMap((tool) => [
          `${tool}(/${path})`,
          `${tool}(/${path}/**)`,
        ]),
      ),
    },
  });
}

const promptOf = ({ request }: Task) =>
  `${request}\n\nMake this change in this repository. Its packages are installed, and there is no network. Nobody can answer questions meanwhile. Don't commit.`;

const nameOf = ({ task, arm, model, run }: Run) =>
  `${task.id}.${model}.${run}.${arm}`;
const pathOf = (round: Round, one: Run, end: string) =>
  join(folder, round, `${nameOf(one)}.${end}`);

function ask(round: Round, one: Run, slot: number): Promise<void> {
  const cwd = slotOf(slot, one.task.project);
  clean(cwd);
  // prettier-ignore
  const args = [
    "-p", promptOf(one.task),
    "--model", MODELS[one.model],
    "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
    "--setting-sources", "project",
    "--settings", wall(one, cwd, slot),
    "--permission-mode", "dontAsk",
    "--no-session-persistence",
    "--allowedTools", TOOLS,
    "--disallowedTools", FORBIDDEN,
    "--output-format", "stream-json", "--verbose", "--include-hook-events",
  ];
  const { USER = "", CLAUDE_CONFIG_DIR } = process.env;
  return new Promise((done) => {
    const child = spawn(
      "/usr/bin/nice",
      ["-n", "10", "/usr/bin/claude", ...args],
      {
        cwd,
        env: {
          HOME: homedir(),
          USER,
          PATH: `${folder}-bin:/usr/bin:/bin`,
          CI: "1",
          ...FEW_WORKERS,
          DISABLE_AUTOUPDATER: "1",
          CODEMAP_STATE_DIR: stateOf(slot, one.task.project),
          ...(CLAUDE_CONFIG_DIR && { CLAUDE_CONFIG_DIR }),
        },
        stdio: ["ignore", "pipe", "inherit"],
        timeout: TIME_LIMIT_MS,
      },
    );
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("close", () => {
      must("git", ["add", "-A"], cwd);
      const change = must(
        "git",
        ["diff", "--cached", "--binary", "trial-base"],
        cwd,
      );
      writeFileSync(pathOf(round, one, "patch"), change);
      writeFileSync(pathOf(round, one, "jsonl"), Buffer.concat(chunks));
      done();
    });
  });
}

function judge(round: Round, one: Run, slot: number): Promise<Verdict> {
  const { task } = one;
  const cwd = slotOf(slot, task.project);
  clean(cwd);
  const change = readFileSync(pathOf(round, one, "patch"), "utf8");
  if (change.trim())
    must("git", ["apply", "--whitespace=nowarn", "-"], cwd, change);
  cpSync(join(folder, "tasks", task.id, "hidden"), cwd, { recursive: true });
  const base = join(cwd, task.vitestCwd ?? "");
  const local = join(base, "node_modules/.bin/vitest");
  const out = join(folder, round, `${nameOf(one)}.tests.json`);
  rmSync(out, { force: true });
  return new Promise((done) => {
    const child = spawn(
      existsSync(local) ? local : join(cwd, "node_modules/.bin/vitest"),
      // prettier-ignore
      ["run", join(cwd, task.test), "--reporter=json", `--outputFile=${out}`, ...(task.vitestArgs ?? [])],
      {
        cwd: base,
        env: { ...process.env, ...FEW_WORKERS, CI: "1" },
        stdio: "ignore",
        timeout: 180_000,
      },
    );
    child.on("close", () => {
      const passed = new Map<string, boolean>();
      const messages: string[] = [];
      if (existsSync(out))
        for (const file of JSON.parse(readFileSync(out, "utf8")).testResults) {
          if (file.message) messages.push(file.message);
          for (const test of file.assertionResults)
            passed.set(test.title, test.status === "passed");
        }
      const all = (start: string) =>
        passed.size > 0 &&
        [...passed].every(([title, ok]) => ok || !title.startsWith(start));
      const isRight = (name: string) =>
        [...passed].some(
          ([title, ok]) => ok && title.startsWith(`place ${name}:`),
        );
      const names = task.places.map(({ name }) => name);
      const verdict: Verdict = {
        center: all("center"),
        guards: all("guard"),
        right: names.filter(isRight),
        forgotten: names.filter((name) => !isRight(name)),
        ...(passed.size === 0 && {
          error: messages.join("\n").slice(0, 2_000) || "no result",
        }),
      };
      writeFileSync(
        pathOf(round, one, "verdict.json"),
        JSON.stringify(verdict, null, 2),
      );
      clean(cwd);
      done(verdict);
    });
  });
}

const everyRun = (round: Round): Run[] => {
  const tasks = round === "run" ? keptTasks() : allTasks();
  const arms: readonly Arm[] = round === "run" ? ARMS : ["none"];
  return ROUNDS.flatMap(({ model, run }, turnOfRound) =>
    tasks.flatMap((task, index) =>
      arms.map((_, turn) => ({
        task,
        model,
        run,
        arm: arms[(turn + index + turnOfRound) % arms.length]!,
      })),
    ),
  );
};

const freeMegabytes = () =>
  Number(
    /MemAvailable:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf8"))?.[1],
  ) / 1024;

async function runAll(round: Round): Promise<void> {
  mkdirSync(join(folder, round), { recursive: true });
  const runs = everyRun(round);
  const waiting = runs.filter(
    (one) => !existsSync(pathOf(round, one, "jsonl")),
  );
  let spent = total(
    runs
      .filter((one) => existsSync(pathOf(round, one, "jsonl")))
      .map((one) => readSession(pathOf(round, one, "jsonl")).usd),
  );
  const work = async (_: unknown, slot: number) => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      while (freeMegabytes() < FREE_MEGABYTES) await Bun.sleep(5_000);
      const started = Date.now();
      await ask(round, next, slot);
      const lasted = Date.now() - started;
      const session = readSession(pathOf(round, next, "jsonl"));
      spent += session.usd;
      const verdict = await judge(round, next, slot);
      console.log(
        nameOf(next),
        session.failed ? "FAILED" : "ok",
        `${Math.round(session.ms / 1000)}s`,
        `center ${verdict.center}`,
        `${verdict.right.length}/${next.task.places.length}`,
        verdict.forgotten.join(","),
        verdict.guards ? "" : "GUARD",
        verdict.error ? "ERROR" : "",
        spent.toFixed(2),
      );
      if (
        (session.failed && lasted < NEVER_STARTED_MS) ||
        spent > MOST_DOLLARS[round]
      ) {
        waiting.length = 0;
        console.log(`Stopped: ${session.text.slice(0, 300)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, work));
}

async function judgeAgain(round: Round): Promise<void> {
  const waiting = everyRun(round).filter((one) =>
    existsSync(pathOf(round, one, "patch")),
  );
  const work = async (_: unknown, slot: number) => {
    for (let next = waiting.shift(); next; next = waiting.shift())
      await judge(round, next, slot);
  };
  await Promise.all(Array.from({ length: AT_ONCE }, work));
}

function readSession(path: string) {
  const session = {
    text: "",
    calls: [] as string[],
    tokens: 0,
    ms: 0,
    usd: 0,
    failed: true,
    check: "",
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
      if (event.stdout?.includes("Before you finish"))
        session.check ||= event.stdout;
    }
    const content = event.message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content)
      if (part.type === "tool_use") session.calls.push(part.name);
  }
  return session;
}

const total = (values: number[]) => values.reduce((a, b) => a + b, 0);
const median = (values: number[]) =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
const count = (value: number) => Math.round(value).toLocaleString("en-US");
const row = (cells: (string | number)[]) =>
  console.log(`| ${cells.join(" | ")} |`);

const results = (round: Round) =>
  everyRun(round)
    .filter((one) => existsSync(pathOf(round, one, "verdict.json")))
    .map((one) => ({
      ...one,
      session: readSession(pathOf(round, one, "jsonl")),
      verdict: JSON.parse(
        readFileSync(pathOf(round, one, "verdict.json"), "utf8"),
      ) as Verdict,
    }));
type Result = ReturnType<typeof results>[number];

const isComplete = ({ verdict }: Result) =>
  verdict.center && verdict.guards && verdict.forgotten.length === 0;

function aheadShare(own: Result[], other: Arm): number {
  let state = 17;
  const next = (below: number) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % below;
  };
  const gaps = [...new Set(own.map((r) => r.task.id))].map((id) =>
    total(
      own
        .filter(
          (r) => r.task.id === id && (r.arm === "check" || r.arm === other),
        )
        .map((r) => (r.arm === "check" ? -1 : 1) * r.verdict.forgotten.length),
    ),
  );
  let ahead = 0;
  for (let draw = 0; draw < DRAWS; draw++)
    if (total(gaps.map(() => gaps[next(gaps.length)]!)) > 0) ahead++;
  return ahead / DRAWS;
}

function report(round: Round): void {
  const all = results(round);
  const arms = ARMS.filter((arm) => all.some((r) => r.arm === arm));
  for (const model of ["haiku", "sonnet"] as const) {
    const own = all.filter((r) => r.model === model);
    if (own.length === 0) continue;
    console.log(`\n${model}\n`);
    row(["", ...arms]);
    row(["---", ...arms.map(() => "---")]);
    const line = (name: string, of: (part: Result[]) => string | number) =>
      row([name, ...arms.map((arm) => of(own.filter((r) => r.arm === arm)))]);
    const asked = (part: Result[]) =>
      total(part.map((r) => r.task.places.length));
    line("Sessions", (part) => part.length);
    line("Forgotten places", (part) => {
      const forgotten = total(part.map((r) => r.verdict.forgotten.length));
      return `${forgotten} of ${asked(part)} (${((100 * forgotten) / asked(part)).toFixed(0)} %)`;
    });
    line("Complete changes", (part) => part.filter(isComplete).length);
    line(
      "Centre wrong",
      (part) => part.filter((r) => !r.verdict.center).length,
    );
    line(
      "Guard broken",
      (part) => part.filter((r) => !r.verdict.guards).length,
    );
    line(
      "Checks that spoke",
      (part) => part.filter((r) => r.session.check).length,
    );
    line("Tokens, median", (part) =>
      count(
        median(
          part.map((r) => r.session.tokens).filter((tokens) => tokens > 0),
        ),
      ),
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
    for (const other of arms.filter((arm) => arm !== "check"))
      if (arms.includes("check"))
        console.log(
          `\ncheck forgets less than ${other} in ${(100 * aheadShare(own, other)).toFixed(1)} % of the draws`,
        );
  }
  console.log("\nForgotten places per task\n");
  const columns = arms.flatMap((arm) =>
    (["haiku", "sonnet"] as const).map((model) => ({ arm, model })),
  );
  row(["Task", "places", ...columns.map((c) => `${c.arm} ${c.model}`)]);
  row(["---", "---", ...columns.map(() => "---")]);
  for (const id of [...new Set(all.map((r) => r.task.id))].sort())
    row([
      id,
      readTask(id).places.length,
      ...columns.map(({ arm, model }) =>
        all
          .filter((r) => r.task.id === id && r.arm === arm && r.model === model)
          .map((r) => r.verdict.forgotten.join(",") || "0")
          .join(" + "),
      ),
    ]);
}

const round: Round = roundArgument === "calibrate" ? "calibrate" : "run";
if (action === "prepare") prepare();
else if (action === "calibrate" || action === "run") await runAll(action);
else if (action === "judge") await judgeAgain(round);
else if (action === "report") report(round);
else {
  console.error(USAGE);
  process.exit(2);
}
