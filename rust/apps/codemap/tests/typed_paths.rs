//! Paths that somebody types in a subfolder start there, not at the project.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::process::Command;

#[test]
fn a_search_in_a_query_starts_in_the_current_folder() {
    let folder = tempfile::tempdir().unwrap();
    let here = folder.path().join("packages/x");
    for source in [folder.path().join("src"), here.join("src")] {
        fs::create_dir_all(&source).unwrap();
        fs::write(source.join("a.ts"), "export const same = 1;\n").unwrap();
    }
    let sql = "SELECT file_path FROM hits";
    for args in [
        &["query", "--json", "--text", "same", "--in", "src", sql][..],
        &["query", "--json", "--text", "same", "--in=src/*.ts", sql],
        &["query", "--json", "--recipe", "find-text", "--params", "text=same,in=src"],
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_codemap"))
            .current_dir(&here)
            .env_remove("CODEMAP_STATE_DIR")
            .arg("--root")
            .arg(folder.path())
            .args(args)
            .output()
            .unwrap();
        let found = String::from_utf8(output.stdout).unwrap();
        assert!(found.contains(r#""file_path":"packages/x/src/a.ts""#), "{args:?}: {found}");
        assert!(!found.contains(r#""src/a.ts""#), "{args:?}: {found}");
    }
}
