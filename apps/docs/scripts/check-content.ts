/**
 * Checks the texts in `content/` against the rules of the docs-voice skill: titles,
 * navigation, wording, commands, recipes and settings. Links and addresses are checked
 * on the built site, in check-addresses.ts.
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { text } from "node:stream/consumers";

import { z } from "zod";

import { codemapUserConfigSchema } from "../../../src/config-schema";
import { header, sidebar } from "../navigation";
import { asks, facts, places } from "../pages/_home/content";
import { data, opening, wall } from "../pages/_home/opening";
import { questions } from "../pages/_home/questions";
import {
  claimProblems,
  commandProblems,
  fieldProblems,
  GENERATED_PAGE,
  GUIDE_WORDS,
  guideWords,
  headProblems,
  linksIn,
  nextVersion,
  optionProblems,
  proseProblems,
  referenceProblems,
  runnerProblems,
  textsInSource,
  versionProblems,
} from "./content-rules";
import type { Cli, Page } from "./content-rules";
import { withGeneratedParts } from "./generated";
import { readAnswers } from "./real-answers";

/** Set by Codemap itself, or only for our own measurements. */
const INTERNAL_VARIABLES = new Set([
  "CODEMAP_PERFORMANCE_JSON",
  "CODEMAP_PIN_RESOLVED",
]);
const root = join(import.meta.dirname, "../../..");
const content = join(import.meta.dirname, "../content");
const read = (file: string): string => readFileSync(join(root, file), "utf8");

interface FrontMatter {
  title?: string;
  description?: string;
  seo?: { title?: string };
}

const pages: Page[] = readdirSync(content, {
  recursive: true,
  encoding: "utf8",
})
  .filter((file) => file.endsWith(".mdx"))
  .map((file) => {
    const [, head = "", body = ""] =
      /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(
        readFileSync(join(content, file), "utf8"),
      ) ?? [];
    const data = Bun.YAML.parse(head) as FrontMatter;
    return {
      route: `/${file.replaceAll("\\", "/").replace(/(?:\/index)?\.mdx$/, "")}`,
      title: data.title ?? "",
      description: data.description ?? "",
      seoTitle: data.seo?.title,
      body,
    };
  })
  .filter((page) => page.route !== GENERATED_PAGE);

async function codemap(...args: string[]): Promise<string> {
  const child = spawn("bun", ["src/index.ts", ...args], { cwd: root });
  return await text(child.stdout);
}

/** The help of a command in the Rust version, which has options of its own. */
function rustSource(command: string): string {
  const folder = "rust/apps/codemap/src";
  return [
    `${folder}/${command.replaceAll("-", "_")}.rs`,
    `${folder}/apply/${command}-help.txt`,
  ]
    .filter((file) => existsSync(join(root, file)))
    .map(read)
    .join("");
}

async function readCli(): Promise<Cli> {
  const [help, catalog] = await Promise.all([
    codemap("--help"),
    codemap("recipes", "--json"),
  ]);
  const names = new Set([
    "query batch",
    "move",
    ...[...help.matchAll(/\bcodemap ([a-z][a-z-]*)/g)].map(
      (match) => match[1]!,
    ),
  ]);
  const commands = await Promise.all(
    [...names].map(
      async (name) =>
        [
          name,
          (await codemap(...name.split(" "), "--help")) + rustSource(name),
        ] as const,
    ),
  );
  const recipes = JSON.parse(catalog) as {
    id: string;
    params?: { name: string }[];
  }[];
  return {
    help,
    commands: new Map(commands),
    recipes: recipes
      .filter(({ id }) => existsSync(join(root, `templates/recipes/${id}.sql`)))
      .map(({ id, params = [] }) => ({
        id,
        params: params.map((param) => param.name),
      })),
  };
}

