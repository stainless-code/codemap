//! How codemap starts other programs.

use std::ffi::OsStr;
use std::process::Command;

/// Every program starts through this. It shares our console, so that Ctrl+C ends
/// it too. Without one, as in a server that an editor started, Windows would open
/// a window for each of them.
pub fn command(program: impl AsRef<OsStr>) -> Command {
    let mut command = Command::new(program);
    open_no_window(&mut command);
    command
}

#[cfg(windows)]
fn open_no_window(command: &mut Command) {
    use std::fs::OpenOptions;
    use std::os::windows::process::CommandExt;

    /// <https://learn.microsoft.com/en-us/windows/win32/procthread/process-creation-flags>
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    // Windows opens this name only for a program that has a console.
    if OpenOptions::new().write(true).open("CONOUT$").is_err() {
        command.creation_flags(CREATE_NO_WINDOW);
    }
}

#[cfg(not(windows))]
const fn open_no_window(_: &mut Command) {}

/// Goes to the top of the disk, for a server that needs no relative path any more.
///
/// As long as a program works in a folder, Windows lets nobody delete or rename it, and
/// a server is often started in a worktree. Elsewhere a program may work in a folder
/// that is gone, and on macOS `env::current_exe` can be a path from there.
pub fn leave_this_folder() {
    if cfg!(windows) {
        drop(std::env::set_current_dir(r"\"));
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};

    #[test]
    fn nothing_else_starts_a_program() {
        let rust = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let mut folders = vec![rust.join("apps/codemap/src")];
        let crates = fs::read_dir(rust.join("crates")).unwrap();
        folders.extend(crates.map(|one| one.unwrap().path().join("src")));
        let mut starting = Vec::new();
        while let Some(folder) = folders.pop() {
            for entry in fs::read_dir(folder).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    folders.push(path);
                } else if starts_a_program(&path) {
                    starting.push(path.file_name().unwrap().to_owned());
                }
            }
        }
        assert_eq!(starting, ["program.rs"], "they need `program::command`");
    }

    /// Outside of its tests, and unless only Unix has it.
    fn starts_a_program(path: &PathBuf) -> bool {
        let text = fs::read_to_string(path).unwrap();
        let code = text.split("#[cfg(test)]").next().unwrap();
        code.split("\n\n").any(|part| {
            part.contains(concat!("Command", "::new(")) && !part.contains("#[cfg(unix)]")
        })
    }
}
