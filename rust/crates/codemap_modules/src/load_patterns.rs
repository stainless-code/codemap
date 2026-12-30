//! Which files `import.meta.glob` and `require.context` load. The index has the
//! patterns, and they are compared when somebody asks: a new file counts at
//! once, and most projects have none.

use codemap_glob::Globs;
use codemap_text::{LoadPattern, escaped_glob};
use rusqlite::Connection;
use rustc_hash::FxHashSet;

use crate::paths::{folder_of, join};

/// All that the index has.
pub struct PatternLoads {
    loads: Vec<PatternLoad>,
}

/// One call.
pub struct PatternLoad {
    pub file_path: String,
    pub line_start: u32,
    /// What it certainly loads.
    globs: Vec<Globs>,
    /// What it may load: a part of the pattern, or where it starts, isn't known.
    guesses: Vec<Globs>,
    is_named: Option<NameTest>,
}

/// The names that a `require.context` takes, from its folder.
pub struct NameTest {
    names: regress::Regex,
    folder: String,
}

impl PatternLoads {
    pub fn read(db: &Connection) -> rusqlite::Result<Self> {
        let calls: Vec<(String, u32, String)> = db
            .prepare_cached(
                "SELECT file_path, line_start, source_text FROM dynamic_imports
                 WHERE source_kind = 'pattern' ORDER BY file_path, line_start, column_start",
            )?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
            .collect::<Result<_, _>>()?;
        if calls.is_empty() {
            return Ok(Self { loads: Vec::new() });
        }
        let files: Vec<String> = db
            .prepare_cached("SELECT path FROM files")?
            .query_map([], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        let packages: FxHashSet<&str> = files
            .iter()
            .filter(|path| *path == "package.json" || path.ends_with("/package.json"))
            .map(|path| folder_of(path))
            .collect();
        let read = |(file_path, line_start, text): (String, u32, String)| {
            let pattern: LoadPattern = serde_json::from_str(&text).ok()?;
            let package = package_of(&file_path, |folder| packages.contains(folder));
            let has_file = |globs: &Globs| files.iter().any(|path| globs.takes(path));
            let (mut globs, mut guesses) = (Vec::new(), Vec::new());
            for places in places_to_load(&pattern, &file_path, package) {
                let mut places: Vec<(Globs, bool)> = places
                    .iter()
                    .map(|(place, is_certain)| (Globs::new(place, &[]), *is_certain))
                    .collect();
                // Only an alias, or a path from the top, has several.
                let at = match places.len() {
                    0 => continue,
                    1 => 0,
                    _ => places.iter().position(|(globs, _)| has_file(globs)).unwrap_or(0),
                };
                let (place, is_certain) = places.swap_remove(at);
                let list = if is_certain && !pattern.is_open { &mut globs } else { &mut guesses };
                list.push(place);
            }
            let is_named = NameTest::of(&pattern, &file_path);
            Some(PatternLoad { file_path, line_start, globs, guesses, is_named })
        };
        Ok(Self { loads: calls.into_iter().filter_map(read).collect() })
    }

    /// The calls that may load this file, though nobody can say it for certain.
    pub fn possible_of<'a>(&'a self, path: &'a str) -> impl Iterator<Item = &'a PatternLoad> {
        let is_possible =
            |load: &&PatternLoad| load.takes(&load.guesses, path) && !load.takes(&load.globs, path);
        self.loads.iter().filter(is_possible)
    }

    /// The files that certainly load this one, each once.
    pub fn importers_of<'a>(&'a self, path: &'a str) -> impl Iterator<Item = &'a str> {
        let mut last = "";
        let importers = self.loads.iter().filter(|load| load.takes(&load.globs, path));
        importers.map(|load| &*load.file_path).filter(move |file| {
            let is_new = *file != last;
            last = file;
            is_new
        })
    }

    /// The files of `all` that `importer` certainly loads.
    pub fn loaded_by<'a>(
        &'a self,
        importer: &'a str,
        all: &'a [String],
    ) -> impl Iterator<Item = &'a str> {
        let loads: Vec<&PatternLoad> =
            self.loads.iter().filter(|load| load.file_path == importer).collect();
        let is_loaded =
            move |path: &&String| loads.iter().any(|load| load.takes(&load.globs, path));
        all.iter().filter(is_loaded).map(String::as_str)
    }

    pub fn is_empty(&self) -> bool {
        self.loads.is_empty()
    }
}

impl PatternLoad {
    fn takes(&self, globs: &[Globs], path: &str) -> bool {
        path != self.file_path
            && globs.iter().any(|globs| globs.takes(path))
            && self.is_named.as_ref().is_none_or(|is_named| is_named.takes(path))
    }
}

