//! A command writes down what its look depended on, so the next one needs none if nothing
//! has changed. Whatever it can't be sure of, it looks at.

#![cfg(unix)]
#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs::{self, Permissions};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread;
use std::time::Duration;

mod world;

use world::{TWO, World, looks_during};

/// With an index and what its look depended on, and a file that counts the looks.
fn indexed() -> (World, PathBuf) {
    let mut world = World::new(&TWO);
    world.commit();
    thread::sleep(Duration::from_millis(30));
    let starts = world.count_git();
    world.files();
    (world, starts)
}

const SEEN: &str = "app/.codemap/index.db.seen";

/// Copies as a person does who wants to keep the times.
fn copy(from: &Path, to: &Path) {
    let done = Command::new("cp").arg("-Rp").args([from, to]).status();
    assert!(done.unwrap().success());
}

#[test]
fn only_the_first_command_looks() {
    let (world, starts) = indexed();
    let first = world.files_as_usual();
    for _ in 0..3 {
        assert_eq!(looks_during(&starts, || assert_eq!(world.files_as_usual(), first)), 0);
    }
    assert_eq!(looks_during(&starts, || drop(world.serve().files())), 0, "a new server");

    world.write("app/src/a.ts", "export const other = 1;\n");
    assert!(looks_during(&starts, || assert_ne!(world.files_as_usual(), first)) > 0);
    // It has looked before its run, so the next one looks after it.
    let now = world.files_as_usual();
    assert_eq!(looks_during(&starts, || assert_eq!(world.files_as_usual(), now)), 0);
    assert_eq!(now, world.files());

    // The look after this one goes by what was known, and reads only the new folder.
    world.write("app/src/new/deep/c.ts", "export const c = 1;\n");
    world.files_as_usual();
    let now = world.files_as_usual();
    assert_eq!(looks_during(&starts, || assert_eq!(world.files_as_usual(), now)), 0);
    world.write("app/src/new/deep/d.ts", "");
    assert!(world.files_as_usual().contains("new/deep/d.ts"));
}

/// A server keeps its variables, and commands don't.
#[test]
fn another_environment_takes_another_look() {
    let (mut world, starts) = indexed();
    let usual = world.variables.clone();
    let home = world.at("other-home");
    fs::create_dir(&home).unwrap();
    let home = home.to_str().unwrap().to_owned();
    for (name, value) in [
        ("GIT_SOMETHING_THAT_NOBODY_KNOWS", "1".to_owned()),
        ("GIT_CONFIG_GLOBAL", "/dev/null".to_owned()),
        ("CODEMAP_SOMETHING", "1".to_owned()),
        ("XDG_CONFIG_HOME", home.clone()),
        ("HOME", home),
    ] {
        world.variables.clone_from(&usual);
        world.files();
        world.variables.push((name, value));
        assert!(looks_during(&starts, || drop(world.files_as_usual())) > 0, "{name}");
        assert_eq!(looks_during(&starts, || drop(world.files_as_usual())), 0, "{name}");
    }
}

/// CI hands tokens to Git in such variables.
#[test]
fn no_value_of_a_variable_lies_on_the_disk() {
    let (mut world, starts) = indexed();
    let token = "a-token-that-nobody-may-read";
    world.variables.push(("GIT_SOMETHING_SECRET", token.to_owned()));
    world.files_as_usual();
    assert_eq!(looks_during(&starts, || drop(world.files_as_usual())), 0, "it is written");
    for entry in fs::read_dir(world.at("app/.codemap")).unwrap() {
        let path = entry.unwrap().path();
        let bytes = fs::read(&path).unwrap_or_default();
        assert!(!String::from_utf8_lossy(&bytes).contains(token), "{}", path.display());
    }
}

