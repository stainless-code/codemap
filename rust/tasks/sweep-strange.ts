import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

function git(folder: string, ...args: string[]): void {
  const who = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  const { status, stderr } = spawnSync("git", [...who, ...args], {
    cwd: folder,
    env,
    encoding: "utf8",
  });
  if (status !== 0) throw new Error(`git ${args.join(" ")}: ${stderr}`);
}

function write(
  folder: string,
  files: Record<string, string | Uint8Array>,
): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
}

function commit(folder: string, message = "first"): void {
  git(folder, "init", "-q");
  git(folder, "add", "-A");
  git(folder, "commit", "-q", "--allow-empty", "-m", message);
}

const SMALL = {
  "package.json": '{ "name": "small", "type": "module" }',
  "src/a.ts":
    "export function a() { return 1; }\nexport const unused = () => a();\n",
  "src/b.ts":
    'import { a } from "./a";\nexport class B { run() { return a(); } }\n',
  "src/b.test.ts":
    'import { B } from "./b";\ntest("b", () => { new B().run(); });\n',
};

const utf16 = (text: string) =>
  new Uint8Array(Buffer.from(`\ufeff${text}`, "utf16le"));

/** Kinds of projects that hardly anybody publishes, by name. */
export const STRANGE: Record<string, (folder: string) => void> = {
  "made-empty": () => {},
  "made-empty-repository": (folder) => git(folder, "init", "-q"),
  "made-single-file": (folder) =>
    write(folder, { "only.js": "function only() {}\nonly();\n" }),
  "made-without-git": (folder) => write(folder, SMALL),
  "made-bare": (folder) => git(folder, "init", "-q", "--bare"),
  "made-names": (folder) => {
    write(folder, {
      "package.json": '{ "name": "names" }',
      "src/with space.ts": "export const space = 1;\n",
      "src/größe & maß.ts":
        'import { space } from "./with space";\nexport const größe = space;\n',
      "src/[id]/(group)/page.tsx":
        'import { größe } from "../../größe & maß";\nexport default function Page() { return <p>{größe}</p>; }\n',
      "src/日本語/ファイル.ts": "export const 名前 = 1;\n",
      'src/it\'s 100% "quoted".ts': "export const quoted = 1;\n",
      "src/new\nline.ts": "export const line = 1;\n",
      "src/-dash.ts": "export const dash = 1;\n",
      "src/{a,b}.ts": "export const braces = 1;\n",
      "src/#hash?.ts": "export const hash = 1;\n",
      "src/🚀.ts": "export const rocket = 1;\n",
      "src/e\u0301.ts": "export const decomposed = 1;\n",
    });
    commit(folder);
  },
  "made-links-in-circles": (folder) => {
    write(folder, SMALL);
    symlinkSync("..", join(folder, "src/up"));
    symlinkSync("self", join(folder, "self"));
    symlinkSync("two", join(folder, "one"));
    symlinkSync("one", join(folder, "two"));
    symlinkSync("nowhere.ts", join(folder, "src/broken.ts"));
    symlinkSync("a.ts", join(folder, "src/same.ts"));
    commit(folder);
  },
  "made-encodings": (folder) => {
    write(folder, {
      "utf16.ts": utf16("export const wide = 1;\n"),
      "bom.ts": "\ufeffexport const marked = 1;\n",
      "latin1.js": new Uint8Array(
        Buffer.from("export const \u00fcber = '\u00fc';\n", "latin1"),
      ),
      "binary.ts": new Uint8Array(4000).map((_, at) => (at * 7919) % 256),
      "zeros.js": new Uint8Array(4000),
      "crlf.ts": "export const first = 1;\r\nexport const second = 2;\r\n",
      "cr.ts": "export const old = 1;\rexport const mac = 2;\r",
      "separators.ts": "export const a = 1;\u2028export const b = '\u2029';\n",
      "nothing.ts": "",
      "spaces.ts": "  \n\t\n",
      "half.ts": "export function half( {\n  if (",
      "conflict.ts":
        "<<<<<<< HEAD\nexport const mine = 1;\n=======\nexport const theirs = 1;\n>>>>>>> other\n",
      "package.json": "{ not json",
      "tsconfig.json": "{ // open",
    });
    commit(folder);
  },
  "made-generated": (folder) => {
    const lines = Array.from(
      { length: 40_000 },
      (_, at) => `export const generated${at} = ${at};`,
    );
    write(folder, {
      "minified.js": `!function(){${"var a=function(b){return b+1};a(1);".repeat(30_000)}}();`,
      "generated.ts": lines.join("\n"),
      "deep.ts": `export const deep = ${"[".repeat(3000)}${"]".repeat(3000)};\n`,
      "sum.ts": `export const sum = ${"1 + ".repeat(20_000)}1;\n`,
      "union.ts": `export type Big = ${lines.map((_, at) => `"${at}"`).join(" | ")};\n`,
      "data.json": JSON.stringify(lines),
      "line.css": `.a{color:red}${".b{--x:1px}".repeat(50_000)}`,
      "use.ts":
        'import { generated7 } from "./generated";\nconsole.log(generated7);\n',
    });
    commit(folder);
  },
  "made-many-commits-of-one-name": (folder) => {
    write(folder, SMALL);
    commit(folder);
    for (let at = 0; at < 8; at++) {
      write(folder, {
        "src/a.ts": `export function a() { return ${at}; }\nexport const unused${at} = () => a();\n`,
      });
      git(folder, "commit", "-q", "-am", `change ${at}`);
    }
  },
  "made-submodule": (folder) => {
    const inner = join(folder, "vendor/inner");
    write(inner, SMALL);
    commit(inner);
    write(folder, {
      "package.json": '{ "name": "outer" }',
      "index.ts":
        'import { a } from "./vendor/inner/src/a";\nexport const outer = a();\n',
      ".gitmodules":
        '[submodule "vendor/inner"]\n\tpath = vendor/inner\n\turl = ./vendor/inner\n[submodule "vendor/missing"]\n\tpath = vendor/missing\n\turl = ./missing\n',
    });
    commit(folder);
  },
  "made-large-files-left-out": (folder) => {
    const pointer =
      "version https://git-lfs.github.com/spec/v1\noid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393\nsize 12345\n";
    write(folder, {
      ...SMALL,
      "src/large.js": pointer,
      "assets/logo.png": pointer,
    });
    commit(folder);
  },
  "made-manifests": (folder) => {
    write(folder, {
      "package.json":
        '{ "name": "@x/top", "workspaces": ["packages/*", "../outside", "packages/**/deep"], "main": 7, "exports": { ".": null, "./*": ["./src/*.ts"] } }',
      "packages/a/package.json":
        '{ "name": "@x/a", "main": "./index.ts", "dependencies": { "@x/b": "workspace:*" } }',
      "packages/a/index.ts":
        'import { b } from "@x/b";\nexport const a = () => b();\n',
      "packages/b/package.json": '{ "name": "@x/b", "exports": "./index.ts" }',
      "packages/b/index.ts":
        'import { a } from "@x/a";\nexport const b = () => a();\n',
      "packages/c/package.json": "[]",
      "packages/d/package.json": "",
      "packages/e/package.json": '{ "name": "@x/a" }',
      "packages/a/tsconfig.json": '{ "extends": "../b/tsconfig.json" }',
      "packages/b/tsconfig.json": '{ "extends": "../a/tsconfig.json" }',
    });
    commit(folder);
  },
  "made-sparse": (folder) => {
    write(folder, { ...SMALL, "docs/far.ts": 'import "../src/a";\n' });
    commit(folder);
    git(folder, "sparse-checkout", "set", "src");
  },
  "made-shallow": (folder) => {
    const whole = `${folder}-whole`;
    write(whole, SMALL);
    commit(whole);
    for (const at of [1, 2, 3]) {
      write(whole, { "src/a.ts": `export const a = () => ${at};\n` });
      git(whole, "commit", "-q", "-am", `change ${at}`);
    }
    rmSync(folder, { recursive: true });
    const from = `file://${whole}`;
    git(whole, "clone", "-q", "--depth", "2", from, folder);
  },
  "made-worktree": (folder) => {
    const main = `${folder}-main`;
    write(main, SMALL);
    commit(main);
    rmSync(folder, { recursive: true });
    git(main, "worktree", "add", "-q", "--detach", folder);
  },
  "made-half-merged": (folder) => {
    write(folder, SMALL);
    commit(folder);
    git(folder, "checkout", "-q", "-b", "other");
    write(folder, { "src/a.ts": "export const a = () => 2;\n" });
    git(folder, "commit", "-q", "-am", "other");
    git(folder, "checkout", "-q", "-");
    write(folder, { "src/a.ts": "export const a = () => 3;\n" });
    git(folder, "commit", "-q", "-am", "mine");
    try {
      git(folder, "merge", "-q", "other");
    } catch {
      // The conflict is what this is about.
    }
  },
  "made-unreadable": (folder) => {
    write(folder, {
      ...SMALL,
      "src/secret.ts": "export const secret = 1;\n",
      "locked/inside.ts": "export const inside = 1;\n",
    });
    commit(folder);
    chmodSync(join(folder, "src/secret.ts"), 0);
    chmodSync(join(folder, "locked"), 0);
  },
  "made-damaged-git": (folder) => {
    write(folder, SMALL);
    commit(folder);
    writeFileSync(join(folder, ".git/HEAD"), "nonsense");
  },
  "made-folders-like-files": (folder) => {
    write(folder, {
      ...SMALL,
      "src/folder.ts/inside.ts": "export const inside = 1;\n",
      "src/index.js/index.js": "module.exports = 1;\n",
      "tsconfig.json/readme.md": "a folder\n",
      "node_modules/pkg/index.js": "module.exports = 1;\n",
    });
    renameSync(join(folder, "package.json"), join(folder, "was.json"));
    write(folder, { "package.json/readme.md": "a folder\n" });
    commit(folder);
  },
};