impl NameTest {
    pub fn of(pattern: &LoadPattern, file: &str) -> Option<Self> {
        let (names, flags) = pattern.names.as_ref()?.strip_prefix('/')?.rsplit_once('/')?;
        let names = regress::Regex::with_flags(names, flags).ok()?;
        let folder = pattern.patterns.first()?.trim_end_matches('*').replace('\\', "");
        let folder = if folder.starts_with('.') {
            join(&join("/", folder_of(file)), &folder)
        } else {
            // Without the alias in front.
            folder.find('/').map_or_else(String::new, |slash| folder[slash..].to_owned())
        };
        Some(Self { names, folder })
    }

    pub fn takes(&self, path: &str) -> bool {
        let path = format!("/{path}");
        let inside = path.find(&self.folder).map_or(&*path, |at| &path[at + self.folder.len()..]);
        self.names.find(&format!("./{inside}")).is_some()
    }
}

/// The folder of the nearest `package.json`, `.` for the project itself.
pub fn package_of(path: &str, is_package: impl Fn(&str) -> bool) -> &str {
    let mut folder = folder_of(path);
    while folder != "." && !is_package(folder) {
        folder = folder_of(folder);
    }
    folder
}

/// For each pattern, the places where it can lead. The first one with a file
/// counts. All come with what `!` leaves out.
pub fn places_of(pattern: &LoadPattern, file: &str, package: &str) -> Vec<Vec<Vec<String>>> {
    let (left_out, patterns): (Vec<&String>, Vec<&String>) =
        pattern.patterns.iter().partition(|glob| glob.starts_with('!'));
    let left_out: Vec<String> = left_out
        .iter()
        .flat_map(|glob| places(&glob[1..], file, package))
        .map(|place| format!("!{place}"))
        .collect();
    let with_left_out = |place: String| [vec![place], left_out.clone()].concat();
    let places = |glob: &String| places(glob, file, package).into_iter().map(with_left_out);
    patterns.into_iter().map(|glob| places(glob).collect()).collect()
}

/// The same for an answer that has to say how certain it is: each place comes
/// with whether the pattern certainly leads there, if it has files.
fn places_to_load(
    pattern: &LoadPattern,
    file: &str,
    package: &str,
) -> Vec<Vec<(Vec<String>, bool)>> {
    let places = |glob: &str| match alias_of(glob) {
        Some(("", _)) => {
            let places = places(glob, file, package).into_iter().enumerate();
            places.map(|(at, place)| (place, at < 2)).collect()
        }
        // Settings of a build tool say where it leads. Mostly to a folder of
        // that name, seldom out of the package.
        Some((name, rest)) => {
            let in_package = |glob: &str| join(&escaped_glob(package), glob);
            let named = format!("**/{name}{rest}");
            [in_package(&named), named, in_package(&format!("**{rest}"))]
                .map(|place| (place, false))
                .to_vec()
        }
        None => places(glob, file, package).into_iter().map(|place| (place, true)).collect(),
    };
    let left_out: Vec<String> = pattern
        .patterns
        .iter()
        .filter_map(|glob| glob.strip_prefix('!'))
        .flat_map(|glob| places(glob).into_iter().take(2))
        .map(|(place, _)| format!("!{place}"))
        .collect();
    let with_left_out = |(place, is_certain): (String, bool)| {
        ([vec![place], left_out.clone()].concat(), is_certain)
    };
    let wanted = pattern.patterns.iter().filter(|glob| !glob.starts_with('!'));
    wanted.map(|glob| places(glob).into_iter().map(with_left_out).collect()).collect()
}

/// `("pages", "/*.ts")` for `@pages/*.ts`.
fn alias_of(glob: &str) -> Option<(&str, &str)> {
    let plain = glob.strip_prefix('\\').unwrap_or(glob);
    let alias = plain.strip_prefix(['@', '~', '#', '$'])?;
    let slash = alias.find('/').filter(|slash| alias.len() > slash + 1)?;
    Some(alias.split_at(slash))
}

/// A `/` in front means the package, `@/` often its `src`.
pub fn places(glob: &str, file: &str, package: &str) -> Vec<String> {
    let package = escaped_glob(package);
    if glob.starts_with('.') {
        return vec![join(&escaped_glob(folder_of(file)), glob)];
    }
    if let Some(rest) = glob.strip_prefix('/') {
        return vec![join(&package, glob), rest.to_owned()];
    }
    if glob.starts_with("**") {
        return vec![glob.to_owned()];
    }
    alias_of(glob).map_or_else(Vec::new, |(_, rest)| {
        ["src", "", "**"].map(|start| join(&join(&package, start), rest)).to_vec()
    })
}
