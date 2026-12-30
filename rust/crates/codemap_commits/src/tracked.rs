use std::path::PathBuf;

use codemap_index::base_folder;
use codemap_project::{Config, Refusal, paths};

use crate::git::{Given, cannot_start, run, top_of};

/// A file of the index, or of the indexes of other commits, that Git tracks.
pub fn find_tracked_index(config: &Config) -> Result<Option<String>, Refusal> {
    let top = top_of(&config.root);
    let mut log = config.database.clone().into_os_string();
    log.push("-wal");
    let own: [PathBuf; 3] = [config.database.clone(), log.into(), base_folder(&config.state_dir)];
    let mut places: Vec<String> = own
        .iter()
        .flat_map(|path: &PathBuf| [path.clone(), paths::canonical(path)])
        .filter_map(|path| paths::below(&top, &path))
        .map(|path| format!(":(literal,icase){path}"))
        .collect();
    if places.is_empty() {
        return Ok(None);
    }
    let mut args = vec!["ls-files".to_owned(), "-z".to_owned(), "--".to_owned()];
    args.append(&mut places);
    let answer = run(&top, &args, Given::default()).map_err(|error| cannot_start(&error))?;
    if !answer.is_success {
        return Err(Refusal(format!("git ls-files failed: {}", answer.stderr)));
    }
    Ok(answer.entries().into_iter().next())
}
