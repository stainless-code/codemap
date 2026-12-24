import { parseArgs } from "node:util";

import { listQueryRecipeCatalog } from "../application/query-recipes";
import type { QueryRecipeCatalogEntry } from "../application/query-recipes";
import {
  enrichWithRecency,
  resolveRecencyDbPath,
} from "../application/recipe-recency";
import { openCodemapDatabase } from "../sqlite-db";
import { emitJsonError } from "./emit-tool-result";

interface CatalogOptions {
  root: string;
  stateDir: string | undefined;
}

function printRecipesCatalogJson(
  opts: CatalogOptions,
  entries: QueryRecipeCatalogEntry[],
): void {
  const catalog = enrichWithRecency(entries, {
    openDb: () => openCodemapDatabase(resolveRecencyDbPath(opts), true),
  });
  console.log(JSON.stringify(catalog, null, 2));
}

function formatRecipeGroups(
  entries: QueryRecipeCatalogEntry[],
  details: boolean,
): string {
  const groups = Map.groupBy(entries, (entry) => entry.category);
  return [...groups.keys()]
    .sort()
    .map((category) => {
      const lines = [category];
      for (const entry of groups.get(category) ?? []) {
        lines.push(
          `  ${entry.id}  ${entry.description}  (anchor: ${entry.anchor})`,
        );
        if (!details) continue;
        if (entry.measure !== undefined) {
          const { column, things } = entry.measure;
          lines.push(`    Measures ${column} of ${things} (--position)`);
        }
        if (!entry.params?.length) lines.push("    No parameters");
        for (const param of entry.params ?? []) {
          const requirement = param.required ? "required" : "optional";
          const defaultValue =
            param.default === undefined
              ? ""
              : `, default ${JSON.stringify(param.default)}`;
          const description = param.description ? `  ${param.description}` : "";
          lines.push(
            `    ${param.name} (${param.type}, ${requirement}${defaultValue})${description}`,
          );
        }
        lines.push(`    ${entry.example}`);
      }
      return lines.join("\n");
    })
    .join("\n\n");
}

export function runRecipesCmd(opts: CatalogOptions, args: string[]): void {
  const usage = "Usage: codemap recipes [<term>] [--json]";
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      console.log(`${usage}

Lists bundled and project recipes by category. With a term, searches ids and
descriptions without case sensitivity and shows parameters and an example.
Every entry shows the anchor the scoped-index planner uses: symbol, file, or
global. --json includes it as "anchor", sourced from the recipe's frontmatter
or derived from its params.
  --json     Print the matching catalog entries as a JSON array.
  --help, -h Show this help.

Example: codemap recipes "call sites"`);
      return;
    }
    if (positionals.length > 1) {
      throw new Error("Quote a search term that contains spaces.");
    }
    const term = positionals[0]?.trim().toLowerCase();
    const entries = listQueryRecipeCatalog().filter(
      ({ id, description }) =>
        !term ||
        id.toLowerCase().includes(term) ||
        description.toLowerCase().includes(term),
    );
    if (values.json) {
      printRecipesCatalogJson(opts, entries);
    } else {
      console.log(
        entries.length
          ? formatRecipeGroups(entries, Boolean(term))
          : "No recipes match. Run `codemap recipes` to browse the catalog.",
      );
    }
  } catch (err) {
    const message = `codemap recipes: ${err instanceof Error ? err.message : String(err)}`;
    if (args.includes("--json")) {
      emitJsonError(message);
    } else {
      console.error(`${message}\n${usage}`);
      process.exitCode = 1;
    }
  }
}
