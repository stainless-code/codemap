//! macOS and Windows report a whole tree, however many folders it has.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use notify::event::ModifyKind;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher, recommended_watcher};

use crate::Bell;
use crate::places::Places;

/// It ends when it is dropped.
pub(crate) type Watching = RecommendedWatcher;

pub(crate) fn watch(places: Arc<Places>, bell: Arc<Bell>) -> Result<Watching, String> {
    let root = places.root.clone();
    // The tree has the others already. Windows wouldn't let anybody rename a folder
    // while one below it is watched for itself.
    let is_outside = |folder: &PathBuf| !folder.starts_with(&root) && folder.is_dir();
    let beside: Vec<_> = places.beside().filter(is_outside).collect();
    let tree = root.clone();
    let on_event = move |event: notify::Result<Event>| match event {
        // The system had more to say than it could hold.
        Ok(event) if event.need_rescan() => bell.ring_for_all(),
        Ok(Event { kind: EventKind::Access(_), .. }) => {}
        Ok(event) => {
            // Windows also reports the folder of a file that comes or goes, even
            // if Git ignores the file. A folder with another name isn't `Any`.
            let may_be_only_a_folder =
                cfg!(windows) && event.kind == EventKind::Modify(ModifyKind::Any);
            let counts =
                |path: &&Path| places.matters(path) && !(may_be_only_a_folder && path.is_dir());
            event.paths.iter().map(|path| &**path).filter(counts).for_each(|path| bell.ring(path));
        }
        // Windows says so of a folder beside it that somebody deletes. The tree is
        // still watched.
        Err(error) if !error.paths.is_empty() && !error.paths.contains(&tree) => {}
        Err(error) => bell.fail(error.to_string()),
    };
    let mut watcher = recommended_watcher(on_event).map_err(|error| error.to_string())?;
    watcher.watch(&root, RecursiveMode::Recursive).map_err(|error| error.to_string())?;
    for folder in beside {
        // Without them, only the next question notices.
        drop(watcher.watch(&folder, RecursiveMode::NonRecursive));
    }
    Ok(watcher)
}
