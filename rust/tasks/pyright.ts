/** What Pyright says about a copy of a project. */
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";

const PYRIGHT = (process.env.PYRIGHT ?? "uvx pyright").split(" ");

export interface Finding {
  file: string;
  line: number;
  text: string;
}

export function run(
  root: string,
  command: string,
  args: readonly string[],
): string {
  const { stdout, stderr } = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 2 ** 28,
  });
  return stdout || stderr;
}

/** A copy with Python switched on, and with the settings for Pyright. */
export function copyWithPython(project: string, folder: string): string {
  mkdirSync(folder, { recursive: true });
  const root = join(realpathSync(folder), basename(project));
  if (!existsSync(root)) cpSync(project, root, { recursive: true });
  mkdirSync(join(root, ".codemap"), { recursive: true });
  writeFileSync(join(root, ".codemap/config.json"), `{ "python": true }\n`);
  const sources = [
    ...new Set(
      readdirSync(root, { recursive: true, encoding: "utf8" })
        .filter((path) => /(?:^|\/)(?:src\/.*\.py|pyproject\.toml)$/.test(path))
        .map((path) => path.replace(/(^|\/)src\/.*/, "$1src"))
        .map((path) => (path.endsWith(".toml") ? dirname(path) : path))
        .map((path) => `../${path}`),
    ),
  ];
  writeFileSync(
    settingsOf(root),
    JSON.stringify({
      include: [".."],
      exclude: ["**/node_modules", "**/.venv"],
      executionEnvironments: [{ root: "..", extraPaths: sources }],
      typeCheckingMode: "basic",
    }),
  );
  return root;
}

const settingsOf = (root: string): string =>
  join(root, ".codemap/pyrightconfig.json");

export function findings(root: string): Finding[] {
  const [command, ...args] = PYRIGHT;
  const python = process.env.PYTHON ? ["--pythonpath", process.env.PYTHON] : [];
  const more = ["-p", settingsOf(root), ...python, "--outputjson"];
  const out = run(root, command!, [...args, ...more]);
  const { generalDiagnostics } = JSON.parse(out) as {
    generalDiagnostics: {
      file: string;
      rule?: string;
      message: string;
      range: { start: { line: number } };
    }[];
  };
  return generalDiagnostics.map(({ file, rule, message, range }) => ({
    file: relative(root, file),
    line: range.start.line + 1,
    text: `${rule} ${message}`,
  }));
}
