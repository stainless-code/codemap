//! The texts of `templates/agent-content`, compiled in.

use codemap_text::js;

pub const MCP_INSTRUCTIONS: &str =
    include_str!("../../../../templates/agent-content/mcp-instructions.md");

const RULE: &str = include_str!("../../../../templates/agent-content/rule/00-full.md");

macro_rules! sections {
    ($($name:literal),+ $(,)?) => {
        [$(($name, include_str!(concat!("../../../../templates/agent-content/skill/", $name)))),+]
    };
}

/// In the order of the full text.
const SECTIONS: [(&str, &str); 15] = sections![
    "00-overview.md",
    "10-recipes.md",
    "12-baselines.md",
    "13-gates.md",
    "14-servers.md",
    "15-search.md",
    "16-tools.md",
    "18-apply.md",
    "19-resources.md",
    "20-recipes.gen.md",
    "30-schema.gen.md",
    "40-query-patterns.md",
    "50-maintenance.md",
    "60-citations.md",
    "90-troubleshooting.md",
];

/// A part of the skill that isn't in the templates, because it comes from the
/// program itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Generated {
    /// [`recipes_section`]
    Recipes,
    /// [`schema_section`]
    Schema,
}

impl Generated {
    fn of(name: &str) -> Option<Self> {
        match name {
            "20-recipes.gen.md" => Some(Self::Recipes),
            "30-schema.gen.md" => Some(Self::Schema),
            _ => None,
        }
    }
}

/// Without an answer, the text of the template says where to look.
pub type Render<'a> = &'a dyn Fn(Generated) -> Option<String>;

#[derive(Debug)]
pub struct Topic {
    pub id: &'static str,
    /// When it helps, in one sentence
    pub when: &'static str,
    generated: Option<Generated>,
    body: String,
}

impl Topic {
    fn read(name: &str, text: &'static str) -> Self {
        let (head, body) = text
            .strip_prefix("---\n")
            .and_then(|text| text.split_once("\n---\n"))
            .expect("a test reads every section");
        let field = |name: &str| {
            head.split('\n').find_map(|line| line.strip_prefix(name)?.strip_prefix(": "))
        };
        let own: Vec<&str> = head
            .split('\n')
            .filter(|line| !line.starts_with("topic: ") && !line.starts_with("when: "))
            .collect();
        let body = if own.is_empty() {
            body.trim_start_matches('\n').to_owned()
        } else {
            format!("---\n{}\n---\n{body}", own.join("\n"))
        };
        Self {
            id: field("topic").expect("a test reads every section"),
            when: field("when").expect("a test reads every section"),
            generated: Generated::of(name),
            body,
        }
    }

    pub fn text(&self, render: Render) -> String {
        format!("{}\n", self.section(render))
    }

    fn section(&self, render: Render) -> String {
        let generated = self.generated.and_then(render);
        js::trim_end(generated.as_ref().unwrap_or(&self.body)).to_owned()
    }
}

/// The skill that the program prints: topics, or everything at once.
#[derive(Debug)]
pub struct Skill {
    pub topics: Vec<Topic>,
}

impl Default for Skill {
    fn default() -> Self {
        Self { topics: SECTIONS.iter().map(|(name, text)| Topic::read(name, text)).collect() }
    }
}

const INDEX: &str = "# Codemap skill — topic index

`codemap skill` prints this topic index. Fetch one topic with `codemap skill <topic>` or the full skill with `codemap skill --full`.
MCP/HTTP: read `codemap://skill` for this index, `codemap://skill/<topic>` for one topic, or `codemap://skill/full` for the full skill (HTTP: `GET /resources/{encoded-uri}` against `codemap serve`).

## Topics

";

impl Skill {
    pub fn index(&self) -> String {
        let lines = self.topics.iter().map(|Topic { id, when, .. }| {
            format!(
                "- **`{id}`** — {when} Fetch: `codemap skill {id}` · MCP `codemap://skill/{id}`.\n"
            )
        });
        std::iter::once(INDEX.to_owned()).chain(lines).collect()
    }

    pub fn topic(&self, id: &str) -> Option<&Topic> {
        self.topics.iter().find(|topic| topic.id == id)
    }

    pub fn full(&self, render: Render) -> String {
        let sections: Vec<String> = self.topics.iter().map(|topic| topic.section(render)).collect();
        format!("{}\n", sections.join("\n\n"))
    }
}

