//! Applies the rows of a recipe.

use std::cell::OnceCell;
use std::fs::File;
use std::io::ErrorKind;
use std::path::Path;

use codemap_answers::{Rows, errors, sql};
use codemap_modules::{Modules, Planned, PythonModules, Tsconfig, folders_on_search_path};
use codemap_project::{Config, config, find_files, paths};
use indexmap::IndexMap;
use rusqlite::Connection;
use rusqlite::types::Value;
use rustc_hash::FxHashSet;

use crate::answer::{Answer, Mode};
use crate::apply::{NewPlaces, apply};
use crate::ask::Ask;
use crate::commit::check_is_clean;
use crate::imports::{self, Fill, For};
use crate::migrate::Migration;
use crate::rename::skipped::Unseen;
use crate::rename::{
    Project, PythonRename, RECIPE as RENAME, Rename, Renamed, is_for_python, said,
};
use crate::replacement::{RECIPE as REPLACED, Replaced, Replacement, module_in};
use crate::rows::{Row, text};
use crate::target::Root;
use crate::unexport::{RECIPE as UNEXPORT, Unexport, Unexported};
use crate::{Place, Problem};

/// What has to be known of a recipe.
#[derive(Clone, Copy, Debug)]
pub struct Recipe<'a> {
    pub id: &'a str,
    pub sql: &'a str,
    /// It came with codemap. One of the project may have the same name.
    pub is_bundled: bool,
    /// One of its actions says `auto_fixable: true`. Nothing without actions.
    pub auto_fixable: Option<bool>,
}

/// Who said that files may be changed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Consent {
    /// Nobody yet: only a preview.
    None,
    /// `--yes`
    Option,
    /// A person who saw the preview.
    Person,
}

#[derive(Clone, Copy, Debug)]
pub struct Request<'a> {
    pub config: &'a Config,
    pub recipe: Recipe<'a>,
    /// Those of its parameters, in their order.
    pub values: &'a [Value],
    pub mode: Mode,
    pub consent: Consent,
    /// `--force`
    pub is_forced: bool,
    /// `--commit`: files with changes of somebody else are refused.
    pub commits: bool,
}

/// One pass of a run.
#[derive(Clone, Copy)]
pub(crate) struct Pass<'a> {
    pub(crate) mode: Mode,
    /// What earlier passes changed.
    pub(crate) written: &'a FxHashSet<String>,
}

/// One run of a recipe. `db` has the index and the tables that the recipe reads.
pub fn apply_recipe(db: &Connection, request: &Request) -> Result<Answer, Problem> {
    run_pass(db, request, &Pass { mode: request.mode, written: &FxHashSet::default() })
}

/// What [`apply_recipe`] would do, for a person who is asked first.
pub fn preview_recipe(db: &Connection, request: &Request) -> Result<Answer, Problem> {
    run_pass(db, request, &Pass { mode: Mode::DryRun, written: &FxHashSet::default() })
}

pub(crate) fn run_pass(db: &Connection, request: &Request, pass: &Pass) -> Result<Answer, Problem> {
    check_consent(request, pass.mode)?;
    let Request { config, recipe, values, commits, .. } = *request;
    // Everything from one moment of the index, if the caller didn't see to that.
    let _moment = db.is_autocommit().then(|| db.unchecked_transaction()).transpose()?;
    let before_write = |files: &[&str]| {
        if commits {
            check_is_clean(&config.root, files, pass.written, request.mode)
        } else {
            Ok(())
        }
    };
    let project = LazyProject::new(config);
    // One of the project with the same name may mean something else.
    let known = if recipe.is_bundled { recipe.id } else { "" };
    let mut not_edited = None;
    let (rows, skipped) = if known == RENAME {
        project.rename(db, recipe.sql, values, !pass.written.is_empty())?
    } else if known == UNEXPORT {
        let Unexported { rows, left_alone } =
            project.unexport(db, &read_rows(db, recipe.sql, values)?)?;
        (rows, left_alone)
    } else if let Some(from) = module_in(known, values) {
        project.replace(db, recipe.sql, values, &from)?
    } else {
        let rows = read_rows(db, recipe.sql, values)?;
        if imports::RECIPES.contains(&known) {
            not_edited = about_other_languages(db, &rows)?;
        }
        let rows = project.fill(db, known, values, rows, For::Applying)?;
        let modules = || project.modules();
        let unseen = || find_unseen(db, config);
        let skipped =
            Migration { db, root: &config.root, modules: &modules, unseen: &unseen, values };
        let skipped = skipped.check(known, &rows)?;
        (rows, skipped)
    };
    let places = NewPlaces::default();
    let mut answer = apply(Some(db), &config.root, &rows, places, pass.mode, &before_write)?;
    answer.skipped_uses = skipped;
    answer.hint = answer.hint.or(not_edited);
    Ok(answer)
}

