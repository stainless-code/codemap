//! `codemap --help` names every command, and each of them explains itself.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::collections::BTreeSet;
use std::process::Command;
use std::thread;

use codemap_types::Checker;
use regex::Regex;

/// The folder needs no index and gets none.
fn help(command: &[&str]) -> String {
    let folder = tempfile::tempdir().unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_codemap"))
        .current_dir(folder.path())
        .args(command)
        .arg("--help")
        .output()
        .unwrap();
    assert!(output.status.success(), "{command:?}");
    assert_eq!(folder.path().read_dir().unwrap().count(), 0, "{command:?} left something");
    String::from_utf8(output.stdout).unwrap()
}

#[test]
fn every_command_is_named_and_explains_itself() {
    let usage = help(&[]);
    let line = Regex::new("(?m)^  codemap ([a-z][a-z-]*)").unwrap();
    let mut commands: BTreeSet<&str> =
        line.captures_iter(&usage).map(|found| found.get(1).unwrap().as_str()).collect();
    let types = Checker::default();
    let answering = types.commands().filter(|name| !name.starts_with("GET "));
    let missing: Vec<&str> = answering
        .filter_map(|name| name.split(' ').next())
        .filter(|name| !commands.contains(name))
        .collect();
    assert!(missing.is_empty(), "not in codemap --help: {missing:?}");

    commands.remove("version");
    let helps: Vec<(&str, String)> = thread::scope(|scope| {
        #[expect(clippy::needless_collect, reason = "all of them start at once")]
        let asked: Vec<_> =
            commands.iter().map(|name| (*name, scope.spawn(|| help(&[*name])))).collect();
        asked.into_iter().map(|(name, help)| (name, help.join().unwrap())).collect()
    });
    // Words that only the authors of codemap know.
    let inside = Regex::new("(?i)blast.radius|envelope|substrate|chokidar").unwrap();
    for (name, help) in helps.iter().chain(&[("--help", usage.clone())]) {
        assert!(help.contains("Usage"), "{name}: {help}");
        let word = inside.find(help).map(|found| found.as_str());
        assert_eq!(word, None, "{name}");
    }
}
