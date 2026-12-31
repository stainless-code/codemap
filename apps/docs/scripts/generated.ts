import { Database } from "bun:sqlite";
/** The parts of pages that come from other files, between `{/* generated: name *\/}` and `{/* end *\/}`. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { loadAllRecipes } from "../../../src/application/recipes-loader";
import { createTables } from "../../../src/db";
import { recipeGroups } from "./recipe-questions";
import { tableGroups } from "./table-notes";
import type { Table } from "./table-notes";
import { toolGroups } from "./tool-notes";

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
  const args = pairs.length > 0 ? ` --params ${quote(pairs.join(","))}` : "";
  const isSafe = recipe.actions?.some((action) => action.auto_fixable);
  const write = `To write the edits: \`codemap apply ${recipe.id}${args} --yes${isSafe ? "" : " --force"}\``;
  const details = `[All about \`${recipe.id}\`](${FILES}/recipes/${recipe.id}.md)`;
  return [
    `### ${question} \\{#${recipe.id}\\}`,
    `\`\`\`bash\ncodemap query --recipe ${recipe.id}${args}\n\`\`\``,
    `\`\`\`json\n${rowText(row)}\n\`\`\``,
    ...(recipe.params?.length
      ? [
          `| Parameter | Meaning |\n| --- | --- |\n${recipe.params.map(paramText).join("\n")}`,
        ]
      : []),
    ...("before_pattern" in row ? [write] : []),
    note ? `${note} ${details}` : details,
  ].join("\n\n");
}

function catalog(): string {
  const byId = new Map(recipes.map((recipe) => [recipe.id, recipe]));
  const asked = recipeGroups.flatMap((group) => Object.keys(group.recipes));
  compareNames("recipe-questions.ts", [...byId.keys()], asked);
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

/** Columns of every table and view, as the program creates them. */
function readColumns(): Map<string, string[]> {
  const db = new Database(":memory:");
  createTables(db as unknown as Parameters<typeof createTables>[0]);
  const rows = db
    .query(
      `SELECT t.name AS "table", c.name AS "column"
       FROM sqlite_master t, pragma_table_info(t.name) c
       WHERE t.type IN ('table', 'view') AND t.name NOT LIKE 'sqlite_%'
       ORDER BY t.name, c.cid`,
    )
    .all() as { table: string; column: string }[];
  const columns = new Map<string, string[]>();
  for (const { table, column } of rows) {
    columns.set(table, [...(columns.get(table) ?? []), column]);
  }
  return columns;
}

function tableText(name: string, table: Table, columns: string[]): string {
  const notes = Object.entries(table.columns ?? {});
  const gone = notes.filter(([column]) => !columns.includes(column));
  if (gone.length > 0) {
    throw new Error(`table-notes.ts: ${name} has no column ${gone[0]![0]}`);
  }
  return [
    `### ${name}`,
    table.holds,
    `Columns: ${columns.map((column) => `\`${column}\``).join(", ")}`,
    ...(notes.length > 0
      ? [
          `| Column | Meaning |\n| --- | --- |\n${notes.map(([column, text]) => `| \`${column}\` | ${cell(text)} |`).join("\n")}`,
        ]
      : []),
  ].join("\n\n");
}

function tables(): string {
  const columns = readColumns();
  const told = tableGroups.flatMap((group) => Object.keys(group.tables));
  compareNames("table-notes.ts", [...columns.keys()], told);
  return tableGroups
    .flatMap((group) => [
      `## ${group.title}`,
      ...Object.entries(group.tables).map(([name, table]) =>
        tableText(name, table, columns.get(name)!),
      ),
    ])
    .join("\n\n");
}

/** Throws unless the notes name exactly what is there. */
function compareNames(file: string, there: string[], named: string[]): void {
  const missing = there.filter((name) => !named.includes(name));
  const gone = named.filter((name) => !there.includes(name));
  if (missing.length + gone.length > 0) {
    throw new Error(
      `${file} doesn't name: ${missing.join(", ") || "-"}; and names what is gone: ${gone.join(", ") || "-"}`,
    );
  }
}

interface Tool {
  name: string;
  inputSchema: { properties: Record<string, unknown>; required?: string[] };
}

function argumentsOfTool({ inputSchema }: Tool): string {
  return Object.keys(inputSchema.properties)
    .map((argument) =>
      inputSchema.required?.includes(argument)
        ? `\`${argument}\` (required)`
        : `\`${argument}\``,
    )
    .join(", ");
}

function tools(): string {
  const folder = join(root, "rust/crates/codemap_serve/src/tools");
  const list = ["tools.json", "own-tools.json"].flatMap((file) => {
    const text = readFileSync(join(folder, file), "utf8");
    return (JSON.parse(text) as { tools: Tool[] }).tools;
  });
  const toolsByName = new Map(list.map((tool) => [tool.name, tool]));
  compareNames(
    "tool-notes.ts",
    [...toolsByName.keys()],
    toolGroups.flatMap((group) => Object.keys(group.tools)),
  );
  return toolGroups
    .map(({ title, tools: entries }) => {
      const rows = Object.entries(entries).map(
        ([name, text]) =>
          `| \`${name}\` | ${text} | ${argumentsOfTool(toolsByName.get(name)!)} |`,
      );
      return `### ${title}\n\n| Tool | Gives you | Arguments |\n| --- | --- | --- |\n${rows.join("\n")}`;
    })
    .join("\n\n");
}

const parts: Record<string, () => string> = {
  catalog,
  measured,
  tables,
  tools,
};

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
