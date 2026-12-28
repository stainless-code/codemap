import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  createTables,
  FILE_MENTIONS_DDL,
  HITS_DDL,
  MODULE_OBJECT_USES_DDL,
} from "../db";
import { openCodemapDatabase } from "../sqlite-db";
import { resolveTemplatesDir } from "../templates-path";
import { listQueryRecipeCatalog } from "./query-recipes";
import { stripSurroundingQuotes } from "./recipes-loader";

export type AgentContentKind = "skill" | "rule";

export function resolveAgentContentDir(): string {
  return join(resolveTemplatesDir(), "agent-content");
}

export function readMcpInstructions(): string {
  return readFileSync(
    join(resolveAgentContentDir(), "mcp-instructions.md"),
    "utf8",
  );
}

const RENDERERS: Record<string, () => string> = {
  "skill/20-recipes.gen.md": renderRecipesSection,
  "skill/30-schema.gen.md": renderSchemaSection,
};

function isGeneratedSection(kind: AgentContentKind, name: string): boolean {
  return name.endsWith(".gen.md") && `${kind}/${name}` in RENDERERS;
}

const SKILL_TOPIC_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const RESERVED_SKILL_TOPIC_IDS = new Set(["full"]);

interface SkillSectionSource {
  name: string;
  id: string;
  when: string;
  body: string;
}

function parseFrontmatter(
  raw: string,
): { lines: string[]; body: string } | undefined {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  if (lines[0] !== "---") return undefined;
  const end = lines.indexOf("---", 1);
  if (end === -1) return undefined;
  return {
    lines: lines.slice(1, end),
    body: lines.slice(end + 1).join("\n"),
  };
}

function parseSkillSection(name: string, raw: string): SkillSectionSource {
  const frontmatter = parseFrontmatter(raw);
  if (frontmatter === undefined) {
    throw new Error(
      `codemap: skill section "${name}" needs frontmatter with topic and when.`,
    );
  }
  let id: string | undefined;
  let when: string | undefined;
  const kept: string[] = [];
  for (const line of frontmatter.lines) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (match?.[1] === "topic") {
      id = stripSurroundingQuotes(match[2]!.trim());
      continue;
    }
    if (match?.[1] === "when") {
      when = match[2]!.trim();
      continue;
    }
    kept.push(line);
  }
  if (
    id === undefined ||
    !SKILL_TOPIC_ID_RE.test(id) ||
    RESERVED_SKILL_TOPIC_IDS.has(id)
  ) {
    throw new Error(
      `codemap: skill section "${name}" needs a lowercase topic id (reserved: full).`,
    );
  }
  if (when === undefined || when.length === 0) {
    throw new Error(
      `codemap: skill section "${name}" needs a one-line when summary.`,
    );
  }
  const body =
    kept.length > 0
      ? `---\n${kept.join("\n")}\n---\n${frontmatter.body}`
      : frontmatter.body.replace(/^\n+/, "");
  return { name, id, when, body };
}

function loadSkillSections(): SkillSectionSource[] {
  const dir = join(resolveAgentContentDir(), "skill");
  const seen = new Set<string>();
  return listSectionNames("skill").map((name) => {
    const section = parseSkillSection(
      name,
      readFileSync(join(dir, name), "utf8"),
    );
    if (seen.has(section.id)) {
      throw new Error(`codemap: duplicate skill topic "${section.id}".`);
    }
    seen.add(section.id);
    return section;
  });
}

function renderSkillSectionBody(section: SkillSectionSource): string {
  if (isGeneratedSection("skill", section.name)) {
    return RENDERERS[`skill/${section.name}`]!().trimEnd();
  }
  return section.body.trimEnd();
}

function renderSection(
  kind: AgentContentKind,
  name: string,
  path: string,
): string {
  if (isGeneratedSection(kind, name)) {
    return RENDERERS[`${kind}/${name}`]!().trimEnd();
  }
  return readFileSync(path, "utf8").trimEnd();
}

function listSectionNames(kind: AgentContentKind): string[] {
  const dir = join(resolveAgentContentDir(), kind);
  return readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .sort();
}

