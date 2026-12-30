//! How codemap starts other programs.

use std::ffi::OsStr;
use std::process::Command;

/// Every program starts through this. Without a console, as in a server that an
/// editor started, Windows would open a window for each of them.
pub fn command(program: impl AsRef<OsStr>) -> Command {
    let mut command = Command::new(program);
    hide_window(&mut command);
    command
}

/// For a program that takes the place of this one. It keeps the console, and
/// with it Ctrl+C, if there is one.
pub fn command_in_our_place(program: impl AsRef<OsStr>) -> Command {
    let mut command = Command::new(program);
    if !has_console() {
        hide_window(&mut command);
    }
    command
}

#[cfg(windows)]
fn hide_window(command: &mut Command) {
    use std::os::windows::process::CommandExt;

    /// <https://learn.microsoft.com/en-us/windows/win32/procthread/process-creation-flags>
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    command.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
const fn hide_window(_: &mut Command) {}

/// Windows opens this name only for a program that has one.
#[cfg(windows)]
fn has_console() -> bool {
    std::fs::OpenOptions::new().write(true).open("CONOUT$").is_ok()
}

#[cfg(not(windows))]
const fn has_console() -> bool {
    true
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
