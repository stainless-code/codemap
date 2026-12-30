//! An index that is damaged, by a full disk or a computer that stopped, gives
//! way to a new one. Only where codemap has put it itself.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde_json::{Value, json};
use tempfile::TempDir;

struct Project {
    folder: TempDir,
}

type Hurt = fn(&Path);

fn no_database(path: &Path) {
    fs::write(path, "not a sqlite database").unwrap();
}

fn cut_in_half(path: &Path) {
    let file = OpenOptions::new().write(true).open(path).unwrap();
    file.set_len(file.metadata().unwrap().len() / 2).unwrap();
}

/// 4 KB of zeros in each place, counted in pages.
fn zero(path: &Path, places: impl Iterator<Item = u64>) {
    let mut file = OpenOptions::new().write(true).open(path).unwrap();
    for page in places {
        file.seek(SeekFrom::Start(page * 4096)).unwrap();
        file.write_all(&[0; 4096]).unwrap();
    }
}

/// Where a table and its indexes begin, counted in pages.
fn pages_of(database: &Path, table: &str) -> Vec<u64> {
    let db = codemap_db::rusqlite::Connection::open(database).unwrap();
    let sql = "SELECT rootpage - 1 FROM sqlite_schema WHERE tbl_name = ? AND rootpage > 0";
    let mut pages = db.prepare(sql).unwrap();
    pages.query_map([table], |row| row.get(0)).unwrap().map(Result::unwrap).collect()
}

/// In the table that all questions here read.
fn zero_in_the_middle(path: &Path) {
    zero(path, pages_of(path, "symbols").into_iter());
}

fn zero_often(path: &Path) {
    let pages = fs::metadata(path).unwrap().len() / 4096;
    zero(path, (1..pages).step_by(3));
}

const DAMAGES: [(&str, Hurt); 4] = [
    ("no database", no_database),
    ("cut in half", cut_in_half),
    ("zeros in the middle", zero_in_the_middle),
    ("many zeros", zero_often),
];
const FILES: usize = 40;
const MADE_ANEW: &str = "The index was damaged, so codemap makes a new one.";
const GONE: &str = "The damaged index is gone. The next question makes a new one.";
const COUNT: &str = "SELECT count(*) AS n FROM symbols";

impl Project {
    /// With an index and a saved baseline.
    fn new(config: &str) -> Self {
        let project = Self { folder: tempfile::tempdir().unwrap() };
        fs::create_dir_all(project.root().join(".codemap")).unwrap();
        fs::write(project.root().join(".codemap/config.json"), config).unwrap();
        for index in 0..FILES {
            let text = format!("import './m{}';\nexport function f{index}() {{}}\n", index + 1);
            fs::write(project.root().join(format!("m{index}.ts")), text).unwrap();
        }
        assert_eq!(project.codemap(&["--full"]).0, 0);
        assert_eq!(project.codemap(&["query", "--save-baseline", "mine", COUNT]).0, 0);
        project
    }

    fn root(&self) -> PathBuf {
        self.folder.path().join("project")
    }

    fn hurt(database: &Path, hurt: Hurt) {
        for end in ["-wal", "-shm"] {
            drop(fs::remove_file(format!("{}{end}", database.display())));
        }
        hurt(database);
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_codemap"));
        command.current_dir(self.root()).env_remove("CODEMAP_ROOT").env_remove("CODEMAP_STATE_DIR");
        command.args(args);
        command
    }

    /// The exit code, and all that it says.
    fn codemap(&self, args: &[&str]) -> (i32, String) {
        let output = self.command(args).output().unwrap();
        let said = [output.stdout, output.stderr].concat();
        (output.status.code().unwrap(), String::from_utf8(said).unwrap())
    }

    #[track_caller]
    fn assert_answers(&self, what: &str) {
        let (code, said) = self.codemap(&["query", "--json", COUNT]);
        assert_eq!((code, &*said), (0, &*format!("[{{\"n\":{FILES}}}]\n")), "{what}");
    }

    fn index(&self) -> PathBuf {
        self.root().join(".codemap/index.db")
    }