export function assembleAgentContent(kind: AgentContentKind): string {
  if (kind === "skill") {
    const sections = loadSkillSections().map(renderSkillSectionBody);
    return sections.join("\n\n") + "\n";
  }
  const dir = join(resolveAgentContentDir(), kind);
  const sections = listSectionNames(kind).map((name) =>
    renderSection(kind, name, join(dir, name)),
  );
  return sections.join("\n\n") + "\n";
}

export interface SkillTopic {
  id: string;
  when: string;
}

export function listSkillTopics(): SkillTopic[] {
  return loadSkillSections().map(({ id, when }) => ({ id, when }));
}

export function assembleSkillTopic(topic: string): string | undefined {
  const section = loadSkillSections().find((s) => s.id === topic);
  if (section === undefined) return undefined;
  return renderSkillSectionBody(section) + "\n";
}

export function assembleSkillIndex(): string {
  const topics = listSkillTopics();
  const lines = [
    "# Codemap skill — topic index",
    "",
    "`codemap skill` prints this topic index. Fetch one topic with `codemap skill <topic>` or the full skill with `codemap skill --full`.",
    "MCP/HTTP: read `codemap://skill` for this index, `codemap://skill/<topic>` for one topic, or `codemap://skill/full` for the full skill (HTTP: `GET /resources/{encoded-uri}` against `codemap serve`).",
    "",
    "## Topics",
    "",
    ...topics.map(
      (topic) =>
        `- **\`${topic.id}\`** — ${topic.when} Fetch: \`codemap skill ${topic.id}\` · MCP \`codemap://skill/${topic.id}\`.`,
    ),
  ];
  return lines.join("\n") + "\n";
}

function renderRecipesSection(): string {
  const entries = listQueryRecipeCatalog();
  const lines: string[] = [];
  lines.push("## Recipe catalog (auto-generated)");
  lines.push("");
  lines.push(
    "Every recipe id you can pass to `codemap query --recipe <id>`. Rendered from the live on-disk catalog at assembly time (`codemap skill --full` / `codemap skill <topic>` every call; MCP/HTTP skill resources memoize per server process).",
  );
  lines.push("");
  lines.push("| id | source | params | description |");
  lines.push("| --- | --- | --- | --- |");
  for (const e of entries) {
    const params =
      e.params && e.params.length > 0
        ? e.params.map((p) => `\`${p.name}\``).join(", ")
        : "—";
    const desc = e.description.replace(/\|/g, "\\|").replace(/\n/g, " ");
    lines.push(
      `| \`${e.id}\` | ${e.source}${e.shadows ? " (shadows bundled)" : ""} | ${params} | ${desc} |`,
    );
  }
  lines.push("");
  lines.push(
    "Run `codemap recipes --json` for the JSON catalog (includes SQL bodies + `actions` templates + recency fields).",
  );
  return lines.join("\n");
}

let schemaSectionCache: string | undefined;

function renderSchemaSection(): string {
  if (schemaSectionCache !== undefined) return schemaSectionCache;
  const db = openCodemapDatabase(":memory:");
  let rows: { name: string; sql: string | null }[];
  try {
    createTables(db);
    rows = db
      .query(
        "SELECT name, sql FROM sqlite_schema WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string; sql: string | null }[];
  } finally {
    db.close();
  }
  rows.push(
    { name: "hits", sql: HITS_DDL },
    { name: "file_mentions", sql: FILE_MENTIONS_DDL },
    { name: "module_object_uses", sql: MODULE_OBJECT_USES_DDL },
  );
  const lines: string[] = [];
  lines.push("## Schema reference (auto-generated)");
  lines.push("");
  lines.push(
    "Every table and view in `.codemap/index.db`, and last the temporary tables `hits`, `file_mentions` and `module_object_uses`. Sourced from the live `createTables()` DDL in `src/db.ts`; rendered at assembly time (`codemap skill --full` / `codemap skill <topic>` every call; MCP/HTTP skill resources memoize per server process).",
  );
  lines.push("");
  for (const r of rows) {
    if (r.sql === null) continue;
    lines.push(`### \`${r.name}\``);
    lines.push("");
    lines.push("```sql");
    lines.push(r.sql.trim());
    lines.push("```");
    lines.push("");
  }
  schemaSectionCache = lines.join("\n").trimEnd();
  return schemaSectionCache;
}
