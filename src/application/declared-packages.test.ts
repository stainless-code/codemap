import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";

import { openCodemapDatabase } from "../sqlite-db";
import {
  commitProjectFiles,
  gitRun,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { serverClients } from "../test-helpers/server-clients";
import { tempDirs } from "../test-helpers/temp-dirs";

const CLI = join(import.meta.dir, "../index.ts");
const RECIPE = "package-mismatches";
const NOT_IMPORTED = "not imported";
const NOT_DECLARED = "not declared";

const makeDir = tempDirs();
const { startMcp, startHttp } = serverClients();

type Row = Record<string, unknown>;

function createProject(files: Record<string, string>) {
  const root = realpathSync(makeDir("codemap-declared-packages-"));
  const write = (added: Record<string, string>) =>
    writeProjectFiles(root, added);
  write(files);
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [CLI, "--root", root, ...args], {
      encoding: "utf8",
    });
  const query = (...args: string[]) => {
    const { status, stdout, stderr } = run("query", "--json", ...args);
    expect(status, stderr || stdout).toBe(0);
    return { rows: JSON.parse(stdout) as Row[], stderr };
  };
  const list = (params = "row_limit=-1") =>
    query("--recipe", RECIPE, "--params", params);
  return { root, write, run, query, list };
}

const manifest = (fields: object) => `${JSON.stringify(fields, null, 2)}\n`;

const installed = (packages: Record<string, unknown>, folder = "") =>
  Object.fromEntries(
    Object.entries(packages).map(([name, bin]) => [
      `${folder}node_modules/${name}/package.json`,
      manifest({ name, version: "1.0.0", bin }),
    ]),
  );

const versions = (...names: string[]) =>
  Object.fromEntries(names.map((name) => [name, "1.0.0"]));

const lines = (rows: Row[]) =>
  rows.map((row) => Object.values(row).map(String).join(" | "));

const places = (rows: Row[], finding: string) =>
  rows
    .filter((row) => row["finding"] === finding)
    .map(
      (row) =>
        `${row["file_path"]} ${row["package"]}: ${row["evidence"]} | ${row["found_at"]} | ${row["import_files"]}`,
    );

describe("declared_packages", () => {
  it("holds each field of each package.json, with what is installed", () => {
    const { query } = createProject({
      "package.json": manifest({
        dependencies: { react: "npm:preact@10", "@scope/cli": "catalog:" },
        devDependencies: {
          typescript: "^5",
          "@types/babel__core": "7",
          "eslint-plugin-react": "7",
          "@typescript-eslint/eslint-plugin": "8",
        },
        optionalDependencies: { fsevents: "2" },
      }),
      "apps/web/package.json": manifest({
        dependencies: { typescript: "workspace:*" },
        peerDependencies: { typescript: ">=4", react: "*" },
      }),
      ...installed({
        react: undefined,
        "@scope/cli": "./cli.js",
        typescript: { tsserver: "s.js", tsc: "t.js" },
      }),
      ...installed({ typescript: { tsc4: "t.js" } }, "apps/web/"),
    });
    const { rows } = query(
      "SELECT * FROM declared_packages ORDER BY declared_in, package, kind",
    );
    expect(lines(rows)).toEqual([
      "apps/web/package.json | react | peerDependencies | * | react | null | [] | []",
      'apps/web/package.json | typescript | dependencies | workspace:* | typescript | null | ["tsc4"] | []',
      'apps/web/package.json | typescript | peerDependencies | >=4 | typescript | null | ["tsc4"] | []',
      'package.json | @scope/cli | dependencies | catalog: | @scope/cli | null | ["cli"] | []',
      "package.json | @types/babel__core | devDependencies | 7 | @babel/core | null | null | null",
      "package.json | @typescript-eslint/eslint-plugin | devDependencies | 8 | @typescript-eslint/eslint-plugin | eslint:@typescript-eslint | null | null",
      "package.json | eslint-plugin-react | devDependencies | 7 | eslint-plugin-react | eslint:react | null | null",
      "package.json | fsevents | optionalDependencies | 2 | fsevents | null | null | null",
      "package.json | react | dependencies | npm:preact@10 | react | null | [] | []",
      'package.json | typescript | devDependencies | ^5 | typescript | null | ["tsc","tsserver"] | []',
    ]);
  });
});

