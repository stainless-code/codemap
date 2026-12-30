//! The command line of `codemap query`.

use codemap_project::Refusal;
use codemap_recipes::{Catalog, Recipe, Values, parse_values};
use codemap_search::text::Request;
use codemap_text::js;

use crate::args::refusal;

const MISSING: &str = r#"missing SQL or recipe. Usage: codemap query [--json | --format <fmt>] [--summary] [--changed-since <ref>] [--group-by <mode>] "<SQL>" | codemap query [...] --recipe <id> | codemap query --print-sql <id>
Run codemap query --help for more."#;
const MISSING_SQL: &str = r#"missing SQL or recipe. Usage: codemap query [--json | --format <fmt>] [--summary] [--changed-since <ref>] [--group-by <mode>] [--save-baseline[=<name>] | --baseline[=<name>]] "<SQL>" | codemap query [...] --recipe <id> | codemap query --print-sql <id> | codemap query --baselines | codemap query --drop-baseline <name>"#;

pub(super) enum Asked {
    Help,
    Run(Box<Run>),
    PrintSql {
        recipe: Recipe,
        /// `--position`
        measures: bool,
        params: Values,
    },
    PrintPlan {
        recipe: Recipe,
        params: Values,
        is_json: bool,
    },
    Baselines {
        is_json: bool,
    },
    DropBaseline {
        name: String,
        is_json: bool,
    },
}

/// A query to run. The fields have the names of the options.
#[expect(clippy::struct_excessive_bools, reason = "one for each option without a value")]
pub(super) struct Run {
    pub sql: String,
    pub recipe: Option<Recipe>,
    pub params: Values,
    pub search: Search,
    pub format: Format,
    pub badge_is_json: bool,
    pub ci: bool,
    pub auto_index: bool,
    pub ephemeral: bool,
    pub summary: bool,
    pub row_keys: bool,
    pub changed_since: Option<String>,
    pub group_by: Option<GroupBy>,
    pub save_baseline: Option<String>,
    pub baseline: Option<String>,
    pub surface: Option<String>,
    pub position: bool,
    pub base: Option<String>,
}

/// `--text`, and how to search for it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Search {
    pub texts: Vec<String>,
    pub in_path: Option<String>,
    pub regex: bool,
    pub ignore_case: bool,
    pub whole_word: bool,
}

impl Search {
    pub(super) fn request(&self) -> Option<Request> {
        let Self { texts, in_path, regex, ignore_case, whole_word } = self.clone();
        let request =
            Request { texts, in_path, regex, ignore_case, whole_word, ..Request::default() };
        (!request.texts.is_empty()).then_some(request)
    }
}

macro_rules! named {
    ($(#[$about:meta])* $name:ident { $($variant:ident = $text:literal),+ $(,)? }) => {
        $(#[$about])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        pub(super) enum $name { $($variant),+ }

        impl $name {
            const NAMES: &[&str] = &[$($text),+];

            pub(super) fn name(self) -> &'static str {
                match self { $(Self::$variant => $text),+ }
            }

            fn read(text: &str) -> Option<Self> {
                match text { $($text => Some(Self::$variant),)+ _ => None }
            }
        }
    };
}

named!(Format {
    Text = "text",
    Json = "json",
    Sarif = "sarif",
    Annotations = "annotations",
    Mermaid = "mermaid",
    Diff = "diff",
    DiffJson = "diff-json",
    Codeclimate = "codeclimate",
    Badge = "badge",
});
named!(GroupBy { Owner = "owner", Directory = "directory", Package = "package" });

/// The name of a baseline, which can be left to the recipe.
enum BaselineName {
    Given(String),
    OfRecipe,
}

/// What was typed, before anybody looks at whether it fits together.
#[derive(Default)]
#[expect(clippy::struct_excessive_bools, reason = "one for each option without a value")]
struct Typed {
    sql: Vec<String>,
    search: Search,
    json: bool,
    format: Option<Format>,
    badge_is_json: bool,
    ci: bool,
    no_auto_index: bool,
    ephemeral: bool,
    summary: bool,
    row_keys: bool,
    changed_since: Option<String>,
    recipe: Option<String>,
    params: Option<Values>,
    print_sql: Option<String>,
    print_plan: bool,
    group_by: Option<GroupBy>,
    baselines: bool,
    drop_baseline: Option<String>,
    save_baseline: Option<BaselineName>,
    baseline: Option<BaselineName>,
    surface: Option<String>,
    position: bool,
    base: Option<String>,
}

/// `rest` is what follows `query`.
pub(super) fn read(rest: &[String], catalog: &Catalog) -> Result<Asked, Refusal> {
    if rest.is_empty() {
        return Err(refusal(MISSING));
    }
    match Typed::read(rest).map_err(|problem| refusal(&problem))? {
        None => Ok(Asked::Help),
        Some(typed) => typed.check(catalog).map_err(|problem| match problem {
            Problem::Text(text) => refusal(&text),
            Problem::Recipe(id) => Refusal(catalog.unknown(&id, "codemap")),
        }),
    }
}

/// Whether a refusal goes to stdout as JSON. It has to be known also if the
/// rest of the command line can't be read.
pub(super) fn wants_json(rest: &[String]) -> bool {
    let mut format = None;
    for (index, arg) in rest.iter().enumerate() {
        if arg == "--format" {
            format = rest.get(index + 1).map(String::as_str);
        } else if let Some(value) = arg.strip_prefix("--format=") {
            format = Some(value);
        }
    }
    format.map_or_else(|| rest.iter().any(|arg| arg == "--json"), |format| format == "json")
}

/// The arguments that aren't read yet.
struct Left<'a> {
    args: &'a [String],
}

