//! Which function a fixture of pytest is. The nearest one counts: of the own
//! class, of the own file, and then of each `conftest.py` on the way up.
//! <https://docs.pytest.org/en/stable/reference/fixtures.html#fixture-availability>

use rusqlite::Connection;
use rustc_hash::FxHashMap;

use super::{Index, Symbol, Thing};
use crate::sql::{Chosen, Columns};
use crate::texts::{File, Name, Texts};

/// As far as fixtures are followed through files that import them.
const MAX_DEPTH: usize = 8;

#[derive(Default)]
pub(crate) struct Fixtures {
    /// By the name that a test asks for.
    named: FxHashMap<(File, Name), Vec<Fixture>>,
    /// The `conftest.py` in a folder. Nothing before somebody has looked.
    settings: Option<FxHashMap<String, File>>,
    /// What a file names in `pytest_plugins`.
    plugins: FxHashMap<File, Vec<File>>,
}

struct Fixture {
    /// Of the function, which can have another name than the fixture.
    function: Name,
    scope: u32,
}

const FIXTURES: &str = "
    SELECT d.file_path, s.name, s.scope_local_id, d.args_text
    FROM files f
    CROSS JOIN decorators d ON d.file_path = f.path
    CROSS JOIN symbols s ON s.id = d.target_symbol_id
    WHERE f.language = 'python' AND (d.name = 'fixture' OR d.name GLOB '*.fixture')";

const PLUGINS: &str = "
    SELECT s.file_path, d.resolved_path
    FROM symbols s
    CROSS JOIN dynamic_imports d ON d.file_path = s.file_path
      AND d.source_kind = 'literal' AND d.resolved_path IS NOT NULL
    WHERE s.name = 'pytest_plugins'";

impl Fixtures {
    pub(super) fn read(
        &mut self,
        db: &Connection,
        texts: &mut Texts,
        files: &Chosen,
    ) -> rusqlite::Result<()> {
        if self.settings.is_none() {
            let mut settings = FxHashMap::default();
            let mut statement = db.prepare(
                "SELECT path FROM files WHERE path = 'conftest.py' OR path GLOB '*/conftest.py'",
            )?;
            let mut rows = statement.query([])?;
            while let Some(row) = rows.next()? {
                let path = row.text(0)?;
                let folder = path.trim_end_matches("conftest.py").to_owned();
                settings.insert(folder, texts.file(path));
            }
            self.settings = Some(settings);
        }
        let is_chosen = files.condition("f.path");
        let mut statement = db.prepare_cached(&format!("{FIXTURES} AND {is_chosen}"))?;
        let mut rows = statement.query(files.params())?;
        while let Some(row) = rows.next()? {
            let (file, function) = (row.file(0, texts)?, row.name(1, texts)?);
            let other_name = row.optional_text(3)?.and_then(name_in);
            let name = other_name.map_or(function, |name| texts.name(name));
            let fixture = Fixture { function, scope: row.get(2)? };
            self.named.entry((file, name)).or_default().push(fixture);
        }
        let is_chosen = files.condition("s.file_path");
        let mut statement = db.prepare_cached(&format!("{PLUGINS} AND {is_chosen}"))?;
        let mut rows = statement.query(files.params())?;
        while let Some(row) = rows.next()? {
            let (file, plugin) = (row.file(0, texts)?, row.file(1, texts)?);
            self.plugins.entry(file).or_default().push(plugin);
        }
        Ok(())
    }

    /// The file, and the modules that it names in `pytest_plugins`. Each of them can name
    /// more.
    fn with_plugins(&self, file: File) -> Vec<File> {
        let mut all = vec![file];
        let mut at = 0;
        while let Some(module) = all.get(at) {
            let plugins = self.plugins.get(module).into_iter().flatten();
            let new: Vec<File> = plugins.filter(|one| !all.contains(one)).copied().collect();
            all.extend(new);
            at += 1;
        }
        all
    }

    /// Those that count for a file, the nearest one first.
    fn settings_above(&self, path: &str) -> impl Iterator<Item = File> {
        let ends = path.match_indices('/').map(|(at, _)| at + 1).rev().chain([0]);
        ends.filter_map(|end| self.settings.as_ref()?.get(&path[..end]).copied())
    }
}

/// `client` in `scope="module", name="client"`
fn name_in(arguments: &str) -> Option<&str> {
    let (before, after) = arguments.split_once("name")?;
    let value = after.trim_ascii_start().strip_prefix('=')?.trim_ascii_start();
    let quote = value.chars().next().filter(|one| matches!(one, '"' | '\''))?;
    let is_word = before.ends_with(|one: char| one.is_alphanumeric() || one == '_');
    value[1..].split(quote).next().filter(|_| !is_word)
}

/// Who asks for a fixture.
pub(crate) struct Asking {
    pub(crate) file: File,
    pub(crate) class: Option<u32>,
    /// A fixture that asks for its own name means the next one.
    pub(crate) symbol: Option<i64>,
}

impl<'a> Index {
    /// `look` hears of each file that the answer depends on.
    pub(crate) fn fixture(
        &'a self,
        texts: &Texts,
        name: Name,
        asking: &Asking,
        look: &mut dyn FnMut(File),
    ) -> Option<&'a Symbol> {
        let &Asking { file, class, symbol } = asking;
        let is_other = |found: &&Symbol| Some(found.id) != symbol;
        let in_class = class.and_then(|class| self.fixture_in(file, name, class));
        if let Some(found) = in_class.filter(is_other) {
            return Some(found);
        }
        for file in std::iter::once(file).chain(self.fixtures.settings_above(texts.path(file))) {
            for module in self.fixtures.with_plugins(file) {
                if let Some(found) = self.fixture_of(module, name, 0, look).filter(is_other) {
                    return Some(found);
                }
            }
        }
        None
    }

    fn fixture_in(&'a self, file: File, name: Name, scope: u32) -> Option<&'a Symbol> {
        let all = self.fixtures.named.get(&(file, name))?;
        let fixture = all.iter().rfind(|fixture| fixture.scope == scope)?;
        let symbols = self.symbols.named_in(file, fixture.function, scope);
        symbols.iter().rfind(|symbol| symbol.scope == scope)
    }

    /// Of the module itself, or one that it imports.
    fn fixture_of(
        &'a self,
        file: File,
        name: Name,
        depth: usize,
        look: &mut dyn FnMut(File),
    ) -> Option<&'a Symbol> {
        look(file);
        if !self.python.has(file) || depth > MAX_DEPTH {
            return None;
        }
        if let Some(own) = self.fixture_in(file, name, 0) {
            return Some(own);
        }
        if let Some(Thing::Symbol(symbol)) = self.offered(file, name)
            && symbol.file != file
        {
            look(symbol.file);
            return self.fixture_in(symbol.file, name, 0).filter(|found| found.id == symbol.id);
        }
        // One with another name than its function.
        self.python.stars_of(file).find_map(|star| self.fixture_of(star, name, depth + 1, look))
    }
}

#[cfg(test)]
mod tests {
    use super::name_in;

    #[test]
    fn a_fixture_can_have_another_name_than_its_function() {
        assert_eq!(name_in("scope='module', name = \"client\""), Some("client"));
        assert_eq!(name_in("'client'"), None);
        assert_eq!(name_in("params=[1], filename='a'"), None);
        assert_eq!(name_in("name=NAME"), None);
    }
}