describe("package_mentions", () => {
  const TOOLS = [
    "@babel/preset-env",
    "@tsconfig/strictest",
    "@types/node",
    "@typescript-eslint/eslint-plugin",
    "cssnano",
    "daisyui",
    "eslint",
    "eslint-config-prettier",
    "eslint-plugin-react",
    "jest-environment-jsdom",
    "jest-junit",
    "left-pad",
    "lint-staged",
    "pm2",
    "prisma-docs",
    "semantic-release",
    "turbo",
    "typescript",
    "vercel",
  ];

  const mentionsIn = (files: Record<string, string>) =>
    lines(
      createProject({
        "package.json": manifest({ devDependencies: versions(...TOOLS) }),
        ...installed({ typescript: { tsc: "t.js" } }),
        ...files,
      }).query(
        "SELECT file_path, line_number, package, word FROM package_mentions ORDER BY 1, 3",
      ).rows,
    );

  it("finds names, commands and the short names of a tool in a package.json", () => {
    expect(
      mentionsIn({
        "package.json": manifest({
          name: "left-pad",
          keywords: ["turbo"],
          scripts: { build: "tsc -p . && npx eslint@9 --fix", pm2: "echo ok" },
          engines: { "lint-staged": "1", "semantic-release": "1" },
          "lint-staged": ["semantic-release"],
          jest: { testEnvironment: "jsdom", reporters: ["jest-junit"] },
          eslintConfig: {
            extends: ["prettier", "plugin:react/recommended"],
            plugins: ["@typescript-eslint"],
          },
          custom: { note: "run it with vercel" },
          overrides: { cssnano: "1" },
          peerDependenciesMeta: { daisyui: { optional: true } },
          devDependencies: versions(...TOOLS),
        }),
      }),
    ).toEqual([
      "package.json | 29 | @typescript-eslint/eslint-plugin | eslint:@typescript-eslint",
      "package.json | 7 | eslint | eslint",
      "package.json | 25 | eslint-config-prettier | eslint:prettier",
      "package.json | 26 | eslint-plugin-react | eslint:react",
      "package.json | 18 | jest-environment-jsdom | jest:jsdom",
      "package.json | 20 | jest-junit | jest-junit",
      "package.json | 15 | semantic-release | semantic-release",
      "package.json | 7 | typescript | tsc",
    ]);
  });

  it("finds them in config files, and leaves comments and prose alone", () => {
    expect(
      mentionsIn({
        ".eslintrc": "extends:\n  - prettier # not turbo\n",
        ".github/workflows/ci.yml":
          "# npx eslint\nsteps:\n  - run: npx vercel@33 deploy\n  - run: curl turbo://pm2.example\n",
        ".husky/pre-commit": "npx lint-staged\n",
        ".npmrc": "left-pad=1\n",
        "README.md": "npx eslint\n",
        "babel.config.js":
          'module.exports = {\n  presets: [["@babel/preset-env", {}]],\n  note: "please run eslint",\n};\n',
        "jest-e2e.ts":
          'export default {\n  reporters: ["jest-junit"],\n  text: "not vercel",\n};\n',
        "postcss.config.mjs":
          "export default {\n  plugins: { cssnano: {} },\n};\n",
        "schema.prisma":
          'generator docs {\n  provider = "node ./node_modules/prisma-docs"\n}\n',
        "turbo.json": "{}\n",
        "apps/api/Dockerfile": "FROM node\nRUN ./node_modules/.bin/pm2 start\n",
        "apps/api/theme.css": '@import "eslint";\n@plugin "daisyui";\n',
        "apps/api/tsconfig.json":
          '{\n  "extends": "@tsconfig/strictest/tsconfig.json",\n  "compilerOptions": { "types": ["node"] }\n}\n',
        "apps/api/release.sh": "npx semantic-release\n",
        "apps/api/src/pad.ts": 'export const name = "left-pad";\n',
      }),
    ).toEqual([
      ".eslintrc | null | eslint | eslint",
      ".eslintrc | 2 | eslint-config-prettier | eslint:prettier",
      ".github/workflows/ci.yml | 3 | vercel | vercel",
      ".husky/pre-commit | 1 | lint-staged | lint-staged",
      "apps/api/Dockerfile | 1 | @types/node | node",
      "apps/api/Dockerfile | 2 | pm2 | pm2",
      "apps/api/release.sh | 1 | semantic-release | semantic-release",
      "apps/api/theme.css | 2 | daisyui | daisyui",
      "apps/api/tsconfig.json | 2 | @tsconfig/strictest | @tsconfig/strictest",
      "apps/api/tsconfig.json | 3 | @types/node | node",
      "apps/api/tsconfig.json | null | typescript | typescript",
      "babel.config.js | 2 | @babel/preset-env | @babel/preset-env",
      "jest-e2e.ts | 2 | jest-junit | jest-junit",
      "postcss.config.mjs | 2 | cssnano | cssnano",
      "schema.prisma | 2 | @types/node | node",
      "schema.prisma | 2 | prisma-docs | prisma-docs",
      "turbo.json | null | turbo | turbo",
    ]);
  });
});

