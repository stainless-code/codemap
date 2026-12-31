//! `codemap move a.ts#name b.ts`, with the compiler before and after it.

use serde_json::Value;

use super::{Project, text, tsconfig};

/// Unused names, types that are imported as values, and names that are hidden by
/// others: the strictest settings that people use.
pub(crate) const STRICTEST: &str = r#""module": "esnext", "moduleResolution": "bundler", "jsx": "preserve", "noUnusedLocals": true, "verbatimModuleSyntax": true, "isolatedModules": true"#;

pub(crate) struct Moved {
    pub(crate) project: Project,
    pub(crate) answer: Value,
}

pub(crate) fn project(files: &[(&str, &str)]) -> Project {
    let config = tsconfig(STRICTEST);
    let project =
        Project::new(&[("tsconfig.json", &*config), ("package.json", r#"{ "type": "module" }"#)]);
    for (path, code) in files {
        project.write(path, code);
    }
    project
}

impl Project {
    pub(crate) fn check_symbol(self, args: &[&str]) -> Moved {
        assert_eq!(self.compile(), "", "before the move");
        let before = self.files();
        let run = |more: &str| self.json(&[&["move"], args, &["--json", more]].concat());
        let mut dry = run("--dry-run");
        assert_eq!(self.files(), before, "a dry run writes nothing");
        let answer = run("--yes");
        assert_eq!(answer["applied"], true, "{answer}");
        for field in ["mode", "applied"] {
            dry[field] = answer[field].clone();
        }
        assert_eq!(dry, answer, "a dry run says the same");
        let updated = self.links();
        assert!(self.run(&["--full"]).status.success());
        assert_eq!(updated, self.links(), "an updated index is a new one");
        let texts: Vec<_> = self
            .files()
            .into_iter()
            .map(|(path, text)| (path, String::from_utf8(text).unwrap()))
            .collect();
        assert_eq!(self.compile(), "", "after the move\n{answer}\n{texts:#?}");
        Moved { project: self, answer }
    }

    /// The reason, and nothing was written.
    pub(crate) fn refuses(&self, args: &[&str]) -> String {
        let before = self.files();
        let output = self.run(&[&["move"], args, &["--yes"]].concat());
        assert!(!output.status.success(), "{}", text(&output));
        assert_eq!(self.files(), before);
        let said = text(&output);
        said.trim_ascii_end().rsplit("codemap move: ").next().unwrap().to_owned()
    }
}

impl Moved {
    pub(crate) fn left_alone(&self) -> Vec<String> {
        let left = self.answer["left_alone"].as_array().unwrap().iter();
        left.map(|it| {
            let field = |name: &str| it[name].as_str().unwrap().to_owned();
            format!("{}: {} ({})", field("file_path"), field("text"), field("reason"))
        })
        .collect()
    }
}

pub(crate) fn moved(files: &[(&str, &str)], from: &str, to: &str) -> Project {
    let moved = project(files).check_symbol(&[from, to]);
    assert_eq!(moved.left_alone(), [""; 0]);
    moved.project
}