/** The version that a deploy of this checkout goes with: the pending changesets make the next one. */
function versionOfDeploy(): string {
  const { version } = JSON.parse(read("package.json")) as { version: string };
  const changesets = readdirSync(join(root, ".changeset"))
    .filter((file) => file.endsWith(".md") && file !== "README.md")
    .map((file) => read(`.changeset/${file}`));
  return nextVersion(version, changesets);
}

const problems = new Map<string, string[]>();
const report = (route: string, found: string[]): void => {
  if (found.length > 0) {
    problems.set(route, [...(problems.get(route) ?? []), ...found]);
  }
};

function checkNavigation(): void {
  const listed = [
    ...sidebar.flatMap((group) => group.items),
    ...header.map((entry) => entry.path).filter((path) => path !== "/"),
  ];
  const own = new Set(["/changelog", "/roadmap", GENERATED_PAGE]);
  const routes = new Set(pages.map((page) => page.route));
  for (const route of new Set(listed)) {
    if (!routes.has(route) && !own.has(route)) {
      report(route, ["is in navigation.ts and has no page"]);
    }
    if (listed.filter((other) => other === route).length > 1) {
      report(route, ["is in navigation.ts more than once"]);
    }
  }
  const home = [...Object.values(questions), ...facts, ...places, ...asks].map(
    ({ href }) => href.split("#")[0]!,
  );
  for (const { route } of pages) {
    if (!listed.includes(route)) report(route, ["isn't in navigation.ts"]);
    const linked =
      home.includes(route) ||
      pages.some(
        (page) => page.route !== route && linksIn(page.body).includes(route),
      );
    if (!linked) report(route, ["no other page links to it in its text"]);
  }
}

/** The lists of the pins belong together: one entry per function, one count per file. */
function checkPins(): void {
  const dots = data.perFile.reduce((sum, count) => sum + count, 0);
  const { tests, changes, unused, error } = data.answers;
  const lit = [
    ...tests.dots,
    ...changes.changedDots,
    ...changes.addedDots,
    ...unused.dots,
    ...error.dots,
    ...wall.uses.flatMap((uses) => uses.dots),
  ];
  const callers = [
    ...wall.edges.flatMap((callers) => [...callers.keys()]),
    ...Object.values(data.corrections).flatMap((list) =>
      list.map(([from]) => from),
    ),
  ];
  const isIn = (end: number) => (place: number) => place >= 0 && place < end;
  const rules: [boolean, string][] = [
    [data.files.length === data.perFile.length, "one count per file"],
    [wall.names.length === dots, "one name per function"],
    [/^[0-3]+$/.test(data.flags), "only the flags 0 to 3"],
    [data.flags.length === dots, "one flag per function"],
    [wall.edges.length >= dots, "one list of callers per function"],
    [wall.uses.length === dots, "one entry about uses per function"],
    [data.lines.length === dots, "one line per function"],
    [data.lengths.length === dots, "one length per function"],
    [
      callers.every(isIn(wall.edges.length + data.files.length)),
      "only callers that are in the list or a file",
    ],
    [lit.every(isIn(dots)), "only lit pins that are on the page"],
    [opening.callers.size > 0, "callers for the first answer"],
  ];
  report(
    "/",
    rules
      .filter(([holds]) => !holds)
      .map(([, rule]) => `wall-data.json doesn't have ${rule}`),
  );
}

function checkUnique(field: "title" | "description"): void {
  const seen = new Map<string, string>();
  for (const page of pages) {
    const other = seen.get(page[field]);
    if (other) report(page.route, [`has the same ${field} as ${other}`]);
    seen.set(page[field], page.route);
  }
}

interface Setting {
  properties?: Record<string, Setting>;
  items?: Setting;
  oneOf?: Setting[];
}

