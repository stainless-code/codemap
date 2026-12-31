//! An agent can move into another worktree while its server stays where it was.
//! About files that aren't in the index, "no test" or "no match" would be wrong
//! and look right.

use std::slice;

use codemap_index::{checkout_without_importers, other_checkout};
use codemap_project::Config;
use codemap_project::git::{self, Kinship};
use codemap_text::js;
use serde_json::Value;

use crate::answer::Failure;

/// The arguments that can name a file or a folder.
const PLACES: [&str; 7] = ["paths", "path", "target", "in", "names", "from", "to"];

fn texts(value: &Value) -> impl Iterator<Item = &str> {
    let all = value.as_array().map_or_else(|| slice::from_ref(value), Vec::as_slice);
    all.iter().filter_map(Value::as_str)
}

/// Every text that can be a path, with the name of its argument.
fn places(args: &Value) -> impl Iterator<Item = (&'static str, &str)> {
    let given = PLACES.iter().filter_map(|name| Some((*name, args.get(name)?)));
    given.flat_map(|(argument, value)| texts(value).map(move |text| (argument, text)))
}

/// The same, with the values for a recipe and the files that `apply` writes.
pub(crate) fn named_paths(args: &Value) -> impl Iterator<Item = &str> {
    let params = args.get("params").and_then(Value::as_object);
    let params = params.into_iter().flat_map(|params| params.values()).flat_map(texts);
    let rows = args.get("rows").and_then(Value::as_array).into_iter().flatten();
    let files = rows.filter_map(|row| row.get("file_path")?.as_str());
    places(args).map(|(_, text)| text).chain(params).chain(files)
}

/// Refuses a path of another checkout, unless its files are in this index.
pub(super) fn refuse(config: &Config, args: &Value) -> Result<(), Failure> {
    for (argument, path) in places(args).filter(|(_, text)| text.contains(['/', '\\'])) {
        // Only `affected` has it.
        let find = if argument == "paths" { checkout_without_importers } else { other_checkout };
        if let Some(checkout) = find(config, path) {
            let help = if git::kinship(&config.root, &checkout) == Kinship::Worktree {
                let root = js::stringify(&checkout.to_string_lossy());
                format!("For the other one, add \"root\": {root} to the arguments.")
            } else {
                let checkout = checkout.display();
                format!(
                    "For the other one, run `codemap --root {checkout} …` in a shell, or start a server there."
                )
            };
            let (checkout, root) = (checkout.display(), config.root.display());
            return Err(Failure::new(
                400,
                format!(
                    "codemap: \"{path}\" belongs to another checkout, {checkout}, which isn't in this index. This answer would be about {root}. {help}"
                ),
            ));
        }
    }
    Ok(())
}