describe("words in scripts", () => {
  const mentionsOf = (files: Record<string, string>) =>
    lines(
      createProject({
        "package.json": manifest({
          devDependencies: versions(
            "add",
            "eslint",
            "remark-cli",
            "tmp",
            "tsx",
            "typescript",
          ),
        }),
        ...installed({
          add: undefined,
          eslint: "e.js",
          "remark-cli": { remark: "r.js" },
          tmp: undefined,
          tsx: "t.js",
          typescript: { tsc: "t.js" },
        }),
        ...files,
      }).query(
        "SELECT line_number, word, is_possible FROM package_mentions WHERE file_path != 'package.json' ORDER BY 1, 2",
      ).rows,
    );

  it("count where a command stands, and are possible mentions elsewhere", () => {
    expect(
      mentionsOf({
        Dockerfile: `FROM node
RUN apk add --no-cache curl && \\
  pnpm --filter web exec tsc -b
COPY . /tmp/x
RUN node --import=tsx a.ts
CMD ["remark", "."]
RUN echo "eslint found nothing"
RUN gh pr list --base "main" --state eslint
`,
      }),
    ).toEqual([
      "2 | add | 1",
      "3 | tsc | 0",
      "5 | tsx | 1",
      "6 | remark | 0",
      "7 | eslint | 1",
    ]);
  });

  it.each([
    "eslint .",
    "NODE_ENV=test npx --yes eslint@9 .",
    "cd app; ./node_modules/.bin/eslint .",
    'concurrently "vite" "eslint --watch"',
    "dotenv -e .env -- eslint .",
    "if ! eslint .; then exit 1; fi",
    "nohup eslint .",
    "timeout 60 eslint .",
    "echo eslint\nFILES=$(eslint --list)",
  ])("find the command in %j", (script) => {
    const [mention] = mentionsOf({ "check.sh": script });
    expect(mention).toEndWith("| eslint | 0");
  });

  it("count in the scripts of a workflow, and not in its settings", () => {
    expect(
      mentionsOf({
        ".github/workflows/ci.yml": `jobs:
  eslint:
    steps:
      - run: |
          pnpm install
          pnpm tsc
        name: Run remark
`,
      }),
    ).toEqual(["2 | eslint | 1", "6 | tsc | 0", "7 | remark | 1"]);
  });
});