/// What the recipe finds in files that codemap only reads.
fn about_other_languages(db: &Connection, rows: &[Row]) -> Result<Option<String>, Problem> {
    let ask = Ask::new(db);
    let mut found: IndexMap<&str, usize> = IndexMap::new();
    for path in rows.iter().filter_map(|row| text(row, "file_path")) {
        if let Some(language) = ask.unfollowed_language(path) {
            *found.entry(language).or_default() += 1;
        }
    }
    ask.finish()?;
    let parts: Vec<String> =
        found.iter().map(|(language, rows)| format!("{rows} in {language} files")).collect();
    Ok((!parts.is_empty())
        .then(|| format!("Left out: {}, which codemap doesn't edit yet.", parts.join(", "))))
}

fn check_consent(request: &Request, mode: Mode) -> Result<(), Problem> {
    let Request { recipe: Recipe { id, auto_fixable, .. }, .. } = request;
    if request.is_forced {
        return Ok(());
    }
    let allowed = &request.config.auto_apply_recipes;
    let is_allowed = allowed.is_empty() || allowed.iter().any(|name| name == id);
    let problem = if request.consent == Consent::Option && !is_allowed {
        "is not in apply.autoApplyRecipes. Add it to config or pass --force."
    } else if mode == Mode::DryRun {
        return Ok(());
    } else {
        match auto_fixable {
            Some(true) => return Ok(()),
            Some(false) => "is not auto_fixable. Pass --force to apply anyway.",
            None => "has no actions with auto_fixable: true. Pass --force to apply anyway.",
        }
    };
    Err(Problem::Refused(format!("codemap apply: recipe \"{id}\" {problem}")))
}

pub(crate) fn read_rows(
    db: &Connection,
    query: &str,
    values: &[Value],
) -> Result<Vec<Row>, Problem> {
    sql::check(query).map_err(Problem::Refused)?;
    let rows = Rows::read(db, query, values)
        .map_err(|error| Problem::Refused(errors::explain(&error, db, query, false)))?;
    let to_json = |value: Value| match value {
        Value::Null | Value::Blob(_) => serde_json::Value::Null,
        Value::Integer(number) => number.into(),
        Value::Real(number) => number.into(),
        Value::Text(text) => text.into(),
    };
    let columns = &rows.columns;
    let to_row = |row: Vec<Value>| columns.iter().cloned().zip(row.into_iter().map(to_json));
    Ok(rows.rows.into_iter().map(|row| to_row(row).collect()).collect())
}

/// Most recipes don't ask where imports lead.
struct LazyProject<'a> {
    config: &'a Config,
    modules: OnceCell<Modules>,
}

impl<'a> LazyProject<'a> {
    fn new(config: &'a Config) -> Self {
        Self { config, modules: OnceCell::new() }
    }

    fn modules(&self) -> &Modules {
        self.modules.get_or_init(|| modules_of(self.config))
    }

    fn open<'p>(&'p self, db: &'p Connection) -> Project<'p> {
        Project { db, root: &self.config.root, modules: self.modules() }
    }

    fn fill(
        &self,
        db: &Connection,
        recipe: &str,
        values: &[Value],
        rows: Vec<Row>,
        reader: For,
    ) -> Result<Vec<Row>, Problem> {
        if let Some(from) = module_in(recipe, values) {
            return Ok(self.with_imports(db, values, &from, rows)?.0);
        }
        if recipe == UNEXPORT {
            return Ok(self.unexport(db, &rows)?.rows);
        }
        if !imports::RECIPES.contains(&recipe) {
            return Ok(rows);
        }
        let ask = Ask::new(db);
        let root = &self.config.root;
        let real = paths::canonical(root);
        let modules = || self.modules();
        let fill =
            Fill { ask: &ask, root: Root { named: root, real: &real }, modules: &modules, reader };
        let rows = fill.rows(recipe, rows);
        ask.finish()?;
        rows
    }

