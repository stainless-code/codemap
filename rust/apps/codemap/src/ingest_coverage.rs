//! `codemap ingest-coverage`

use std::path::Path;
use std::process::ExitCode;
use std::time::Duration;

use codemap_coverage::{Prefix, Request, Summary, ingest};
use codemap_index::check_database;
use codemap_project::config::Overrides;
use codemap_project::{Refusal, TypedPaths};
use codemap_text::js;

use crate::Project;
use crate::output::{fail, print};

/// For another program that writes the index.
const LONGEST_WAIT: Duration = Duration::from_secs(5);

const USAGE: &str = r#"Usage: codemap ingest-coverage <path> [--runtime] [--strip-prefix <folder>] [--json]

Ingest a coverage artifact into the index so structural queries can
compose coverage filters in pure SQL. No test runner is invoked —
codemap reads what `bun test`, `vitest`, `jest`, `c8`, `nyc`,
or Node's V8 protocol already produce.

Args:
  <path>          Path to one of:
                    - coverage-final.json (Istanbul)
                    - lcov.info (LCOV; e.g. `bun test --coverage`)
                    - a directory containing exactly one of the above
                    - a NODE_V8_COVERAGE directory (with --runtime)

Format auto-detected from filename / extension. Errors if a directory
holds both `coverage-final.json` and `lcov.info` (no precedence guess).

Flags:
  --runtime       Treat <path> as a NODE_V8_COVERAGE directory and merge
                  every `coverage-*.json` inside it. Skip files whose
                  `url` isn't `file://` (Node internals, eval). Script
                  URLs that resolve outside the project root are skipped
                  and counted (never read). Local use only — no SaaS
                  aggregation.
  --strip-prefix <folder>
                  For a report of a checkout elsewhere: the folder that its
                  paths start with, such as /home/runner/work/app/app.
                  Codemap finds it by itself when only one folder fits.
  --json          Print the result as JSON. Default: text.
  --help, -h      Show this help.

Output (JSON):
  { "format": "istanbul"|"lcov"|"v8",
    "ingested": { "symbols": N, "files": M },
    "skipped": { "unmatched_files": K, "outside_root": O },
    "pruned_orphans": O }
  "changed_files" names the files that changed after the report was written,
  and "skipped.compiled_files" counts those with the places of compiled code
  and no source map. Both are there only if there are any.
  "counted_from" is the folder of the package that relative paths count from,
  if the report lies in it.
  "stripped_prefix" is the folder that was dropped from the start of the paths.
  "possible_prefixes" lists folders for --strip-prefix, each with how many
  files fit, when it isn't clear which one is right.

Paths inside a report are matched as project-relative, repository-relative
(when the project is a folder in its repository), or absolute inside the
project. In a repository with many packages, those in the report of a package
may count from its folder. If none of them belongs to this checkout, and nearly all of them
are in the index without the folder that they have in common, that folder is
dropped. Files that are not in the index count as unmatched_files. Build
the index first (`codemap`); ingest refuses without one.

Examples:
  codemap ingest-coverage coverage/coverage-final.json
  codemap ingest-coverage coverage/lcov.info
  codemap ingest-coverage coverage --json
  codemap ingest-coverage lcov.info --strip-prefix /home/runner/work/app/app
  NODE_V8_COVERAGE=.cov bun test
  codemap ingest-coverage .cov --runtime --json
"#;

pub(crate) fn run(project: &Project) -> Result<ExitCode, Refusal> {
    let args = &project.args.rest[1..];
    if args.iter().any(|arg| matches!(&**arg, "--help" | "-h")) {
        print(USAGE);
        return Ok(ExitCode::SUCCESS);
    }
    let asked = read(args)?;
    let as_json = asked.as_json;
    Ok(match answer(project, &asked) {
        Ok(summary) if as_json => {
            print(js::stringify(&summary));
            ExitCode::SUCCESS
        }
        Ok(summary) => {
            show(&summary);
            ExitCode::SUCCESS
        }
        Err(refusal) => fail(refusal, as_json),
    })
}

struct Asked<'a> {
    path: &'a str,
    as_json: bool,
    is_runtime: bool,
    strip_prefix: Option<&'a str>,
}

