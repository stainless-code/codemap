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
    /// It may load fewer files than its pattern takes.
    pub is_open: bool,
    /// One for each pattern.
    globs: Vec<Globs>,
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
            let globs = places_of(&pattern, &file_path, package)
                .into_iter()
                .filter_map(|places| {
                    let mut places = places.iter().map(|globs| Globs::new(globs, &[]));
                    // Only an alias, or a path from the top, has several.
                    let first = places.next()?;
                    let has_file = |globs: &Globs| files.iter().any(|path| globs.takes(path));
                    if places.len() == 0 || has_file(&first) {
                        return Some(first);
                    }
                    Some(places.find(has_file).unwrap_or(first))
                })
                .collect();
            let is_named = NameTest::of(&pattern, &file_path);
            Some(PatternLoad { file_path, line_start, is_open: pattern.is_open, globs, is_named })
        };
        Ok(Self { loads: calls.into_iter().filter_map(read).collect() })
    }

    /// The calls that load this file, or may do it.
    pub fn of<'a>(&'a self, path: &'a str) -> impl Iterator<Item = &'a PatternLoad> {
        self.loads.iter().filter(move |load| load.takes(path))
    }

    /// The files that certainly load this one, each once.
    pub fn importers_of<'a>(&'a self, path: &'a str) -> impl Iterator<Item = &'a str> {
        let mut last = "";
        self.of(path).filter(|load| !load.is_open).map(|load| &*load.file_path).filter(
            move |file| {
                let is_new = *file != last;
                last = file;
                is_new
            },
        )
    }

    /// The files of `all` that `importer` certainly loads.
    pub fn loaded_by<'a>(
        &'a self,
        importer: &'a str,
        all: &'a [String],
    ) -> impl Iterator<Item = &'a str> {
        let loads: Vec<&PatternLoad> =
            self.loads.iter().filter(|load| !load.is_open && load.file_path == importer).collect();
        let is_loaded = move |path: &&String| loads.iter().any(|load| load.takes(path));
        all.iter().filter(is_loaded).map(String::as_str)
    }

    pub fn is_empty(&self) -> bool {
        self.loads.is_empty()
    }
}

impl PatternLoad {
    fn takes(&self, path: &str) -> bool {
        path != self.file_path
            && self.globs.iter().any(|globs| globs.takes(path))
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
    let plain = glob.strip_prefix('\\').unwrap_or(glob);
    let is_alias = plain.starts_with(['@', '~', '#', '$']);
    match plain.find('/').filter(|slash| is_alias && plain.len() > slash + 1) {
        Some(slash) => {
            ["src", "", "**"].map(|start| join(&join(&package, start), &plain[slash..])).to_vec()
        }
        None => Vec::new(),
    }
}