#[test]
fn the_rules_of_another_home_count() {
    let (mut world, _) = indexed();
    world.write("other-home/.gitconfig", "[core]\nexcludesFile = ~/ignored\n");
    world.write("other-home/ignored", "new.ts\n");
    world.write("app/src/new.ts", "");
    let with_new = world.files_as_usual();
    let usual = world.variables.clone();
    for _ in 0..3 {
        // It has written down what it saw. The other one only changes the index.
        assert_eq!(world.files_as_usual(), with_new);
        world.variables.push(("HOME", world.at("other-home").to_str().unwrap().to_owned()));
        let without_new = world.files_as_usual();
        assert!(with_new.contains("new.ts") && !without_new.contains("new.ts"));
        world.variables.clone_from(&usual);
        assert_eq!(world.files_as_usual(), with_new);
    }
}

/// With the same times, but another content.
#[test]
fn a_copy_of_the_project_has_no_look_yet() {
    let (world, starts) = indexed();
    let app = world.at("app");
    let away = world.at("away");
    copy(&app, &away);
    // The other one takes its place.
    fs::rename(&app, world.at("before")).unwrap();
    fs::rename(&away, &app).unwrap();
    assert!(world.at(SEEN).exists());
    assert!(looks_during(&starts, || drop(world.files_as_usual())) > 0);
    assert_eq!(world.files_as_usual(), world.files());
}

#[test]
fn an_older_index_has_no_look() {
    let (world, starts) = indexed();
    let state = world.at("app/.codemap");
    let before = world.at("before");
    copy(&state, &before);
    world.write("app/src/a.ts", "export const other = 1;\n");
    let now = world.files();
    world.files_as_usual();
    // Only the index, and then both.
    for names in [&["index.db"][..], &["index.db", "index.db.seen"]] {
        for name in ["index.db-wal", "index.db-shm"] {
            drop(fs::remove_file(state.join(name)));
        }
        for name in names {
            fs::remove_file(state.join(name)).unwrap();
            copy(&before.join(name), &state.join(name));
        }
        assert!(looks_during(&starts, || assert_eq!(world.files_as_usual(), now)) > 0, "{names:?}");
    }
}

/// With the same content, but as another file of the disk.
#[test]
fn neither_file_can_be_replaced_by_its_copy() {
    let (world, starts) = indexed();
    for name in ["index.db", "index.db.seen"] {
        assert_eq!(looks_during(&starts, || drop(world.files_as_usual())), 0);
        let place = world.at("app/.codemap").join(name);
        let copied = world.at("copy");
        copy(&place, &copied);
        fs::rename(copied, place).unwrap();
        assert!(looks_during(&starts, || drop(world.files_as_usual())) > 0, "{name}");
    }
}

/// A look goes by what the one before it knew. Each of these is new since then.
#[test]
fn a_look_after_a_look_finds_what_is_new() {
    let (world, _) = indexed();
    let steps: [&dyn Fn(); 7] = [
        &|| world.write("app/src/extra.ts", ""),
        &|| world.git("app", &["config", "core.excludesFile", "../ignored"]),
        &|| world.write("ignored", "extra.ts\n"),
        &|| world.write("app/.gitignore", "made/\n"),
        // Nobody looks into an ignored folder of a program.
        &|| world.write("app/made/CACHEDIR.TAG", "Signature: 8a477f597d28d172789f06886806bc55"),
        // From here on, Git lists what is in that folder.
        &|| world.write("app/.gitignore", "nothing\n"),
        &|| world.write("app/made/new.ts", ""),
    ];
    for (step, change) in steps.into_iter().enumerate() {
        change();
        for _ in 0..2 {
            thread::sleep(Duration::from_millis(30));
            let answer = world.files_as_usual();
            // Beside, so that the next one goes by the same.
            let [seen, aside] = [SEEN, "aside"].map(|path| world.at(path));
            fs::rename(&seen, &aside).unwrap();
            assert_eq!(answer, world.files_as_usual(), "{step}");
            fs::rename(&aside, &seen).unwrap();
        }
    }
    let last = world.files();
    assert!(last.contains("made/new.ts") && !last.contains("extra.ts"), "{last}");
}

