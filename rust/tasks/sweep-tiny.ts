import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const SAME =
  'const version = "19.0.0";\nexport const shared = version;\nshared.a;\n';
const SAME_IN_PYTHON =
  '__version__ = "19.0.0"\n\n\ndef shared():\n    return __version__\n';
const WITH_PYTHON = { ".codemap/config.json": '{ "python": true }' };

/**
 * Projects of up to five files, as somebody has who tries codemap for the first
 * time. There, SQLite can choose other ways through a query than in a large one.
 */
const FILES: Record<string, Record<string, string>> = {
  "tiny-json": { "package.json": '{ "name": "tiny" }' },
  "tiny-markdown": { "README.md": "# Tiny\n\nRun `node index.js`.\n" },
  "tiny-text": { "notes.txt": "nothing\n", LICENSE: "MIT\n" },
  "tiny-empty-files": { "a.ts": "", "b.js": "\n", "style.css": "" },
  "tiny-comments": { "a.ts": "// nothing\n", "b.ts": "/** later */\n" },
  "tiny-export": { "a.ts": "export function a() {\n  return 1;\n}\n" },
  "tiny-script": { "a.js": 'console.log("hello");\n' },
  "tiny-import": {
    "a.ts": "export const a = () => 1;\n",
    "b.ts": 'import { a } from "./a";\na();\n',
  },
  "tiny-circle": {
    "a.js": 'import { b } from "./b.js";\nexport const a = () => b();\n',
    "b.js": 'import { a } from "./a.js";\nexport const b = () => a();\n',
  },
  "tiny-same-names": { "a.js": SAME, "b.js": SAME, "c.js": SAME },
  "tiny-test": {
    "package.json": '{ "name": "tiny", "main": "sum.js" }',
    "sum.js": "exports.sum = (a, b) => a + b;\n",
    "sum.test.js":
      'const { sum } = require("./sum");\ntest("sum", () => expect(sum(1, 1)).toBe(2));\n',
  },
  "tiny-page": {
    "index.html": '<script type="module" src="/main.tsx"></script>\n',
    "main.tsx":
      'import { App } from "./App";\nimport "./style.css";\nrender(<App name="a" />);\n',
    "App.tsx":
      "type Props = { name: string };\nexport function App({ name }: Props) {\n  return <p className={name}>{name}</p>;\n}\n",
    "style.css": ".a {\n  color: var(--main);\n}\n",
  },
  "tiny-vue": {
    "main.js": 'import App from "./App.vue";\ncreateApp(App).mount("#app");\n',
    "App.vue":
      '<script setup>\nimport { a } from "./a.js";\n</script>\n\n<template>{{ a }}</template>\n',
    "a.js": "export const a = 1;\n",
  },
  "tiny-python": {
    ...WITH_PYTHON,
    "main.py": "from tools import add\n\nprint(add(1, 2))\n",
    "tools.py":
      '__all__ = ["add"]\n\n\ndef add(a, b):\n    return a + b\n\n\ndef unused():\n    pass\n',
    "test_tools.py":
      "from tools import add\n\n\ndef test_add():\n    assert add(1, 2) == 3\n",
  },
  "tiny-python-same-names": {
    ...WITH_PYTHON,
    "a.py": SAME_IN_PYTHON,
    "b.py": SAME_IN_PYTHON,
    "c.py": `from a import *\n${SAME_IN_PYTHON}`,
  },
  "tiny-python-package": {
    ...WITH_PYTHON,
    "pyproject.toml":
      '[project]\nname = "tiny"\n\n[project.scripts]\ntiny = "tiny.cli:main"\n',
    "tiny/__init__.py": 'from .cli import main\n\n__all__ = ["main"]\n',
    "tiny/cli.py":
      "import argparse\n\n\ndef main():\n    argparse.ArgumentParser().parse_args()\n",
  },
  "tiny-both-languages": {
    ...WITH_PYTHON,
    "package.json": '{ "name": "tiny", "main": "index.js" }',
    "index.js":
      'const { spawn } = require("child_process");\nspawn("python", ["run.py"]);\n',
    "run.py": 'print("hello")\n',
  },
  "tiny-types": {
    "types.d.ts":
      "export interface A {\n  b: string;\n}\ndeclare const C: A;\n",
  },
  "tiny-enum": {
    "a.ts":
      'export enum State {\n  On = "on",\n  Off = "off",\n}\nexport const now = State.On;\n',
  },
  "tiny-style": { "style.css": ":root {\n  --main: red;\n}\n" },
  "tiny-config": {
    "tsconfig.json": '{ "compilerOptions": { "strict": true } }',
    "vite.config.ts": "export default { root: '.' };\n",
  },
  "tiny-broken": { "a.ts": "export function a( {\n", "b.ts": "}\n" },
  "tiny-ignored": { ".gitignore": "*\n", "a.ts": "export const a = 1;\n" },
};

const WHO = ["-c", "user.name=t", "-c", "user.email=t@example.com"];

function make(folder: string, files: Record<string, string>): void {
  mkdirSync(folder, { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
  const steps = [
    ["init", "-q"],
    ["add", "-A"],
    ["commit", "-q", "--allow-empty", "-m", "first"],
  ];
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  for (const step of steps) {
    spawnSync("git", [...WHO, ...step], { cwd: folder, env });
  }
}

export const TINY: Record<string, (folder: string) => void> =
  Object.fromEntries(
    Object.entries(FILES).map(([name, files]) => [
      name,
      (folder: string) => make(folder, files),
    ]),
  );
