use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use codemap_project::program;

const ALLOWED: [&str; 3] = ["LICENSE", "README.md", "lib"];
const LAUNCHER: &str = if cfg!(windows) { "codemap.cmd" } else { "codemap" };

/// Windows has them, but a shell can put others in front.
pub(crate) fn of_system(program: &str) -> OsString {
    if !cfg!(windows) {
        return program.into();
    }
    let system = env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
    Path::new(&system).join("System32").join(format!("{program}.exe")).into()
}

/// Nothing gets out of the folder, whatever is in the archive.
pub(crate) fn unpack(archive: &Path, folder: &Path) -> Result<(), String> {
    let members = tar(&["-tf".into(), archive.into()])?;
    check_members(&members)?;
    fs::create_dir_all(folder).map_err(|error| error.to_string())?;
    tar(&["-xf".into(), archive.into(), "-C".into(), folder.into()])?;
    check_files(folder)
}

fn tar(args: &[PathBuf]) -> Result<String, String> {
    let done = program::command(of_system("tar")).args(args).stdin(Stdio::null()).output();
    let done = done.map_err(|error| format!("tar can't be started: {error}"))?;
    if done.status.success() {
        return Ok(String::from_utf8_lossy(&done.stdout).into_owned());
    }
    Err(first_line(&done.stderr).unwrap_or_else(|| format!("tar ended with {}", done.status)))
}

pub(crate) fn first_line(said: &[u8]) -> Option<String> {
    let said = String::from_utf8_lossy(said);
    let mut lines = said.split('\n').map(str::trim_ascii).filter(|line| !line.is_empty());
    lines.next().map(|line| line.chars().take(300).collect())
}

fn check_members(members: &str) -> Result<(), String> {
    let members = members.split('\n').map(|member| member.trim_end_matches('\r'));
    let mut has = [false; 2];
    for member in members.filter(|member| !member.is_empty()) {
        let inside = member.strip_prefix("./").unwrap_or(member);
        let top = inside.split('/').next().unwrap_or(inside);
        let is_safe = !member.starts_with('/')
            && !member.contains(['\\', ':'])
            && !inside.split('/').any(|part| part == "..")
            && (top == LAUNCHER || ALLOWED.contains(&top));
        if !is_safe {
            return Err(format!("archive has unexpected member: {member}"));
        }
        has[0] |= top == LAUNCHER;
        has[1] |= top == "lib";
    }
    match [LAUNCHER, "lib"].iter().zip(has).find(|(_, is_there)| !is_there) {
        Some((missing, _)) => Err(format!("archive does not contain {missing}")),
        None => Ok(()),
    }
}

fn check_files(folder: &Path) -> Result<(), String> {
    let mut left = vec![folder.to_owned()];
    while let Some(folder) = left.pop() {
        for entry in fs::read_dir(folder).map_err(|error| error.to_string())? {
            let path = entry.map_err(|error| error.to_string())?.path();
            let name = path.file_name().unwrap_or_default().display();
            let found = fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
            if found.is_dir() {
                left.push(path);
            } else if !found.is_file() {
                return Err(format!("archive contains a link or special file: {name}"));
            } else if has_other_names(&found) {
                return Err(format!("archive contains a file with hard links: {name}"));
            }
        }
    }
    Ok(())
}

#[cfg(unix)]
fn has_other_names(found: &fs::Metadata) -> bool {
    std::os::unix::fs::MetadataExt::nlink(found) > 1
}

/// Only the unpacked files are in the folder, so one with another name there is
/// no way out of it.
#[cfg(not(unix))]
const fn has_other_names(_found: &fs::Metadata) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_only_what_a_release_has() {
        let list =
            |extra: &str| format!("{LAUNCHER}\nLICENSE\n./README.md\nlib/\nlib/a b.txt\n{extra}");
        assert_eq!(check_members(&list("")), Ok(()));
        for member in ["evil.txt", "/lib/a", "lib/../../a", "../lib", "lib\\a", "C:/lib", "lib/a:b"]
        {
            let problem = format!("archive has unexpected member: {member}");
            assert_eq!(check_members(&list(member)), Err(problem));
        }
        assert_eq!(check_members("lib/a"), Err(format!("archive does not contain {LAUNCHER}")));
        assert_eq!(check_members(LAUNCHER), Err("archive does not contain lib".to_owned()));
    }
}
