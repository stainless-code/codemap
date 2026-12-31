/** What Pyright and Python say about a copy of a project. */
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

/** Each module in a process of its own, because the first one loads others. */
const LOADER = `
import os, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
root, *files = sys.argv[1:]
def load(file):
    folder = top = os.path.dirname(os.path.join(root, file))
    while len(folder) > len(root):
        folder, inner = os.path.dirname(folder), folder
        if os.path.exists(os.path.join(inner, "__init__.py")):
            top = folder
    if file.startswith("src/"):
        top = os.path.join(root, "src")
    name = os.path.relpath(os.path.join(root, file), top)[:-3].replace(os.sep, ".")
    name = name.removesuffix(".__init__")
    first = "import django; django.setup(); " if "DJANGO_SETTINGS_MODULE" in os.environ else ""
    done = subprocess.run([sys.executable, "-B", "-c", f"{first}import {name}"], cwd=top,
                          capture_output=True, text=True, timeout=60)
    return file, done.returncode, (done.stderr.strip().split("\\n") or [""])[-1]
with ThreadPoolExecutor(6) as pool:
    for file, code, error in pool.map(load, files):
        print(file, "ok" if code == 0 else error, sep="\\t")
`;
/** What Python says when it loads each module, without tests. */
export function loaded(root: string): Map<string, string> {
  const files = run(root, "git", [
    "ls-files",
    "-co",
    "--exclude-standard",
    "*.py",
  ])
    .trim()
    .split("\n")
    .filter((path) => !/(^|\/)(tests?|docs|examples?|t)\//.test(path))
    .filter((path) => !/setup\.py$|__main__\.py$/.test(path))
    .filter((path) => existsSync(join(root, path)));
  const python = process.env.PYTHON ?? "python3";
  const out = run(root, python, ["-c", LOADER, root, ...files]);
  return new Map(
    out
      .trim()
      .split("\n")
      .map((line) => line.split("\t") as [string, string]),
  );
}