pub fn rule() -> String {
    format!("{}\n", js::trim_end(RULE))
}

/// One line of [`recipes_section`]
#[derive(Debug)]
pub struct RecipeLine<'a> {
    pub id: &'a str,
    pub description: &'a str,
    /// `bundled` or `project`
    pub source: &'a str,
    /// It has the name of a bundled one.
    pub shadows: bool,
    pub params: Vec<&'a str>,
}

const RECIPES: &str = "## Recipe catalog (auto-generated)

Every recipe id you can pass to `codemap query --recipe <id>`. Rendered from the live on-disk catalog at assembly time (`codemap skill --full` / `codemap skill <topic>` every call; MCP/HTTP skill resources memoize per server process).

| id | source | params | description |
| --- | --- | --- | --- |
";

pub fn recipes_section(recipes: &[RecipeLine]) -> String {
    let lines = recipes.iter().map(|recipe| {
        let params: Vec<String> = recipe.params.iter().map(|name| format!("`{name}`")).collect();
        let params = if params.is_empty() { "—".to_owned() } else { params.join(", ") };
        let shadows = if recipe.shadows { " (shadows bundled)" } else { "" };
        let description = recipe.description.replace('|', "\\|").replace('\n', " ");
        format!("| `{}` | {}{shadows} | {params} | {description} |\n", recipe.id, recipe.source)
    });
    let end = "\nRun `codemap recipes --json` for the JSON catalog (includes SQL bodies + `actions` templates + recency fields).";
    std::iter::once(RECIPES.to_owned()).chain(lines).chain([end.to_owned()]).collect()
}

const SCHEMA: &str = "## Schema reference (auto-generated)

Every table and view in `.codemap/index.db`, and last the temporary tables `hits`, `file_mentions` and `module_object_uses`. Sourced from the live `createTables()` DDL in `src/db.ts`; rendered at assembly time (`codemap skill --full` / `codemap skill <topic>` every call; MCP/HTTP skill resources memoize per server process).
";

/// The name of each table, and the SQL that creates it.
pub fn schema_section(tables: &[(String, String)]) -> String {
    let tables = tables
        .iter()
        .map(|(name, sql)| format!("\n### `{name}`\n\n```sql\n{}\n```\n", js::trim(sql)));
    std::iter::once(SCHEMA.to_owned()).chain(tables).collect()
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;

    use super::*;

    #[test]
    fn has_every_section_of_the_templates() {
        let folder =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../templates/agent-content/skill");
        let mut names: Vec<String> = fs::read_dir(folder)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        assert_eq!(names, SECTIONS.map(|(name, _)| name));
    }

    #[test]
    fn every_topic_has_a_name_of_its_own() {
        let topics = Skill::default().topics;
        for (place, Topic { id, when, .. }) in topics.iter().enumerate() {
            let is_plain = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-';
            assert!(id.chars().all(is_plain) && !id.starts_with('-'), "{id}");
            assert!(*id != "full" && !when.is_empty(), "{id}");
            assert!(!topics[..place].iter().any(|other| other.id == *id), "{id}");
        }
    }

    #[test]
    fn a_generated_section_replaces_its_text() {
        let skill = Skill::default();
        let schema = skill.topic("schema").unwrap();
        let tables = [("files".to_owned(), "CREATE TABLE files (path)".to_owned())];
        let text = schema.text(&|section| {
            assert_eq!(section, Generated::Schema);
            Some(schema_section(&tables))
        });
        assert!(text.starts_with("## Schema reference (auto-generated)\n\nEvery table"));
        assert!(
            text.ends_with("\n\n### `files`\n\n```sql\nCREATE TABLE files (path)\n```\n"),
            "{text}"
        );
        assert!(schema.text(&|_| None).contains("See the DDL: "));
    }

    #[test]
    fn a_recipe_is_one_line_of_the_table() {
        let line = RecipeLine {
            id: "mine",
            description: "a | b\nc",
            source: "project",
            shadows: true,
            params: vec!["name", "kind"],
        };
        let text = recipes_section(&[line]);
        assert!(
            text.contains(
                "\n| `mine` | project (shadows bundled) | `name`, `kind` | a \\| b c |\n\nRun"
            ),
            "{text}"
        );
    }
}