    /// All rows, and what is known about them.
    fn with_imports(
        &self,
        db: &Connection,
        values: &[Value],
        from: &str,
        rows: Vec<Row>,
    ) -> Result<(Vec<Row>, Replaced), Problem> {
        let ask = Ask::new(db);
        let replacement = Replacement::of(&ask, self.config, self.modules(), values, from)?;
        let replaced = replacement.run(rows);
        ask.finish()?;
        let mut all = [&*replaced.uses, &*replaced.imports].concat();
        all.sort_by(|a, b| text(a, "file_path").cmp(&text(b, "file_path")));
        Ok((all, replaced))
    }

    fn replace(
        &self,
        db: &Connection,
        sql: &str,
        values: &[Value],
        from: &str,
    ) -> Result<(Vec<Row>, Vec<Place>), Problem> {
        let rows = read_rows(db, sql, values)?;
        let (all, replaced) = self.with_imports(db, values, from, rows)?;
        let Replaced { uses, mut left_alone, old_imports: mut named, .. } = replaced;
        let modules = || self.modules();
        let unseen = || find_unseen(db, self.config);
        let root = &self.config.root;
        let migration = Migration { db, root, modules: &modules, unseen: &unseen, values };
        named.extend(left_alone.iter().map(|place| (place.file_path.clone(), place.line_start)));
        let mut skipped = migration.check(REPLACED, &uses)?;
        skipped.retain(|it| !named.contains(&(it.file_path.clone(), it.line_start)));
        left_alone.extend(skipped);
        Ok((all, left_alone))
    }

    fn unexport(&self, db: &Connection, rows: &[Row]) -> Result<Unexported, Problem> {
        let modules = || self.modules();
        Unexport { db, root: &self.config.root, modules: &modules }.run(rows)
    }

    fn rename(
        &self,
        db: &Connection,
        sql: &str,
        values: &[Value],
        is_repeat: bool,
    ) -> Result<(Vec<Row>, Vec<Place>), Problem> {
        let mut values = with_project_paths(self.config, values)?;
        let rename = Rename::of(&values);
        match self.rename_in_python(db, &rename) {
            Ok(None) => {}
            Ok(Some(Renamed { rows, skipped })) => return Ok((rows, skipped)),
            // Nothing has the old name after the first pass.
            Err(Problem::Refused(_)) if is_repeat => return Ok((Vec::new(), Vec::new())),
            Err(problem) => return Err(problem),
        }
        for (value, name) in values.iter_mut().zip(rename.name_values()) {
            *value = name;
        }
        let rows = read_rows(db, sql, &values)?;
        let rows_for = |changed: &[Value]| {
            let rest = values.get(changed.len()..).unwrap_or_default();
            read_rows(db, sql, &[changed, rest].concat())
        };
        let unseen = || find_unseen(db, self.config);
        match self.open(db).rename(&rename, &rows, rows_for, unseen) {
            Ok(Renamed { rows, skipped }) => Ok((rows, skipped)),
            // Nothing has the old name after the first pass.
            Err(Problem::Refused(_)) if is_repeat && rows.is_empty() => {
                Ok((Vec::new(), Vec::new()))
            }
            Err(problem) => Err(problem),
        }
    }
}

impl LazyProject<'_> {
    /// Nothing if the symbol isn't one of Python.
    fn rename_in_python(
        &self,
        db: &Connection,
        rename: &Rename,
    ) -> Result<Option<Renamed>, Problem> {
        let ask = Ask::new(db);
        if !is_for_python(&ask, rename) {
            ask.finish()?;
            return Ok(None);
        }
        let root = &self.config.root;
        let manifests = codemap_index::python_manifests(self.config);
        let modules = PythonModules::new(root, &manifests);
        modules.add_folders(folders_on_search_path(db)?);
        let renamed =
            PythonRename { ask: &ask, root, modules: &modules, manifests: &manifests, rename }
                .run();
        ask.finish()?;
        renamed.map(Some).map_err(|reason| Problem::Refused(said(&reason)))
    }
}

/// Whether [`fill_rows`] completes the rows of a recipe that came with codemap.
pub fn is_filled(recipe: &str, values: &[Value]) -> bool {
    imports::RECIPES.contains(&recipe) || recipe == UNEXPORT || module_in(recipe, values).is_some()
}

