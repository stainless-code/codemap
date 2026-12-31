//! A list of unused code is unsafe if something that could use the code isn't
//! read, or if an import of it leads nowhere.

use std::cell::OnceCell;

use codemap_db::rusqlite::{self, Connection};
use codemap_impact::{Problem, aliases_without_a_file, left_out_note, unfollowed_aliases};
use codemap_js::has_script_parts;
use codemap_modules::{NamedImport, PackageDependents, most_frequent};
use codemap_project::{Config, Included, git, paths};
use codemap_text::js;
use indexmap::IndexMap;
use rustc_hash::FxHashSet;

const FUNCTIONS: &str = "exported-functions-without-callers";
const FILES: &str = "unreached-files";
pub(super) const OF_UNUSED_CODE: [&str; 3] = ["unimported-exports", FUNCTIONS, FILES];

/// Asked for one recipe after the other, it reads everything only once.
pub struct UnsafeLists<'a> {
    db: &'a Connection,
    config: &'a Config,
    unfollowed: OnceCell<Unfollowed>,
    not_checked_out: OnceCell<Vec<String>>,
    submodules: OnceCell<Vec<String>>,
}

struct Unfollowed {
    of_packages: Vec<NamedImport>,
    through_aliases: Vec<NamedImport>,
    missing_tsconfigs: Vec<String>,
}

impl<'a> UnsafeLists<'a> {
    pub fn new(db: &'a Connection, config: &'a Config) -> Self {
        Self {
            db,
            config,
            unfollowed: OnceCell::new(),
            not_checked_out: OnceCell::new(),
            submodules: OnceCell::new(),
        }
    }

    /// Why nobody should rely on the list of this recipe.
    pub fn notices(&self, recipe_id: &str) -> Result<Vec<String>, Problem> {
        let left_out = |effect| left_out_note(self.db, self.config, effect);
        if recipe_id == "package-mismatches" {
            let effect = "so a package that only they import is listed as not imported";
            let notices = [self.not_packages()?, left_out(effect)?];
            return Ok(notices.into_iter().flatten().collect());
        }
        if !OF_UNUSED_CODE.contains(&recipe_id) {
            return Ok(Vec::new());
        }
        let notices = [
            self.unfollowed()?.notice(recipe_id),
            left_out("so code that only they use is listed as unused")?,
            self.not_checked_out_notice(recipe_id),
            self.submodules_notice(),
        ];
        Ok(notices.into_iter().flatten().collect())
    }

    fn not_packages(&self) -> rusqlite::Result<Option<String>> {
        let aliases = aliases_without_a_file(self.db, &codemap_index::modules(self.config))?;
        let mut names: Vec<String> =
            aliases.into_iter().map(|import| format!("`{}`", import.specifier)).collect();
        names.sort_unstable();
        names.dedup();
        let are = match names.len() {
            0 => return Ok(None),
            1 => "is an alias of the tsconfig, not an undeclared package",
            _ => "are aliases of the tsconfig, not undeclared packages",
        };
        Ok(Some(format!(
            "{} {are}, but no file is where `paths` leads. If a tool writes the files, run it, then `codemap --full`.",
            super::first_files(&names)
        )))
    }

    fn unfollowed(&self) -> rusqlite::Result<&Unfollowed> {
        if let Some(known) = self.unfollowed.get() {
            return Ok(known);
        }
        let modules = codemap_index::modules(self.config);
        let packages = PackageDependents::read(&modules, self.db)?;
        let through_aliases = unfollowed_aliases(self.db, &modules)?;
        let files: Vec<&str> = through_aliases.iter().map(|import| &*import.file).collect();
        let found = Unfollowed {
            of_packages: packages.unfollowed().into_iter().cloned().collect(),
            missing_tsconfigs: modules.missing_tsconfigs(&files),
            through_aliases,
        };
        Ok(self.unfollowed.get_or_init(|| found))
    }