describe("secrets in config files", () => {
  const SECRET = "hunter2";
  const NAMES_ONLY = [
    ".babelrc",
    ".husky/commit-msg",
    ".husky/pre-commit",
    ".husky/pre-push",
    "Dockerfile",
    "Dockerfile.dev",
    "Makefile",
    "schema.prisma",
    "service.toml",
  ];
  const LEFT_OUT = [
    ".bashrc",
    ".cargo/credentials.toml",
    ".curlrc",
    ".envrc",
    ".netrc",
    ".npmrc",
    ".pypirc",
    ".streamlit/secrets.toml",
    ".terraformrc",
    ".wgetrc",
    ".zshrc",
  ];
  const files = (n: number) => ({
    "package.json": manifest({
      scripts: { deploy: `TOKEN=${SECRET}-script${n} vercel deploy` },
      dependencies: {
        ...versions("pm2", "redis", "vercel", "plugin"),
        private: `git+https://bot:${SECRET}-git${n}@example.com/${SECRET}/@x/y.git?token=${SECRET}#${SECRET}`,
      },
    }),
    "docker-compose.yml": `services:\n  db:\n    image: redis\n    environment:\n      POSTGRES_PASSWORD: ${SECRET}-compose${n}\n`,
    ".yarnrc.yml": `npmAuthToken: ${SECRET}-yarn${n}\ncatalog:\n  plugin: 1\n`,
    "pnpm-workspace.yaml": `catalog:\n  plugin: npm:${SECRET}-catalog${n}@1\n`,
    "pnpm-lock.yaml": `packages:\n  plugin@1.0.0:\n    resolution: {tarball: 'https://x?token=${SECRET}-tarball${n}'}\n    peerDependencies:\n      redis: ${SECRET}-range${n}\n      ${SECRET}-peer${n}: '*'\n`,
    "package-lock.json": `{ "packages": { "node_modules/pm2": { "resolved": "https://x/${SECRET}-npm${n}" } } }`,
    ".github/workflows/ci.yml": `env:\n  TOKEN: ${SECRET}-ci${n}\nsteps:\n  - run: vercel deploy\n`,
    "app.config.js": `module.exports = { key: "${SECRET}-js${n}", "pm2": 1 };\n`,
    ...Object.fromEntries(
      NAMES_ONLY.map((path) => [
        path,
        `# TODO: rotate ${SECRET}-todo${n}\n// NOTE ${SECRET}-note${n}\n# codemap-ignore-file ${SECRET}-ignore${n}\ntoken = "${SECRET}-value${n}" # ${SECRET}-comment${n}\nrun = "pm2 start"\n`,
      ]),
    ),
    ...Object.fromEntries(
      LEFT_OUT.map((path) => [path, `# TODO: rotate ${SECRET}${n}\npm2\n`]),
    ),
  });

  it("are in no table and no byte of the index", () => {
    const { root, write, query } = createProject(files(1));
    const places = () =>
      lines(
        query(
          "SELECT file_path, package, line_number, word FROM package_mentions ORDER BY 1, 2",
        ).rows,
      );
    const filesWith = (text: string) =>
      readdirSync(join(root, ".codemap")).filter(
        (name) =>
          name.startsWith("index.db") &&
          readFileSync(join(root, ".codemap", name)).includes(text),
      );
    const tablesWith = (text: string) => {
      const db = openCodemapDatabase(join(root, ".codemap/index.db"));
      try {
        const names = db
          .query<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type IN ('table', 'view')",
          )
          .all()
          .map(({ name }) => name);
        expect(names.length).toBeGreaterThan(40);
        return names.filter((name) =>
          JSON.stringify(db.query(`SELECT * FROM "${name}"`).all()).includes(
            text,
          ),
        );
      } finally {
        db.close();
      }
    };
    const found = [
      ...NAMES_ONLY.map((path) => `${path} | pm2 | 5 | pm2`),
      ".github/workflows/ci.yml | vercel | 4 | vercel",
      "app.config.js | pm2 | 1 | pm2",
      "docker-compose.yml | redis | 3 | redis",
      "package.json | vercel | 3 | vercel",
    ].sort();
    expect(places()).toEqual(found);
    expect(tablesWith("vercel")).toContain("package_mentions");
    expect(tablesWith(SECRET)).toEqual([]);
    expect(filesWith("vercel")).toContain("index.db");
    expect(filesWith(SECRET)).toEqual([]);
    expect(
      query("SELECT version FROM declared_packages WHERE package = 'private'")
        .rows,
    ).toEqual([{ version: "git+https://example.com" }]);
    expect(
      query(
        "SELECT required_peers FROM declared_packages WHERE package = 'plugin'",
      ).rows,
    ).toEqual([{ required_peers: '["redis"]' }]);

    write(files(2));
    expect(places()).toEqual(found);
    expect(tablesWith(SECRET)).toEqual([]);
    expect(filesWith(SECRET)).toEqual([]);
  });
});

