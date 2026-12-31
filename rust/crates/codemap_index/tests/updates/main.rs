//! After each change, an updated index has the same rows as a new one.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod go;
mod new_names;
mod rows;
mod rust;
mod worktrees;
mod written;
mod written_java;

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::{fs, thread};

use codemap_db::rusqlite::Connection;
use codemap_db::rusqlite::types::FromSql;
use codemap_index::{
    Extent, Freshness, Mode, Need, Opened, Part, open_current, open_imports, open_only_imports,
    open_part, run_files, run_full, run_update,
};
use codemap_project::config::Overrides;
use codemap_project::{Config, Refusal};
use rustc_hash::{FxHashMap, FxHashSet};
use tempfile::TempDir;

use rows::Rows;

const UI: &str = "packages/ui/package.json";

/// A workspace of small files, each with the texts that it switches between.
/// They differ in what others see of the file, or only in what they don't.
fn variants() -> BTreeMap<String, Vec<String>> {
    serde_json::from_str(include_str!("workspace.json")).unwrap()
}

/// The same for a project in Python: a module becomes a package, a package gives
/// the name of a module to something else, fixtures come from another place.
fn python() -> BTreeMap<String, Vec<String>> {
    serde_json::from_str(include_str!("python.json")).unwrap()
}

/// A Vue app, and one of Nuxt with a layer: names hide each other, change their
/// file, and stand in templates that can't be read.
fn components() -> BTreeMap<String, Vec<String>> {
    serde_json::from_str(include_str!("components.json")).unwrap()
}

/// Files of Java beside scripts with the same names, some with a mistake.
fn java() -> BTreeMap<String, Vec<String>> {
    serde_json::from_str(include_str!("java.json")).unwrap()
}

type Variants = fn() -> BTreeMap<String, Vec<String>>;

#[derive(Clone, Copy, Debug)]
enum Way {
    /// Finds out itself what has changed.
    Update,
    /// Is told.
    Files,
}

const WAYS: [Way; 2] = [Way::Update, Way::Files];

struct Project {
    root: PathBuf,
    updated: Config,
    new: Config,
    _folder: TempDir,
}

impl Project {
    fn empty() -> Self {
        // So few that there are copies in files this small.
        Self::with_settings(
            r#"{"python":true,"moreLanguages":true,"clones":{"enabled":true,"minTokens":4}}"#,
        )
    }

    fn with_settings(settings: &str) -> Self {
        let folder = tempfile::tempdir().unwrap();
        let top = dunce::canonicalize(folder.path()).unwrap();
        let root = top.join("project");
        fs::create_dir(&root).unwrap();
        let config = |name: &str| {
            let state_dir = top.join(name);
            fs::create_dir(&state_dir).unwrap();
            fs::write(state_dir.join("config.json"), settings).unwrap();
            Config::load(&root, &state_dir, None, &Overrides::default(), &mut |_| ()).unwrap()
        };
        Self { updated: config("updated"), new: config("new"), root, _folder: folder }
    }

    /// With the first text of each file, and an index.
    fn new() -> Self {
        Self::of(variants)
    }

