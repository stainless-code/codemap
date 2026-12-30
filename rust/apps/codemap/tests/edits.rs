//! Commands that change files, through the program.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::path::Path;
use std::process::{Command, Output, Stdio};
use std::thread;
use std::time::Duration;

fn codemap(root: &Path, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_codemap"));
    command
        .current_dir(root)
        .env_remove("CODEMAP_ROOT")
        .env_remove("CODEMAP_STATE_DIR")
        .args(["--root", root.to_str().unwrap()])
        .args(args);
    command
}

fn text(output: &Output) -> String {
    let all = [output.stdout.as_slice(), output.stderr.as_slice()].concat();
    String::from_utf8(all).unwrap()
}

fn read(root: &Path, file: &str) -> String {
    fs::read_to_string(root.join(file)).unwrap()
}

#[test]
fn a_rename_keeps_line_ends_marks_and_permissions() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    fs::write(root.join("lib.ts"), "\u{feff}export const old = 1;\r\nold;").unwrap();
    fs::write(root.join("use.ts"), "import { old } from \"./lib\";\n\nfoo('👍', old);\r\n")
        .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(root.join("use.ts"), fs::Permissions::from_mode(0o754)).unwrap();
    }

    let first = codemap(root, &["rename", "old", "fresh", "--yes"]).output().unwrap();
    // The second one has to see what the first one wrote.
    let second = codemap(root, &["rename", "fresh", "last", "--yes"]).output().unwrap();

    for output in [first, second] {
        let text = text(&output);
        assert!(text.contains("modified 2 files, applied 4 rows."), "{text}");
    }
    assert_eq!(read(root, "lib.ts"), "\u{feff}export const last = 1;\r\nlast;");
    assert_eq!(read(root, "use.ts"), "import { last } from \"./lib\";\n\nfoo('👍', last);\r\n");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = root.join("use.ts").metadata().unwrap().permissions().mode();
        assert_eq!(mode & 0o7777, 0o754);
    }
}

#[test]
fn a_rename_that_is_killed_leaves_no_half_file() {
    const FILES: usize = 150;
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let rest = "// This line only makes the file longer.\n".repeat(2000);
    fs::write(root.join("lib.ts"), "export const old = 1;\n").unwrap();
    let before = format!("import {{ old }} from \"./lib\";\n{rest}old;\n");
    let after = before.replace("old", "fresh");
    for wait in [2, 5, 10, 20, 40, 80] {
        for index in 0..FILES {
            fs::write(root.join(format!("use{index}.ts")), &before).unwrap();
        }
        fs::write(root.join("lib.ts"), "export const old = 1;\n").unwrap();
        assert!(codemap(root, &["--full"]).output().unwrap().status.success());

        let mut run = codemap(root, &["rename", "old", "fresh", "--yes"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        // Until it writes, and then a little longer.
        while run.try_wait().unwrap().is_none() && !is_writing(root) {
            thread::sleep(Duration::from_millis(1));
        }
        thread::sleep(Duration::from_millis(wait));
        drop(run.kill());
        run.wait().unwrap();

        for index in 0..FILES {
            let text = read(root, &format!("use{index}.ts"));
            assert!(text == before || text == after, "use{index}.ts is broken");
        }
    }
}

fn is_writing(root: &Path) -> bool {
    let mut names = fs::read_dir(root).unwrap().map(|entry| entry.unwrap().file_name());
    names.any(|name| name.to_string_lossy().contains(".codemap-apply-"))
}

#[test]
fn a_recipe_runs_until_it_finds_nothing() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let recipes = root.join(".codemap/recipes");
    fs::create_dir_all(&recipes).unwrap();
    let step = |from: &str, to: &str| {
        format!(
            "SELECT file_path, line_start, '{from}' AS before_pattern, '{to}' AS after_pattern
             FROM symbols WHERE name = '{from}'"
        )
    };
    let sql = [step("one", "two"), step("two", "three")].join("\nUNION ALL\n");
    fs::write(recipes.join("steps.sql"), sql).unwrap();
    let about = "---\nactions:\n  - type: steps\n    auto_fixable: true\n---\n\nTwo steps.\n";
    fs::write(recipes.join("steps.md"), about).unwrap();
    fs::write(root.join("a.ts"), "export const one = 1;\n").unwrap();

    let output = codemap(root, &["apply", "steps", "--until-empty", "--yes"]).output().unwrap();

    let text = text(&output);
    assert!(text.contains("loop finished (3 passes, terminated_by=empty)"), "{text}");
    assert_eq!(read(root, "a.ts"), "export const three = 1;\n");
}
