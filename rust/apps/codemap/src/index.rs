use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use std::process::ExitCode;

use codemap_impact::wrong_test_reads;
use codemap_index::{Line, Need, is_indexed, is_known_extension, run_files, run_full, run_update};
use codemap_project::{Config, DiskSpelling, Refusal, TypedPaths, git, paths};

use codemap_query::wrong_patterns;

use crate::Project;
use crate::args::{self, IndexOptions, Run, refusal};
use crate::open::find_index;
use crate::output::{note, print};

pub(crate) fn run(project: &Project) -> Result<ExitCode, Refusal> {
    let IndexOptions { overrides, measures, run } = args::read_index_options(&project.args.rest)?;
    let config = project.config(&overrides)?;
    let mut report = |line| match line {
        Line::Result(line) => print(line),
        Line::Note(line) | Line::Detail(line) => note(line),
    };
    let done = match run {
        Run::Update => run_update(&config, measures, &mut report),
        Run::Full => run_full(&config, measures, &mut report),
        Run::Files(typed) => match choose(&config, &typed)? {
            Some(files) => run_files(&config, &files, &mut report),
            None => Ok(()),
        },
    };
    done.map_err(|problem| Refusal(problem.to_string()))?;
    check_patterns(&config)?;
    Ok(ExitCode::SUCCESS)
}

/// Who has just written a config runs this command, and a pattern with a typo
/// never finds anything.
fn check_patterns(config: &Config) -> Result<(), Refusal> {
    let has_rules = !(config.boundaries.is_empty() && config.rules.is_empty());
    if has_rules || !config.entry_files.is_empty() {
        let need = Need { reader: "codemap", churn: false, no_update: true };
        let db = find_index(config, &need)?.db;
        let wrong = wrong_patterns(&db)
            .map_err(|error| Refusal(codemap_answers::errors::message(&error)))?;
        wrong.iter().for_each(note);
    }
    wrong_test_reads(&config.root, &config.test_reads).iter().for_each(note);
    Ok(())
}

/// The files that somebody named, as paths below the project. Also those that
/// are gone, if the index has them. Nothing if none is left.
fn choose(config: &Config, typed: &[String]) -> Result<Option<Vec<String>>, Refusal> {
    let root = &config.root;
    let typed_paths = TypedPaths::new(root);
    let spelling = DiskSpelling::of(root);
    let mut wrong = Vec::new();
    let mut named = Vec::new();
    for typed in typed {
        let typed = typed_paths.in_project(typed);
        let path = paths::in_project(root, &typed);
        if path.is_empty() || path == ".." || path.starts_with("../") {
            wrong.push(format!("\"{typed}\" is not a file inside the project {}", root.display()));
            continue;
        }
        let path = spelling.as_ref().map_or_else(|| path.clone(), |disk| disk.spell(&path));
        // With a slash at the end, only a folder is there.
        let place = if typed.ends_with('/') { format!("{path}/") } else { path.clone() };
        match fs::metadata(root.join(place)) {
            Ok(found) if found.is_dir() => {
                wrong
                    .push(format!("\"{typed}\" is a folder, not a file. Name the files to index."));
            }
            Err(error) if error.kind() != ErrorKind::NotFound => {
                let reason = error.to_string();
                let reason = reason.split(" (os error").next().unwrap_or_default().to_lowercase();
                wrong.push(format!(
                    "\"{typed}\" can't be read ({reason}). Name the files to index."
                ));
            }
            found => named.push((typed, path, found.is_ok())),
        }
    }
    if !wrong.is_empty() {
        let wrong: Vec<String> = wrong.iter().map(|reason| refusal(reason).0).collect();
        return Err(Refusal(wrong.join("\n")));
    }

    let prefix = git::find_top(root).and_then(|top| paths::below(&top, root)).unwrap_or_default();
    let mut files = Vec::new();
    let mut unmatched = Vec::new();
    let mut outside = 0;
    for (typed, path, is_there) in named {
        if is_there || is_indexed(config, &path) {
            files.push(path);
        } else if is_meant_here(&typed, &prefix) {
            unmatched.push(typed);
        } else {
            outside += 1;
        }
    }
    if outside > 0 {
        note(format!("  --files: skipped {outside} path(s) outside this project"));
    }
    for typed in &unmatched {
        note(format!("  --files: no project file matches \"{typed}\" (skipped)"));
    }
    if files.is_empty() {
        note(if unmatched.is_empty() {
            format!(
                "codemap: --files: none of the paths belongs to the project at {}; nothing was indexed.",
                root.display()
            )
        } else {
            "codemap: --files: nothing was indexed.".to_owned()
        });
        return Ok(None);
    }
    for path in files.iter().filter(|path| !is_known_extension(path, config)) {
        note(format!("  {path}: non-standard extension, indexing as text"));
    }
    Ok(Some(files))
}

/// In a repository with several projects, a path may name a file of another.
fn is_meant_here(typed: &str, prefix: &str) -> bool {
    prefix.is_empty()
        || Path::new(typed).is_absolute()
        || paths::resolve(Path::new(""), typed).starts_with(prefix)
}
