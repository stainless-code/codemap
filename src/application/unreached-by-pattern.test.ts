import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";

import { writeProjectFiles } from "../test-helpers/git-repo";
import { tempDirs } from "../test-helpers/temp-dirs";

const CLI = join(import.meta.dir, "../index.ts");
const makeDir = tempDirs();

type Files = Record<string, string>;
type Case = [name: string, code: string, reached: string[], listed?: string[]];

function query(files: Files, ...args: string[]) {
  const root = realpathSync(makeDir("codemap-pattern-"));
  writeProjectFiles(root, files);
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [CLI, "--root", root, "query", "--json", ...args],
    { encoding: "utf8" },
  );
  expect(status, stderr || stdout).toBe(0);
  return JSON.parse(stdout) as Record<string, unknown>[];
}

const listed = (files: Files) =>
  query(files, "--recipe", "unreached-files")
    .map(({ file_path }) => String(file_path))
    .sort();

const emptyFiles = (paths: readonly string[]): Files =>
  Object.fromEntries(paths.map((path) => [path, "export const a = 1;\n"]));

const MAIN = "src/main.ts";
const app = (code: string, main = MAIN): Files => ({
  "package.json": JSON.stringify({ scripts: { start: `node ${main}` } }),
  [main]: `${code}\n`,
});

function check(cases: readonly Case[], main = MAIN) {
  it.each(cases)("%s", (_, code, reached, others = []) => {
    const lost = [...others, "src/lost.ts"].sort();
    const files = { ...app(code, main), ...emptyFiles([...reached, ...lost]) };
    expect(listed(files)).toEqual(lost);
  });
}

describe("import.meta.glob", () => {
  check([
    [
      "a pattern",
      'import.meta.glob("./pages/*.ts");',
      ["src/pages/home.ts"],
      ["src/pages/deep/a.ts", "src/pages/home.js", "pages/home.ts"],
    ],
    [
      "several patterns, also with !",
      'import.meta.glob(["./a/**/*.ts", "./b/*.{ts,tsx}", "!**/skip.ts"], { eager: true });',
      ["src/a/deep/one.ts", "src/b/two.tsx"],
      ["src/a/skip.ts", "src/b/two.js"],
    ],
    [
      "globEager and a type",
      'import.meta.globEager("./a/*.ts");\nimport.meta.glob<{ default: string }>("./b/*.ts");',
      ["src/a/one.ts", "src/b/two.ts"],
    ],
    [
      "a pattern from the root",
      'import.meta.glob("/src/pages/*.ts");',
      ["src/pages/home.ts"],
      ["pages/home.ts"],
    ],
    [
      "an alias",
      'import.meta.glob("@/pages/**/*.tsx");',
      ["src/pages/deep/a.tsx"],
      ["src/pages/deep/a.ts"],
    ],
    [
      "an alias that leads elsewhere",
      'import.meta.glob("#web/views/*.ts");',
      ["src/client/views/a.ts"],
    ],
    [
      "a base",
      'import.meta.glob("./*.ts", { base: "./pages" });',
      ["src/pages/home.ts"],
    ],
    [
      "a folder with brackets",
      'import.meta.glob("./pages/\\\\[id\\\\]/*.ts");',
      ["src/pages/[id]/a.ts"],
      ["src/pages/i/a.ts"],
    ],
    [
      "a variable: all files below the start",
      "import.meta.glob(`./pages/${kind}/*.ts`);",
      ["src/pages/a/one.ts", "src/pages/two.js"],
    ],
    ["the name of a method", "import.meta.glob(toString);", []],
    ["only a variable: nothing", "import.meta.glob(pattern);", []],
    ["in a comment: nothing", '// import.meta.glob("./*.ts")', []],
  ]);

  it("in a component", () => {
    const files = emptyFiles(["src/a/one.ts", "src/lost.ts"]);
    const script =
      '<template>é</template>\n<script setup>\nimport.meta.glob("./a/*.ts");\n</script>\n';
    expect(listed({ ...files, "src/App.vue": script })).toEqual([
      "src/lost.ts",
    ]);
  });

  it("from an unreached file, with the place in named_in", () => {
    const rows = query(
      {
        "old/a.ts": '\nimport.meta.glob(["./b/*.ts"]);\n',
        "old/b/one.ts": "export {};\n",
      },
      "--recipe",
      "unreached-files",
    );
    expect(rows).toMatchObject([
      { file_path: "old/a.ts", named_in: null },
      { file_path: "old/b/one.ts", named_in: "old/a.ts:2" },
    ]);
  });
});

