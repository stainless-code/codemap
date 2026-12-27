/**
 * Checks the texts in `content/` against the rules of the docs-voice skill: titles,
 * navigation, wording, commands, recipes and settings. Links and addresses are checked
 * on the built site, in check-addresses.ts.
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { text } from "node:stream/consumers";

import { codemapUserConfigSchema } from "../../../src/config-schema";
import { header, sidebar } from "../navigation";
import { questions, facts, limits, places } from "../pages/_home/content";
import {
  commandProblems,
  GUIDE_WORDS,
  guideWords,
  headProblems,
  linksIn,
  proseProblems,
  runnerProblems,
  versionProblems,
} from "./content-rules";
import type { Cli, Page, Recipe } from "./content-rules";

/** Pages from before the rework (#775): their problems are warnings. Take a page out as soon as it has none. */
const NOT_REWRITTEN = new Set([
  "/concepts/index-lifecycle",
  "/concepts/schema-overview",
  "/guides/affected",
  "/guides/apply",
  "/guides/baselines",
  "/guides/changes",
  "/guides/cli-overview",
  "/guides/config",
  "/guides/coverage-churn",
  "/guides/gates",
  "/guides/github-action",
  "/guides/programmatic",
  "/guides/search",
  "/recipes",
  "/reference/api",
  "/reference/cli",
  "/reference/formats",
  "/reference/mcp",
]);
/** Written by `docs:api`, so it isn't there in every checkout. */
const GENERATED = "/reference/api/modules";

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
  .filter((page) => page.route !== GENERATED);

async function codemap(...args: string[]): Promise<string> {
  const child = spawn("bun", ["src/index.ts", ...args], { cwd: root });
  return await text(child.stdout);
}

async function readCli(): Promise<Cli> {
  const [help, catalog] = await Promise.all([
    codemap("--help"),
    codemap("recipes", "--json"),
  ]);
  const names = new Set([
    "query batch",
    ...[...help.matchAll(/\bcodemap ([a-z][a-z-]*)/g)].map(
      (match) => match[1]!,
    ),
  ]);
  const commands = await Promise.all(
    [...names].map(
      async (name) =>
        [name, await codemap(...name.split(" "), "--help")] as const,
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
function nextVersion(): string {
  const { version } = JSON.parse(read("package.json")) as { version: string };
  const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
  const changesets = readdirSync(join(root, ".changeset"))
    .filter((file) => file.endsWith(".md") && file !== "README.md")
    .map((file) => read(`.changeset/${file}`));
  if (changesets.length === 0) return version;
  return changesets.some((changeset) => /: minor$/m.test(changeset))
    ? `${major}.${minor + 1}.0`
    : `${major}.${minor}.${patch + 1}`;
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
  const own = new Set(["/changelog", GENERATED]);
  const routes = new Set(pages.map((page) => page.route));
  for (const route of new Set(listed)) {
    if (!routes.has(route) && !own.has(route)) {
      report(route, ["is in navigation.ts and has no page"]);
    }
    if (listed.filter((other) => other === route).length > 1) {
      report(route, ["is in navigation.ts more than once"]);
    }
  }
  const home = [...questions, ...facts, ...limits, ...places].map(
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
  for (const route of NOT_REWRITTEN) {
    if (!routes.has(route)) {
      report("check-content.ts", [
        `NOT_REWRITTEN names ${route}, which is gone`,
      ]);
    }
  }
}

function checkUnique(field: "title" | "description"): void {
  const seen = new Map<string, string>();
  for (const page of pages) {
    const other = seen.get(page[field]);
    if (other) report(page.route, [`has the same ${field} as ${other}`]);
    seen.set(page[field], page.route);
  }
}

function checkCatalog(recipes: Recipe[]): void {
  const { body } = pages.find((page) => page.route === "/recipes")!;
  const listed = new Set(
    [...body.matchAll(/^\| `([a-z-]+)`/gm)].map((match) => match[1]!),
  );
  const missing = recipes.filter(({ id }) => !listed.has(id));
  if (missing.length > 0) {
    report("/recipes", [
      `recipes that aren't in the catalog: ${missing.map(({ id }) => id).join(", ")}`,
    ]);
  }
  const settings = pages.find((page) => page.route === "/guides/config")!;
  const unnamed = Object.keys(codemapUserConfigSchema.shape).filter(
    (name) => !new RegExp(`[\`"]${name}\\b`).test(settings.body),
  );
  if (unnamed.length > 0) {
    report("/guides/config", [
      `settings that the page doesn't name: ${unnamed.join(", ")}`,
    ]);
  }
}

const cli = await readCli();
const next = nextVersion();
const guides = sidebar.find((group) => group.label === "Guides")!.items;

checkNavigation();
checkUnique("title");
checkUnique("description");
checkCatalog(cli.recipes);
for (const page of pages) {
  report(page.route, [
    ...headProblems(page),
    ...proseProblems(page),
    ...commandProblems(page, cli),
    ...runnerProblems(page),
    ...versionProblems(page, next),
  ]);
  const words = guideWords(page);
  if (guides.includes(page.route) && words > GUIDE_WORDS) {
    report(page.route, [
      `a guide of ${words} words, not at most ${GUIDE_WORDS}`,
    ]);
  }
}

const verbose = process.argv.includes("--verbose");
let errors = 0;
let warnings = 0;
for (const [route, found] of [...problems].toSorted()) {
  if (NOT_REWRITTEN.has(route)) {
    warnings += found.length;
    if (!verbose) continue;
  } else {
    errors += found.length;
  }
  const kind = NOT_REWRITTEN.has(route) ? "warning" : "error";
  console.log(found.map((line) => `${kind} ${route}: ${line}`).join("\n"));
}
console.log(
  `check-content: ${pages.length} pages, ${errors} errors, ${warnings} warnings on pages that aren't rewritten yet${verbose || warnings === 0 ? "" : " (--verbose shows them)"}`,
);
process.exit(errors > 0 ? 1 : 0);
