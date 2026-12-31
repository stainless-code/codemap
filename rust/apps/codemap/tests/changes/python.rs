//! What `changes` says about Python.

use serde_json::Value;

use crate::repository::Project;

const MODULE: &str = "\"\"\"Mail.\"\"\"\n\nRETRIES = 3\n\n\ndef send(to):\n    \"\"\"Sends it.\"\"\"\n    return to\n\n\ndef old(to):\n    return to\n\n\nclass Box:\n    def __init__(self, size):\n        self.size = size\n\n    def fill(self, what):\n        return what\n";
const MAIN: &str = "from app.mail import RETRIES, Box, old, send\n\n\ndef main():\n    send(RETRIES)\n    old(1)\n    return Box(1).fill(2)\n";

fn project() -> Project {
    Project::new(&[
        (".codemap/config.json", "{ \"python\": true }"),
        ("app/__init__.py", ""),
        ("app/mail.py", MODULE),
        ("app/main.py", MAIN),
        (
            "tests/test_mail.py",
            "from app.mail import send\n\n\ndef test_send():\n    assert send(1)\n",
        ),
    ])
}

fn facts(project: &Project) -> Value {
    serde_json::from_str(&project.codemap(&["changes", "--base", "HEAD", "--json"]).out).unwrap()
}

/// `changed send`, in the order of the answer.
fn kinds(facts: &Value) -> Vec<String> {
    let changes = facts["list"].as_array().unwrap();
    let text = |value: &Value| value.as_str().unwrap().to_owned();
    changes.iter().map(|one| format!("{} {}", text(&one["change"]), text(&one["name"]))).collect()
}

#[test]
fn only_what_changes_the_code_is_a_change() {
    let project = project();
    let same = MODULE.replace("return what", "return what  # all").replace("Sends it.", "Sends.");
    project.write(&[("app/mail.py", &format!("import os\n\n{same}"))]);
    let found = project.codemap(&["changes", "--base", "HEAD"]).out;
    assert!(found.contains("1 file: 1 compared"), "{found}");
    assert_eq!(kinds(&facts(&project)), [""; 0], "{found}");
}

#[test]
fn functions_methods_and_constants_of_python_are_compared() {
    let project = project();
    let now = MODULE
        .replace("RETRIES = 3", "RETRIES = 4")
        .replace("def send(to):", "def send(to, soon=False):")
        .replace("return what", "return [what]")
        .replace("def old(to):\n    return to\n", "def fresh():\n    return 1\n");
    project.write(&[("app/mail.py", &now)]);
    let mut found = kinds(&facts(&project));
    found.sort_unstable();
    assert_eq!(
        found,
        ["added fresh", "changed Box.fill", "changed RETRIES", "changed send", "removed old"]
    );
    let text = project.codemap(&["changes", "--base", "HEAD"]).out;
    for expected in [
        "**`send`** function `app/mail.py:6`: changed, other signature; used in 1 unchanged file: `app/main.py:5`",
        "used in 1 test file: `tests/test_mail.py`",
        "**`old`** function `app/mail.py:11`: removed; was used in 1 unchanged file: `app/main.py:6`",
        "`old` is no longer exported by `app/mail.py`, but still imported by `app/main.py`",
    ] {
        assert!(text.contains(expected), "{expected}\n{text}");
    }
}

#[test]
fn a_function_that_loses_its_last_use_is_named() {
    let project = project();
    project.write(&[("app/main.py", &MAIN.replace("    old(1)\n", "").replace("old, ", ""))]);
    let text = project.codemap(&["changes", "--base", "HEAD"]).out;
    assert!(text.contains("Lost the last use"), "{text}");
    assert!(text.contains("`old`"), "{text}");
}

#[test]
fn a_moved_function_is_the_same_one() {
    let project = project();
    let moved = "def old(to):\n    return to\n";
    project.write(&[
        ("app/mail.py", &MODULE.replace(moved, "")),
        ("app/post.py", moved),
        ("app/main.py", &MAIN.replace("Box, old, send", "Box, send\nfrom app.post import old")),
    ]);
    let found = kinds(&facts(&project));
    assert!(found.contains(&"moved old".to_owned()), "{found:?}");
}

#[test]
fn a_function_that_its_own_file_still_calls_is_named() {
    let files = |mail: &str| {
        format!(
            "from base import Outside\n\n\n{mail}def use():\n    return gone()\n\n\nclass Box:\n    def fill(self):\n        return self.left() + self.stays()\n\n    def stays(self):\n        return 1\n"
        )
    };
    let gone = "def gone():\n    return 1\n\n\n";
    let left = "\n    def left(self):\n        return 1\n";
    let project = Project::new(&[
        (".codemap/config.json", "{ \"python\": true }"),
        ("mail.py", &format!("{}{left}", files(gone))),
    ]);
    project.write(&[("mail.py", &files(""))]);
    let text = project.codemap(&["changes", "--base", "HEAD"]).out;
    for expected in [
        "- `gone` is removed, but still called in `mail.py:5`",
        "- `Box.left` is removed, but still called in `mail.py:10`",
    ] {
        assert!(text.contains(expected), "{expected}\n{text}");
    }
    assert!(!text.contains("`Box.stays`"), "{text}");
}

/// Taking away an override is everyday work, and the call then runs the method of the
/// library.
#[test]
fn a_method_that_a_library_may_have_too_is_not_missed() {
    let files = |save: &str, attribute: &str| {
        let own = format!("{save}    def run(self):\n        self.save()\n");
        format!(
            "from outside import Base\n\n\nclass Above(Base):\n{own}\n\nclass Below(Above):\n    x = 1\n{own}\n\nclass Plain(object):\n{own}\n\nclass Any:\n    def __getattr__(self, name):\n        return print\n\n{own}\n\nclass Given:\n    def __init__(self, save):\n{attribute}\n{own}"
        )
    };
    let save = "    def save(self):\n        return 1\n\n";
    let attribute = "        self.save = save\n";
    let project = Project::new(&[
        (".codemap/config.json", "{ \"python\": true }"),
        ("mail.py", &files(save, attribute)),
    ]);
    project.write(&[("mail.py", &files("", attribute))]);
    let text = project.codemap(&["changes", "--base", "HEAD"]).out;
    let lines: Vec<&str> = text.split('\n').filter(|line| line.contains("still called")).collect();
    assert_eq!(
        lines,
        [
            "- `Above.save` is removed, but still called in `mail.py:6`, unless `Base` has it",
            "- `Below.save` is removed, but still called in `mail.py:12`, unless `Base` has it",
            "- `Plain.save` is removed, but still called in `mail.py:17`",
        ],
        "{text}"
    );
}
