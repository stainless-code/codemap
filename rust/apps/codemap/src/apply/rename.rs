//! `codemap rename` is `codemap apply rename-preview`, with a shorter spelling.

use codemap_project::Refusal;
use codemap_recipes::{Values, parse_values};

use super::args::{self, Options};

fn refuse(message: impl std::fmt::Display) -> Refusal {
    Refusal(format!("codemap rename: {message}"))
}

/// What stands behind `rename`.
pub(super) fn read(args: &[String]) -> Result<Options, Refusal> {
    let mut params = Values::new();
    let set = |params: &mut Values, name: &str, value: &str| {
        params.insert(name.to_owned(), value.into());
    };
    let mut names: Vec<&str> = Vec::new();
    let mut for_apply = vec!["rename-preview".to_owned()];
    let mut left = args.iter();
    while let Some(arg) = left.next() {
        let (option, given) = match arg.split_once('=') {
            Some((option, value)) if option.starts_with("--") => (option, Some(value)),
            _ => (arg.as_str(), None),
        };
        let mut value = |what: &str| {
            let value = given.or_else(|| left.next().map(String::as_str));
            let value = value.filter(|value| !value.is_empty() && !value.starts_with('-'));
            value.ok_or_else(|| refuse(format!("\"{option}\" requires {what}.")))
        };
        match option {
            "--params" => parse_values(value("a value (old=…,new=…)")?, &mut params),
            "--define-in" => set(&mut params, "define_in", value("a file path")?),
            "--define-line" => {
                let line = value("a line number")?;
                let is_number =
                    !line.starts_with('0') && line.bytes().all(|byte| byte.is_ascii_digit());
                if !is_number {
                    return Err(refuse("\"--define-line\" requires a line number."));
                }
                set(&mut params, "define_line", line);
            }
            "--in-file" => set(&mut params, "in_file", value("a file or a folder")?),
            "--kind" => set(&mut params, "kind", value("a symbol kind")?),
            "--max-passes" => {
                let passes = value("a positive integer")?;
                for_apply.extend([option.to_owned(), passes.to_owned()]);
            }
            "--commit" => {
                let message = value("a message string")?;
                for_apply.extend([option.to_owned(), message.to_owned()]);
            }
            _ if matches!(
                &**arg,
                "--dry-run" | "--yes" | "--force" | "--json" | "--until-empty"
            ) =>
            {
                for_apply.push(arg.clone());
            }
            _ if arg.starts_with('-') => {
                return Err(refuse(format!(
                    "unknown option \"{arg}\". Run `codemap rename --help` for usage."
                )));
            }
            _ => names.push(arg),
        }
    }
    add_names(&mut params, &names)?;
    Ok(Options { params, ..args::read(&for_apply)? })
}

fn add_names(params: &mut Values, names: &[&str]) -> Result<(), Refusal> {
    if names.iter().any(|name| name.starts_with("old=") || name.starts_with("new=")) {
        return Err(refuse("use --params old=…,new=… instead of positional key=value tokens."));
    }
    let has_both = |params: &Values| params.contains_key("old") && params.contains_key("new");
    let missing = "requires <old> and <new> (or pass old=/new= via --params).";
    match names {
        [] if !has_both(params) => return Err(refuse(missing)),
        [] => {}
        [_, _] if has_both(params) => {
            return Err(refuse("cannot mix --params old=/new= with positional <old> <new>."));
        }
        [old, new] => {
            params.insert("old".to_owned(), (*old).into());
            params.insert("new".to_owned(), (*new).into());
        }
        [_, _, extra, ..] => return Err(refuse(format!("unexpected argument \"{extra}\"."))),
        [extra] if has_both(params) => {
            return Err(refuse(format!("unexpected argument \"{extra}\".")));
        }
        [_] => return Err(refuse(missing)),
    }
    let is_empty = |name: &str| params.get(name).is_some_and(|value| value == "");
    if is_empty("old") || is_empty("new") {
        return Err(refuse("old and new must be non-empty strings."));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::args::Source;
    use super::*;

    fn read_line(line: &str) -> Result<Options, String> {
        read(&line.split(' ').map(str::to_owned).collect::<Vec<_>>()).map_err(|refusal| refusal.0)
    }

    #[test]
    fn becomes_the_recipe() {
        let options = read_line(
            "a b --kind=function --define-in src/x,y.ts --define-line 12 --in-file src --yes --commit m --max-passes=4",
        )
        .unwrap();
        assert_eq!(options.source, Source::Recipe("rename-preview".to_owned()));
        for (name, value) in [
            ("old", "a"),
            ("new", "b"),
            ("kind", "function"),
            ("define_in", "src/x,y.ts"),
            ("define_line", "12"),
            ("in_file", "src"),
        ] {
            assert_eq!(options.params[name], value);
        }
        assert!(options.is_agreed);
        assert_eq!((options.max_passes, options.commit.as_deref()), (4, Some("m")));
        assert_eq!(read_line("--params old=a,new=b").unwrap().params["new"], "b");
    }

    #[test]
    fn says_what_is_wrong() {
        let missing = "requires <old> and <new> (or pass old=/new= via --params).";
        for (line, problem) in [
            ("a", missing),
            ("--json", missing),
            ("a --params old=b", missing),
            ("a b c", "unexpected argument \"c\"."),
            ("c --params old=a,new=b", "unexpected argument \"c\"."),
            ("old=a new=b", "use --params old=…,new=… instead of positional key=value tokens."),
            (
                "a b --params old=a,new=b",
                "cannot mix --params old=/new= with positional <old> <new>.",
            ),
            ("--params old=,new=b", "old and new must be non-empty strings."),
            ("a b --define-line 0", "\"--define-line\" requires a line number."),
            ("a b --define-line x", "\"--define-line\" requires a line number."),
            ("a b --define-in", "\"--define-in\" requires a file path."),
            ("a b --kind= --yes", "\"--kind\" requires a symbol kind."),
            ("a b --rows x", "unknown option \"--rows\". Run `codemap rename --help` for usage."),
        ] {
            assert_eq!(
                read_line(line).unwrap_err(),
                format!("codemap rename: {problem}"),
                "{line}"
            );
        }
    }
}