describe(RECIPE, () => {
  it("counts a use for the nearest package.json that declares the package", () => {
    const { list } = createProject({
      "package.json": manifest({
        name: "root",
        scripts: { test: "vitest run" },
        dependencies: versions("shared", "zod", "rootonly"),
      }),
      "tools/run.ts": 'import "rootonly/sub/path";\n',
      "apps/a/package.json": manifest({
        name: "@own/a",
        dependencies: { ...versions("zod", "@own/b"), "b-link": "workspace:*" },
      }),
      "apps/a/src/a.ts": 'import { z } from "zod";\nimport "shared";\n',
      "apps/b/package.json": manifest({
        name: "@own/b",
        dependencies: versions("zod", "shared", "vitest", "lost"),
        peerDependencies: versions("lost", "stray"),
      }),
      "apps/c/package.json": manifest({ name: "@own/c" }),
      "apps/c/c.ts": 'import "stray";\n',
      "node_modules/stray/index.js": "",
      ...installed({
        lost: undefined,
        rootonly: undefined,
        shared: undefined,
        stray: undefined,
        vitest: { vitest: "v.js" },
        zod: undefined,
      }),
    });
    const { rows } = list();
    expect(places(rows, NOT_IMPORTED)).toEqual([
      "apps/b/package.json lost: no mention found | null | 0",
      "apps/b/package.json shared: used only below another package.json that declares it | apps/a/src/a.ts:2 | 1",
      "apps/b/package.json zod: used only below another package.json that declares it | apps/a/src/a.ts:1 | 1",
      "package.json zod: used only below another package.json that declares it | apps/a/src/a.ts:1 | 1",
      "apps/b/package.json stray: imported where it is not declared | apps/c/c.ts:1 | 1",
      "apps/b/package.json vitest: named in a script or config file | package.json:4 | 0",
    ]);
    expect(places(rows, NOT_DECLARED)).toEqual([
      "apps/c/package.json stray: found in node_modules | apps/c/c.ts:1 | 1",
    ]);
    expect(rows.find((row) => row["package"] === "lost")).toEqual({
      file_path: "apps/b/package.json",
      package: "lost",
      finding: NOT_IMPORTED,
      declared_as: "dependencies, peerDependencies",
      evidence: "no mention found",
      found_at: null,
      import_files: 0,
    });
  });

  it("counts every kind of import, and @types/x for x", () => {
    const { list } = createProject({
      "package.json": manifest({
        dependencies: versions(
          "a-default",
          "b-export",
          "c-lazy",
          "d-require",
          "e-style",
          "never",
        ),
        devDependencies: versions(
          "@types/estree",
          "@types/node",
          "@types/scope__name",
          "@types/never",
        ),
      }),
      "src/all.ts": `import a from "a-default";
export { b } from "b-export/deep";
const c = import("c-lazy");
const d = require("d-require");
import type { Node } from "estree";
import { name } from "@scope/name";
import { join } from "path";
import "./local";
import "#alias";
`,
      "src/local.ts": "",
      "src/a.css": '@import "e-style/theme.css";\n',
    });
    const { rows } = list();
    expect(places(rows, NOT_IMPORTED).map((row) => row.split(":")[0])).toEqual([
      "package.json @types/never",
      "package.json never",
    ]);
    expect(places(rows, NOT_DECLARED)).toEqual([
      "package.json @scope/name: only its types are declared | src/all.ts:6 | 1",
    ]);
  });

  it("does not count a catalog entry as a use", () => {
    const { list } = createProject({
      "package.json": manifest({
        dependencies: versions("lost"),
        catalog: versions("lost"),
        workspaces: { catalogs: { old: versions("lost") } },
      }),
      "pnpm-workspace.yaml": "catalog:\n  lost: 1.0.0\n",
      ".yarnrc.yml": "catalog:\n  lost: 1.0.0\n",
      ...installed({ lost: undefined }),
    });
    expect(places(list().rows, NOT_IMPORTED)).toEqual([
      "package.json lost: no mention found | null | 0",
    ]);
  });

  it("says when a word belongs to another command", () => {
    const { list } = createProject({
      "package.json": manifest({ dependencies: versions("add") }),
      Dockerfile: "FROM alpine\nRUN apk add curl\n",
      ...installed({ add: undefined }),
    });
    const expected = ["package.json add: possible mention | Dockerfile:2 | 0"];
    expect(places(list().rows, NOT_IMPORTED)).toEqual(expected);
    expect(places(list("include_known_uses=false").rows, NOT_IMPORTED)).toEqual(
      expected,
    );
  });

  it.each(["@types/bun", "bun-types"])(
    "takes `bun` as built in below a package.json with %s",
    (types) => {
      const { list } = createProject({
        "package.json": manifest({}),
        "b.ts": 'import { SQL } from "bun";\n',
        "app/package.json": manifest({ devDependencies: versions(types) }),
        "app/a.ts": 'import { SQL } from "bun";\n',
      });
      expect(places(list().rows, NOT_IMPORTED)).toEqual([]);
      expect(places(list().rows, NOT_DECLARED)).toEqual([
        "package.json bun: the import does not resolve | b.ts:1 | 1",
      ]);
    },
  );

  it("filters by folder, finding and known uses, and says what it cut", () => {
    const { list } = createProject({
      "package.json": manifest({
        scripts: { fmt: "prettier ." },
        dependencies: versions("one", "prettier"),
      }),
      "apps/a/package.json": manifest({ dependencies: versions("two") }),
      "apps/a/a.ts": 'import "three";\nimport "four";\n',
      ...installed({ one: undefined, prettier: "p.js", two: undefined }),
    });
    const names = (params: string) =>
      list(params).rows.map((row) => row["package"]);
    expect(names("row_limit=-1")).toEqual([
      "two",
      "one",
      "four",
      "three",
      "prettier",
    ]);
    expect(names("path_prefix=apps/a/")).toEqual(["two", "four", "three"]);
    expect(names(`finding=${NOT_DECLARED}`)).toEqual(["four", "three"]);
    expect(names("include_known_uses=false")).toEqual([
      "two",
      "one",
      "four",
      "three",
    ]);
    expect(list("row_limit=2").stderr).toContain(
      "package-mismatches shows 2 of 5 rows. For the rest, raise the parameter row_limit (-1 for all) or pass a folder as path_prefix.",
    );
  });

  it("says what it can't know", () => {
    const { list, write } = createProject({
      "package.json": manifest({
        scripts: { build: "tsc" },
        dependencies: versions("typescript", "prettier"),
      }),
      "App.vue": "<script>import 'prettier'</script>",
      "broken/package.json": '{ "dependencies": {',
      ...installed({ prettier: undefined }),
    });
    const before = list();
    expect(places(before.rows, NOT_IMPORTED)).toEqual([
      "package.json prettier: no mention found; peers not checked | null | 0",
      "package.json typescript: not installed, so its commands are not known | null | 0",
    ]);
    expect(before.stderr).toContain(
      "1 of 2 declared packages aren't installed, so their commands aren't known.",
    );
    expect(before.stderr).toContain(
      "Codemap can't read broken/package.json, so the packages declared there are missing in this answer. Fix the JSON.",
    );
    expect(before.stderr).toContain(
      "This list is unsafe: 1 .vue file isn't read, so a package that only they import is listed as not imported.",
    );

    write({
      "broken/package.json": "{}",
      ...installed({ typescript: { tsc: "t.js" } }),
    });
    const after = list();
    expect(places(after.rows, NOT_IMPORTED)).toEqual([
      "package.json prettier: no mention found | null | 0",
      "package.json typescript: named in a script or config file | package.json:3 | 0",
    ]);
    expect(after.stderr).not.toContain("declared packages aren't installed");
    expect(after.stderr).not.toContain("Fix the JSON");
  });

  it("prefers an import elsewhere to a package that is not installed", () => {
    const { list } = createProject({
      "package.json": manifest({ name: "root" }),
      "a/package.json": manifest({ dependencies: versions("zod", "tool") }),
      "b/package.json": manifest({
        scripts: { build: "tool" },
        dependencies: versions("zod", "tool"),
      }),
      "b/b.ts": 'import "zod";\n',
    });
    expect(places(list().rows, NOT_IMPORTED)).toEqual([
      "a/package.json zod: used only below another package.json that declares it; peers not checked | b/b.ts:1 | 1",
      "a/package.json tool: not installed, so its commands are not known; peers not checked | b/package.json:3 | 0",
      "b/package.json tool: named in a script or config file | b/package.json:3 | 0",
    ]);
  });

  it("does not pass a gate without a package.json", () => {
    const { run } = createProject({
      "a.ts": 'import "zod";\n',
      ".codemap/config.json": JSON.stringify({
        gates: [{ name: "packages", recipe: RECIPE, max: 0, level: "error" }],
      }),
    });
    const { status, stdout } = run("gate", "--json");
    expect(status).toBe(1);
    expect(stdout).toContain(
      "No package.json is indexed that Codemap can read, so this answer says nothing about declared packages.",
    );
  });

  it("finds what a pull request adds, with a gate on introduced rows", () => {
    const gates = [
      {
        name: "packages",
        recipe: RECIPE,
        params: { include_known_uses: false },
        scope: "introduced",
        max: 0,
        level: "error",
      },
    ];
    const project = createProject({
      ".gitignore": "node_modules\n",
      ...installed({ old: undefined, added: undefined, used: undefined }),
    });
    initGitRepository(project.root);
    commitProjectFiles(project.root, "base", {
      ".codemap/config.json": JSON.stringify({ gates }),
      ".gitignore": "node_modules\n",
      "package.json": manifest({ dependencies: versions("old") }),
      "src/a.ts": 'import "known";\n',
    });
    gitRun(project.root, "switch", "-q", "-c", "change");
    commitProjectFiles(project.root, "head", {
      "package.json": manifest({
        dependencies: versions("added", "old", "used"),
      }),
      "src/a.ts": 'import "used";\nimport "undeclared";\nimport "known";\n',
    });
    const { status, stdout, stderr } = project.run(
      "gate",
      "--json",
      "--base",
      "main",
    );
    expect(status, stderr).toBe(1);
    const [gate] = JSON.parse(stdout).gates;
    expect(places(gate.rows, NOT_IMPORTED)).toEqual([
      "package.json added: no mention found | null | 0",
    ]);
    expect(places(gate.rows, NOT_DECLARED)).toEqual([
      "package.json undeclared: the import does not resolve | src/a.ts:2 | 1",
    ]);
  });
});

