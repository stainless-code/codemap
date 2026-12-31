import { basename, dirname, join } from "node:path";

/** What a step can do with the project. */
export interface Project {
  files: () => string[];
  has: (path: string) => boolean;
  read: (path: string) => string;
  write: (path: string, text: string) => void;
  move: (from: string, to: string) => void;
  remove: (path: string) => void;
  /** A whole number below `end`. */
  next: (end: number) => number;
}

export const isPython = (path: string): boolean => /\.pyi?$/.test(path);

const DECLARED = /^(?:async )?(?:def|class) (\w+)/gm;
const TOP_LEVEL = /^(?:(?:async )?def|class|import|from|if|try) ?/gm;

/** Edits as somebody makes them in a project in Python. */
export function pythonSteps(project: Project): Record<string, () => string> {
  const { files, has, read, write, move, remove, next } = project;
  const pick = <T>(items: readonly T[]): T => items[next(items.length)]!;
  const modules = () => files().filter(isPython);
  const tests = () => {
    const found = modules().filter((path) => /(^|\/)test/.test(path));
    return found.length > 0 ? found : modules();
  };

  /** The full name of a module, from the folder above its outermost package. */
  const nameOf = (path: string): string => {
    const parts = path.replace(/(\/__init__)?\.pyi?$/, "").split("/");
    let first = parts.length - 1;
    while (first > 0 && has(join(...parts.slice(0, first), "__init__.py"))) {
      first--;
    }
    return parts.slice(first).join(".");
  };
  const namesIn = (path: string) =>
    [...read(path).matchAll(DECLARED)].map((match) => match[1]!);
  const pickName = (path: string) => {
    const names = namesIn(path);
    return names.length > 0 ? pick(names) : "made0";
  };
  /** In front of a statement at the top level, or at the end. */
  const insert = (path: string, text: string) => {
    const whole = read(path);
    const places = [...whole.matchAll(TOP_LEVEL)].map((match) => match.index);
    const place = pick([...places, whole.length]);
    const before = whole.slice(0, place);
    const isAtLineStart = before === "" || before.endsWith("\n");
    write(
      path,
      `${before}${isAtLineStart ? "" : "\n"}${text}\n${whole.slice(place)}`,
    );
    return `${path} ${text.trim().split("\n").join("\\n")}`;
  };

  let made = 0;
  return {
    "add a function": () => {
      const n = made++;
      const name = pick([`made${n}`, `_made${n}`, `test_made${n}`]);
      return insert(pick(modules()), `def ${name}(x):\n    return x\n\n`);
    },
    "add a class": () => {
      const [path, target] = [pick(modules()), pick(modules())];
      const base = pickName(target);
      return insert(
        path,
        `from ${nameOf(target)} import ${base}\nclass Made${made++}(${base}):\n    def save(self):\n        self.check()\n        super().save()\n\n`,
      );
    },
    "change the bases of a class": () => {
      const found = modules().filter((path) =>
        /^class \w+\(.+\):$/m.test(read(path)),
      );
      if (found.length === 0) return "no class with a base";
      const path = pick(found);
      const text = read(path);
      const [whole, start, bases] = pick([
        ...text.matchAll(/^(class \w+)\(([^()=]+)\):$/gm),
      ]) ?? ["", "", ""];
      if (!whole) return "no class with a plain base";
      const target = pick(modules());
      const own = pickName(target);
      const all = bases!.split(",").map((base) => base.trim());
      const [before, after] = pick([
        [`from ${nameOf(target)} import ${own}\n`, [own, ...all]],
        ["from unittest import TestCase\n", ["TestCase", ...all]],
        ["from nowhere import Unknown\n", ["Unknown", ...all]],
        ["", all.toReversed()],
        ["", all.slice(1)],
      ] as [string, string[]][]);
      write(
        path,
        text.replace(whole, `${before}${start}(${after.join(", ")}):`),
      );
      return `${path} ${whole} -> ${after.join(", ")}`;
    },
    "write a type": () => {
      const target = pick(modules());
      const name = pickName(target);
      const typed = pick([
        name,
        `"${name}"`,
        `${name} | None`,
        `list[${name}]`,
      ]);
      const methods = [...read(target).matchAll(/^ +def (\w+)/gm)];
      const method = methods.length > 0 ? pick(methods)[1]! : "save";
      const n = made++;
      const text = pick([
        `def made${n}(x: ${typed}):\n    x.${method}()\n`,
        `def made${n}() -> ${typed}: ...\ndef use${n}():\n    made${n}().${method}()\n`,
        `class Made${n}:\n    def __init__(self, x: ${typed}):\n        self.it = x\n        self.own = ${name}()\n    def run(self):\n        self.it.${method}()\n        self.own.${method}()\n`,
        `made${n} = ${name}()\ndef use${n}():\n    made${n}.${method}()\n    x = ${name}()\n    if isinstance(x.it, ${name}): x.it.${method}()\n    x.${method}()\n`,
        `class Made${n}:\n    it: ${typed}\n    def run(self):\n        self.it.${method}()\ndef use${n}(x: Made${n}):\n    x.it.${method}()\n`,
      ]);
      return insert(
        pick(modules()),
        `from ${nameOf(target)} import ${name}\n${text}\n`,
      );
    },
    "go through a type that is written": () => {
      const known = modules().filter((path) => /^    it: /m.test(read(path)));
      if (known.length === 0) return "(none)";
      const target = pick(known);
      const text = read(target);
      const [, name, method] =
        /^class (\w+):\n    it: .*\n.*\n.*it\.(\w+)/m.exec(text) ?? [];
      const other = pickName(pick(modules()));
      if (next(2) === 0) {
        write(target, text.replace(/^    it: .*/m, `    it: ${other}`));
        return `${target} it: ${other}`;
      }
      return insert(
        pick(modules()),
        `from ${nameOf(target)} import ${name}\ndef through${made++}(x: ${name}):\n    x.it.${method}()\n\n`,
      );
    },
    "rename in one file": () => {
      const path = pick(modules());
      const name = pickName(path);
      write(
        path,
        read(path).replaceAll(new RegExp(`\\b${name}\\b`, "g"), `${name}X`),
      );
      return `${path} ${name}`;
    },
    "import a module": () => {
      const target = pick(modules());
      const name = nameOf(target);
      const parent = name.split(".").slice(0, -1).join(".");
      const last = name.split(".").at(-1)!;
      const text = pick([
        `import ${name}`,
        `import ${name} as other\nother.${pickName(target)}()`,
        parent ? `from ${parent} import ${last}` : `import ${last}`,
        `from ${name} import *`,
        `from ${name} import ${pickName(target)}  # noqa: F401`,
        `if TYPE_CHECKING:\n    from ${name} import ${pickName(target)}`,
        `try:\n    import ${name}\nexcept ImportError:\n    ${last} = None`,
        `def load${made++}():\n    from ${name} import ${pickName(target)} as f\n    return f()`,
        `importlib.import_module("${name}")`,
      ]);
      return insert(pick(modules()), text);
    },
    "import from a neighbour": () => {
      const path = pick(modules());
      const near = modules().filter((one) => dirname(one) === dirname(path));
      const target = pick(near);
      const module = basename(target).replace(/\.pyi?$/, "");
      const from = module === "__init__" ? "." : `.${module}`;
      const text = pick([
        `from ${from} import ${pickName(target)}`,
        `from ${from} import *`,
        `from . import ${module}`,
        `from .. import ${module}`,
        `from .missing${next(3)} import ${pickName(target)}`,
      ]);
      return insert(path, text);
    },
    "add a module that is missing": () => {
      const path = pick(modules());
      const wanted = [...read(path).matchAll(/^from \.(\w+) import/gm)];
      const name = wanted.length > 0 ? pick(wanted)[1]! : `missing${next(3)}`;
      const added = join(
        dirname(path),
        pick([`${name}.py`, `${name}.pyi`, `${name}/__init__.py`]),
      );
      if (has(added)) return `${added} (there)`;
      write(added, "def made0(): pass\n");
      return added;
    },
    "add or delete an __init__.py": () => {
      const path = join(dirname(pick(modules())), "__init__.py");
      if (has(path)) remove(path);
      else write(path, "");
      return path;
    },
    "make a package of a module": () => {
      const path = pick(modules());
      if (basename(path).startsWith("__init__")) return `${path} (is one)`;
      const to = path.replace(/\.(pyi?)$/, "/__init__.$1");
      if (has(to) || has(dirname(to))) return `${path} (there)`;
      move(path, to);
      return `${path} -> ${to}`;
    },
    "move a folder": () => {
      const from = dirname(pick(modules()));
      if (from === ".") return "(the root)";
      const to = `${from}_moved${made++}`;
      move(from, to);
      return `${from} -> ${to}`;
    },
    "change what a module offers": () => {
      const path = pick(modules());
      const name = pickName(path);
      const text = read(path);
      if (/^__all__/m.test(text) && next(2) === 0) {
        write(path, text.replace(/^__all__/m, "_all"));
        return `${path} without __all__`;
      }
      const list = pick([
        `__all__ = ["${name}"]`,
        `__all__ += ["${name}"]`,
        `__all__ = []`,
        `__all__ = [name for name in dir()]`,
      ]);
      return insert(path, list);
    },
    "write a fixture": () => {
      const folder = dirname(pick(tests()));
      const path = join(
        folder,
        pick(["conftest.py", "conftest.py", "helpers.py"]),
      );
      const name = pick(["db", "client", "app", "made"]);
      const text = pick([
        `import pytest\n@pytest.fixture\ndef ${name}(request): pass\n`,
        `import pytest\n@pytest.fixture(autouse=True)\ndef ${name}(${name}): pass\n`,
        `pytest_plugins = ["${nameOf(pick(modules()))}"]\n`,
        `import sys, os\nsys.path.insert(0, os.path.dirname(__file__))\n`,
      ]);
      write(path, `${has(path) ? read(path) : ""}\n${text}`);
      return `${path} ${text.split("\n").join("\\n")}`;
    },
    "write a test": () => {
      const target = pick(modules());
      const [name, fixture] = [
        pickName(target),
        pick(["db", "client", "app", "made"]),
      ];
      return insert(
        pick(tests()),
        `from ${nameOf(target)} import ${name}\ndef test_made${made++}(${fixture}):\n    ${name}()\n\n`,
      );
    },
    "name something in a text": () => {
      const target = pick(modules());
      const name = pick([
        nameOf(target),
        `${nameOf(target)}.${pickName(target)}`,
        `${nameOf(target)}:${pickName(target)}`,
        pickName(target),
      ]);
      const how = next(3);
      if (how === 0) return insert(pick(modules()), `MADE = "${name}"`);
      const path = pick(["made.toml", "docs/made.md", "made.yml", "made.cfg"]);
      write(path, `${has(path) ? read(path) : ""}\nmade = "${name}"\n`);
      return `${path} ${name}`;
    },
    "edit a manifest": () => {
      const folder = pick([".", ".", dirname(pick(modules()))]);
      const path = join(
        folder,
        pick(["pyproject.toml", "setup.cfg", "pytest.ini"]),
      );
      const target = pick(modules());
      const source = pick([dirname(target), dirname(dirname(target)), "src"]);
      const script = `${nameOf(target)}:${pickName(target)}`;
      const text = path.endsWith("pyproject.toml")
        ? pick([
            `[project]\nname = "made"\n`,
            `[project]\nname = "made"\nclassifiers = ["Private :: Do Not Upload"]\n`,
            `[project.scripts]\nmade = "${script}"\n`,
            `[tool.setuptools.packages.find]\nwhere = ["${source}"]\n`,
            `[tool.pytest.ini_options]\npythonpath = ["${source}"]\n`,
            `[tool.ruff.lint.per-file-ignores]\n"${basename(target)}" = ["F401"]\n`,
          ])
        : path.endsWith("setup.cfg")
          ? pick([
              `[options.packages.find]\nwhere = ${source}\n`,
              `[options.entry_points]\nconsole_scripts =\n    made = ${script}\n`,
              `[flake8]\nper-file-ignores =\n    ${basename(target)}:F401\n`,
            ])
          : `[pytest]\npythonpath = ${source}\n`;
      // Two tables of one name are a mistake, so often it's the whole file.
      const isAdded = has(path) && next(2) === 0;
      write(path, isAdded ? `${read(path)}\n${text}` : text);
      return `${path} ${isAdded ? "+" : "="} ${text.split("\n").join("\\n")}`;
    },
    "edit the settings of Django": () => {
      const known = modules().filter((path) =>
        /(^|\/)(settings|wsgi|asgi)\.py$/.test(path),
      );
      const path = known.length > 0 ? pick(known) : "settings.py";
      const folder = dirname(pick(modules()));
      const text = pick([
        `sys.path.insert(0, os.path.join(BASE_DIR, "${folder}"))`,
        `INSTALLED_APPS = ["${nameOf(pick(modules()))}"]`,
        `MIDDLEWARE = ["${nameOf(pick(modules()))}.${pickName(pick(modules()))}"]`,
      ]);
      write(path, `${has(path) ? read(path) : ""}\n${text}\n`);
      return `${path} ${text}`;
    },
    "hide a module of Python": () => {
      const folder = dirname(pick(modules()));
      const path = join(folder, pick(["json.py", "types.py", "logging.py"]));
      if (has(path)) remove(path);
      else write(path, "def loads(): pass\ndef getLogger(): pass\n");
      return path;
    },
    "make a script, or no script": () => {
      const path = `bin/made${next(2)}`;
      const isScript = has(path) && read(path).startsWith("#!");
      const text = `import ${nameOf(pick(modules()))}\n`;
      write(path, isScript ? text : `#!/usr/bin/env python3\n${text}`);
      return `${path} ${isScript ? "without" : "with"} its first line`;
    },
    "add or delete a stub": () => {
      const path = `${pick(modules()).replace(/\.pyi?$/, "")}.pyi`;
      if (has(path)) remove(path);
      else write(path, "def made0() -> int: ...\n");
      return path;
    },
  };
}
