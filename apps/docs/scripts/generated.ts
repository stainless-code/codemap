/** The parts of pages that come from other files, between `{/* generated: name *\/}` and `{/* end *\/}`. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { loadAllRecipes } from "../../../src/application/recipes-loader";
import { recipeGroups } from "./recipe-questions";

const root = join(import.meta.dirname, "../../..");
const FILES = "https://github.com/stainless-code/codemap/blob/main/templates";
const LINE_WIDTH = 76;
const VALUE_WIDTH = 60;

type Row = Record<string, unknown>;
interface Example {
  params: Row;
  row: Row;
}

const { recipes } = loadAllRecipes({
  bundledDir: join(root, "templates/recipes"),
  projectDir: undefined,
});
type Recipe = (typeof recipes)[number];
type Param = NonNullable<Recipe["params"]>[number];

/** The first golden scenario of the recipe that has a row. */
function exampleOf(id: string): Example {
  const { scenarios } = JSON.parse(
    readFileSync(join(root, "fixtures/golden/scenarios.json"), "utf8"),
  ) as { scenarios: { id: string; recipe?: string; params?: Row }[] };
  for (const scenario of scenarios) {
    const file = join(root, `fixtures/golden/minimal/${scenario.id}.json`);
    if (scenario.recipe !== id || !existsSync(file)) continue;
    const [row] = JSON.parse(readFileSync(file, "utf8")) as Row[];
    if (row) return { params: scenario.params ?? {}, row };
  }
  throw new Error(`no golden scenario with a row for the recipe ${id}`);
}

const shorten = (value: unknown): unknown =>
  typeof value === "string" && value.length > VALUE_WIDTH
    ? `${value.slice(0, VALUE_WIDTH)}…`
    : value;

export function rowText(row: Row): string {
  const lines = ["{"];
  const fields = Object.entries(row).map(
    ([name, value]) =>
      `${JSON.stringify(name)}: ${JSON.stringify(shorten(value))}`,
  );
  for (const [index, field] of fields.entries()) {
    const text = index === fields.length - 1 ? `${field} }` : `${field},`;
    const line = `${lines.at(-1)} ${text}`;
    if (line.length > LINE_WIDTH && lines.at(-1) !== "{")
      lines.push(` ${text}`);
    else lines[lines.length - 1] = line;
  }
  return lines.join("\n");
}

/** Outside of code, MDX reads `<` and `{` as its own, and a table reads `|`. */
const cell = (text: string): string =>
  text
    .split(/(`[^`]*`)/)
    .map((part, index) => (index % 2 ? part : part.replace(/[<{]/g, "\\$&")))
    .join("")
    .replaceAll("|", "\\|");

function paramText({ name, required, default: value, description }: Param) {
  const known = /\bdefault\b/i.test(description ?? "");
  const isSet = value !== undefined && value !== null && value !== "";
  const start = required ? "Required. " : "";
  const end = isSet && !known ? ` Default: \`${String(value)}\`.` : "";
  return `| \`${name}\` | ${start}${cell(description ?? "")}${end} |`;
}

const quote = (value: string): string =>
  /^[\w./@=,-]+$/.test(value) ? value : `'${value}'`;

function recipeText(
  recipe: Recipe,
  { question, note }: { question: string; note?: string },
): string {
  const { params, row } = exampleOf(recipe.id);
  const pairs = Object.entries(params).map(
    ([name, value]) => `${name}=${String(value)}`,
  );
  const command = [
    `codemap query --recipe ${recipe.id}`,
    ...(pairs.length > 0 ? [`--params ${quote(pairs.join(","))}`] : []),
  ].join(" ");
  const details = `[All about \`${recipe.id}\`](${FILES}/recipes/${recipe.id}.md)`;
  return [
    `### ${question} \\{#${recipe.id}\\}`,
    `\`\`\`bash\n${command}\n\`\`\``,
    `\`\`\`json\n${rowText(row)}\n\`\`\``,
    ...(recipe.params?.length
      ? [
          `| Parameter | Meaning |\n| --- | --- |\n${recipe.params.map(paramText).join("\n")}`,
        ]
      : []),
    note ? `${note} ${details}` : details,
  ].join("\n\n");
}

function catalog(): string {
  const byId = new Map(recipes.map((recipe) => [recipe.id, recipe]));
  const asked = recipeGroups.flatMap((group) => Object.keys(group.recipes));
  const missing = [...byId.keys()].filter((id) => !asked.includes(id));
  const gone = asked.filter((id) => !byId.has(id));
  if (missing.length + gone.length > 0) {
    throw new Error(
      `recipe-questions.ts has no question for: ${missing.join(", ") || "-"}; and one for recipes that are gone: ${gone.join(", ") || "-"}`,
    );
  }
  return recipeGroups
    .flatMap(({ title, anchor, intro, recipes: entries }) => [
      `## ${title}${anchor ? ` \\{#${anchor}\\}` : ""}`,
      ...(intro ? [intro] : []),
      ...Object.entries(entries).map(([id, entry]) =>
        recipeText(byId.get(id)!, entry),
      ),
    ])
    .join("\n\n");
}

const measured = (): string =>
  recipes
    .filter((recipe) => recipe.measure)
    .map(({ id }) => `[\`${id}\`](/recipes#${id})`)
    .join(", ");

const parts: Record<string, () => string> = { catalog, measured };

/** The page with its generated parts as they are now. */
export function withGeneratedParts(text: string): string {
  return text.replace(
    /(\{\/\* generated: ([a-z-]+) \*\/\}\n)[\s\S]*?(\{\/\* end \*\/\})/g,
    (_, start: string, name: string, end: string) => {
      const part = parts[name];
      if (!part) throw new Error(`no generated part "${name}"`);
      return `${start}\n${part()}\n\n${end}`;
    },
  );
}