describe("required peers", () => {
  const dependencies = versions("maybe", "react", "waku");
  const project = (files: Record<string, string>) =>
    createProject({ "package.json": manifest({ dependencies }), ...files });
  const evidenceOf = (rows: Row[], name: string) =>
    rows.find((row) => row["package"] === name)?.["evidence"];

  const peerFields = {
    peerDependencies: { react: "19", maybe: "1", other: "1" },
    peerDependenciesMeta: { maybe: { optional: true } },
  };
  const YAML_PEERS = `peerDependencies:
      maybe: 1
      react: 19
    peerDependenciesMeta:
      maybe:
        optional: true
`;
  const noPeers = "  no-peers@1.0.0:\n    engines: {node: 20}\n\n";

  it("are read from the installed packages", () => {
    const { list } = project(
      installed({ maybe: undefined, react: undefined, waku: undefined }),
    );
    expect(evidenceOf(list().rows, "react")).toBe("no mention found");

    const { list: listWithPeers } = project({
      ...installed({ maybe: undefined, react: undefined }),
      "node_modules/waku/package.json": manifest(peerFields),
    });
    const { rows } = listWithPeers();
    expect(evidenceOf(rows, "react")).toBe("required peer of waku");
    expect(evidenceOf(rows, "maybe")).toBe("no mention found");
    expect(evidenceOf(rows, "waku")).toBe("no mention found");
    expect(
      listWithPeers("include_known_uses=false").rows.map(
        (row) => row["package"],
      ),
    ).toEqual(["maybe", "waku"]);
  });

  it.each([
    [
      "pnpm-lock.yaml",
      `---\nlockfileVersion: '9.0'\n\npackages:\n\n${noPeers}---\nlockfileVersion: '9.0'\n\npackages:\n\n${noPeers}  react@19.0.0: {}\n\n  maybe@1.0.0: {}\n\n  waku@1.0.0:\n    ${YAML_PEERS}\nsnapshots:\n\n  waku@1.0.0: {}\n`,
    ],
    [
      "package-lock.json",
      JSON.stringify({
        packages: {
          "": {},
          "node_modules/maybe": {},
          "node_modules/react": {},
          "node_modules/waku": peerFields,
        },
      }),
    ],
    [
      "bun.lock",
      `{ "packages": {
  "maybe": ["maybe@1.0.0", "", {}, "sha"],
  "react": ["react@19.0.0", "", {}, "sha"],
  "waku": ["waku@1.0.0", "", { "peerDependencies": { "react": "19", "maybe": "1" }, "optionalPeers": ["maybe"], }, "sha"],
} }`,
    ],
    [
      "yarn.lock",
      `__metadata:\n  version: 8\n\n"maybe@npm:1, react@npm:19":\n  version: 1\n\n"react@npm:19":\n  version: 1\n\n"waku@npm:1":\n  version: 1\n  ${YAML_PEERS.replaceAll("\n  ", "\n")}`,
    ],
  ])("are read from %s when nothing is installed", (lockfile, text) => {
    const { list, write } = project({ [lockfile]: text });
    const notInstalled = "not installed, so its commands are not known";
    const unknownPeers =
      "neither installed nor in a lockfile that says which peers they need";
    const { rows, stderr } = list();
    expect(evidenceOf(rows, "react")).toBe("required peer of waku");
    expect(evidenceOf(rows, "maybe")).toBe(notInstalled);
    expect(stderr).not.toContain(unknownPeers);

    write({ [lockfile]: "" });
    const after = list();
    const unchecked = `${notInstalled}; peers not checked`;
    expect(evidenceOf(after.rows, "react")).toBe(unchecked);
    expect(evidenceOf(after.rows, "maybe")).toBe(unchecked);
    expect(after.stderr).toContain(`3 declared packages are ${unknownPeers}`);
  });

  it("are not known from a lockfile with an open merge conflict", () => {
    const { rows } = project({
      "pnpm-lock.yaml": `lockfileVersion: '9.0'

packages:

  maybe@1.0.0: {}

  react@19.0.0: {}

  waku@1.0.0:
    peerDependencies:
      maybe: '1'
<<<<<<< HEAD
      react: '19'
=======
>>>>>>> other
`,
    }).list();
    expect(evidenceOf(rows, "react")).toEndWith("; peers not checked");
  });

  it("are not known from a yarn.lock of version 1", () => {
    const { rows } = project({
      "yarn.lock": '# yarn lockfile v1\n\nwaku@^1:\n  version "1.0.0"\n',
    }).list();
    expect(evidenceOf(rows, "react")).toEndWith("; peers not checked");
  });

  it("are read from the project's own packages, also after an edit", () => {
    const ui = (fields: object) => ({
      "packages/ui/package.json": manifest({ name: "@own/ui", ...fields }),
    });
    const { list, write } = createProject({
      "package.json": manifest({}),
      "app/package.json": manifest({
        dependencies: { "@own/ui": "workspace:*", react: "19" },
      }),
      ...ui({ peerDependencies: { react: "19" } }),
      ...installed({ react: undefined }),
    });
    const peer = () => evidenceOf(list("path_prefix=app/").rows, "react");
    expect(peer()).toBe("required peer of @own/ui");
    write(ui({}));
    expect(peer()).toBe("no mention found");
  });
});