/// The state folder isn't remembered itself, because codemap writes there. What people
/// put below it counts all the same.
#[test]
fn a_new_file_below_the_state_folder_is_found_after_an_edit() {
    let world = World::new(&TWO);
    world.write("app/.codemap/recipes/one.md", "one\n");
    world.commit();
    for step in ["two", "three"] {
        let look = || {
            // The first command makes a run, and the second one writes down its look.
            for _ in 0..2 {
                thread::sleep(Duration::from_millis(30));
                world.files_as_usual();
            }
            thread::sleep(Duration::from_millis(30));
        };
        look();
        world.write("app/src/a.ts", &format!("export const {step} = 1;\n"));
        // It goes by the one before it.
        look();
        world.write(&format!("app/.codemap/recipes/{step}.md"), "new\n");
        assert!(world.files_as_usual().contains(&format!("recipes/{step}.md")), "{step}");
    }
}

/// Somebody else's file must never be able to say that nothing has changed.
#[test]
fn a_state_folder_that_was_checked_in_says_nothing() {
    let (world, starts) = indexed();
    world.git("app", &["add", "-f", ".codemap"]);
    world.git("app", &["commit", "-qm", "with the index"]);
    world.git(".", &["clone", "-q", "app", "clone"]);
    fs::rename(world.at("app"), world.at("before")).unwrap();
    fs::rename(world.at("clone"), world.at("app")).unwrap();
    assert!(world.at(SEEN).exists());
    world.write("app/src/b.ts", "export const other = 1;\n");
    let looks = looks_during(&starts, || {
        assert_eq!(world.files_as_usual().matches("src/b.ts").count(), 1);
    });
    assert!(looks > 0);
    assert_eq!(world.files_as_usual(), world.files());
}

#[test]
fn a_damaged_file_counts_as_none() {
    let (world, starts) = indexed();
    let right = world.files_as_usual();
    let whole = fs::read(world.at(SEEN)).unwrap();
    let damaged = [
        Vec::new(),
        b"codemap".to_vec(),
        whole[..whole.len() / 2].to_vec(),
        whole.iter().map(|byte| byte ^ 1).collect(),
        [&whole[..], b"1"].concat(),
    ];
    for text in damaged {
        // In the same file, which keeps its number.
        fs::write(world.at(SEEN), &text).unwrap();
        let looks = looks_during(&starts, || assert_eq!(world.files_as_usual(), right));
        assert!(looks > 0, "{}", text.len());
    }
    fs::remove_file(world.at(SEEN)).unwrap();
    fs::create_dir(world.at(SEEN)).unwrap();
    assert_eq!(world.files_as_usual(), right);
}

#[test]
fn a_folder_that_nobody_may_write_to_is_no_problem() {
    let (world, _) = indexed();
    let state = world.at("app/.codemap");
    let ask = || {
        let mut command = world.command(env!("CARGO_BIN_EXE_codemap"), "app");
        let done = command.args(["show", "a"]).output().unwrap();
        (done.status.success(), String::from_utf8(done.stderr).unwrap(), done.stdout)
    };
    let usual = ask();
    // SQLite needs its files beside the index.
    let _reader = fs::File::open(state.join("index.db")).unwrap();
    world.forget();
    fs::set_permissions(&state, Permissions::from_mode(0o555)).unwrap();
    // Root may write everywhere, as in many containers.
    let is_root = fs::write(state.join("index.db.codemap-new"), "").is_ok();
    let answer = ask();
    fs::set_permissions(&state, Permissions::from_mode(0o755)).unwrap();
    assert_eq!(answer, usual);
    assert_eq!(world.at(SEEN).exists(), is_root);
}

#[test]
fn commands_at_the_same_time_leave_a_whole_file() {
    let (world, starts) = indexed();
    for round in 0..5 {
        world.write("app/src/a.ts", &format!("export const a = {round};\n"));
        thread::scope(|scope| {
            for _ in 0..6 {
                scope.spawn(|| world.files_as_usual());
            }
        });
        world.files_as_usual();
        let answer = world.files_as_usual();
        assert_eq!(looks_during(&starts, || assert_eq!(world.files_as_usual(), answer)), 0);
        assert_eq!(answer, world.files());
    }
    let left = fs::read_dir(world.at("app/.codemap")).unwrap();
    let left: Vec<_> = left.map(|entry| entry.unwrap().file_name()).collect();
    assert!(!left.iter().any(|name| name.to_string_lossy().contains("-new")), "{left:?}");
}