/** Names of all settings, also those inside of others: `clones.enabled`, `boundaries[].name`. */
function settingNames({
  properties = {},
  items,
  oneOf = [],
}: Setting): string[] {
  const own = Object.entries(properties).flatMap(([name, setting]) => [
    name,
    ...(name === "gates"
      ? []
      : settingNames(setting).map((inner) =>
          setting.properties ? `${name}.${inner}` : inner,
        )),
  ]);
  return [
    ...own,
    ...(items ? settingNames(items) : []),
    ...oneOf.flatMap(settingNames),
  ];
}

function checkSettings(): void {
  const { body } = pages.find((page) => page.route === "/reference/config")!;
  const names = [
    ...new Set(
      settingNames(z.toJSONSchema(codemapUserConfigSchema) as Setting),
    ),
  ];
  const parents = new Set(
    names.filter((name) => names.some((other) => other.startsWith(`${name}.`))),
  );
  const variables = readdirSync(join(root, "src"), {
    recursive: true,
    encoding: "utf8",
  })
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .flatMap((file) => [
      ...read(`src/${file}`).matchAll(/\benv(?:\.|\[")(CODEMAP_[A-Z_]+)/g),
    ])
    .map((match) => match[1]!);
  const missing = [
    ...names.filter((name) => !parents.has(name)),
    ...new Set(variables.filter((name) => !INTERNAL_VARIABLES.has(name))),
  ].filter(
    (name) => !body.includes(`\`${name}\``) && !body.includes(`"${name}"`),
  );
  if (missing.length > 0) {
    report("/reference/config", [`doesn't name: ${missing.join(", ")}`]);
  }
}

function checkClaims(): void {
  const { title, description, body } = pages.find(
    (page) => page.route === "/compare",
  )!;
  const home = [
    "index.astro",
    "_home/Pins.astro",
    "_home/Sample.astro",
    "_home/callers.ts",
    "_home/content.ts",
  ].map((file) => textsInSource(read(`apps/docs/pages/${file}`)));
  const texts = new Map([
    ["README.md", read("README.md")],
    ["home page", home.join("\n\n")],
    ["/compare", [title, description, body].join("\n\n")],
  ]);
  const file = "docs/claims.md";
  const readProof = (path: string): string | undefined => {
    const proof = join(root, "docs", path);
    return existsSync(proof) ? readFileSync(proof, "utf8") : undefined;
  };
  report(file, claimProblems(texts, read(file), readProof));
}

const [cli, answers] = await Promise.all([readCli(), readAnswers()]);
const next = versionOfDeploy();
const guides = sidebar.find((group) => group.label === "Guides")!.items;

checkNavigation();
checkPins();
checkUnique("title");
checkUnique("description");
checkSettings();
checkClaims();
for (const [route, described] of [
  ["/reference/cli", answers.cli],
  ["/concepts/index-lifecycle", answers.lifecycle],
] as const) {
  const page = pages.find((candidate) => candidate.route === route)!;
  report(
    route,
    described.flatMap((table) => fieldProblems(page, table)),
  );
}
report(
  "/reference/cli",
  referenceProblems(
    pages.find((page) => page.route === "/reference/cli")!,
    cli,
  ),
);
for (const page of pages) {
  report(page.route, [
    ...headProblems(page),
    ...proseProblems(page),
    ...commandProblems(page, cli),
    ...optionProblems(page, cli),
    ...runnerProblems(page),
    ...versionProblems(page, next),
    ...(withGeneratedParts(page.body) === page.body
      ? []
      : ["a generated part is old: run `bun run docs:generate`"]),
  ]);
  const words = guideWords(page);
  if (guides.includes(page.route) && words > GUIDE_WORDS) {
    report(page.route, [
      `a guide of ${words} words, not at most ${GUIDE_WORDS}`,
    ]);
  }
}

const lines = [...problems]
  .toSorted()
  .flatMap(([route, found]) => found.map((problem) => `${route}: ${problem}`));
for (const line of lines) console.log(line);
console.log(`check-content: ${pages.length} pages, ${lines.length} problems`);
process.exit(lines.length > 0 ? 1 : 0);
