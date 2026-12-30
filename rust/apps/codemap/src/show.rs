//! `codemap show <name>`

use std::process::ExitCode;

use codemap_index::Need;
use codemap_part::Question;
use codemap_project::config::Overrides;
use codemap_project::{Refusal, TypedPaths, paths};
use codemap_search::show::{
    Answer, Asked, Invalid, Lookup, Match, read_typed_query, split_member_name,
};
use codemap_text::removed_message;

use crate::Project;
use crate::open::{OpenPart, open_for};
use crate::output::{fail, note, print};

const USAGE: &str = r#"Usage: codemap show <name> [--kind <kind>] [--in <path>] [--source] [--json]
       codemap show --query '<field:value …>' [--print-sql] [--source] [--json]

Look up symbol(s) by exact name and return file_path:line_start-line_end +
signature, with --source also the code. One-step lookup that beats composing
`SELECT … FROM symbols WHERE name = ?` by hand.

Lookup tiers:
  Fast (equality index) — positional <name>, or `name:<Token>` with no
  % wildcard and no other query fields (same rows as exact <name>).
  Slow (broader scan) — `name:` with % as wildcard, multi-field query,
  free-text tokens (name LIKE).

It looks at names only. To find a text in the files, use codemap search <text>.

Field-qualified search (--query):
  kind:<kind>        Exact symbols.kind (function, class, const, …).
  name:<pattern>     Case-sensitive. % stands for any characters: Auth% starts
                     with, %Auth ends with. Without %: the exact name when it
                     is the only field, else any name that contains it. _ is
                     an ordinary character.
  path:<path>        File scope — directory prefix or exact file path.
  in:<glob>          SQLite GLOB on file_path (e.g. in:src/**/*.ts).
  Free text          Unqualified tokens → slow tier: names that contain each.

Args:
  <name>             Exact symbol name (case-sensitive), also Class.method.
                     Omit when using --query.

Flags:
  --query <q>        Field-qualified discovery search (see above).
  --print-sql        With --query, print generated SQL and exit.
  --source           Add the code of each symbol, read from disk. [STALE] marks
                     a file that changed since it was indexed, so the lines may
                     have moved; [MISSING] one that is gone.
  --kind <kind>      Filter by symbols.kind (exact-name mode only).
  --in <path>        Filter by file scope (exact-name mode only).
  --json             Print JSON, always an object with "matches".
  --help, -h         Show this help.

Output (JSON, all cases):
  { "matches": [ {name, kind, file_path, line_start, line_end, signature,
                  name_line, name_column_start, name_column_end, ...}, ... ],
    "disambiguation"?: { "n": <count>, "by_kind": {...}, "files": [...], "hint": "..." } }
With --source each match also has "source", "stale" and "missing".

Examples:
  codemap show runQueryCmd
  codemap show foo --kind function --source
  codemap show --query 'kind:function name:Auth path:src/'
  codemap show --query 'name:"useQuery"' --json
  codemap show --query 'Auth'
  codemap show --query 'kind:function name:foo' --print-sql
"#;

const FOR_HELP: &str = "Run `codemap show --help` for usage.";

#[derive(Default)]
struct Options {
    asked: Asked,
    prints_sql: bool,
    has_source: bool,
    is_json: bool,
}

pub(crate) fn run(project: &Project) -> ExitCode {
    let options = match read(&project.args.rest[1..]) {
        Ok(Some(options)) => options,
        Ok(None) => {
            print(USAGE);
            return ExitCode::SUCCESS;
        }
        Err(problem) => return fail(format!("codemap show: {problem}"), false),
    };
    match answer(project, &options) {
        Ok(code) => code,
        Err(refusal) => fail(refusal, options.is_json),
    }
}

/// Nothing if someone asks for help.
fn read(rest: &[String]) -> Result<Option<Options>, String> {
    let mut options = Options::default();
    let mut left = rest.iter();
    while let Some(arg) = left.next() {
        let asked = &mut options.asked;
        let value = match &**arg {
            "--help" | "-h" => return Ok(None),
            "--json" => {
                options.is_json = true;
                continue;
            }
            "--print-sql" => {
                options.prints_sql = true;
                continue;
            }
            "--source" => {
                options.has_source = true;
                continue;
            }
            "--query" => &mut asked.query,
            "--kind" => &mut asked.kind,
            "--in" => &mut asked.in_path,
            option if option.starts_with('-') => {
                let problem = removed_message(option)
                    .unwrap_or_else(|| format!("unknown option \"{option}\"."));
                return Err(format!("{problem} {FOR_HELP}"));
            }
            _ if asked.name.is_some() => {
                return Err(format!(
                    "unexpected extra argument \"{arg}\". Pass exactly one symbol name or use --query."
                ));
            }
            name => {
                asked.name = Some(name.to_owned());
                continue;
            }
        };
        let Some(given) = left.next().filter(|given| !given.starts_with('-')) else {
            return Err(format!("\"{arg}\" requires a value."));
        };
        *value = Some(given.clone());
    }
    if options.prints_sql && options.asked.query.is_none() {
        return Err("\"--print-sql\" requires --query.".to_owned());
    }
    Ok(Some(options))
}

