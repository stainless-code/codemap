//! `codemap ingest-coverage`

use std::path::Path;
use std::process::ExitCode;
use std::time::Duration;

use codemap_coverage::{Request, Summary, ingest};
use codemap_index::check_database;
use codemap_project::config::Overrides;
use codemap_project::{Refusal, TypedPaths};
use codemap_text::js;

use crate::Project;
use crate::output::{fail, print};

/// For another program that writes the index.
const LONGEST_WAIT: Duration = Duration::from_secs(5);

const USAGE: &str = r#"Usage: codemap ingest-coverage <path> [--runtime] [--json]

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

Paths inside a report are matched as project-relative, repository-relative
(when the project is a folder in its repository), or absolute inside the
project. Files that are not in the index count as unmatched_files. Build
the index first (`codemap`); ingest refuses without one.

Examples:
  codemap ingest-coverage coverage/coverage-final.json
  codemap ingest-coverage coverage/lcov.info
  codemap ingest-coverage coverage --json
  NODE_V8_COVERAGE=.cov bun test
  codemap ingest-coverage .cov --runtime --json
"#;

pub(crate) fn run(project: &Project) -> Result<ExitCode, Refusal> {
    let args = &project.args.rest[1..];
    if args.iter().any(|arg| matches!(&**arg, "--help" | "-h")) {
        print(USAGE);
        return Ok(ExitCode::SUCCESS);
    }
    let Asked { path, as_json, is_runtime } = read(args)?;
    Ok(match answer(project, path, is_runtime) {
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
}

fn read(args: &[String]) -> Result<Asked<'_>, Refusal> {
    const FOR_HELP: &str = "Run `codemap ingest-coverage --help` for usage.";
    let refuse = |reason: String| Err(Refusal(format!("codemap ingest-coverage: {reason}")));
    let (mut path, mut as_json, mut is_runtime) = (None, false, false);
    for arg in args {
        match &**arg {
            "--json" => as_json = true,
            "--runtime" => is_runtime = true,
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
        Some(path) => Ok(Asked { path, as_json, is_runtime }),
        None => refuse(format!("missing <path>. {FOR_HELP}")),
    }
}

fn answer(project: &Project, path: &str, is_runtime: bool) -> Result<Summary, Refusal> {
    let config = project.config(&Overrides::default())?;
    let path: &Path = &TypedPaths::new(&project.root).to_open(path);
    if !config.database.exists() {
        return Err(codemap_coverage::no_index(&config.root));
    }
    check_database(&config).map_err(|problem| Refusal(problem.to_string()))?;
    let sql = |error| Refusal(codemap_db::message(&error));
    let mut db = codemap_db::open(&config.database).map_err(sql)?;
    db.busy_timeout(LONGEST_WAIT).map_err(sql)?;
    ingest(&mut db, &config.root, &Request { path, is_runtime, is_confined: false })
}

fn show(summary: &Summary) {
    let Summary { ingested, skipped, changed_files, pruned_orphans, format, source } = summary;
    print(format!("# ingest-coverage format={} source={}", format.name(), source.display()));
    print(format!("  ingested: {} functions / {} files", ingested.symbols, ingested.files));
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
    if ingested.files == 0 {
        print(
            "  nothing ingested: no file in this report belongs to the project. Report paths are matched as project-relative, repository-relative, or absolute inside the project.",
        );
    }
}
