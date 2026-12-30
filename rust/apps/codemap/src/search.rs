//! `codemap search <text>…`

use std::process::ExitCode;

use codemap_project::{Refusal, TypedPaths};
use codemap_search::text::{Answer, Limit, Request, Section, Style, open_index, search, to_text};

use crate::Project;
use crate::output::{fail, has_colors, print};

const USAGE: &str = r#"Usage: codemap search <text>... [options]

Find every line that contains a text, and the function it is in. Reads the
files as they are now, also those that aren't in the index: .env, .vue, .html.
Needs no index and no setup.

Several texts find the lines with any of them. A text is taken as it is; quote
it for your shell. Files that Git ignores and binary files are not searched.
Outside of a Git repository .gitignore isn't read. The last line of the answer
says what else was left out.

Options:
  --regex        The texts are JavaScript regular expressions.
  -i             Any case.
  -w             Whole words only.
  --in <path>    A folder, a file, or a pattern: packages/core, '*.vue',
                 'src/**/*.test.ts'.
  --only <s>     One section: code, tests or other.
  -C <N>         N lines before and after each hit.
  --limit <N>    At most N hits, -1 for all. Without it up to 50 are all
                 shown, and of more hits a short choice.
  --json         JSON with the same hits.
  --help, -h     Show this help.

Order: code, tests, other files, each by path and line. The first hit is not the
most important one. The first line always has the full number, and what isn't
shown is counted per folder.

A text that starts with "-" goes after "--".

Examples:
  codemap search 'Cannot read'
  codemap search localStorage --only code --in packages/core
  codemap search --regex '\bdebounce\('
  codemap search -- --with-tests
"#;

struct Asked {
    request: Request,
    is_json: bool,
}

pub(crate) fn run(project: &Project) -> ExitCode {
    let Asked { request, is_json } = match read(&project.args.rest[1..]) {
        Ok(Some(asked)) => asked,
        Ok(None) => {
            print(USAGE);
            return ExitCode::SUCCESS;
        }
        Err(refusal) => return fail(refusal, false),
    };
    let answer = answer(project, request).map(|(answer, request)| {
        let style = if has_colors() { Style::Colors } else { Style::Plain };
        if is_json {
            serde_json::to_string(&answer).expect("only strings and numbers")
        } else {
            to_text(&answer, &request, style)
        }
    });
    match answer {
        Ok(text) => {
            print(text);
            ExitCode::SUCCESS
        }
        Err(refusal) => fail(format!("codemap search: {refusal}"), is_json),
    }
}

fn answer(project: &Project, mut request: Request) -> Result<(Answer, Request), Refusal> {
    let config = project.config_to_read()?;
    let typed = TypedPaths::new(&config.root);
    request.in_path = request.in_path.map(|path| typed.in_project(&path));
    let index = open_index(&config);
    Ok((search(&config, index.as_ref(), &request)?, request))
}

/// Nothing if someone asks for help.
fn read(rest: &[String]) -> Result<Option<Asked>, Refusal> {
    let refuse = |reason: &str| Err(Refusal(format!("codemap search: {reason}")));
    let mut asked = Asked { request: Request::default(), is_json: false };
    let request = &mut asked.request;
    let mut left = rest.iter();
    while let Some(arg) = left.next() {
        if arg == "--" {
            request.texts.extend(left.cloned());
            break;
        }
        if !arg.starts_with('-') || arg == "-" {
            request.texts.push(arg.clone());
            continue;
        }
        let (option, value) = match arg.split_once('=') {
            Some((option, value)) if arg.starts_with("--") => (option, Some(value)),
            _ => (&**arg, None),
        };
        let mut value = || value.or_else(|| left.next().map(String::as_str));
        match option {
            "--help" | "-h" => return Ok(None),
            "--json" => asked.is_json = true,
            "--regex" => request.regex = true,
            "-i" => request.ignore_case = true,
            "-w" => request.whole_word = true,
            "--in" => match value() {
                Some(path) if !path.is_empty() => request.in_path = Some(path.to_owned()),
                _ => return refuse(r#""--in" needs a folder, file or pattern."#),
            },
            "--only" => match value().and_then(section) {
                Some(section) => request.only = Some(section),
                None => return refuse(r#""--only" needs code, tests or other."#),
            },
            "-C" => match value().and_then(|lines| lines.parse().ok()) {
                Some(lines) => request.context = lines,
                None => return refuse(r#""-C" needs a number of lines."#),
            },
            "--limit" => match value().and_then(limit) {
                Some(limit) => request.limit = limit,
                None => return refuse(r#""--limit" needs a whole number, or -1 for all."#),
            },
            _ => {
                return refuse(&format!(
                    "unknown option \"{option}\". To search for it: codemap search -- '{arg}'. All options: codemap search --help."
                ));
            }
        }
    }
    if request.texts.is_empty() {
        return refuse("what to search for? For example 'Cannot read'.");
    }
    Ok(Some(asked))
}

fn section(name: &str) -> Option<Section> {
    match name {
        "code" => Some(Section::Code),
        "tests" => Some(Section::Tests),
        "other" => Some(Section::Other),
        _ => None,
    }
}

fn limit(number: &str) -> Option<Limit> {
    if number == "-1" { Some(Limit::All) } else { number.parse().ok().map(Limit::Most) }
}