describe("require.context", () => {
  check([
    [
      "with all arguments",
      String.raw`require.context("./parts", true, /\.ts$/);`,
      ["src/parts/one.ts", "src/parts/deep/two.ts"],
      ["src/parts/one.js", "parts/one.ts"],
    ],
    [
      "only the folder itself",
      String.raw`require.context("./parts", false, /^\.\/o.*\.ts$/);`,
      ["src/parts/one.ts"],
      ["src/parts/deep/one.ts", "src/parts/two.ts"],
    ],
    [
      "only a folder",
      'require.context("../parts");',
      ["parts/one.ts", "parts/deep/two.js"],
    ],
    [
      "a pattern in a variable",
      'require.context("./parts", true, pattern);',
      ["src/parts/one.ts", "src/parts/two.js"],
    ],
    [
      "an alias",
      'require.context("@/parts", true);',
      ["src/parts/one.ts"],
      ["old/parts/one.ts"],
    ],
    [
      "an alias that leads elsewhere",
      String.raw`require.context("#web/parts", true, /^\.\/o.*\.ts$/);`,
      ["src/client/parts/one.ts"],
      ["src/client/parts/two.ts"],
    ],
    [
      "webpackContext",
      String.raw`import.meta.webpackContext("./parts", { recursive: false, regExp: /\.ts$/ });`,
      ["src/parts/one.ts"],
      ["src/parts/deep/one.ts", "src/parts/one.js"],
    ],
  ]);
});

describe("an import with a variable", () => {
  check([
    [
      "after a comment",
      'import(/* webpackChunkName: "x" */ `./langs/${lang}`);',
      ["src/langs/de.ts"],
    ],
    [
      "added to a text",
      'import("./langs/" + lang + ".ts");\nrequire("./parts/" + name);',
      ["src/langs/de.ts", "src/parts/one.js"],
      ["src/langs/de.js", "src/parts/deep/two.js"],
    ],
    [
      "after an alias",
      "import(`@/langs/${lang}`);\nimport(`#web/parts/${name}.js`);",
      ["src/langs/de.ts", "src/client/parts/one.ts"],
      ["old/langs/de.ts"],
    ],
    [
      "two variables",
      "import(`./langs/${lang}/${part}.ts`);",
      ["src/langs/de/home.ts"],
      ["src/langs/de.ts"],
    ],
    [
      "a built name of a source",
      "import(`./parts/${name}/run.js`);",
      ["src/parts/one/run.ts", "src/parts/two/run.ts"],
      ["src/parts/one/other.ts"],
    ],
    [
      "in a joined path",
      'require(path.join(__dirname, "parts", name, "index.js"));',
      ["src/parts/one/index.js"],
      ["src/parts/one/other.js"],
    ],
  ]);
});

describe("a joined path", () => {
  check([
    [
      "from the folder of the file",
      'spawn("node", [join(__dirname, "jobs", "work.js")]);\nfork(resolve(import.meta.dirname, "../run/two"));',
      ["src/jobs/work.js", "run/two.ts"],
      ["old/work.js"],
    ],
    [
      "with URL",
      'new Worker(fileURLToPath(new URL("jobs/one", import.meta.url)));\nnew Worker(new URL("./two.ts", import.meta.url));',
      ["src/jobs/one.ts", "src/two.ts"],
    ],
    [
      "over constants",
      'const here = dirname(fileURLToPath(import.meta.url));\nconst root = join(here, "..");\nrun(join(root, "tools", "go.ts"));',
      ["tools/go.ts"],
    ],
    [
      "over an object of constants",
      'const paths = { setups: path.join(__dirname, "setups") };\nrun(path.join(paths.setups, name, "setup.mjs"));',
      ["src/setups/a/setup.mjs", "src/setups/b/setup.mjs"],
      ["src/setups/a/other.mjs"],
    ],
    [
      "from the working folder",
      'run(path.join(process.cwd(), "tools", "go"));',
      ["tools/go.ts"],
    ],
    [
      "with the name of the file itself",
      'run(join(dirname(__filename), "jobs", "go"));',
      ["src/jobs/go.ts"],
      ["jobs/go.ts"],
    ],
    [
      "with a variable and a file name",
      'run(path.join(__dirname, "setups", name, "setup.mjs"));',
      ["src/setups/a/setup.mjs"],
      ["src/setups/a/other.mjs"],
    ],
    [
      "a folder that is only read",
      'const files = readdirSync(join(__dirname, "parts"));\nglob("src/parts/*.ts");',
      [],
      ["src/parts/one.ts"],
    ],
  ]);
});

