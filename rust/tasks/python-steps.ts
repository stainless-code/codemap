import { basename, dirname, join } from "node:path";

/** What `updates.ts` gives to the steps of a language. */
export interface Project {
  /** A number below this one. */
  next(end: number): number;
  pick<T>(items: readonly T[]): T;
  read(path: string): string;
  write(path: string, text: string): void;
  move(from: string, to: string): void;
  remove(path: string): void;
  exists(path: string): boolean;
  files(): string[];
}

const DEFINED = /^(?:async def|def|class) (\w+)/gm;
/** Many modules have these, so only the way to them says who is meant. */
const EVERYDAY = ["data", "run", "get"];

export const isPython = (path: string): boolean => /\.pyi?$/.test(path);

/** Edits that decide where imports of Python lead, and what calls find. */
export function pythonSteps(project: Project): Record<string, () => string> {
  const { next, pick, read, write, exists } = project;
  let made = 0;
  const modules = () => project.files().filter(isPython);
  const folders = () => [...new Set(modules().map((path) => dirname(path)))];
  /** Behind the docstring and `from __future__`, where imports may stand. */
  const addAtTop = (path: string, lines: string) => {
    const text = read(path);
    const future = [...text.matchAll(/^from __future__ .*\n/gm)].at(-1);
    const at = future === undefined ? 0 : future.index + future[0].length;
    write(path, `${text.slice(0, at)}${lines}\n${text.slice(at)}`);
  };
  /** Also from a folder of sources, and sometimes with too few or many dots. */
  const nameFor = (from: string, module: string) => {
    const parts = module
      .replace(/(\/__init__)?\.pyi?$/, "")
      .split("/")
      .filter((part) => part !== "." && part !== "__init__");
    if (next(3) > 0) return parts.slice(next(5) === 0 ? 1 : 0).join(".");
    const above = dirname(from) === "." ? [] : dirname(from).split("/");
    let same = 0;
    while (same < above.length && above[same] === parts[same]) same++;
    const dots = ".".repeat(above.length - same + 1);
    return dots + parts.slice(same).join(".");
  };
  const namesIn = (path: string) =>
    [...read(path).matchAll(DEFINED)].map((match) => match[1]!);

  return {
    "add a function": () => {
      const path = pick(modules());
      const n = made++;
      const text = `\ndef made${n}():\n    return ${n}\n`;
      write(path, `${read(path).trimEnd()}\n${text}`);
      return path;
    },
    "add or delete a name that many have": () => {
      const path = pick(modules());
      const name = pick(EVERYDAY);
      const old = new RegExp(`\\n\\n(?:def|class) ${name}\\b.*\\n(?: .*\\n)+$`);
      const text = `${read(path).trimEnd()}\n`;
      const value = pick([
        `def ${name}():\n    pass\n`,
        `class ${name}:\n    def run(self):\n        pass\n`,
      ]);
      const isThere = old.test(text);
      write(path, isThere ? text.replace(old, "\n") : `${text}\n${value}`);
      return `${path} ${isThere ? "without" : "with"} ${name}`;
    },
    "rename a definition": () => {
      const path = pick(modules());
      const names = namesIn(path);
      if (names.length === 0) return `${path} (none)`;
      const name = pick(names);
      const word = new RegExp(`\\b${name}\\b`, "g");
      write(path, read(path).replaceAll(word, `${name}X`));
      return `${path} ${name}`;
    },
    "import a module and call it": () => {
      const [path, target] = [pick(modules()), pick(modules())];
      const module = nameFor(path, target);
      if (/^\.*$/.test(module)) return `${path} (nothing)`;
      const name = pick([...namesIn(target), ...EVERYDAY]);
      const last = module.split(".").at(-1)!;
      const outer = module.slice(0, module.length - last.length);
      const around = /^\.+$/.test(outer) ? outer : outer.replace(/\.$/, "");
      const ways = [
        `from ${module} import ${name}\n${name}()`,
        `from ${module} import ${name} as other${made}\nother${made++}()`,
        `from ${module} import *\n${name}()`,
      ];
      if (around !== "")
        ways.push(`from ${around} import ${last}\n${last}.${name}()`);
      if (!module.startsWith("."))
        ways.push(
          `import ${module}\n${module}.${name}()`,
          `import ${module} as m${made}\nm${made++}.${name}()`,
          `import ${module}\nclass Of${made++}(${module}.${name}):\n    pass`,
        );
      const lines = pick(ways);
      if (next(4) === 0) {
        const inside = lines.replaceAll("\n", "\n    ");
        // Python has no star in a function.
        if (!lines.includes("*")) {
          const text = `${read(path).trimEnd()}\n\ndef lazy${made++}():\n    ${inside}\n`;
          write(path, text);
          return `${path} lazy ${lines}`;
        }
      }
      addAtTop(path, lines);
      return `${path} ${lines}`;
    },
    "make or delete an `__init__.py`": () => {
      const path = join(pick(folders()), "__init__.py");
      if (exists(path) && next(2) === 0) {
        project.remove(path);
        return `without ${path}`;
      }
      const beside = modules().filter(
        (one) => dirname(one) === dirname(path) && one !== path,
      );
      const other = beside.length > 0 ? pick(beside) : undefined;
      const name = other && basename(other).replace(/\.pyi?$/, "");
      const lines = [""];
      if (name !== undefined)
        lines.push(
          `from . import ${name}\n`,
          `from .${name} import *\n`,
          `from .${name} import ${pick([...namesIn(other!), "data"])} as ${name}\n`,
          `__all__ = ["${name}"]\n`,
        );
      write(path, pick(lines));
      return path;
    },
    "make a package of a module, or the other way around": () => {
      const path = pick(modules());
      const isPackage = basename(path) === "__init__.py";
      if (isPackage && dirname(path) === ".") return `${path} (the top)`;
      const to = isPackage
        ? `${dirname(path)}.py`
        : path.replace(/\.pyi?$/, "/__init__.py");
      if (exists(to)) return `${to} (there)`;
      project.move(path, to);
      return `${path} -> ${to}`;
    },
    "add or delete a twin": () => {
      const path = pick(modules());
      const twin = pick([
        path.endsWith(".py") ? `${path}i` : path.replace(/i$/, ""),
        path.replace(/\.pyi?$/, "/__init__.py"),
        basename(path),
        join("src", path),
      ]);
      if (twin === path) return `${path} (itself)`;
      if (exists(twin)) project.remove(twin);
      else write(twin, "def data():\n    pass\n");
      return twin;
    },
    "say in a `conftest.py` where to look": () => {
      const path = join(pick(folders()), "conftest.py");
      const text = exists(path) ? read(path) : "";
      const old = /^sys\.path\.insert.*\n/m;
      const folder = pick(["lib", "src", "..", "tools"]);
      const line = `sys.path.insert(0, os.path.join(os.path.dirname(__file__), "${folder}"))\n`;
      const isThere = old.test(text);
      write(
        path,
        isThere
          ? text.replace(old, "")
          : `import os\nimport sys\n${line}${text}`,
      );
      return `${path} ${isThere ? "without it" : folder}`;
    },
    "add or delete a fixture": () => {
      const path = join(pick(folders()), "conftest.py");
      const text = exists(path) ? read(path) : "";
      const old = /^@pytest\.fixture\ndef box\(\):\n {4}.*\n/m;
      const isThere = old.test(text);
      const fixture = "@pytest.fixture\ndef box():\n    return 1\n";
      write(
        path,
        isThere ? text.replace(old, "") : `import pytest\n${text}\n${fixture}`,
      );
      return `${path} ${isThere ? "without" : "with"} box`;
    },
    "test with a fixture": () => {
      const path = join(pick(folders()), `test_made${made++}.py`);
      write(path, "def test_box(box):\n    assert box\n");
      return path;
    },
    "edit a `pyproject.toml`": () => {
      const path = join(pick([".", ".", ...folders()]), "pyproject.toml");
      const folder = pick(["lib", "src", "tools", "."]);
      write(
        path,
        pick([
          '[project]\nname = "made"\n',
          `[project]\nname = "made"\n[tool.setuptools.packages.find]\nwhere = ["${folder}"]\n`,
          `[project]\nname = "made"\n[tool.setuptools.package-dir]\nmade = "${folder}"\n`,
          `[tool.pytest.ini_options]\npythonpath = ["${folder}"]\n`,
        ]),
      );
      return `${path} ${folder}`;
    },
  };
}
