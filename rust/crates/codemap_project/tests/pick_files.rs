//! `pick_files` chooses the files of a commit by their names, before they are on
//! the disk. It may choose too many, because the search on the disk comes after
//! it, but it must not leave one out that this search would find.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::path::Path;

use codemap_project::config::Overrides;
use codemap_project::{Config, find_files_of_commit, fold, pick_files};
use serde_json::{Value, json};

const FILES: [&str; 23] = [
    "a.ts",
    "B.TS",
    "README.MD",
    "Lib/Deep/c.ts",
    "Lib/Deep/d.TSX",
    "Lib/.cache/e.ts",
    "Lib/build/f.ts",
    "Lib/generated/g.ts",
    "Lib/logo.png",
    ".hidden/h.ts",
    ".hidden/.deep/i.json",
    ".env.ts",
    "app/[id]/page.tsx",
    "app/[...all]/page.tsx",
    "app/(group)/page.tsx",
    "app/{x}/page.tsx",
    "app/i/page.tsx",
    "app/a b/ü.ts",
    "node_modules/pkg/j.ts",
    "Lib/node_modules/pkg/k.ts",
    "vendor/l.min.js",
    "vendor/m.js",
    ".yarn/releases/yarn-4.cjs",
];
/// A link, and where it leads. No file behind one counts.
#[cfg(unix)]
const LINKS: [(&str, &str); 4] =
    [("linked", "Lib"), ("Lib/up", "../app"), ("link.ts", "a.ts"), (".dots", ".hidden")];

const INCLUDES: [&[&str]; 44] = [
    &["**/*.ts"],
    &["**/*.{ts,tsx}"],
    &["**/*"],
    &["*"],
    &["*.ts"],
    &["Lib"],
    &["Lib/"],
    &["./Lib"],
    &["Lib/**"],
    &["Lib/**/*.ts"],
    &["Lib/Deep/c.ts"],
    &[".hidden"],
    &[".hidden/**"],
    &[".hidden/.deep"],
    &["**/.deep/**"],
    &[".*"],
    &["linked"],
    &["linked/**"],
    &["linked/Deep/**"],
    &["Lib/up/**"],
    &[".dots/**"],
    &["link.ts"],
    &["app/[id]"],
    &["app/[id]/**"],
    &["app/[id]/page.tsx"],
    &["app/\\[id\\]/**"],
    &["app/\\[id\\]/page.tsx"],
    &["app/(group)/**"],
    &["app/{x}/**"],
    &["app/a b/**"],
    &["app/**", "!app/\\[id\\]/**"],
    &["**/*.ts", "!Lib"],
    &["**/*.ts", "!Lib/**", "Lib/Deep/c.ts"],
    &["!Lib/**"],
    &["node_modules/**"],
    &["Lib/node_modules/pkg/k.ts"],
    &["vendor/**"],
    &["Lib/build"],
    &["{Lib,app}/**/*.tsx"],
    &["Lib/?eep/*"],
    &["@(Lib|app)/**/*.ts"],
    &["+(Lib)/**"],
    &["none/**"],
    &[],
];
const SPELLED_IN_ANOTHER_WAY: [&[&str]; 17] = [
    &["lib"],
    &["lib/**"],
    &["lib/*/*.ts"],
    &["lib/Deep/c.ts"],
    &["lib/Deep/C.ts"],
    &["LIB/deep/**/*.ts"],
    &["LIB/deep/**/*.ts", "!Lib/Deep/**"],
    &["LIB/deep/{c,d}.{ts,TSX}"],
    &["APP/[ID]/**"],
    &["APP/\\[ID\\]/**/*.tsx"],
    &["APP/\\[ID\\]/page.tsx"],
    &["./LIB/deep/**/*.ts"],
    &["app/A B/Ü.ts"],
    &["{lib,app}/**/*.ts"],
    &["**/deep/*.ts"],
    &["**/*.TS"],
    &[".HIDDEN/**/*.ts"],
];

/// By name, and on the disk.
fn pick(root: &Path, state: &Path, settings: &Value) -> [Vec<String>; 2] {
    fs::write(state.join("config.json"), settings.to_string()).unwrap();
    let config = Config::load(root, state, None, &Overrides::default(), &mut |_| ()).unwrap();
    let picked = pick_files(&config.user, &FILES);
    let by_name = FILES.iter().zip(picked).filter(|(_, is_picked)| *is_picked);
    let mut by_name: Vec<String> = by_name.map(|(path, _)| (*path).to_owned()).collect();
    let mut on_disk = find_files_of_commit(&config).paths;
    by_name.sort_unstable();
    on_disk.sort_unstable();
    [by_name, on_disk]
}

#[test]
fn names_leave_out_nothing_that_the_disk_has() {
    let folder = tempfile::tempdir().unwrap();
    let top = dunce::canonicalize(folder.path()).unwrap();
    let (root, state) = (top.join("project"), top.join("state"));
    fs::create_dir(&state).unwrap();
    for path in FILES {
        let path = root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "export {};\n").unwrap();
    }
    #[cfg(unix)]
    for (path, target) in LINKS {
        std::os::unix::fs::symlink(target, root.join(path)).unwrap();
    }

    let mut wrong = Vec::new();
    for other in [
        json!({}),
        json!({ "excludeDirNames": ["generated"] }),
        json!({ "excludeDirNames": ["Deep", ".hidden"], "skipBundledFiles": false }),
    ] {
        let with = |include: &[&str]| {
            let mut settings = other.clone();
            settings["include"] = json!(include);
            settings
        };
        let all = INCLUDES.iter().chain(&SPELLED_IN_ANOTHER_WAY).map(|include| with(include));
        for settings in all.chain([other.clone()]) {
            let [by_name, on_disk] = pick(&root, &state, &settings);
            // A disk that ignores case gives a file the spelling of the pattern.
            let known: Vec<String> = by_name.iter().map(|path| fold(path)).collect();
            if let Some(path) = on_disk.iter().find(|path| !known.contains(&fold(path))) {
                wrong.push(format!("{settings} leaves out {path}"));
            }
            // Nobody knows yet whether the disk ignores case.
            let has_reason = |path: &String| {
                let patterns = settings["include"].to_string();
                *path != fold(path) || patterns != fold(&patterns)
            };
            let extra = by_name.iter().find(|path| !on_disk.contains(path) && !has_reason(path));
            if let Some(path) = extra {
                wrong.push(format!("{settings} takes {path} for no reason"));
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}