fn answer(project: &Project, options: &Options) -> Result<ExitCode, Refusal> {
    let root = paths::canonical(&project.root);
    let typed = TypedPaths::new(&root);
    let mut asked = options.asked.clone();
    asked.in_path = asked.in_path.map(|path| typed.in_project(&path));
    asked.query = asked.query.map(|query| read_typed_query(&query, &typed));
    let query = asked.query.clone().unwrap_or_default();
    let lookup = match Lookup::new(asked, &root) {
        Ok(lookup) => lookup,
        // Refused before anything is read, so it isn't JSON.
        Err(problem @ (Invalid::Nothing | Invalid::Both | Invalid::FilterWithQuery)) => {
            return Ok(fail(format!("codemap show: {}", in_options(&problem)), false));
        }
        Err(problem) => {
            project.config(&Overrides::default())?;
            return Err(Refusal(format!("codemap show: {problem}")));
        }
    };
    let config = project.config(&Overrides::default())?;
    if options.prints_sql {
        print(lookup.to_sql());
        return Ok(ExitCode::SUCCESS);
    }
    let need = Need { reader: "codemap show", churn: false, no_update: false };
    let needed = match &lookup {
        Lookup::Name { name, .. } => {
            let name = split_member_name(name).map_or(&**name, |(_, name)| name);
            Question::Mentions(vec![name.to_owned()])
        }
        Lookup::Query(_) => Question::Names,
    };
    let OpenPart { db, .. } = open_for(&config, &need, &needed)?;
    let explain = |error| Refusal(codemap_answers::errors::message(&error));
    let mut answer = lookup.answer(&db).map_err(explain)?;
    if options.has_source {
        answer.add_sources(&db, &config.root).map_err(explain)?;
    }
    let is_empty = answer.matches.is_empty();
    match &lookup {
        Lookup::Name { name, kind, in_path } if is_empty => Err(Refusal(format!(
            "codemap show: {}",
            nothing_named(&answer, name, kind.as_deref(), in_path.as_deref())
        ))),
        Lookup::Query(_) if is_empty && !options.is_json => Err(Refusal(format!(
            "codemap show: no symbols matched --query \"{query}\". Try --print-sql to inspect the generated SQL, or `codemap search <text>` to find a text in the files."
        ))),
        _ => {
            if options.is_json {
                print(serde_json::to_string(&answer).expect("only strings and numbers"));
            } else {
                print_answer(&answer);
            }
            Ok(ExitCode::SUCCESS)
        }
    }
}

/// The words for options, not for the arguments of a server.
fn in_options(problem: &Invalid) -> String {
    match problem {
        Invalid::Nothing => format!("missing <name> or --query. {FOR_HELP}"),
        Invalid::Both => "pass either <name> or --query, not both.".to_owned(),
        Invalid::FilterWithQuery => {
            "--kind / --in apply to exact-name mode only; use kind: / path: / in: inside --query."
                .to_owned()
        }
        Invalid::Query(problem) => problem.clone(),
    }
}

fn nothing_named(answer: &Answer, name: &str, kind: Option<&str>, in_path: Option<&str>) -> String {
    if let Some(note) = &answer.note {
        return note.clone();
    }
    let filters: Vec<_> = [("kind", kind), ("in", in_path)]
        .into_iter()
        .filter_map(|(filter, value)| Some(format!("{filter} = \"{}\"", value?)))
        .collect();
    let filters = if filters.is_empty() {
        String::new()
    } else {
        format!(" (filters: {})", filters.join(", "))
    };
    let quoted = name.replace('\'', "''");
    format!(
        "no symbol named \"{name}\"{filters}. Try `codemap show --query 'name:{quoted}'` or `codemap query --json \"SELECT name, file_path FROM symbols WHERE name LIKE '%{quoted}%'\"` for fuzzy lookup."
    )
}

fn print_answer(answer: &Answer) {
    let blocks: Vec<_> =
        answer.matches.iter().map(|one| block(one, answer.matches.len() > 1)).collect();
    print(blocks.join("\n\n"));
    if let Some(several) = &answer.disambiguation {
        note(format!("\n# {} matches — {}", several.n, several.hint));
    }
    if answer.matches.iter().any(|one| one.source.as_ref().is_some_and(|source| source.stale)) {
        note(
            "\n# [STALE]: the file changed since it was indexed. Run `codemap` to update the index.",
        );
    }
}

fn block(one: &Match, has_others: bool) -> String {
    let Match { file_path, line_start, line_end, signature, .. } = one;
    let is_stale = one.source.as_ref().is_some_and(|source| source.stale);
    let is_missing = one.source.as_ref().is_some_and(|source| source.missing);
    let stale = if is_stale { " [STALE]" } else { "" };
    let missing = if is_missing { " [MISSING]" } else { "" };
    let parent = one.parent_name.as_ref().filter(|name| has_others && !name.is_empty());
    let parent = parent.map_or_else(String::new, |parent| format!(" (in {parent})"));
    let code = one.source.as_ref().and_then(|source| source.text.as_ref());
    let code = code.map_or_else(String::new, |code| format!("\n{code}"));
    format!("{file_path}:{line_start}-{line_end}{stale}{missing}\n  {signature}{parent}{code}")
}