describe.each([
  ["mcp", startMcp],
  ["http", startHttp],
])("a running codemap %s", (_name, start) => {
  it("gives the rows of the command line, also after an install", async () => {
    const project = createProject({
      "package.json": manifest({
        scripts: { build: "tsc && scoped" },
        dependencies: versions("typescript", "@tools/scoped"),
      }),
      "apps/web/package.json": manifest({
        scripts: { build: "nested" },
        dependencies: versions("nested-cli"),
      }),
      "a.ts": 'import "extra";\n',
      ...installed({ other: undefined, "@tools/other": undefined }),
    });
    const ask = await start(project.root);
    const rows = async () =>
      JSON.parse(await ask("query_recipe", { recipe: RECIPE })) as Row[];
    const unknown = "not installed, so its commands are not known | null | 0";
    const named = "named in a script or config file";
    const noPeers = unknown.replace(" |", "; peers not checked |");
    expect(places(await rows(), NOT_IMPORTED)).toEqual([
      `apps/web/package.json nested-cli: ${unknown}`,
      `package.json @tools/scoped: ${noPeers}`,
      `package.json typescript: ${noPeers}`,
    ]);

    project.write(installed({ "@tools/scoped": { scoped: "s.js" } }));
    expect(places(await rows(), NOT_IMPORTED)).toEqual([
      `apps/web/package.json nested-cli: ${unknown}`,
      `package.json typescript: ${unknown}`,
      `package.json @tools/scoped: ${named} | package.json:3 | 0`,
    ]);

    project.write(installed({ "nested-cli": { nested: "n.js" } }, "apps/web/"));
    expect(places(await rows(), NOT_IMPORTED)).toEqual([
      `package.json typescript: ${unknown}`,
      `apps/web/package.json nested-cli: ${named} | apps/web/package.json:3 | 0`,
      `package.json @tools/scoped: ${named} | package.json:3 | 0`,
    ]);

    project.write(installed({ typescript: { tsc: "t.js" } }));
    const now = await rows();
    expect(now).toEqual(project.list().rows);
    expect(places(now, NOT_IMPORTED)).toEqual([
      `apps/web/package.json nested-cli: ${named} | apps/web/package.json:3 | 0`,
      `package.json @tools/scoped: ${named} | package.json:3 | 0`,
      `package.json typescript: ${named} | package.json:3 | 0`,
    ]);

    project.write({ "package.json": manifest({}) });
    rmSync(join(project.root, "node_modules"), { recursive: true });
    expect(places(await rows(), NOT_DECLARED)).toEqual([
      "package.json extra: the import does not resolve | a.ts:1 | 1",
    ]);
  }, 60_000);
});
