//! Threads that look at the disk. Each notes for itself, and hands that over. Whoever
//! starts others below a look keeps an old answer, so `tests/door.rs` refuses them.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;

use crate::{Notes, add, is_noting, noting};

/// With fewer, starting the threads takes longer than the work.
const WORTH_THREADS: usize = 64;
const AT_ONCE: usize = 32;

/// Looks at many files at once. The results have the order of the items.
pub fn map<T: Sync, R: Send>(items: &[T], look: impl Fn(&T) -> R + Sync) -> Vec<R> {
    if items.len() < WORTH_THREADS {
        return items.iter().map(look).collect();
    }
    let threads = thread::available_parallelism().map_or(1, usize::from).min(8);
    let next = AtomicUsize::new(0);
    let work = || {
        let mut done = Vec::new();
        loop {
            let start = next.fetch_add(AT_ONCE, Ordering::Relaxed);
            let Some(rest) = items.get(start..).filter(|rest| !rest.is_empty()) else {
                return done;
            };
            let results: Vec<R> = rest.iter().take(AT_ONCE).map(&look).collect();
            done.push((start, results));
        }
    };
    let is_noted = is_noting();
    let work = || noting_if(is_noted, work);
    let results: Vec<_> = thread::scope(|scope| {
        #[expect(
            clippy::needless_collect,
            reason = "all of them start before the first one is awaited"
        )]
        let running: Vec<_> = (0..threads).map(|_| scope.spawn(work)).collect();
        running.into_iter().map(|one| one.join().expect("looking doesn't panic")).collect()
    });
    let mut pieces: Vec<(usize, Vec<R>)> = Vec::new();
    for (done, notes) in results {
        pieces.extend(done);
        add(notes);
    }
    pieces.sort_unstable_by_key(|&(start, _)| start);
    pieces.into_iter().flat_map(|(_, results)| results).collect()
}

/// Two looks at once, `first` on a thread of its own.
pub fn beside<A: Send, B>(first: impl FnOnce() -> A + Send, second: impl FnOnce() -> B) -> (A, B) {
    let is_noted = is_noting();
    let ((first, notes), second) = thread::scope(|scope| {
        let first = scope.spawn(move || noting_if(is_noted, first));
        let second = second();
        (first.join().expect("looking doesn't panic"), second)
    });
    add(notes);
    (first, second)
}

/// Each thread notes for itself what it looks at on the disk.
fn noting_if<T>(is_noted: bool, look: impl FnOnce() -> T) -> (T, Notes) {
    if is_noted { noting(look) } else { (look(), Notes::default()) }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;
    use std::{fs, thread};

    use crate::{Clock, Remembered, exists, noting};

    /// A server that misses one keeps an old answer.
    #[test]
    fn what_each_thread_looks_at_is_noted() {
        for changed in ["first", "0", "99"] {
            let folder = tempfile::tempdir().unwrap();
            let project = folder.path().join("project");
            fs::create_dir(&project).unwrap();
            // Some disks have a slow clock.
            thread::sleep(Duration::from_millis(20));
            let clock = Clock::read(&folder.path().join("clock")).unwrap();
            let paths: Vec<_> = (0..100).map(|index| project.join(index.to_string())).collect();
            let (_, notes) = noting(|| {
                super::beside(
                    || exists(&project.join("first")),
                    || super::map(&paths, |path| exists(path)),
                )
            });
            let remembered = Remembered::of(notes, clock);
            #[cfg(unix)]
            assert!(remembered.is_some());
            fs::write(project.join(changed), "").unwrap();
            assert!(remembered.is_none_or(|remembered| !remembered.is_same()), "{changed}");
        }
    }

    #[test]
    fn results_keep_the_order_of_the_items() {
        for count in [0, 1, 63, 64, 1000] {
            let items: Vec<usize> = (0..count).collect();
            assert_eq!(
                super::map(&items, |item| item * 2),
                items.iter().map(|item| item * 2).collect::<Vec<_>>()
            );
        }
    }
}
