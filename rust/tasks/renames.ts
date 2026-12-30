import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  utimesSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";

const [project, folder, seed, count] = process.argv.slice(2);
if (!project || !folder || !seed || !count) {
  console.error(
    "Usage: bun tasks/renames.ts <project> <own folder> <seed> <count>",
  );
  process.exit(2);
}

const ENTRY = resolve(import.meta.dirname, "../../src/index.ts");
const PROGRAM = resolve(import.meta.dirname, "../target/fast/codemap");
const own = join(resolve(folder), basename(project));
const versions = {
  typescript: { command: [process.execPath, ENTRY], root: join(own, "ts") },
  rust: { command: [PROGRAM], root: join(own, "rust") },
};

interface Outcome {
  text: string;
  files: Map<string, string>;
  milliseconds: number;
}

let state = Number(seed);
function random(below: number): number {
  state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
  return Math.floor((state / 2 ** 32) * below);
}
const pick = <T>(list: readonly T[]): T => list[random(list.length)]!;

for (const { command, root } of Object.values(versions)) {
  if (existsSync(root)) continue;
  mkdirSync(own, { recursive: true });
  const clone =
    process.platform === "darwin" ? ["-cR"] : ["-R", "--reflink=auto"];
  execFileSync("cp", [...clone, resolve(project), root]);
  execFileSync(command[0]!, [...command.slice(1), "--full"], {
    cwd: root,
    stdio: "ignore",
  });
}

const index = new Database(
  join(versions.typescript.root, ".codemap/index.db"),
  {
    readonly: true,
  },
);
interface Named {
  name: string;
  kind: string;
  file_path: string;
  name_line: number;
}
const from =
  "SELECT name, kind, file_path, name_line FROM symbols WHERE name GLOB '[A-Za-z_]*' AND";
const shared = index
  .query<Named, []>(
    `${from} is_exported = 1 AND scope_local_id = 0 ORDER BY id`,
  )
  .all();
const any = index.query<Named, []>(`${from} true ORDER BY id`).all();
index.close();

function randomRename(): string[] {
  const symbol = pick(random(10) < 7 ? shared : any);
  const newName = random(12) === 0 ? pick(any).name : `renamed${random(1000)}`;
  const args = [symbol.name, newName];
  if (random(3) > 0) args.push("--define-in", symbol.file_path);
  if (args.length > 2 && random(3) === 0) {
    args.push("--define-line", String(symbol.name_line));
  }
  if (random(6) === 0) args.push("--kind", symbol.kind);
  if (random(12) === 0) {
    args.push("--in-file", symbol.file_path.split("/").slice(0, 2).join("/"));
  }
  if (random(12) === 0) args.push("--params", "include_tests=false");
  return args;
}

async function run(
  { command, root }: (typeof versions)["rust"],
  args: readonly string[],
): Promise<Outcome> {
  const started = performance.now();
  const child = Bun.spawn([...command, "rename", ...args, "--yes", "--json"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, problem] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const milliseconds = performance.now() - started;
  const files = new Map<string, string>();
  for (const { file_path } of parse(out).files ?? []) {
    files.set(file_path, readFileSync(join(root, file_path), "latin1"));
  }
  return { text: normal(out) || problem, files, milliseconds };
}

function parse(out: string): { files?: { file_path: string }[] } {
  try {
    return JSON.parse(out);
  } catch {
    return {};
  }
}

function normal(out: string): string {
  const { mode, applied, files, conflicts, summary, skipped_uses, error } =
    parse(out) as Record<string, unknown>;
  const answer = {
    mode,
    applied,
    files,
    conflicts,
    summary,
    skipped_uses,
    error,
  };
  return JSON.stringify(answer, null, 1);
}

function restore(root: string, files: Iterable<string>): void {
  for (const file of files) {
    const original = join(project!, file);
    const { atime, mtime } = statSync(original);
    copyFileSync(original, join(root, file));
    utimesSync(join(root, file), atime, mtime);
  }
}

const changedOutside = (root: string): string =>
  execFileSync("git", ["status", "--porcelain", "--", ".", ":!.codemap"], {
    cwd: root,
    encoding: "utf8",
  });

const median = (times: readonly number[]): number =>
  Math.round(times.toSorted((a, b) => a - b)[times.length >> 1]!);

const before = Object.values(versions).map(({ root }) => changedOutside(root));
const times = { typescript: [] as number[], rust: [] as number[] };
const kinds = { renamed: 0, refused: 0, files: 0, skipped: 0, different: 0 };
for (let done = 0; done < Number(count); done++) {
  const args = randomRename();
  const [typescript, rust] = await Promise.all([
    run(versions.typescript, args),
    run(versions.rust, args),
  ]);
  times.typescript.push(typescript.milliseconds);
  times.rust.push(rust.milliseconds);
  kinds[rust.files.size > 0 ? "renamed" : "refused"]++;
  kinds.files += rust.files.size;
  kinds.skipped += rust.text.includes('"skipped_uses"') ? 1 : 0;
  const isSame =
    typescript.text === rust.text &&
    typescript.files.size === rust.files.size &&
    [...typescript.files].every(
      ([file, text]) => rust.files.get(file) === text,
    );
  if (!isSame) {
    kinds.different++;
    console.log(`DIFFERENT codemap rename ${args.join(" ")}`);
    const [old, now] = [typescript.text, rust.text].map((text) =>
      text.split("\n"),
    );
    console.log(
      old!
        .filter((line) => !now!.includes(line))
        .slice(0, 12)
        .map((line) => `  - ${line}`)
        .join("\n"),
    );
    console.log(
      now!
        .filter((line) => !old!.includes(line))
        .slice(0, 12)
        .map((line) => `  + ${line}`)
        .join("\n"),
    );
  }
  restore(versions.typescript.root, typescript.files.keys());
  restore(versions.rust.root, rust.files.keys());
}
const after = Object.values(versions).map(({ root }) => changedOutside(root));
if (before.join() !== after.join())
  console.log(`LEFT BEHIND\n${after.join("\n")}`);
console.log(
  `${basename(project)}: ${JSON.stringify(kinds)}, median ${median(times.typescript)} ms before, ${median(times.rust)} ms now`,
);
