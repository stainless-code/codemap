//! macOS and Windows report a whole tree, however many folders it has.

use std::path::Path;
use std::sync::Arc;

use notify::{Event, EventKind, RecursiveMode, Watcher, recommended_watcher};

use crate::Bell;
use crate::places::Places;

pub(crate) fn watch(places: Arc<Places>, bell: Arc<Bell>) -> Result<(), String> {
    let root = places.root.clone();
    let beside: Vec<_> = places.beside().filter(|folder| folder.is_dir()).collect();
    let on_event = move |event: notify::Result<Event>| match event {
        // The system had more to say than it could hold.
        Ok(event) if event.need_rescan() => bell.ring_for_all(),
        Ok(Event { kind: EventKind::Access(_), .. }) => {}
        Ok(event) => {
            let paths = event.paths.iter().map(|path| &**path);
            paths.filter(|path: &&Path| places.matters(path)).for_each(|path| bell.ring(path));
        }
        Err(error) => bell.fail(error.to_string()),
    };
    let watcher = recommended_watcher(on_event).map_err(|error| error.to_string())?;
    // It ends when it is dropped.
    let watcher = Box::leak(Box::new(watcher));
    watcher.watch(&root, RecursiveMode::Recursive).map_err(|error| error.to_string())?;
    for folder in beside {
        // Without them, only the next question notices.
        drop(watcher.watch(&folder, RecursiveMode::NonRecursive));
    }
    Ok(())
}
