//! Nobody looks past the door. Otherwise a server wouldn't notice when that
//! changes, and would go on with an old index.

use std::fs;
use std::path::Path;

/// What takes part in the look: whole crates, and single files.
const PLACES: [&str; 6] = [
    "codemap_glob/src",
    "codemap_modules/src",
    "codemap_project/src",
    "codemap_index/src/changes.rs",
    "codemap_index/src/fingerprint.rs",
    "codemap_index/src/inspect.rs",
];

/// They run the config, write to the state folder, or start programs.
const OTHERS: [&str; 4] = [
    "codemap_project/src/config/source.rs",
    "codemap_project/src/program.rs",
    "codemap_project/src/root.rs",
    "codemap_project/src/state.rs",
];

const PAST_THE_DOOR: [&str; 23] = [
    // Another thread doesn't note, unless it comes from `codemap_disk`.
    "thread::scope",
    "thread::spawn",
    "thread::Builder",
    "rayon",
    "par_iter",
    "scope.spawn",
    // It has a door of its own.
    "oxc_resolver::Resolver;",
    "fs::",
    "File::open",
    "OpenOptions",
    "dunce::canonicalize",
    ".exists()",
    ".try_exists()",
    ".metadata()",
    ".symlink_metadata()",
    ".canonicalize()",
    ".read_dir()",
    ".read_link()",
    "path.is_file()",
    "path.is_dir()",
    "folder.is_dir()",
    "file.is_file()",
    ").is_dir()",
];

#[test]
fn nobody_looks_past_the_door() {
    let crates = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let mut open: Vec<_> = PLACES.iter().map(|place| crates.join(place)).collect();
    let (mut files, mut wrong) = (0, Vec::new());
    while let Some(place) = open.pop() {
        if OTHERS.iter().any(|other| place == crates.join(other)) {
            continue;
        }
        if place.is_dir() {
            open.extend(fs::read_dir(&place).unwrap().map(|entry| entry.unwrap().path()));
            continue;
        }
        files += 1;
        let text = fs::read_to_string(&place).unwrap();
        let code = text.split("#[cfg(test)]\nmod ").next().unwrap();
        for (index, line) in code.split('\n').enumerate() {
            let line = line.trim_ascii();
            // The type of what the door gives.
            let rest = line.replace("fs::Metadata", "");
            let is_past = PAST_THE_DOOR.iter().any(|call| rest.contains(call));
            if is_past && !line.starts_with("//") {
                wrong.push(format!("{}:{}: {line}", place.display(), index + 1));
            }
        }
    }
    assert!(files > 60, "{files}");
    assert!(wrong.is_empty(), "use `codemap_disk` instead:\n{}", wrong.join("\n"));
}