    fn of(variants: Variants) -> Self {
        let project = Self::empty();
        for (path, texts) in variants() {
            project.write(&path, &texts[0]);
        }
        project.install("typescript", r#"{"tsc":"tsc.js"}"#);
        run_full(&project.updated, false, &mut |_| ()).unwrap();
        project
    }

    fn write(&self, path: &str, text: &str) {
        let path = self.root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn remove(&self, path: &str) {
        let path = self.root.join(path);
        if path.is_dir() {
            fs::remove_dir_all(path).unwrap();
        } else if path.exists() {
            fs::remove_file(path).unwrap();
        }
    }

    fn install(&self, name: &str, commands: &str) {
        let text = format!(r#"{{"name":"{name}","bin":{commands}}}"#);
        self.write(&format!("node_modules/{name}/package.json"), &text);
    }

    fn update(&self, paths: &[&str]) {
        let paths: Vec<String> = paths.iter().map(|path| (*path).to_owned()).collect();
        run_files(&self.updated, &paths, &mut |_| ()).unwrap();
    }

    fn run(&self, way: Way) {
        match way {
            Way::Update => run_update(&self.updated, false, &mut |_| ()).unwrap(),
            Way::Files => self.update(&[]),
        }
    }

    fn rows(&self) -> Rows {
        rows::read(&open(&self.updated))
    }

    fn rows_of_a_new_index(&self) -> Rows {
        run_full(&self.new, false, &mut |_| ()).unwrap();
        rows::read(&open(&self.new))
    }

    #[track_caller]
    fn assert_is_like_new(&self, after: &str) {
        assert_same(&self.rows(), &self.rows_of_a_new_index(), after);
    }

    /// The first column of the first row.
    fn ask<T: FromSql>(&self, sql: &str) -> T {
        open(&self.updated).query_row(sql, [], |row| row.get(0)).unwrap()
    }
}

fn open(config: &Config) -> Connection {
    codemap_db::open_read_only(&config.database).unwrap()
}

#[track_caller]
fn assert_same(is: &Rows, should: &Rows, after: &str) {
    let mut wrong = Vec::new();
    for (table, should) in should {
        let is = &is[table];
        if is != should {
            let missing = should.iter().filter(|row| !is.contains(row)).take(3);
            let extra = is.iter().filter(|row| !should.contains(row)).take(3);
            wrong.extend(missing.map(|row| format!("{table} lacks {row}")));
            wrong.extend(extra.map(|row| format!("{table} still has {row}")));
            wrong.push(format!("{table}: {} rows instead of {}", is.len(), should.len()));
        }
    }
    assert!(wrong.is_empty(), "after {after}:\n{}", wrong.join("\n"));
}

/// Several at once, because a run often waits for the disk. More than these wait
/// for each other, in SQLite.
fn each_at_once<T: Send>(items: impl IntoIterator<Item = T>, check: impl Fn(T) + Sync) {
    const AT_ONCE: usize = 6;
    let items = Mutex::new(items.into_iter().collect::<Vec<_>>());
    let next = || items.lock().unwrap().pop();
    thread::scope(|scope| {
        for _ in 0..AT_ONCE {
            scope.spawn(|| {
                while let Some(item) = next() {
                    check(item);
                }
            });
        }
    });
}

/// Every change from one text to another, in both directions.
#[test]
fn a_single_file_is_edited() {
    const CHANGES: usize = 24;
    let mut parts = Vec::new();
    for variants in [variants, python, java] {
        for (path, texts) in variants() {
            let walk = walk(texts.len());
            for start in (0..walk.len() - 1).step_by(CHANGES) {
                let part = walk[start..walk.len().min(start + CHANGES + 1)].to_vec();
                parts.push((variants as Variants, path.clone(), texts.clone(), part));
            }
        }
    }
    each_at_once(parts, |(variants, path, texts, walk)| {
        switch_between(variants, &path, &texts, &walk);
    });
}

/// 0 1 0 2 1 2 and back to 0: every pair in both directions, each once.
fn walk(texts: usize) -> Vec<usize> {
    let pairs = (0..texts).flat_map(|one| (one + 1..texts).map(move |more| [one, more]));
    pairs.flatten().chain([0]).collect()
}

fn switch_between(variants: Variants, path: &str, texts: &[String], walk: &[usize]) {
    let project = Project::of(variants);
    let mut new = FxHashMap::default();
    for &text in walk {
        new.entry(text).or_insert_with(|| {
            project.write(path, &texts[text]);
            project.rows_of_a_new_index()
        });
    }
    project.write(path, &texts[walk[0]]);
    project.update(&[path]);
    for pair in walk.windows(2) {
        let (from, to) = (pair[0], pair[1]);
        project.write(path, &texts[to]);
        project.update(&[path]);
        assert_same(&project.rows(), &new[&to], &format!("{path}: {from} to {to}"));
    }
}

/// The same numbers for the same seed.
struct Random(u32);

impl Random {
    fn below(&mut self, end: usize) -> usize {
        self.0 = self.0.wrapping_mul(1_103_515_245).wrapping_add(12_345);
        (self.0 >> 8) as usize % end
    }
}

#[test]
fn files_are_edited_and_deleted_at_random() {
    each_at_once(0..6, |seed| edit_at_random(variants, seed, WAYS[seed as usize % 2]));
}

#[test]
fn files_of_python_are_edited_and_deleted_at_random() {
    each_at_once(0..8, |seed| edit_at_random(python, seed, WAYS[seed as usize % 2]));
}

#[test]
fn components_are_edited_and_deleted_at_random() {
    each_at_once(0..8, |seed| edit_at_random(components, seed, WAYS[seed as usize % 2]));
}

/// Imports are counted, and what a file only passes on isn't.
#[test]
fn an_import_becomes_a_re_export_of_the_same_file() {
    let project = Project::empty();
    project.write("a.ts", "export const a = 1;\n");
    project.write("b.ts", "import { a } from \"./a\";\na;\n");
    run_full(&project.updated, false, &mut |_| ()).unwrap();
    project.write("b.ts", "export { a } from \"./a\";\n");
    project.run(Way::Update);
    project.assert_is_like_new("the import is a re-export");
}

#[test]
fn files_of_java_are_edited_and_deleted_at_random() {
    each_at_once(0..8, |seed| edit_at_random(java, seed, WAYS[seed as usize % 2]));
}

fn edit_at_random(variants: Variants, seed: u32, way: Way) {
    let project = Project::of(variants);
    let files: Vec<(String, Vec<String>)> = variants().into_iter().collect();
    let mut random = Random(seed);
    for step in 0..15 {
        let mut done = Vec::new();
        let mut paths = FxHashSet::default();
        for _ in 0..random.below(3).max(1) {
            let (path, texts) = &files[random.below(files.len())];
            if random.below(12) == 0 {
                project.remove(path);
                done.push(format!("{path} is deleted"));
            } else {
                let text = random.below(texts.len());
                project.write(path, &texts[text]);
                done.push(format!("{path}: {text}"));
            }
            paths.insert(path.as_str());
        }
        match way {
            Way::Update => project.run(way),
            Way::Files => project.update(&paths.into_iter().collect::<Vec<_>>()),
        }
        let after = format!("step {step} with seed {seed}: {}", done.join(", "));
        project.assert_is_like_new(&after);
    }
}

/// `declare module "png"` and what decides which file sees it.
#[test]
fn declared_modules_come_and_go() {
    let paths = [
        "app/typings/png.d.ts",
        "app/package.json",
        "app/hooks/package.json",
        "app/hooks/events.ts",
        "app/hooks/augment.ts",
    ];
    each_at_once(paths, |path| {
        let project = Project::new();
        project.remove(path);
        project.run(Way::Update);
        project.assert_is_like_new(&format!("{path} is deleted"));
        project.write(path, &variants()[path][0]);
        project.run(Way::Update);
        project.assert_is_like_new(&format!("{path} is back"));
    });
}

type Step = (fn(&Project), Option<&'static str>);

/// An import, the files that decide where it leads, and steps after which it
/// leads to another place.
struct MovingImport {
    source: &'static str,
    files: &'static [(&'static str, &'static str)],
    steps: &'static [Step],
}

const MOVING_IMPORTS: &[MovingImport] = &[
    MovingImport {
        source: "./x.scss",
        files: &[],
        steps: &[
            (|project| project.write("src/x.scss", "a {}"), Some("src/x.scss")),
            (|project| project.remove("src/x.scss"), None),
        ],
    },
    MovingImport {
        source: "./dist/g",
        files: &[],
        steps: &[
            (|project| project.write("src/dist/g.ts", G), Some("src/dist/g.ts")),
            (|project| project.remove("src/dist"), None),
            (|project| project.write("src/dist/g/index.ts", G), Some("src/dist/g/index.ts")),
            (|project| project.write("src/dist/g.js", G), Some("src/dist/g.js")),
        ],
    },
    MovingImport {
        source: "@/g",
        files: &[
            ("tsconfig.json", r#"{"compilerOptions":{"paths":{"@/*":["./dist/*","./stubs/*"]}}}"#),
            ("stubs/g.ts", "export const g = 0;"),
        ],
        steps: &[
            (|project| project.write("dist/g.ts", G), Some("dist/g.ts")),
            (|project| project.remove("dist"), Some("stubs/g.ts")),
        ],
    },
    MovingImport {
        source: "@own/ui/g",
        files: &[
            ("package.json", r#"{"private":true,"workspaces":["own/*"]}"#),
            ("own/ui/package.json", r#"{"name":"@own/ui","exports":{"./*":"./dist/*.js"}}"#),
        ],
        steps: &[
            (|project| project.write("own/ui/dist/g.js", G), Some("own/ui/dist/g.js")),
            (|project| project.remove("own/ui/dist"), None),
        ],
    },
    MovingImport {
        source: "#g",
        files: &[("package.json", r##"{"name":"app","imports":{"#g":"./dist/g.js"}}"##)],
        steps: &[
            (|project| project.write("dist/g.js", G), Some("dist/g.js")),
            (|project| project.remove("dist"), None),
        ],
    },
    MovingImport {
        source: "later",
        files: &[],
        steps: &[
            (
                |project| {
                    project.install("later", "{}");
                    project.write("node_modules/later/index.js", "");
                },
                Some("node_modules/later/index.js"),
            ),
            (|project| project.remove("node_modules/later"), None),
        ],
    },
    #[cfg(unix)]
    MovingImport {
        source: "./linked/g",
        files: &[],
        steps: &[
            (|project| project.write("dist/g.ts", G), None),
            (|project| link(project, "dist", "src/linked"), Some("dist/g.ts")),
            (|project| project.remove("dist/g.ts"), None),
        ],
    },
    #[cfg(unix)]
    MovingImport {
        source: "./link/sub/g",
        files: &[],
        steps: &[
            (|project| project.write("dist/one/sub/g.ts", G), None),
            (|project| project.write("dist/two/sub/g.ts", G), None),
            (|project| link(project, "dist/one", "src/link"), Some("dist/one/sub/g.ts")),
            (|project| link(project, "dist/two", "src/link"), Some("dist/two/sub/g.ts")),
            (|project| link(project, "dist/one", "src/link"), Some("dist/one/sub/g.ts")),
        ],
    },
];

const G: &str = "export const g = 1;";
const LIB: &str = "own/lib/package.json";
/// Its `main` is built from a source.
const BUILT: &str = r#"{"name":"@own/lib","main":"./dist/index.js"}"#;

#[cfg(unix)]
fn link(project: &Project, folder: &str, at: &str) {
    let at = project.root.join(at);
    if at.is_symlink() {
        fs::remove_file(&at).unwrap();
    }
    std::os::unix::fs::symlink(project.root.join(folder), at).unwrap();
}

/// The targets are in folders that the index leaves out.
#[test]
fn an_import_leads_to_another_file_outside_the_index() {
    let cases = MOVING_IMPORTS.iter().flat_map(|import| WAYS.map(|way| (import, way)));
    each_at_once(cases, |(import, way)| follow(import, way));
}

fn follow(import: &MovingImport, way: Way) {
    let MovingImport { source, files, steps } = import;
    let project = Project::new();
    let user = format!("import {{ g }} from \"{source}\";\ng;");
    let files = files.iter().copied().chain([("src/use.ts", user.as_str())]);
    let paths: Vec<&str> = files
        .map(|(path, text)| {
            project.write(path, text);
            path
        })
        .collect();
    project.update(&paths);
    for (index, (go, target)) in steps.iter().enumerate() {
        go(&project);
        project.run(way);
        let after = format!("step {index} of {source} with {way:?}");
        let leads_to: Option<String> =
            project.ask("SELECT resolved_path FROM imports WHERE file_path = 'src/use.ts'");
        assert_eq!(leads_to.as_deref(), *target, "{after}");
        project.assert_is_like_new(&after);
    }
}

/// All of these files are in the index.
const OWN_SOURCE: MovingImport = MovingImport {
    source: "@own/lib",
    files: &[
        ("package.json", r#"{"private":true,"workspaces":["own/*"]}"#),
        ("own/lib/src/index.ts", G),
    ],
    steps: &[
        (|project| project.write(LIB, BUILT), Some("own/lib/src/index.ts")),
        (|project| project.write(LIB, r#"{"name":"@own/new","main":"./dist/index.js"}"#), None),
        (|project| project.write(LIB, BUILT), Some("own/lib/src/index.ts")),
        (|project| project.remove(LIB), None),
        (|project| project.write(LIB, BUILT), Some("own/lib/src/index.ts")),
        (|project| project.remove("own/lib/src/index.ts"), None),
        (|project| project.write("own/lib/src/index.ts", G), Some("own/lib/src/index.ts")),
        // Two of them leave open which is meant.
        (|project| project.write("own/lib/src/index.tsx", G), None),
        (|project| project.remove("own/lib/src/index.tsx"), Some("own/lib/src/index.ts")),
        (
            |project| {
                project.write("own/lib/dist/index.js", G);
                project.write("own/lib/src/index.tsx", G);
            },
            Some("own/lib/dist/index.js"),
        ),
        (|project| project.remove("own/lib/src/index.tsx"), Some("own/lib/src/index.ts")),
        (|project| project.remove("own/lib/dist"), Some("own/lib/src/index.ts")),
    ],
};

const PRIVATE: &str = r##"{"name":"app","imports":{"#g":"./dist/g.js"}}"##;

/// So are these. A build is ignored by Git.
const PRIVATE_SOURCE: MovingImport = MovingImport {
    source: "#g",
    files: &[],
    steps: &[
        (|project| project.write("package.json", PRIVATE), None),
        (|project| project.write("src/g.ts", G), Some("src/g.ts")),
        // Two of them leave open which is meant.
        (|project| project.write("src/g.tsx", G), None),
        (|project| project.remove("src/g.tsx"), Some("src/g.ts")),
        (|project| project.write("dist/g.js", G), Some("src/g.ts")),
        (|project| project.remove("src/g.ts"), Some("dist/g.js")),
        (|project| project.write("src/g.ts", G), Some("src/g.ts")),
        (|project| project.remove("dist"), Some("src/g.ts")),
        (|project| project.write("package.json", r#"{"name":"app"}"#), None),
        (|project| project.write("package.json", PRIVATE), Some("src/g.ts")),
        (|project| project.remove("src/g.ts"), None),
    ],
};

const PRIVATE_PACKAGE: MovingImport = MovingImport {
    source: "#lib/g",
    files: &[("own/lib/package.json", r#"{"name":"@own/lib"}"#)],
    steps: &[
        (
            |project| {
                let imports = r##"{"workspaces":["own/*"],"imports":{"#lib/*":"@own/lib/*"}}"##;
                project.write("package.json", imports);
            },
            None,
        ),
        (|project| project.write("own/lib/g.ts", G), Some("own/lib/g.ts")),
        (|project| project.remove("own/lib/g.ts"), None),
        (|project| project.write("own/lib/g/index.ts", G), Some("own/lib/g/index.ts")),
        (|project| project.write(LIB, r#"{"name":"@own/new"}"#), None),
        (|project| project.write(LIB, r#"{"name":"@own/lib"}"#), Some("own/lib/g/index.ts")),
    ],
};

/// All of these files are in the index too, and one goes before the other.
const FILES_OF_ONE_NAME: &[MovingImport] = &[
    MovingImport {
        source: "./widget",
        files: &[],
        steps: &[
            (|project| project.write("src/widget.css", "a {}"), None),
            (|project| project.write("src/widget/index.tsx", G), Some("src/widget/index.tsx")),
            (|project| project.write("src/widget.json", "{}"), Some("src/widget/index.tsx")),
            (|project| project.remove("src/widget"), Some("src/widget.json")),
            (|project| project.remove("src/widget.json"), None),
        ],
    },
    MovingImport {
        source: "./menu",
        files: &[("package.json", r#"{"name":"app","dependencies":{"react-native":"1"}}"#)],
        steps: &[
            (|project| project.write("src/menu.ts", G), Some("src/menu.ts")),
            (|project| project.write("src/menu.ios.ts", G), Some("src/menu.ts")),
            (|project| project.write("src/menu/index.web.tsx", G), Some("src/menu.ts")),
            (|project| project.remove("src/menu.ts"), Some("src/menu.ios.ts")),
            (|project| project.write("src/menu.native.js", G), Some("src/menu.native.js")),
            (|project| project.write("src/menu.ts", G), Some("src/menu.ts")),
            (|project| project.remove("src/menu.ios.ts"), Some("src/menu.ts")),
            (|project| project.write("package.json", r#"{"name":"app"}"#), Some("src/menu.ts")),
        ],
    },
    MovingImport {
        source: "./made",
        files: &[("tsconfig.json", r#"{"compilerOptions":{"moduleSuffixes":[".gen",""]}}"#)],
        steps: &[
            (|project| project.write("src/made.ts", G), Some("src/made.ts")),
            (|project| project.write("src/made.gen.ts", G), Some("src/made.gen.ts")),
            (|project| project.write("src/made.ios.ts", G), Some("src/made.gen.ts")),
            (|project| project.write("tsconfig.json", "{}"), Some("src/made.ts")),
        ],
    },
];

#[test]
fn an_import_leads_to_the_best_of_the_files_with_its_name() {
    each_at_once(FILES_OF_ONE_NAME, |import| follow(import, Way::Update));
}

#[test]
fn an_import_of_an_own_package_leads_to_its_source() {
    follow(&OWN_SOURCE, Way::Update);
}

#[test]
fn a_private_import_of_a_build_leads_to_its_source() {
    follow(&PRIVATE_SOURCE, Way::Update);
}

#[test]
fn a_private_import_can_lead_to_another_package() {
    follow(&PRIVATE_PACKAGE, Way::Update);
}

const PAGE: &str = "export interface Page {}\n";

/// `import type`, and the three other ways to write the same.
#[test]
fn a_type_in_an_import_leads_where_an_import_of_types_leads() {
    let project = Project::new();
    let users = [
        ("src/plain.ts", "import type { Page } from \"./page\";\nexport type A = Page;"),
        ("src/quoted.ts", "export type A = import(\"./page\").Page;"),
        ("src/whole.ts", "export type A = typeof import(\"./page\");\nexport const b = 1;"),
        ("src/doc.js", "/** @type {import(\"./page\").Page} */\nexport let a;"),
        // Together with one that loads the file, it counts as `import type` does.
        (
            "src/late.ts",
            "export const a = () => import(\"./page\");\nexport type A = import(\"./page\").Page;",
        ),
        // Nothing leads to itself.
        ("src/page/index.ts", "export type Page = 1;\nexport type A = import(\"./index\").Page;"),
    ];
    for (path, text) in users {
        project.write(path, text);
    }
    project.update(&users.map(|(path, _)| path));

    let steps: [(&str, Step); 6] = [
        ("a folder", (|_| (), Some("src/page/index.ts"))),
        ("gone", (|project| project.remove("src/page"), None)),
        ("a declaration", (|project| project.write("src/page.d.ts", PAGE), Some("src/page.d.ts"))),
        ("a source", (|project| project.write("src/page.ts", PAGE), Some("src/page.ts"))),
        ("the declaration again", (|project| project.remove("src/page.ts"), Some("src/page.d.ts"))),
        ("gone again", (|project| project.remove("src/page.d.ts"), None)),
    ];
    for (after, (go, target)) in steps {
        go(&project);
        project.run(Way::Update);
        let edges: String = project.ask(
            "SELECT ifnull(group_concat(from_path || ' ' || to_path || ' ' || kind, ', ' ORDER BY 1), '')
             FROM dependencies WHERE from_path GLOB 'src/*'",
        );
        let expected = target.map_or_else(String::new, |target| {
            let mut users: Vec<&str> = users[..5].iter().map(|(path, _)| *path).collect();
            users.sort_unstable();
            users
                .iter()
                .map(|user| format!("{user} {target} static"))
                .collect::<Vec<_>>()
                .join(", ")
        });
        assert_eq!(edges, expected, "{after}");
        project.assert_is_like_new(after);
    }
}

#[test]
fn a_re_export_and_a_dynamic_import_lead_to_another_file() {
    for way in WAYS {
        let project = Project::new();
        project.write("src/again.ts", "export * from \"./dist/g\";");
        project.write("src/late.ts", "export const late = () => import(\"./dist/g\");");
        project.update(&["src/again.ts", "src/late.ts"]);
        project.write("src/dist/g.ts", G);
        project.run(way);
        project.assert_is_like_new("a new file");
        project.remove("src/dist");
        project.run(way);
        project.assert_is_like_new("a deleted one");
    }
}

#[test]
fn an_install_brings_the_commands_of_a_package() {
    let project = Project::new();
    let commands = |package: &str| {
        let sql = format!("SELECT commands FROM declared_packages WHERE package = '{package}'");
        project.ask::<Option<String>>(&sql)
    };
    assert_eq!(commands("eslint"), None);
    project.install("eslint", r#"{"eslint":"e.js","eslint-init":"i.js"}"#);
    project.update(&[]);
    assert_eq!(commands("eslint").as_deref(), Some(r#"["eslint","eslint-init"]"#));
    project.assert_is_like_new("an install");

    project.install("@scope/tool", r#"{"one":"1.js"}"#);
    project.write(UI, r#"{"dependencies":{"@scope/tool":"1","@scope/late":"1"}}"#);
    project.update(&[UI]);
    assert_eq!(commands("@scope/late"), None);
    project.install("@scope/late", r#"{"late":"l.js"}"#);
    project.update(&[]);
    assert_eq!(commands("@scope/late").as_deref(), Some(r#"["late"]"#));
    project.assert_is_like_new("another one");
}

/// Whoever is further away knows it only by what it is passed on as.
#[test]
fn a_class_comes_that_others_know_by_another_name() {
    const BASE: &str = "packages/core/src/base.ts";
    let variants = variants();
    let base = &variants[BASE][6];
    for (path, text) in [
        ("packages/core/src/index.ts", "export { Base as Store, helper } from \"./base\";"),
        (
            "app/child.ts",
            "import { Base as Parent } from \"../packages/core/src/base\";
             export class Child extends Parent {}",
        ),
        (
            "app/child.ts",
            "import * as all from \"../packages/core/src/base\";
             export class Child extends all.Base {}",
        ),
    ] {
        let project = Project::new();
        project.write(path, text);
        project.write("packages/core/src/store.ts", "");
        for before in ["", &base.replace("export class", "class"), &base.replace("Base", "Gone")] {
            project.write(BASE, before);
            project.run(Way::Update);
            project.assert_is_like_new(&format!("{text}, before"));
            project.write(BASE, base);
            project.run(Way::Update);
            project.assert_is_like_new(&format!("{text}, after {before}"));
        }
    }
}

/// The export was there, but a syntax error hid the class. So nothing said that
/// calls further away depend on this file.
#[test]
fn the_class_of_an_export_comes() {
    let project = Project::empty();
    for (path, text) in [
        ("package.json", r#"{ "workspaces": ["core"] }"#),
        ("core/package.json", r#"{ "name": "@w/core", "main": "./index.ts" }"#),
        ("core/index.ts", "export * from \"./store\";"),
        (
            "child.ts",
            "import { Store } from \"./core/index\";\nexport class Child extends Store {}",
        ),
        (
            "service.ts",
            "import \"@w/core\";\nimport { Child } from \"./child\";
             export class Service {
               constructor(private child: Child) {}
               read() { this.child.engine.part.turn(); }
             }",
        ),
        ("core/store.ts", "export interface Store { engine = new Engine(); }"),
    ] {
        project.write(path, text);
    }
    run_full(&project.updated, false, &mut |_| ()).unwrap();
    project.write("core/store.ts", "export class Store { engine!: Engine; }");
    project.run(Way::Update);
    project.assert_is_like_new("the class is there");
}

/// It says what is a package for others, also where the index doesn't hold it.
#[test]
fn the_list_of_the_packages_comes_and_goes() {
    const LIST: &str = "pnpm-workspace.yaml";
    let without_list = r#"{"include":["**/*.{ts,json}"]}"#;
    let settings = ["{}", without_list];
    each_at_once(
        settings.into_iter().flat_map(|one| WAYS.map(|way| (one, way))),
        |(settings, way)| {
            let project = Project::with_settings(settings);
            project.write("package.json", r#"{"name":"all","private":true}"#);
            project.write("packages/ui/package.json", r#"{"name":"@w/ui","main":"./index.ts"}"#);
            project.write("packages/ui/index.ts", "export const menu = 1;\n");
            run_full(&project.updated, false, &mut |_| ()).unwrap();
            let update = || match way {
                Way::Update => project.run(way),
                Way::Files if settings == without_list => project.update(&[]),
                Way::Files => project.update(&[LIST]),
            };
            let is_private = || {
                let sql = "SELECT is_private FROM package_entries WHERE package_name = '@w/ui'";
                project.ask::<bool>(sql)
            };
            assert!(!is_private());

            project.write(LIST, "onlyBuiltDependencies:\n  - esbuild\n");
            update();
            assert!(!is_private(), "it names no packages");
            project.assert_is_like_new("a list of something else");

            project.write(LIST, "packages:\n  - packages/*\n");
            update();
            assert!(is_private());
            project.assert_is_like_new("a list of packages");

            project.remove(LIST);
            update();
            assert!(!is_private());
            project.assert_is_like_new("the list is gone");
        },
    );
}

#[test]
fn a_package_is_named_in_a_file_that_did_not_change() {
    const SETUP: &str = "packages/ui/setup.ts";
    let project = Project::new();
    let mentions = || {
        project.ask::<Option<String>>(
            "SELECT group_concat(package || ' ' || line_number || ' ' || word, ', ' ORDER BY package)
             FROM package_mentions WHERE file_path = 'packages/ui/setup.ts'",
        ).unwrap_or_default()
    };
    project.write(SETUP, "export const all = [\n  \"run-late\",\n  \"late\",\n  \"new\",\n];\n");
    project.update(&[SETUP]);
    assert_eq!(mentions(), "");

    project.write(UI, r#"{"dependencies":{"late":"1","new":"1"}}"#);
    project.update(&[UI]);
    assert_eq!(mentions(), "late 3 late, new 4 new");
    project.assert_is_like_new("two packages are declared");

    project.install("late", r#"{"run-late":"l.js"}"#);
    project.update(&[]);
    assert_eq!(mentions(), "late 2 run-late, new 4 new");
    project.assert_is_like_new("one is installed");

    // Only this file is read, and still finds what others declare.
    project.write(SETUP, "\nexport const all = [\"run-late\"];\n");
    project.update(&[SETUP]);
    assert_eq!(mentions(), "late 2 run-late");
    project.assert_is_like_new("an edit of the file itself");
}

#[test]
fn the_files_of_an_index_come_one_after_the_other() {
    let project = Project::empty();
    let variants = variants();
    for (path, texts) in &variants {
        project.write(path, &texts[0]);
    }
    project.write(UI, &variants[UI][1]);
    let others: Vec<&str> =
        variants.keys().map(String::as_str).filter(|path| *path != UI).collect();
    project.update(&others);
    let mentions = "SELECT count(*) FROM package_mentions WHERE file_path = 'packages/ui/setup.ts'";
    assert_eq!(project.ask::<i64>(mentions), 0);
    project.update(&[UI]);
    assert_eq!(project.ask::<i64>(mentions), 2);

    let (mut is, mut should) = (project.rows(), project.rows_of_a_new_index());
    // One of them is still an index of some files.
    is.remove("meta");
    should.remove("meta");
    assert_same(&is, &should, "the last file");
}

fn part_of(project: &Project, files: &[&str], anchor: &str) -> Part {
    let all = codemap_project::find_files(&project.updated).unwrap().paths;
    Part {
        files: files.iter().map(|path| (*path).to_owned()).collect(),
        anchors: vec![anchor.to_owned()],
        project: all.into_iter().collect(),
    }
}

/// Asks without a complete index, for an answer from these files. Gives how the
/// index was updated, and the files that it holds.
fn ask_part(project: &Project, files: &[&str], anchor: &str) -> (Option<Mode>, Vec<String>) {
    let choose = || Ok(Some(part_of(project, files, anchor)));
    let Opened { db, freshness } =
        open_part(&project.updated, &NEED, &choose, &mut |_| ()).unwrap();
    let held = db
        .prepare("SELECT path FROM files ORDER BY path")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    (freshness.and_then(|freshness| freshness.auto_indexed).map(|indexed| indexed.mode), held)
}

const NEED: Need<'_> = Need { reader: "A test", churn: false, no_update: false };

#[test]
fn a_question_reads_only_the_files_that_it_needs() {
    let project = Project::empty();
    for (path, text) in [
        ("a.ts", "export const a = 1;"),
        ("b.ts", "import { a } from \"./a\";\na;"),
        ("c.ts", "export const c = 1;"),
    ] {
        project.write(path, text);
    }
    let paths = |paths: &[&str]| paths.iter().map(|path| (*path).to_owned()).collect::<Vec<_>>();
    let names = "SELECT group_concat(name, ' ' ORDER BY name) FROM symbols";

    // For a name that nobody mentions.
    assert_eq!(ask_part(&project, &[], "none"), (Some(Mode::Scoped), Vec::new()));
    assert_eq!(ask_part(&project, &["b.ts"], "b"), (Some(Mode::Scoped), paths(&["b.ts"])));
    assert_eq!(ask_part(&project, &["a.ts"], "a"), (Some(Mode::Scoped), paths(&["a.ts", "b.ts"])));
    let leads_to = "SELECT resolved_symbol_id IS NOT NULL FROM bindings JOIN \"references\" r
         ON r.id = reference_id WHERE r.file_path = 'b.ts' LIMIT 1";
    assert!(project.ask::<bool>(leads_to), "the import leads to the file that came later");

    let coverage = Freshness::read(&open(&project.updated), &project.updated).unwrap().coverage;
    assert_eq!((coverage.coverage, coverage.indexed_files), (Extent::Partial, 2));
    assert_eq!(coverage.include_set_files, 3);
    assert_eq!(coverage.anchors, ["none", "b", "a"]);

    // What the index holds is looked at again, also if this question doesn't need it.
    project.write("a.ts", "export const changed = 1;");
    project.remove("b.ts");
    assert_eq!(ask_part(&project, &["c.ts"], "c"), (Some(Mode::Scoped), paths(&["a.ts", "c.ts"])));
    assert_eq!(project.ask::<String>(names), "c changed");

    // A question about everything completes it, and then nobody has to choose.
    let all = open_current(&project.updated, &NEED, &mut |_| ()).unwrap();
    assert_eq!(all.freshness.unwrap().auto_indexed.unwrap().mode, Mode::Full);
    project.assert_is_like_new("a question about everything");
    let never = || -> Result<Option<Part>, Refusal> { panic!("the index is complete") };
    assert!(open_part(&project.updated, &NEED, &never, &mut |_| ()).unwrap().freshness.is_none());
}

#[test]
fn a_question_needs_the_whole_project() {
    let project = Project::empty();
    project.write("a.ts", "export const a = 1;");
    project.write("b.ts", "export const b = 1;");
    ask_part(&project, &["a.ts"], "a");

    // Still there, but no file of the project any more.
    let choose = || {
        let mut part = part_of(&project, &["b.ts"], "b");
        part.project.remove("a.ts");
        Ok(Some(part))
    };
    let opened = open_part(&project.updated, &NEED, &choose, &mut |_| ()).unwrap();
    assert_eq!(opened.freshness.unwrap().auto_indexed.unwrap().mode, Mode::Full);

    let project = Project::empty();
    project.write("a.ts", "export const a = 1;");
    let opened = open_part(&project.updated, &NEED, &|| Ok(None), &mut |_| ()).unwrap();
    assert_eq!(opened.freshness.unwrap().auto_indexed.unwrap().mode, Mode::Full);
}

#[test]
fn a_question_that_must_not_update_needs_all_its_files() {
    let project = Project::empty();
    project.write("a.ts", "export const a = 1;");
    project.write("b.ts", "export const b = 1;");
    ask_part(&project, &["a.ts"], "a");
    let need = Need { no_update: true, ..NEED };
    let ask = |files: &[&str]| {
        let choose = || Ok(Some(part_of(&project, files, "x")));
        open_part(&project.updated, &need, &choose, &mut |_| ()).map(drop)
    };

    assert!(ask(&["a.ts"]).is_ok());
    assert_eq!(
        ask(&["a.ts", "b.ts"]).unwrap_err().to_string(),
        "The index is partial — 1 of 2 files (scoped to a) and does not cover this run's files (b.ts) — and automatic indexing is off, so this run would answer from incomplete data. Run `codemap --full` for a complete index, or drop `--no-auto-index`."
    );
    assert!(open_current(&project.updated, &need, &mut |_| ()).is_err());
}

#[test]
fn a_question_about_imports_needs_no_index() {
    let project = Project::empty();
    for (path, texts) in variants() {
        project.write(&path, &texts[0]);
    }
    project.write("late.ts", "export const load = () => import(\"./early\");");
    project.write("early.test.ts", "describe(\"early\", () => {});");
    project.write("early.ts", "");
    assert!(open_only_imports(&project.updated, &|| true).unwrap().is_none());
    let Opened { db, freshness } = open_imports(&project.updated, &NEED, &mut |_| ()).unwrap();
    assert_eq!(freshness.unwrap().auto_indexed.unwrap().mode, Mode::Imports);
    assert!(!project.updated.database.exists());
    let links = rows::read(&db);

    run_full(&project.new, false, &mut |_| ()).unwrap();
    let Opened { db, freshness } = open_imports(&project.new, &NEED, &mut |_| ()).unwrap();
    assert!(freshness.is_none());
    let all = rows::read(&db);
    let tables =
        ["imports", "exports", "dynamic_imports", "file_loads", "test_suites", "dependencies"];
    for table in tables {
        assert_eq!(links[table], all[table], "{table}");
        assert!(!all[table].is_empty(), "{table}");
    }
}

/// Both share the tokens of their text. In `a.ts` a parser gives up on it.
#[test]
fn a_copy_has_an_ending_that_does_not_fit() {
    const TEXT: &str = "export const a = () => <div title=\"a\">{[1, 2, 3].map((n) => n)}</div>;";
    let project = Project::empty();
    project.write("a.ts", "export const other = 1;");
    project.write("b.tsx", TEXT);
    project.write("c.tsx", TEXT);
    project.run(Way::Update);
    project.write("a.ts", TEXT);
    project.run(Way::Update);
    assert!(project.ask::<i64>("SELECT count(*) FROM clone_instances") > 0);
    project.assert_is_like_new("the copy with the wrong ending came last");
    project.write("b.tsx", "export const b = 1;");
    project.remove("c.tsx");
    project.run(Way::Update);
    project.assert_is_like_new("only the wrong ending is left");
}

/// pnpm does that for a package at the top of a repository.
#[cfg(unix)]
#[test]
fn a_file_comes_that_an_import_of_the_own_package_means() {
    let project = Project::empty();
    project.write("package.json", r#"{ "name": "lib", "exports": { "./*": "./src/*.ts" } }"#);
    project.write("src/a.ts", "export const a = 1;");
    project.write("use/package.json", r#"{ "name": "use" }"#);
    project.write("use/main.ts", "import { late } from \"lib/late\";\nlate;");
    fs::create_dir_all(project.root.join("use/node_modules")).unwrap();
    std::os::unix::fs::symlink("../..", project.root.join("use/node_modules/lib")).unwrap();
    project.run(Way::Update);
    project.write("src/late.ts", "export const late = 1;");
    project.run(Way::Update);
    let leads: Option<String> =
        project.ask("SELECT resolved_path FROM imports WHERE file_path = 'use/main.ts'");
    assert_eq!(leads.as_deref(), Some("src/late.ts"));
    project.assert_is_like_new("the file came");
}

/// Code that a tool wrote is left out, although it is still there.
#[test]
fn an_imported_file_is_minified_and_comes_back() {
    let readable = "export const wide = 1;\n".to_owned();
    let minified = format!("export const wide = [{}];\n", "1,".repeat(3000));
    let importer = |value: usize| {
        format!(
            "import \"./vendor.min.js\";
             import {{ wide }} from \"./wide.js\";
             export const later = () => import(\"./vendor.min.js\");
             export const used = [wide, {value}];"
        )
    };
    let steps: [(&str, &str, Option<String>); 9] = [
        ("the importer is edited", "app/main.js", Some(importer(2))),
        ("the target is edited", "app/vendor.min.js", Some("export const vendor = 2;".to_owned())),
        ("a file is minified", "app/wide.js", Some(minified.clone())),
        ("the importer is edited again", "app/main.js", Some(importer(3))),
        ("the file is as it was", "app/wide.js", Some(readable.clone())),
        ("the target is deleted", "app/vendor.min.js", None),
        ("the target is back", "app/vendor.min.js", Some("export const vendor = 3;".to_owned())),
        ("the file is minified again", "app/wide.js", Some(minified)),
        ("the minified file is deleted", "app/wide.js", None),
    ];
    let project = Project::empty();
    project.write("app/main.js", &importer(1));
    project.write("app/vendor.min.js", "export const vendor = 1;");
    project.write("app/wide.js", &readable);
    project.run(Way::Update);
    for (after, path, text) in steps {
        match text {
            Some(text) => project.write(path, &text),
            None => project.remove(path),
        }
        project.run(Way::Update);
        project.assert_is_like_new(after);
    }
}
