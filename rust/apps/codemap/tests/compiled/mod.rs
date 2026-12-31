//! A project in a folder of its own, which the compiler can check.

#![allow(dead_code, reason = "each test uses a part of it")]

pub(crate) mod symbols;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use serde_json::Value;

const STRICT: &str = r#""noEmit": true, "strict": true, "skipLibCheck": true, "types": [], "target": "esnext", "allowJs": true, "checkJs": true"#;

pub(crate) struct Project {
    _folder: tempfile::TempDir,
    pub(crate) root: PathBuf,
}

pub(crate) fn text(output: &Output) -> String {
    let all = [output.stdout.as_slice(), output.stderr.as_slice()].concat();
    String::from_utf8(all).unwrap()
}

impl Project {
    pub(crate) fn new(files: &[(&str, &str)]) -> Self {
        let folder = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(folder.path()).unwrap();
        let project = Self { _folder: folder, root };
        for (path, code) in files {
            project.write(path, code);
        }
        project
    }

    pub(crate) fn write(&self, path: &str, text: &str) {
        let path = self.root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    pub(crate) fn read(&self, path: &str) -> String {
        fs::read_to_string(self.root.join(path)).unwrap()
    }

    pub(crate) fn has(&self, path: &str) -> bool {
        self.root.join(path).exists()
    }

    pub(crate) fn run(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_codemap"))
            .current_dir(&self.root)
            .env_remove("CODEMAP_ROOT")
            .env_remove("CODEMAP_STATE_DIR")
            .args(["--root", self.root.to_str().unwrap()])
            .args(args)
            .output()
            .unwrap()
    }

    /// All files but those of codemap, with their texts.
    pub(crate) fn files(&self) -> Vec<(String, Vec<u8>)> {
        let mut files = Vec::new();
        let mut folders = vec![self.root.clone()];
        while let Some(folder) = folders.pop() {
            for entry in fs::read_dir(folder).unwrap() {
                let entry = entry.unwrap();
                let kind = entry.file_type().unwrap();
                let name = entry.file_name();
                if kind.is_dir() {
                    if name != ".codemap" && name != ".git" {
                        folders.push(entry.path());
                    }
                } else if let Ok(text) = fs::read(entry.path()) {
                    let path = entry.path();
                    let below = path.strip_prefix(&self.root).unwrap().to_str().unwrap().to_owned();
                    files.push((below.replace('\\', "/"), text));
                }
            }
        }
        files.sort();
        files
    }

    /// What the compiler says, where the packages of this repository are installed.
    pub(crate) fn compile(&self) -> String {
        let tsc = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../node_modules/.bin/tsc");
        if !tsc.exists() || cfg!(windows) || !self.has("tsconfig.json") {
            return String::new();
        }
        text(&Command::new(tsc).current_dir(&self.root).args(["-p", "."]).output().unwrap())
    }

    pub(crate) fn links(&self) -> String {
        let tables = "SELECT path, content_hash, '', '' FROM files
            UNION ALL SELECT file_path, source, resolved_path, line_number FROM imports
            UNION ALL SELECT file_path, re_export_source, re_export_resolved_path, name FROM exports
            UNION ALL SELECT file_path, source_text, resolved_path, line_start FROM dynamic_imports
            UNION ALL SELECT from_path, to_path, kind, '' FROM dependencies ORDER BY 1, 2, 3, 4";
        let output = self.run(&["query", "--json", tables]);
        assert!(output.status.success(), "{}", text(&output));
        String::from_utf8(output.stdout).unwrap()
    }

    pub(crate) fn json(&self, args: &[&str]) -> Value {
        let output = self.run(args);
        let answer = serde_json::from_slice(&output.stdout);
        answer.unwrap_or_else(|_| panic!("{args:?}: {}", text(&output)))
    }
}

pub(crate) fn tsconfig(options: &str) -> String {
    format!("{{ \"compilerOptions\": {{ {STRICT}, {options} }} }}\n")
}

pub(crate) fn git(project: &Project, args: &[&str]) -> String {
    let output = Command::new("git")
        .args(["-c", "user.name=a", "-c", "user.email=a@b.c", "-c", "commit.gpgsign=false"])
        .args(args)
        .current_dir(&project.root)
        .output()
        .unwrap();
    assert!(output.status.success(), "{args:?}: {}", text(&output));
    String::from_utf8(output.stdout).unwrap()
}