describe("code that reads a folder and loads what it finds", () => {
  check([
    [
      "readdir",
      'const dir = path.join(__dirname, "plugins");\nfor (const file of fs.readdirSync(dir)) require(path.join(dir, file));',
      ["src/plugins/one.js"],
    ],
    [
      "readdir, and a process for each file",
      'for (const file of readdirSync("jobs")) spawn(process.execPath, [file]);',
      ["jobs/one.js"],
    ],
    [
      "a process with the name of the program",
      'for (const file of readdirSync("jobs")) spawnSync("node", [file]);',
      ["jobs/one.js"],
    ],
    [
      "glob, seen from the package",
      'const files = await glob("migrations/*.ts");\nfor (const file of files) await import(pathToFileURL(file).href);',
      ["migrations/one.ts"],
      ["migrations/deep/two.ts"],
    ],
    [
      "glob with cwd",
      'const files = fg.sync("*.ts", { cwd: join(__dirname, "parts") });\nfiles.map((file) => import(file));',
      ["src/parts/one.ts"],
      ["src/two.ts"],
    ],
    [
      "Glob of Bun",
      'const glob = new Bun.Glob("**/*.ts");\nfor (const file of glob.scanSync(import.meta.dir + "/parts")) await import(file);',
      ["src/parts/deep/one.ts"],
      ["src/two.ts"],
    ],
    [
      "the built files of a source",
      'const files = globSync("dist/jobs/*.js");\nfiles.map((file) => new Worker(file));',
      ["src/jobs/one.ts"],
    ],
    [
      "a joined path with a variable",
      'const pathOf = (name) => join(__dirname, "servers", name);\nfork(pathOf(process.argv[2]));',
      ["src/servers/one.ts", "src/servers/two/index.js"],
      ["src/servers/two/other.js"],
    ],
    [
      "autoload of Fastify",
      'import autoLoad from "@fastify/autoload";\napp.register(autoLoad, { dir: join(__dirname, "plugins") });',
      ["src/plugins/deep/one.ts"],
      ["src/plug/one.ts"],
    ],
    [
      "a setting for a database",
      'new DataSource({ entities: [__dirname + "/**/*.entity{.ts,.js}"], migrations: ["dist/db/moves/*.js"], subscribers: [Sub] });',
      ["src/a/user.entity.ts", "src/db/moves/one.ts"],
      ["src/a/user.ts"],
    ],
    [
      "a setting that names a folder",
      'export default { migrations: { directory: "./moves" } };',
      ["moves/one.ts"],
    ],
    [
      "the entry files of a build",
      'build({ entryPoints: ["src/entries/*.ts"] });',
      ["src/entries/one.ts"],
      ["src/entries/deep/one.ts"],
    ],
  ]);
});

describe("a handler: a path and the name of an export", () => {
  const lost = "src/jobs/lost.ts";
  it.each([
    ["serverless.yml", "functions:\n  a:\n    handler: src/jobs/clean.run\n"],
    ["template.yaml", "      Handler: 'src/jobs/clean.run'\n"],
    ["infra/fn.json", '{ "handler": "src/jobs/clean.run" }'],
    ["infra.config.ts", 'new Fn({ handler: "src/jobs/clean.run" });\n'],
  ])("in %s", (path, text) => {
    const files = { ...emptyFiles(["src/jobs/clean.ts", lost]), [path]: text };
    expect(listed(files)).toEqual([lost]);
  });

  it("beside the config, not in a comment or a longer key", () => {
    const files = {
      ...emptyFiles(["api/handler.ts", "api/a.ts", "api/b.ts"]),
      "api/serverless.yml":
        "x:\n  handler: handler.hello\n  # handler: a.run\n  errorhandler: b.run\n",
    };
    expect(listed(files)).toEqual(["api/a.ts", "api/b.ts"]);
  });
});

describe("code that loads the files of its own folder", () => {
  check(
    [
      [
        "its own folder",
        "fs.readdirSync(__dirname).forEach((file) => load(file));\nconst load = (file) => import(file);",
        ["src/lib/one.js"],
        ["old/one.js"],
      ],
      [
        "an import with nothing fixed after the folder",
        "import(`./${name}`);",
        ["src/lib/one.ts", "src/lib/two/index.ts"],
        ["src/lib/two/other.ts", "one.ts"],
      ],
    ],
    "src/lib/index.js",
  );
});