    /// Whether each of two calls of the same server got an answer, and the last text.
    fn ask_mcp(&self, tool: &str, arguments: &Value) -> ([bool; 2], String) {
        let mut server = self
            .command(&["mcp", "--no-watch"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let params = json!({ "name": tool, "arguments": arguments });
        let call = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": params });
        let mut input = server.stdin.take().unwrap();
        let mut output = BufReader::new(server.stdout.take().unwrap());
        let mut answer = String::new();
        let is_answer = [(); 2].map(|()| {
            writeln!(input, "{call}").unwrap();
            answer.clear();
            output.read_line(&mut answer).unwrap();
            serde_json::from_str::<Value>(&answer).unwrap()["result"]["isError"] != true
        });
        drop(input);
        server.wait().unwrap();
        (is_answer, answer)
    }
}

#[test]
fn a_question_makes_a_new_index() {
    for (what, hurt) in DAMAGES {
        for args in
            [&["query", COUNT][..], &["show", "f7"], &["--full"], &[], &["--files", "m1.ts"]]
        {
            let project = Project::new("{}");
            Project::hurt(&project.index(), hurt);
            let (code, said) = project.codemap(args);
            if code == 0 && (what != "zeros in the middle" || said.contains("damaged")) {
                assert!(said.contains(MADE_ANEW), "{what}, {args:?}: {said}");
                assert_eq!(said.matches("damaged").count(), 1, "{what}, {args:?}: {said}");
            } else {
                // A question that reads the one page has no answer, and any other
                // doesn't notice. See the test of that.
                let is_met = said.contains(GONE);
                assert_eq!(code, i32::from(is_met), "{what}, {args:?}: {said}");
                // The first one may meet it, and then the second makes a new index.
                project.codemap(&["query", COUNT]);
                project.codemap(&["query", COUNT]);
            }
            project.assert_answers(&format!("{what}, {args:?}"));
        }
    }
}

#[test]
fn what_can_still_be_read_of_the_saved_is_kept() {
    let mut kept = 0;
    for (what, hurt) in DAMAGES {
        let project = Project::new("{}");
        Project::hurt(&project.index(), hurt);
        let said = project.codemap(&["--full"]).1;
        let is_there = project.codemap(&["query", "--baselines"]).1.contains("mine");
        assert_eq!(is_there, !said.contains("query_baselines"), "{what}: {said}");
        kept += u32::from(is_there);
    }
    assert!((1..4).contains(&kept), "{kept} of 4");
}

#[test]
fn a_server_answers_too() {
    for (what, hurt) in DAMAGES {
        for (tool, arguments) in [
            ("query", json!({ "sql": COUNT })),
            ("show", json!({ "name": "f7" })),
            ("affected", json!({ "paths": ["m1.ts"] })),
            ("affected", json!({ "paths": [] })),
        ] {
            let project = Project::new("{}");
            Project::hurt(&project.index(), hurt);
            let (is_answer, said) = project.ask_mcp(tool, &arguments);
            // Both read the damaged table, and the next call has a new index.
            let may_fail = what == "zeros in the middle" && matches!(tool, "query" | "show");
            assert!(is_answer[0] || may_fail, "{what}, {tool}: {said}");
            assert!(is_answer[1], "{what}, {tool}: {said}");
        }
    }
}

/// It answers from the files, and has no use for the index.
#[test]
fn affected_needs_no_index() {
    for (what, hurt) in DAMAGES {
        let project = Project::new("{}");
        Project::hurt(&project.index(), hurt);
        let (code, said) = project.codemap(&["affected", "m1.ts"]);
        assert_eq!(code, 0, "{what}: {said}");
    }
}

/// The damage is where only the question looks. It can't get an answer, but the
/// next one does.
#[test]
fn damage_that_only_a_question_meets_goes_too() {
    let project = Project::new("{}");
    let params = pages_of(&project.index(), "function_params");
    zero(&project.index(), params.into_iter().take(1));
    let ask =
        || project.codemap(&["query", "SELECT count(*) AS n FROM function_params NOT INDEXED"]);
    let (code, said) = ask();
    assert_eq!(code, 1, "{said}");
    assert!(said.contains("is damaged"), "{said}");
    assert!(said.contains(GONE), "{said}");
    let (code, said) = ask();
    assert_eq!(code, 0, "{said}");
    project.assert_answers("after that");
    assert!(project.codemap(&["query", "--baselines"]).1.contains("mine"));
}

/// Nobody may index there, so the way out is named, and it is one.
#[test]
fn without_automatic_indexing_a_full_run_is_asked_for() {
    for (what, hurt) in DAMAGES {
        let project = Project::new(r#"{ "autoIndex": false }"#);
        Project::hurt(&project.index(), hurt);
        let before = fs::read(project.index()).unwrap();
        for args in [&["show", "f7"][..], &["affected", "m1.ts"]] {
            let (code, said) = project.codemap(args);
            if code != 0 {
                assert!(said.contains("codemap --full"), "{what}, {args:?}: {said}");
            }
            assert_eq!(fs::read(project.index()).unwrap(), before, "{what}, {args:?}");
        }
        assert_eq!(project.codemap(&["--full"]).0, 0, "{what}");
        assert_eq!(project.codemap(&["show", "f7"]).0, 0, "{what}");
    }
}

#[test]
fn a_damaged_file_behind_a_setting_stays() {
    for (what, hurt) in DAMAGES {
        let project = Project::new(r#"{ "databasePath": "../mine.db" }"#);
        let database = project.folder.path().join("mine.db");
        Project::hurt(&database, hurt);
        let before = fs::read(&database).unwrap();
        for args in [&["--full"][..], &["query", COUNT]] {
            let (code, said) = project.codemap(args);
            assert_eq!(code, 1, "{what}, {args:?}: {said}");
            assert!(said.contains("`databasePath`"), "{what}, {args:?}: {said}");
            assert_eq!(fs::read(&database).unwrap(), before, "{what}, {args:?}");
        }
    }
}

#[test]
fn an_empty_log_beside_an_empty_file_is_no_damage() {
    let project = Project::new("{}");
    for end in ["", "-wal"] {
        fs::write(format!("{}{end}", project.index().display()), "").unwrap();
    }
    let (code, said) = project.codemap(&["query", COUNT]);
    assert_eq!(code, 0, "{said}");
    assert!(!said.contains("damaged"), "{said}");
}