/// Completes the rows of `unused-imports` and some others with what stands in the
/// files.
///
/// Whoever shows rows of a recipe that came with codemap calls this. The rows of
/// all others stay as they are.
pub fn fill_rows(
    db: &Connection,
    config: &Config,
    recipe: &str,
    values: &[Value],
    rows: Vec<Row>,
    reader: For,
) -> Result<Vec<Row>, Problem> {
    LazyProject::new(config).fill(db, recipe, values, rows, reader)
}

/// Why `codemap rename` would refuse, for those who only look at the rows of
/// `rename-preview`.
pub fn rename_refusal(
    db: &Connection,
    config: &Config,
    values: &[Value],
) -> Result<Option<String>, Problem> {
    let rename = Rename::of(values);
    let ask = Ask::new(db);
    let is_for_python = is_for_python(&ask, &rename);
    ask.finish()?;
    if is_for_python {
        let reason = "it is a symbol of Python, which these rows don't know. `codemap rename` with --dry-run says what it would change.";
        return Ok(Some(said(reason)));
    }
    LazyProject::new(config).open(db).refusal(&rename)
}

pub(crate) fn modules_of(config: &Config) -> Modules {
    Modules::new(&config.root, tsconfig_of(config))
}

pub(crate) fn modules_after(config: &Config, planned: Planned) -> Modules {
    Modules::after_move(&config.root, tsconfig_of(config), planned)
}

fn tsconfig_of(config: &Config) -> Tsconfig {
    match &config.tsconfig {
        config::Tsconfig::Nearest => Tsconfig::Nearest,
        config::Tsconfig::One(path) => Tsconfig::File(path.clone()),
        config::Tsconfig::Off => Tsconfig::None,
    }
}

/// `in_file` and `define_in` as the index writes them. A path outside of the
/// project is a mistake.
fn with_project_paths(config: &Config, values: &[Value]) -> Result<Vec<Value>, Problem> {
    let mut values = values.to_vec();
    for index in [3, 6] {
        let Some(Value::Text(path)) = values.get_mut(index) else { continue };
        if path.is_empty() {
            continue;
        }
        let root = &config.root;
        let absolute = paths::resolve(root, paths::in_project(root, path));
        let inside = paths::below(root, &absolute)
            .or_else(|| paths::below(&paths::canonical(root), &paths::canonical(&absolute)));
        let Some(mut inside) = inside else {
            return Err(Problem::Refused(format!(
                "codemap rename: \"{path}\" is outside the project."
            )));
        };
        if !inside.is_empty() && path.ends_with('/') {
            inside.push('/');
        }
        *path = inside;
    }
    Ok(values)
}

fn find_unseen(db: &Connection, config: &Config) -> Result<Unseen, Problem> {
    let mut include = config.include.clone();
    include.push("**/*.{astro,mdx,svelte,vue}".to_owned());
    let paths = find_files(&Config { include, ..config.clone() })?.paths;
    let is_script = |path: &String| {
        let ending = path.rsplit_once('.').map(|(_, ending)| ending);
        matches!(ending, Some("astro" | "mdx" | "svelte" | "vue"))
    };
    let (scripts, code): (Vec<String>, Vec<String>) = paths.into_iter().partition(is_script);
    let ask = Ask::new(db);
    let known: FxHashSet<String> = ask.texts("SELECT path FROM files", []).into_iter().collect();
    let read: FxHashSet<String> = ask
        .texts("SELECT file_path FROM symbols WHERE kind = 'component'", [])
        .into_iter()
        .collect();
    ask.finish()?;
    let scripts = scripts.into_iter().filter(|path| !read.contains(path)).collect();
    let unreadable = code.into_iter().filter(|path| !known.contains(path)).filter_map(|path| {
        let reason = why_unreadable(&config.root.join(&path))?;
        Some((path, reason))
    });
    Ok(Unseen { scripts, unreadable: unreadable.collect() })
}

/// Nothing if the file can be read, is gone, or isn't a file.
fn why_unreadable(path: &Path) -> Option<String> {
    // A pipe would be opened forever.
    if !path.metadata().is_ok_and(|found| found.is_file()) {
        return None;
    }
    let error = File::open(path).err()?;
    match error.kind() {
        ErrorKind::NotFound => None,
        // The same words as in the warning of the index.
        ErrorKind::PermissionDenied => Some("permission denied".to_owned()),
        _ => Some(error.to_string()),
    }
}