describe("a pattern or folder that means the whole project", () => {
  const load = "import(await next());";
  const packages = (code: string, name = "tools/run.ts"): Files => ({
    ...app(code, name),
    "packages/a/package.json": "{}",
    "tools/used.ts": "",
    "packages/a/src/lost.ts": "",
    "src/lost.ts": "",
  });
  const lost = ["packages/a/src/lost.ts", "src/lost.ts"];

  it.each([
    ["a setting", 'export default { entry: ["**/*.{ts,js}"] };'],
    ["code that reads a pattern", `glob("**/*.ts");${load}`],
    ["code that reads the root", `readdirSync(process.cwd());${load}`],
    ["code above its folder", `readdirSync(join(__dirname, ".."));${load}`],
    ["code that reads packages", `readdirSync("packages");${load}`],
    ["a pattern over packages", `glob("packages/*/**/*.ts");${load}`],
  ])("%s", (_, code) => {
    expect(listed(packages(code))).toEqual([...lost, "tools/used.ts"].sort());
  });

  it("still counts a named kind of file, and files beside the code", () => {
    const files = {
      ...packages(`glob("**/*.job.ts");readdirSync(__dirname);${load}`),
      "packages/a/src/one.job.ts": "",
    };
    expect(listed(files)).toEqual(lost);
  });

  it("the config of a tool that checks for unused files", () => {
    const files = {
      ...packages("export {};"),
      "knip.config.ts": 'export default { entry: ["src/**/*.ts"] };\n',
    };
    expect(listed(files)).toContain("src/lost.ts");
  });
});

describe("a command with a folder", () => {
  const commands: [string, string, string[], string[]?][] = [
    ["node", "node jobs/nightly", ["jobs/nightly/index.js"]],
    ["a slash", "node ./jobs/nightly/ --fast", ["jobs/nightly/index.js"]],
    ["quotes", 'node "jobs/nightly"', ["jobs/nightly/index.js"]],
    ["tsx", "tsx watch jobs/nightly", ["jobs/nightly/index.ts"]],
    ["ts-node", "ts-node -T jobs/nightly", ["jobs/nightly/index.ts"]],
    ["bun", "NODE_ENV=x bun run ./jobs/nightly", ["jobs/nightly/index.ts"]],
    [
      "options",
      "node --import tsx -r ./env.js jobs/nightly && ls",
      ["jobs/nightly/index.ts", "env.js"],
    ],
    [
      "a plain word",
      "node server",
      ["server/index.js"],
      ["other/server/index.js"],
    ],
    ["a file without its ending", "node server.prod", ["server.prod.js"]],
    ["the project", "node .", ["index.js"], ["src/index.js"]],
    [
      "a pattern",
      "tsx src/jobs/*.ts",
      ["src/jobs/one.ts"],
      ["src/jobs/deep/one.ts"],
    ],
    [
      "a folder that no command runs",
      "node -v && ls jobs/nightly",
      [],
      ["jobs/nightly/index.js"],
    ],
    ["a checker", "eslint src/**/*.ts", []],
  ];

  it.each(commands)("%s", (_, go, reached, others = []) => {
    const lost = [...others, "src/lost.ts"].sort();
    const files = emptyFiles([...reached, ...lost]);
    files["package.json"] = JSON.stringify({ scripts: { go } });
    expect(listed(files)).toEqual(lost);
  });

  it("in a Dockerfile and in code", () => {
    const files = {
      Dockerfile: 'CMD ["node", "jobs/one"]\n',
      ...app('spawn("node", ["./jobs/two"]);\nfork("../jobs/three");'),
      ...emptyFiles([
        "jobs/one/index.js",
        "src/jobs/two/index.js",
        "jobs/three/index.js",
        "src/lost.ts",
      ]),
    };
    expect(listed(files)).toEqual(["src/lost.ts"]);
  });
});

it("reads a command inside a longer text, and a plain word only in a script", () => {
  const files = {
    ...app(
      'import { execSync } from "node:child_process";\nexecSync("cross-env A=1 node jobs/one && node server");\nnew Fn({ handler: "clean.run" });',
    ),
    "README.md": "Start it with node server and node jobs/two\n",
    ...emptyFiles([
      "jobs/one/index.js",
      "jobs/two/index.js",
      "server/index.js",
      "clean.ts",
    ]),
  };
  const rows = query(files, "--recipe", "unreached-files");
  expect(rows).toMatchObject([
    { file_path: "clean.ts", named_in: null },
    { file_path: "server/index.js", named_in: null },
    { file_path: "jobs/two/index.js", named_in: "README.md:1" },
  ]);
});

it("puts only files of unlinked_files into file_mentions", () => {
  const files = {
    ...app('import "./a/one";\nimport.meta.glob("./*/one.ts");'),
    "package.json": '{"scripts":{"a":"node src/a/one","b":"node src/main.ts"}}',
    ...emptyFiles(["src/a/one.ts", "src/b/one.ts"]),
    "src/c.test.ts": 'import "./a/one";\n',
  };
  const rows = query(files, "SELECT path, named_in FROM file_mentions");
  expect(rows).toEqual([
    { path: "src/main.ts", named_in: "package.json" },
    { path: "src/b/one.ts", named_in: "src/main.ts" },
  ]);
});
