//! What the documentation of a library describes with the directives of Sphinx:
//! `.. function:: save(it)` below `.. module:: app.tools`, or a whole module with
//! `.. automodule:: app.tools`.

/// A module or something in it, with the line that says so.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Described {
    /// `app.tools.save`, or `app.tools` for the whole module.
    pub(crate) name: String,
    pub(crate) is_whole_module: bool,
    pub(crate) line: u32,
}

pub(crate) fn is_document(path: &str) -> bool {
    matches!(path.rsplit_once('.'), Some((_, "rst" | "txt")))
}

pub(crate) fn described_in(text: &str) -> Vec<Described> {
    let mut found = Vec::new();
    if !text.contains("module::") {
        return found;
    }
    let mut module = "";
    let lines: Vec<&str> = text.lines().collect();
    for (at, line) in lines.iter().enumerate() {
        let Some((kind, argument)) = directive(line) else { continue };
        let line = u32::try_from(at + 1).unwrap_or(u32::MAX);
        match kind {
            "module" | "currentmodule" => module = argument,
            "automodule" => {
                module = argument;
                let options = lines[at + 1..].iter().take_while(|line| !line.trim().is_empty());
                if options.map(|line| line.trim()).any(|line| line.starts_with(":members:")) {
                    found.push(Described {
                        name: argument.to_owned(),
                        is_whole_module: true,
                        line,
                    });
                }
            }
            "function" | "class" | "exception" | "data" | "decorator" | "autofunction"
            | "autoclass" | "autoexception" | "autodata" | "autodecorator"
                if !module.is_empty() =>
            {
                let name = format!("{module}.{argument}");
                found.push(Described { name, is_whole_module: false, line });
            }
            _ => {}
        }
    }
    found
}

/// `function` and `save` in `.. py:function:: save(it)`.
fn directive(line: &str) -> Option<(&str, &str)> {
    let (kind, argument) = line.trim_start().strip_prefix(".. ")?.split_once("::")?;
    let argument = argument.trim_start();
    let argument = argument.strip_prefix("class ").unwrap_or(argument);
    let end = argument.find(|c: char| !(c.is_alphanumeric() || c == '_' || c == '.'));
    let argument = &argument[..end.unwrap_or(argument.len())];
    (!argument.is_empty()).then(|| (kind.trim_start_matches("py:"), argument))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_belongs_to_the_module_above_it() {
        let text = ".. function:: lost()\n\n.. module:: app.tools\n\n.. function:: save(it, *, now=True)\n\n.. py:class:: Store\n\nSee .. function:: x\n\n.. automodule:: app.all\n    :members:\n\n.. automodule:: app.none\n\n.. autoclass:: Two\n";
        let found: Vec<_> = described_in(text)
            .into_iter()
            .map(|one| (one.name, one.is_whole_module, one.line))
            .collect();
        let expected = [
            ("app.tools.save", false, 5),
            ("app.tools.Store", false, 7),
            ("app.all", true, 11),
            ("app.none.Two", false, 16),
        ];
        assert_eq!(found, expected.map(|(name, whole, line)| (name.to_owned(), whole, line)));
    }
}
