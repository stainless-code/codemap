use codemap_project::Refusal;

pub(super) const FOR_HELP: &str = "Run `codemap apply --help` for usage.";

/// `name=value`, in the order in which they came.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Params(Vec<(String, String)>);

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Source {
    Recipe(String),
    /// A file with rows, or `-` for stdin.
    Rows(String),
}

#[derive(Debug, PartialEq, Eq)]
#[expect(clippy::struct_excessive_bools, reason = "each of them is an option")]
pub(super) struct Options {
    pub(super) source: Source,
    pub(super) params: Params,
    pub(super) is_dry_run: bool,
    pub(super) is_agreed: bool,
    pub(super) is_forced: bool,
    pub(super) is_json: bool,
    pub(super) until_empty: bool,
    pub(super) max_passes: u32,
    pub(super) commit: Option<String>,
}

impl Params {
    pub(super) fn set(&mut self, name: &str, value: &str) {
        match self.0.iter_mut().find(|(known, _)| known == name) {
            Some(known) => value.clone_into(&mut known.1),
            None => self.0.push((name.to_owned(), value.to_owned())),
        }
    }

    pub(super) fn get(&self, name: &str) -> Option<&str> {
        self.0.iter().find(|(known, _)| known == name).map(|(_, value)| value.as_str())
    }

    pub(super) fn names(&self) -> impl Iterator<Item = &str> {
        self.0.iter().map(|(name, _)| name.as_str())
    }

    /// `old=a,new=b`
    pub(super) fn add(&mut self, text: &str) {
        for part in text.split(',') {
            let (name, value) = part.split_once('=').unwrap_or((part, ""));
            if !name.is_empty() {
                self.set(name, value);
            }
        }
    }
}

fn refuse(message: impl std::fmt::Display) -> Refusal {
    Refusal(format!("codemap apply: {message}"))
}

/// What stands behind `apply`.
pub(super) fn read(args: &[String]) -> Result<Options, Refusal> {
    let mut recipe = None;
    let mut rows = None;
    let mut options = Options {
        source: Source::Rows(String::new()),
        params: Params::default(),
        is_dry_run: false,
        is_agreed: false,
        is_forced: false,
        is_json: false,
        until_empty: false,
        max_passes: 10,
        commit: None,
    };
    let mut left = args.iter();
    while let Some(arg) = left.next() {
        match &**arg {
            "--json" => options.is_json = true,
            "--dry-run" => options.is_dry_run = true,
            "--yes" => options.is_agreed = true,
            "--force" => options.is_forced = true,
            "--until-empty" => options.until_empty = true,
            "--rows" => {
                let path = left.next();
                let path = path.ok_or_else(|| refuse("\"--rows\" requires - or a file path."))?;
                rows = Some(path.clone());
            }
            "--max-passes" => {
                let number = left.next().filter(|text| text.bytes().all(|c| c.is_ascii_digit()));
                let number = number.and_then(|text| text.parse().ok()).filter(|passes| *passes > 0);
                options.max_passes = number
                    .ok_or_else(|| refuse("\"--max-passes\" requires a positive integer."))?;
            }
            "--commit" => {
                let message = value(left.next());
                let message =
                    message.ok_or_else(|| refuse("\"--commit\" requires a message string."))?;
                options.commit = Some(message.clone());
            }
            "--params" => {
                let params = value(left.next());
                let params =
                    params.ok_or_else(|| refuse("\"--params\" requires a value (k=v[,k=v])."))?;
                options.params.add(params);
            }
            "--diff-input" => {
                return Err(refuse(format!(
                    "\"--diff-input\" was removed: use `git apply`. {FOR_HELP}"
                )));
            }
            arg if arg.starts_with('-') => {
                return Err(refuse(format!("unknown option \"{arg}\". {FOR_HELP}")));
            }
            arg if recipe.is_some() => {
                return Err(refuse(format!("unexpected extra argument \"{arg}\".")));
            }
            arg => recipe = Some(arg.to_owned()),
        }
    }
    options.source = match (rows, recipe) {
        (None, None) => {
            return Err(refuse(format!("pass <recipe-id> or --rows. {FOR_HELP}")));
        }
        (None, Some(recipe)) => Source::Recipe(recipe),
        (Some(rows), recipe) => {
            let mut misplaced = Vec::from_iter(recipe.map(|_| "<recipe-id>"));
            let only_for_recipes =
                ["--params", "--force", "--until-empty", "--max-passes", "--commit"];
            misplaced
                .extend(only_for_recipes.iter().filter(|name| args.iter().any(|arg| arg == *name)));
            if !misplaced.is_empty() {
                let misplaced = misplaced.join(", ");
                return Err(refuse(format!(
                    "--rows can't be combined with {misplaced}. {FOR_HELP}"
                )));
            }
            Source::Rows(rows)
        }
    };
    if options.is_dry_run && options.is_agreed {
        return Err(refuse("--dry-run and --yes are mutually exclusive."));
    }
    Ok(options)
}

fn value(next: Option<&String>) -> Option<&String> {
    next.filter(|value| !value.is_empty() && !value.starts_with('-'))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_line(line: &str) -> Result<Options, String> {
        read(&line.split(' ').map(str::to_owned).collect::<Vec<_>>()).map_err(|refusal| refusal.0)
    }

    #[test]
    fn reads_all_options() {
        let options = read_line(
            "foo --params a=1,b=x=y --params a=2,,c --yes --force --json --until-empty --max-passes 3 --commit msg",
        )
        .unwrap();
        assert_eq!(options.source, Source::Recipe("foo".to_owned()));
        assert_eq!(options.params.names().collect::<Vec<_>>(), ["a", "b", "c"]);
        assert_eq!(
            ["a", "b", "c", "d"].map(|name| options.params.get(name)),
            [Some("2"), Some("x=y"), Some(""), None]
        );
        assert!(options.is_agreed && options.is_forced && options.is_json && options.until_empty);
        assert_eq!((options.max_passes, options.commit.as_deref()), (3, Some("msg")));
    }

    #[test]
    fn says_what_is_wrong() {
        for (line, problem) in [
            ("--json", "pass <recipe-id> or --rows. Run `codemap apply --help` for usage."),
            ("--rows", "\"--rows\" requires - or a file path."),
            ("foo --max-passes 0", "\"--max-passes\" requires a positive integer."),
            ("foo --max-passes 1.5", "\"--max-passes\" requires a positive integer."),
            ("foo --commit --yes", "\"--commit\" requires a message string."),
            ("foo --params --yes", "\"--params\" requires a value (k=v[,k=v])."),
            ("foo bar", "unexpected extra argument \"bar\"."),
            ("foo --yes --dry-run", "--dry-run and --yes are mutually exclusive."),
            ("foo --x", "unknown option \"--x\". Run `codemap apply --help` for usage."),
            (
                "foo --diff-input -",
                "\"--diff-input\" was removed: use `git apply`. Run `codemap apply --help` for usage.",
            ),
            (
                "foo --rows - --force --max-passes 3",
                "--rows can't be combined with <recipe-id>, --force, --max-passes. Run `codemap apply --help` for usage.",
            ),
        ] {
            assert_eq!(read_line(line).unwrap_err(), format!("codemap apply: {problem}"));
        }
    }
}
