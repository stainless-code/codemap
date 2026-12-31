//! Recipes about files: these files, and those around them.

use std::path::Path;

use codemap_impact::{GoneFiles, MoreImporters, find_gone_files, importers_of};
use codemap_modules::load_patterns::PatternLoads;
use codemap_project::paths::{LinkFree, below, canonical, leads_out, resolve};
use codemap_project::{Config, DiskSpelling, find_files};
use codemap_recipes::{FILE_PARAMS, Scope};
use codemap_text::js;

use crate::graph::{column, direct_importers, json, neighbours};
use crate::index::{from_disk, open};
use crate::{BadPath, NeedsAll, Note, Plan, Problem};

const STARTING_WITH: &str = "SELECT path FROM files WHERE path LIKE ? || '%'";

/// Also a file that is gone, if others still import it by the index.
const KNOWN: &str = "
    SELECT value FROM json_each(?)
    WHERE value IN (SELECT path FROM files)
       OR value IN (SELECT from_path FROM dependencies)
       OR value IN (SELECT to_path FROM dependencies)";

/// The paths that somebody gave.
#[derive(Default)]
struct Paths {
    files: Vec<String>,
    /// Each stands for all files that start with it.
    starts: Vec<String>,
    missing: Vec<Missing>,
}

struct Missing {
    /// Where it should be, below the project.
    path: String,
    written: String,
}

impl Plan<'_> {
    pub(crate) fn files_of_paths(
        &mut self,
        config: &Config,
    ) -> Result<Result<Vec<String>, NeedsAll>, Problem> {
        let Some(Paths { mut files, starts, mut missing }) = self.read_paths(config) else {
            return Ok(Err(NeedsAll::NoValue));
        };
        let index =
            open(config, &["files", "imports", "exports", "dynamic_imports", "dependencies"]);
        let is_from_disk = index.is_err();
        let db = match index {
            Ok(db) => db,
            Err(reason) => {
                self.unusable = Some(reason);
                from_disk(config, self.project.insert(find_files(config)?.paths))?
            }
        };

        let gone: Vec<String> = missing.iter().map(|missing| missing.path.clone()).collect();
        files.extend(column(&db, KNOWN, [json(&gone)])?);
        missing.retain(|missing| !files.contains(&missing.path));
        self.notes.retain(|note| {
            note.problem != BadPath::Missing
                || missing.iter().any(|missing| missing.written == note.path)
        });
        let gone: Vec<String> = missing.into_iter().map(|missing| missing.path).collect();
        let is_nothing_left = files.is_empty() && starts.is_empty();
        for start in starts {
            let found = column(&db, STARTING_WITH, [&start])?;
            if found.is_empty() {
                self.notes.push(Note { path: start, problem: BadPath::StartsNoFile });
            }
            files.extend(found);
        }
        if is_nothing_left && gone.is_empty() {
            return Ok(Err(NeedsAll::AllValuesDropped));
        }

        let modules = codemap_index::modules(config);
        let GoneFiles { importers, unmappable } =
            find_gone_files(&db, &config.root, &modules, &gone)?;
        match self.scope() {
            Scope::Importers => {
                let start: Vec<String> = files.iter().chain(&gone).cloned().collect();
                let loads = PatternLoads::read(&db)?;
                let more = MoreImporters { gone: Some(&importers), loads: &loads, without: None };
                let found = importers_of(&db, &start, self.depth(), more)?;
                files = found.into_keys().filter(|file| !gone.contains(file)).collect();
                if self.depth() > 0 {
                    files.extend(direct_importers(&db, &start)?);
                }
            }
            Scope::Neighbours => {
                files.extend(neighbours(&db, &files)?);
                files.extend(importers.into_values().flatten());
            }
            Scope::Calls | Scope::Ancestors | Scope::Descendants if is_from_disk => {
                return Ok(Err(NeedsAll::WalkWithoutIndex));
            }
            Scope::Calls | Scope::Ancestors | Scope::Descendants => {}
        }
        if !unmappable.is_empty() {
            return Ok(Err(NeedsAll::UnresolvedImports));
        }
        if is_nothing_left && files.is_empty() {
            return Ok(Err(NeedsAll::AllValuesDropped));
        }
        if is_from_disk {
            // Without those that the settings leave out.
            files = column(
                &db,
                "SELECT path FROM files WHERE path IN (SELECT value FROM json_each(?))",
                [json(&files)],
            )?;
        }
        Ok(Ok(files))
    }

    /// Nothing if there are none.
    fn read_paths(&mut self, config: &Config) -> Option<Paths> {
        let hints = self.recipe.plan.as_ref();
        let root = &config.root;
        let mut disk = Disk { root, spelling: DiskSpelling::of(root), links: LinkFree::default() };
        let mut paths = Paths::default();
        let mut has_any = false;
        for (name, value) in &self.values {
            let is_start = hints.is_some_and(|plan| plan.prefix_params.contains(name));
            if !is_start && name != "target" && !FILE_PARAMS.contains(&&**name) {
                continue;
            }
            let text = value.as_str().unwrap_or_default();
            let written = text.split(['\u{1e}', '\r', '\n']).map(js::trim);
            for written in written.filter(|path| !path.is_empty()) {
                has_any = true;
                let found = if is_start { disk.start(written) } else { disk.file(written) };
                let (path, problem) = (written.to_owned(), found.problem());
                match found {
                    Found::File(file) => paths.files.push(file),
                    Found::Start => paths.starts.push(path.clone()),
                    Found::Missing(file) => {
                        paths.missing.push(Missing { path: file, written: path.clone() });
                    }
                    Found::Bad(_) => {}
                }
                self.notes.extend(problem.map(|problem| Note { path, problem }));
            }
        }
        has_any.then_some(paths)
    }
}

/// What a path leads to.
enum Found {
    File(String),
    Start,
    Missing(String),
    Bad(BadPath),
}

impl Found {
    fn problem(&self) -> Option<BadPath> {
        match self {
            Self::File(_) | Self::Start => None,
            Self::Missing(_) => Some(BadPath::Missing),
            Self::Bad(problem) => Some(*problem),
        }
    }
}

struct Disk<'a> {
    root: &'a Path,
    spelling: Option<DiskSpelling>,
    links: LinkFree,
}

impl Disk<'_> {
    fn start(&self, written: &str) -> Found {
        let is_inside =
            !Path::new(written).is_absolute() && resolve(self.root, written).starts_with(self.root);
        if is_inside { Found::Start } else { Found::Bad(BadPath::Outside) }
    }

    fn file(&mut self, written: &str) -> Found {
        let place = resolve(self.root, written);
        // A link before the project, as `/tmp` on macOS, is another way to it.
        let path =
            below(self.root, &place).or_else(|| below(&canonical(self.root), &canonical(&place)));
        let Some(path) = path else { return Found::Bad(BadPath::Outside) };
        let path = self.spelling.as_ref().map_or_else(|| path.clone(), |disk| disk.spell(&path));
        if leads_out(self.root, Path::new(&path)) {
            Found::Bad(BadPath::LinkToOutside)
        } else if !self.root.join(&path).exists() {
            Found::Missing(path)
        } else if path.is_empty() {
            Found::Bad(BadPath::Folder)
        } else {
            match self.links.metadata(self.root, &path) {
                None => Found::Bad(BadPath::Link),
                Some(found) if found.is_dir() => Found::Bad(BadPath::Folder),
                Some(_) => Found::File(path),
            }
        }
    }
}