    fn not_checked_out_notice(&self, recipe_id: &str) -> Option<String> {
        let files = self.not_checked_out.get_or_init(|| {
            let mut files = git::files_not_checked_out(&self.config.root);
            files.retain(|path| is_code(path));
            files
        });
        let included = Included::new(self.config);
        // What a file outside the index names counts as reached.
        let counts = |path: &&String| {
            recipe_id == FILES
                || included.takes(path) && !paths::is_excluded(path, &self.config.exclude_dir_names)
        };
        let subject = match files.iter().filter(counts).count() {
            0 => return None,
            1 => "1 code file isn't".to_owned(),
            many => format!("{} code files aren't", js::with_commas(many)),
        };
        Some(format!(
            "This list is unsafe: {subject} checked out (`git sparse-checkout`), so code that only they use is listed as unused. Check out the whole repository with `git sparse-checkout disable`, then ask again."
        ))
    }

    /// Codemap reads none of their files, checked out or not.
    fn submodules_notice(&self) -> Option<String> {
        let folders = self.submodules.get_or_init(|| {
            let folders = git::submodules_of(&self.config.root);
            folders.iter().map(|folder| format!("`{folder}`")).collect()
        });
        let (are, they) = match folders.len() {
            0 => return None,
            1 => ("is a submodule of Git", "it uses"),
            _ => ("are submodules of Git", "they use"),
        };
        Some(format!(
            "This list is unsafe: {} {are}, whose code codemap doesn't read, so what only {they} is listed as unused.",
            super::first_files(folders)
        ))
    }
}

fn is_code(path: &str) -> bool {
    let ending = path.rsplit_once('.').map_or("", |(_, ending)| ending);
    let plain = ending.strip_prefix(['c', 'm']).unwrap_or(ending);
    matches!(plain, "js" | "jsx" | "ts" | "tsx") || has_script_parts(path)
}

impl Unfollowed {
    fn notice(&self, recipe_id: &str) -> Option<String> {
        let is_asked = |import: &&NamedImport| !import.is_type_only || recipe_id != FUNCTIONS;
        let mut seen = FxHashSet::default();
        let mut specifiers = |imports: &'_ [NamedImport]| -> Vec<String> {
            let asked = imports.iter().filter(is_asked);
            let new =
                asked.filter(|import| seen.insert((import.file.clone(), import.specifier.clone())));
            new.map(|import| import.specifier.clone()).collect()
        };
        let packages = specifiers(&self.of_packages);
        let aliases = specifiers(&self.through_aliases);
        let (mut reasons, mut steps) = (Vec::new(), Vec::new());
        if !packages.is_empty() {
            reasons.push(format!("{} of the project's own packages", imports(packages.len())));
            steps.push("If the dependencies aren't installed, install them.".to_owned());
        }
        if !aliases.is_empty() {
            let names = if aliases.len() == 1 { "an alias" } else { "aliases" };
            reasons.push(format!("{} through {names}", imports(aliases.len())));
            steps.push(alias_step(&self.missing_tsconfigs));
        }
        if reasons.is_empty() {
            return None;
        }
        let mut counts = IndexMap::new();
        for specifier in packages.into_iter().chain(aliases) {
            *counts.entry(specifier).or_default() += 1;
        }
        let top: Vec<_> = most_frequent(counts)
            .into_iter()
            .map(|(specifier, count)| format!("{specifier} ({count})"))
            .collect();
        Some(format!(
            "This list is unsafe: {} can't be followed to the source, so code that only they use is listed as unused. Top: {}. {} Then run `codemap --full`.",
            reasons.join(" and "),
            top.join(", "),
            steps.join(" ")
        ))
    }
}

fn imports(count: usize) -> String {
    format!("{} {}", js::with_commas(count), if count == 1 { "import" } else { "imports" })
}

fn alias_step(missing_tsconfigs: &[String]) -> String {
    match missing_tsconfigs {
        [] => "Say in `paths` of the tsconfig or `imports` of the package.json where the aliases lead.".to_owned(),
        [one] => format!("The tsconfig needs `{one}`, which doesn't exist. Installing the dependencies usually creates it."),
        [first, others @ ..] => format!("The tsconfig needs `{first}` and {} more, which don't exist. Installing the dependencies usually creates them.", others.len()),
    }
}