fn read(args: &[String]) -> Result<Asked<'_>, Refusal> {
    const FOR_HELP: &str = "Run `codemap ingest-coverage --help` for usage.";
    let refuse = |reason: String| Err(Refusal(format!("codemap ingest-coverage: {reason}")));
    let (mut path, mut as_json, mut is_runtime, mut strip_prefix) = (None, false, false, None);
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        match &**arg {
            "--json" => as_json = true,
            "--runtime" => is_runtime = true,
            "--strip-prefix" => match args.next().filter(|folder| !folder.is_empty()) {
                Some(folder) => strip_prefix = Some(&**folder),
                None => return refuse(format!("--strip-prefix needs a folder. {FOR_HELP}")),
            },
            option if option.starts_with('-') => {
                return refuse(format!("unknown option \"{option}\". {FOR_HELP}"));
            }
            extra if path.is_some() => {
                return refuse(format!(
                    "unexpected extra argument \"{extra}\". Pass exactly one path."
                ));
            }
            only => path = Some(only),
        }
    }
    match path {
        Some(path) => Ok(Asked { path, as_json, is_runtime, strip_prefix }),
        None => refuse(format!("missing <path>. {FOR_HELP}")),
    }
}

fn answer(project: &Project, asked: &Asked) -> Result<Summary, Refusal> {
    let &Asked { path, is_runtime, strip_prefix, .. } = asked;
    let config = project.config(&Overrides::default())?;
    let path: &Path = &TypedPaths::new(&project.root).to_open(path);
    if !config.database.exists() {
        return Err(codemap_coverage::no_index(&config.root));
    }
    check_database(&config).map_err(|problem| Refusal(problem.to_string()))?;
    let sql = |error| Refusal(codemap_db::message(&error));
    let mut db = codemap_db::open(&config.database).map_err(sql)?;
    db.busy_timeout(LONGEST_WAIT).map_err(sql)?;
    ingest(&mut db, &config.root, &Request { path, is_runtime, is_confined: false, strip_prefix })
}

fn show(summary: &Summary) {
    let Summary { ingested, skipped, changed_files, pruned_orphans, format, source, .. } = summary;
    print(format!("# ingest-coverage format={} source={}", format.name(), source.display()));
    print(format!("  ingested: {} functions / {} files", ingested.symbols, ingested.files));
    if !summary.counted_from.is_empty() {
        print(format!(
            "  paths:    counted from {}, because the report lies there",
            summary.counted_from
        ));
    }
    if let Some(prefix) = &summary.stripped_prefix {
        print(format!(
            "  elsewhere: {prefix} was dropped from the start of the paths, and {} of {} files are in the index",
            ingested.files,
            ingested.files + skipped.unmatched_files
        ));
    }
    if skipped.outside_root > 0 {
        print(format!(
            "  skipped:  {} payload-named file(s) outside the project root — refused before any read",
            skipped.outside_root
        ));
    }
    let not_indexed = skipped.unmatched_files - skipped.outside_root;
    if not_indexed > 0 {
        print(format!("  skipped:  {not_indexed} file(s) that are not in the index"));
    }
    if skipped.compiled_files > 0 {
        print(format!(
            "  skipped:  {} file(s) with the places of compiled code, and no source map that leads to the source",
            skipped.compiled_files
        ));
    }
    if let Some(first) = changed_files.first() {
        print(format!(
            "  outdated: {} file(s) changed after the report was written, such as {first}. Its lines may belong to other functions now. Run the tests with coverage again.",
            changed_files.len()
        ));
    }
    if *pruned_orphans > 0 {
        print(format!(
            "  pruned:   {pruned_orphans} orphan row(s) for files no longer in the index"
        ));
    }
    if let Some(first) = summary.possible_prefixes.first() {
        let folder = |Prefix { prefix, files }: &Prefix| {
            let files =
                if *files == 1 { "1 file is".to_owned() } else { format!("{files} files are") };
            format!("{prefix} ({files} in the index)")
        };
        let folders: Vec<String> = summary.possible_prefixes.iter().map(folder).collect();
        print(format!(
            "  elsewhere: the paths seem to be those of another checkout, in {}. To load them, name its folder: --strip-prefix {}",
            folders.join(", or "),
            first.prefix
        ));
    } else if ingested.files == 0 {
        print(
            "  nothing ingested: no file in this report belongs to the project. Report paths are matched as project-relative, repository-relative, or absolute inside the project. For a report from elsewhere, name the start of its paths with --strip-prefix <folder>.",
        );
    }
}