impl<'a> Left<'a> {
    fn next(&mut self) -> Option<&'a str> {
        let (first, rest) = self.args.split_first()?;
        self.args = rest;
        Some(first)
    }

    /// The value behind `=`, or else the next argument.
    fn value(&mut self, inline: Option<&'a str>, needs: &str) -> Result<&'a str, String> {
        let value = inline.or_else(|| self.next());
        value
            .filter(|value| !value.is_empty() && !value.starts_with('-'))
            .ok_or_else(|| needs.to_owned())
    }
}

impl Typed {
    /// Nothing if someone asks for help.
    fn read(rest: &[String]) -> Result<Option<Self>, String> {
        let mut typed = Self::default();
        let mut left = Left { args: rest };
        while let Some(arg) = left.next() {
            if arg == "--" {
                typed.sql.extend_from_slice(left.args);
                break;
            }
            if matches!(arg, "--help" | "-h") {
                return Ok(None);
            }
            let is_sql_after_comment = arg.starts_with("--") && arg.contains('\n');
            if typed.read_flag(arg) || typed.read_option(arg, &mut left)? {
            } else if arg.starts_with('-') && !is_sql_after_comment {
                let hint = if arg.contains(js::is_space) {
                    "To pass it as SQL: codemap query -- \"<SQL>\". The SQL after a \"--\" comment starts on a new line."
                } else {
                    "Run codemap query --help for usage."
                };
                return Err(format!("unknown option \"{arg}\". {hint}"));
            } else {
                typed.sql.push(arg.to_owned());
            }
        }
        Ok(Some(typed))
    }

    fn read_flag(&mut self, arg: &str) -> bool {
        let flag = match arg {
            "--regex" => &mut self.search.regex,
            "-i" => &mut self.search.ignore_case,
            "-w" => &mut self.search.whole_word,
            "--with-row-keys" => &mut self.row_keys,
            "--no-auto-index" => &mut self.no_auto_index,
            "--ephemeral" => &mut self.ephemeral,
            "--json" => &mut self.json,
            "--ci" => &mut self.ci,
            "--summary" => &mut self.summary,
            "--position" => &mut self.position,
            "--baselines" => &mut self.baselines,
            "--print-plan" => &mut self.print_plan,
            _ => return false,
        };
        *flag = true;
        true
    }

    /// An option with a value. Some of them don't take it behind a `=`.
    fn read_option<'a>(&mut self, arg: &'a str, left: &mut Left<'a>) -> Result<bool, String> {
        let inline = arg.starts_with("--").then(|| arg.split_once('=')).flatten();
        let (name, inline) = inline.map_or((arg, None), |(name, value)| (name, Some(value)));
        match name {
            "--text" | "--in" => {
                let needs = if name == "--text" {
                    r#""--text" requires a text to search for. Write one that starts with "-" as --text=-x."#
                } else {
                    r#""--in" requires a folder, file or pattern."#
                };
                let value = match inline {
                    Some(value) if !value.is_empty() => value,
                    Some(_) => return Err(needs.to_owned()),
                    None => left.value(None, needs)?,
                }
                .to_owned();
                if name == "--text" {
                    self.search.texts.push(value);
                } else {
                    self.search.in_path = Some(value);
                }
            }
            "--badge-style" => {
                let needs = format!("\"{name}\" requires a value (markdown | json).");
                self.badge_is_json = match left.value(inline, &needs)? {
                    "json" => true,
                    "markdown" => false,
                    value => {
                        return Err(format!(
                            "unknown {name} \"{value}\". Known styles: markdown, json."
                        ));
                    }
                };
            }
            "--format" => {
                let known = Format::NAMES;
                let needs = format!("\"{name}\" requires a value ({}).", known.join(" | "));
                let value = left.value(inline, &needs)?;
                self.format = Some(Format::read(value).ok_or_else(|| {
                    format!("unknown {name} \"{value}\". Known formats: {}.", known.join(", "))
                })?);
            }
            "--base" => {
                self.base = Some(left.value(inline, r#""--base" requires a git ref. Example: codemap query --recipe large-functions --base origin/main"#)?.to_owned());
            }
            "--surface" => {
                self.surface = Some(left.value(inline, r#""--surface" requires a file path. Example: codemap query --recipe fan-out --surface .codemap/surfaces/fan-out.json"#)?.to_owned());
            }
            "--params" => {
                let value = left.value(
                    inline,
                    r#""--params" requires key=value pairs. Example: --params old=foo,new=bar"#,
                )?;
                parse_values(value, self.params.get_or_insert_default());
            }
            "--save-baseline" => self.save_baseline = Some(baseline_name(arg, inline, left)?),
            "--baseline" => self.baseline = Some(baseline_name(arg, inline, left)?),
            _ if inline.is_some() => return Ok(false),
            "--changed-since" => {
                self.changed_since = Some(left.value(None, r#""--changed-since" requires a git ref. Example: codemap query --changed-since origin/main -r fan-out"#)?.to_owned());
            }
            "--group-by" => {
                let known = GroupBy::NAMES;
                let needs = format!("\"{name}\" requires a mode ({}).", known.join(" | "));
                let value = left.value(None, &needs)?;
                self.group_by = Some(GroupBy::read(value).ok_or_else(|| {
                    format!("unknown {name} mode \"{value}\". Known modes: {}.", known.join(", "))
                })?);
            }
            "--drop-baseline" => {
                self.drop_baseline = Some(left.value(None, r#""--drop-baseline" requires a name. Example: codemap query --drop-baseline pre-refactor"#)?.to_owned());
            }
            "--print-sql" => {
                self.print_sql = Some(left.value(None, r#""--print-sql" requires a recipe id. Example: codemap query --print-sql fan-out"#)?.to_owned());
            }
            "--recipe" | "-r" => {
                let needs = format!(
                    "\"{name}\" requires a recipe id. Example: codemap query {name} fan-out"
                );
                self.recipe = Some(left.value(None, &needs)?.to_owned());
            }
            _ => return Ok(false),
        }
        Ok(true)
    }
}

fn baseline_name<'a>(
    arg: &'a str,
    inline: Option<&'a str>,
    left: &mut Left<'a>,
) -> Result<BaselineName, String> {
    let has_space = |name: &str| name.contains(js::is_space);
    match inline {
        Some("") => {
            let flag = arg.trim_end_matches('=');
            Err(format!(
                "\"{flag}=<name>\" requires a non-empty name. Drop the \"=\" to use the recipe id as the default name."
            ))
        }
        Some(name) if has_space(name) => Err(format!(
            "\"{arg}\" has a space in the name of the baseline. Use a name without spaces."
        )),
        Some(name) => Ok(BaselineName::Given(name.to_owned())),
        None => match left.args.first() {
            // What has a space is the SQL.
            Some(next) if !next.starts_with('-') && !has_space(next) => {
                left.next();
                Ok(BaselineName::Given(next.clone()))
            }
            _ => Ok(BaselineName::OfRecipe),
        },
    }
}

enum Problem {
    Text(String),
    /// There is no recipe with this id.
    Recipe(String),
}

impl From<&str> for Problem {
    fn from(text: &str) -> Self {
        Self::Text(text.to_owned())
    }
}

impl From<String> for Problem {
    fn from(text: String) -> Self {
        Self::Text(text)
    }
}

fn find(id: &str, catalog: &Catalog) -> Result<Recipe, Problem> {
    catalog.find(id).ok_or_else(|| Problem::Recipe(id.to_owned()))
}

/// Those that were typed, for `do not compose with …`.
fn offenders<const N: usize>(options: [(&'static str, bool); N]) -> Option<String> {
    let typed: Vec<&str> =
        options.into_iter().filter(|(_, is_typed)| *is_typed).map(|(name, _)| name).collect();
    (!typed.is_empty()).then(|| typed.join(", "))
}

impl Typed {
    fn check(mut self, catalog: &Catalog) -> Result<Asked, Problem> {
        self.check_search()?;
        self.check_ephemeral()?;
        self.check_surface()?;
        self.check_measure()?;
        if self.print_plan {
            return self.print_plan(catalog);
        }
        if self.row_keys
            && (self.output()? != Format::Json
                || self.summary
                || self.group_by.is_some()
                || self.uses_baselines()
                || self.print_sql.is_some())
        {
            return Err(
                "--with-row-keys requires a flat JSON row result (--json or --format json).".into(),
            );
        }
        if self.baselines {
            let takes_nothing = !self.queries()
                && self.recipe.is_none()
                && self.print_sql.is_none()
                && self.save_baseline.is_none()
                && self.baseline.is_none()
                && self.drop_baseline.is_none();
            return if takes_nothing {
                Ok(Asked::Baselines { is_json: self.json })
            } else {
                Err("--baselines is a list-only operation; it does not take SQL or any other --recipe / --params / --save-baseline / --baseline / --drop-baseline / --summary / --changed-since / --group-by flag.".into())
            };
        }
        if let Some(name) = self.drop_baseline.take() {
            let takes_nothing = !self.queries()
                && self.recipe.is_none()
                && self.print_sql.is_none()
                && self.save_baseline.is_none()
                && self.baseline.is_none();
            return if takes_nothing {
                Ok(Asked::DropBaseline { name, is_json: self.json })
            } else {
                Err("--drop-baseline only takes a name; it does not compose with SQL or any other --recipe / --params / --save-baseline / --baseline / --summary / --changed-since / --group-by flag.".into())
            };
        }
        self.check_baselines()?;
        if let Some(id) = self.print_sql.take() {
            return self.print_sql(&id, catalog);
        }
        self.run(catalog)
    }

    /// Whether something is typed that only a query takes.
    fn queries(&self) -> bool {
        self.summary
            || self.changed_since.is_some()
            || self.group_by.is_some()
            || self.params.is_some()
            || !self.sql.is_empty()
    }

    fn uses_baselines(&self) -> bool {
        self.save_baseline.is_some()
            || self.baseline.is_some()
            || self.baselines
            || self.drop_baseline.is_some()
    }

    fn check_search(&self) -> Result<(), Problem> {
        let Search { texts, .. } = &self.search;
        if texts.is_empty() {
            return if self.search == Search::default() {
                Ok(())
            } else {
                Err("--regex, -i, -w and --in are for the text of --text <text>.".into())
            };
        }
        if self.recipe.is_some() {
            return Err("--text is for your own SQL. A recipe takes its text as a parameter: --params text=<text>.".into());
        }
        if self.surface.is_some() {
            return Err("--surface can't record --text, so `codemap verify` couldn't run the query again. Use a recipe with the parameter `text`, such as find-text.".into());
        }
        if self.print_plan
            || self.print_sql.is_some()
            || self.baselines
            || self.drop_baseline.is_some()
        {
            return Err(r#"--text needs SQL that reads the table `hits`. Example: codemap query --text localStorage "SELECT * FROM hits""#.into());
        }
        Ok(())
    }

    fn check_ephemeral(&self) -> Result<(), Problem> {
        if !self.ephemeral {
            return Ok(());
        }
        if self.uses_baselines() {
            return Err("--ephemeral writes nothing to <state-dir>, so it cannot save, diff, list, or drop query baselines (--save-baseline / --baseline / --baselines / --drop-baseline).".into());
        }
        if self.print_plan || self.print_sql.is_some() {
            return Err("--ephemeral runs a query against an in-memory index; it does not compose with --print-plan or --print-sql (neither runs a query).".into());
        }
        if self.no_auto_index {
            return Err("--ephemeral always builds its index in memory, so --no-auto-index contradicts it — drop one of the two.".into());
        }
        if self.base.is_some() {
            return Err("ephemeral mode writes no base index under <state-dir>/, so it has no --base path; run without ephemeral.".into());
        }
        Ok(())
    }

    fn check_surface(&self) -> Result<(), Problem> {
        let others = offenders([
            ("--ephemeral", self.ephemeral),
            ("--summary", self.summary),
            ("--group-by", self.group_by.is_some()),
            ("--save-baseline", self.save_baseline.is_some()),
            ("--baseline", self.baseline.is_some()),
            ("--baselines", self.baselines),
            ("--drop-baseline", self.drop_baseline.is_some()),
            ("--print-sql", self.print_sql.is_some()),
            ("--print-plan", self.print_plan),
        ]);
        match others.filter(|_| self.surface.is_some()) {
            Some(others) => Err(format!(
                "--surface writes the decision surface for a row-producing query (--recipe / --params, ad-hoc SQL, --changed-since, --json, --format); it does not compose with {others}."
            )
            .into()),
            None => Ok(()),
        }
    }

    fn check_measure(&self) -> Result<(), Problem> {
        if !self.position && self.base.is_none() {
            return Ok(());
        }
        let others = offenders([
            ("ad-hoc SQL", self.recipe.is_none() && self.print_sql.is_none()),
            ("--summary", self.summary),
            ("--with-row-keys", self.row_keys),
            ("--surface", self.surface.is_some()),
            ("--save-baseline", self.save_baseline.is_some()),
            ("--baseline", self.baseline.is_some()),
            ("--baselines", self.baselines),
            ("--drop-baseline", self.drop_baseline.is_some()),
            ("--print-plan", self.print_plan),
        ]);
        if let Some(others) = others {
            return Err(format!(
                "--position and --base add columns to the rows of a recipe; they do not compose with {others}."
            )
            .into());
        }
        if self.print_sql.is_some() && self.base.is_some() {
            return Err("--print-sql prints no SQL for --base: base_value comes from the same recipe, run on the index of the base commit.".into());
        }
        Ok(())
    }

    fn check_baselines(&self) -> Result<(), Problem> {
        if self.save_baseline.is_some() && self.baseline.is_some() {
            return Err("--save-baseline and --baseline are mutually exclusive in one run.".into());
        }
        if self.params.is_some() {
            if matches!(self.save_baseline, Some(BaselineName::OfRecipe)) {
                return Err(r#""--save-baseline" needs an explicit name when used with --params so different parameter sets do not overwrite each other. Use --save-baseline=<name>."#.into());
            }
            if matches!(self.baseline, Some(BaselineName::OfRecipe)) {
                return Err(r#""--baseline" needs an explicit name when used with --params. Use --baseline=<name>."#.into());
            }
        }
        if self.group_by.is_some() && (self.save_baseline.is_some() || self.baseline.is_some()) {
            return Err("--group-by cannot be combined with --save-baseline or --baseline (different output shapes).".into());
        }
        Ok(())
    }

    fn print_plan(self, catalog: &Catalog) -> Result<Asked, Problem> {
        let Some(id) = &self.recipe else {
            return Err("--print-plan requires --recipe <id>. Example: codemap query --recipe find-references --params name=foo --print-plan".into());
        };
        if self.print_sql.is_some()
            || self.uses_baselines()
            || self.summary
            || self.changed_since.is_some()
            || self.group_by.is_some()
            || self.ci
            || self.format.is_some()
            || self.no_auto_index
            || self.badge_is_json
            || self.row_keys
        {
            return Err("--print-plan composes only with --recipe, --params, and --json (it neither runs the query nor writes an index).".into());
        }
        if !self.sql.is_empty() {
            return Err(
                "--print-plan does not take a SQL string; only the recipe id and --params.".into(),
            );
        }
        let recipe = find(id, catalog)?;
        Ok(Asked::PrintPlan { recipe, params: self.params.unwrap_or_default(), is_json: self.json })
    }

    fn print_sql(self, id: &str, catalog: &Catalog) -> Result<Asked, Problem> {
        if self.recipe.is_some() {
            return Err("use either --recipe or --print-sql, not both.".into());
        }
        if self.params.is_some() && !self.position {
            return Err(
                "--params can only be used with --recipe, or with --print-sql and --position."
                    .into(),
            );
        }
        if !self.sql.is_empty() {
            return Err("--print-sql does not take a SQL string; only the recipe id.".into());
        }
        let recipe = find(id, catalog)?;
        Ok(Asked::PrintSql {
            recipe,
            measures: self.position,
            params: self.params.unwrap_or_default(),
        })
    }

    fn output(&self) -> Result<Format, Problem> {
        if !self.ci {
            let default = if self.json { Format::Json } else { Format::Text };
            return Ok(self.format.unwrap_or(default));
        }
        if self.json {
            return Err(r#""--ci" and "--json" are mutually exclusive (--ci aliases --format sarif; --json aliases --format json)."#.into());
        }
        match self.format {
            None | Some(Format::Sarif) => Ok(Format::Sarif),
            Some(format) => Err(format!(
                "\"--ci\" aliases \"--format sarif\"; cannot combine with --format {}.",
                format.name()
            )
            .into()),
        }
    }

    fn check_format(&self) -> Result<Format, Problem> {
        let format = self.output()?;
        let others = offenders([
            ("--summary", self.summary),
            ("--group-by", self.group_by.is_some()),
            ("--save-baseline", self.save_baseline.is_some()),
            ("--baseline", self.baseline.is_some()),
        ]);
        if let Some(others) = others.filter(|_| !matches!(format, Format::Text | Format::Json)) {
            return Err(format!(
                "--format {} cannot be combined with {others} (different output shapes — formatted outputs only support flat row lists).",
                format.name()
            )
            .into());
        }
        if self.badge_is_json && format != Format::Badge {
            return Err(r#""--badge-style" is only valid with --format badge."#.into());
        }
        Ok(format)
    }

    fn run(self, catalog: &Catalog) -> Result<Asked, Problem> {
        let recipe = match &self.recipe {
            Some(id) => {
                if let Some(sql) = self.sql.first() {
                    return Err(
                        format!("--recipe does not take a SQL string; remove \"{sql}\".").into()
                    );
                }
                Some(find(id, catalog)?)
            }
            None => None,
        };
        let sql = match &recipe {
            Some(recipe) => recipe.sql.clone(),
            None => self.own_sql()?,
        };
        let format = self.check_format()?;
        let name = |name| match name {
            BaselineName::Given(name) => name,
            BaselineName::OfRecipe => self.recipe.clone().unwrap_or_default(),
        };
        Ok(Asked::Run(Box::new(Run {
            sql,
            params: self.params.unwrap_or_default(),
            search: self.search,
            format,
            badge_is_json: self.badge_is_json,
            ci: self.ci,
            auto_index: !self.no_auto_index,
            ephemeral: self.ephemeral,
            summary: self.summary,
            row_keys: self.row_keys,
            changed_since: self.changed_since,
            group_by: self.group_by,
            save_baseline: self.save_baseline.map(name),
            baseline: self.baseline.map(name),
            surface: self.surface,
            position: self.position,
            base: self.base,
            recipe,
        })))
    }

    fn own_sql(&self) -> Result<String, Problem> {
        if let Some(second) = self.sql.get(1) {
            return Err(format!(
                "unexpected argument \"{second}\". Put the whole SQL in quotes: codemap query \"<SQL>\"."
            )
            .into());
        }
        let sql = self.sql.first().map_or_default(|sql| js::trim(sql));
        if sql.is_empty() {
            return Err(MISSING_SQL.into());
        }
        if self.params.is_some() {
            return Err("--params can only be used with --recipe.".into());
        }
        if matches!(self.save_baseline, Some(BaselineName::OfRecipe)) {
            return Err(r#""--save-baseline" needs an explicit name when used without --recipe (recipe id is the default name otherwise). Use --save-baseline=<name>."#.into());
        }
        if matches!(self.baseline, Some(BaselineName::OfRecipe)) {
            return Err(r#""--baseline" needs an explicit name when used without --recipe. Use --baseline=<name>."#.into());
        }
        Ok(sql.to_owned())
    }
}
