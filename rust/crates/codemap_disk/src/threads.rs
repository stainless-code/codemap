//! Threads that look at the disk. Each notes for itself and hands that over, and each
//! finds the unwritten files and the planned move of whoever starts it. With other
//! threads below a look, a server would keep an old answer, so `tests/door.rs`
//! refuses them.

use std::cmp;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;

use crate::planned::planned_here;
use crate::{Notes, Planned, Unwritten, add, beside, is_noting, noting, unwritten_here};

/// With fewer, starting the threads takes longer than the work.
const WORTH_THREADS: usize = 64;
const AT_ONCE: usize = 32;
/// So many paths for each thread that only asks for times.
const WORTH_A_THREAD: usize = 1024;
/// More threads get in each other's way: for a question in n8n, 8 take 43 ms and 200 ms
/// of the processor, 4 take 47 and 130, and 3 take 54 and 120.
const MOST_FOR_TIMES: usize = 4;

/// Looks at many files at once. The results have the order of the items.
pub fn map<T: Sync, R: Send>(items: &[T], look: impl Fn(&T) -> R + Sync) -> Vec<R> {
    map_on(if items.len() < WORTH_THREADS { 1 } else { 8 }, items, look)
}

/// The same for a look that takes only a few microseconds.
pub(crate) fn map_quick<T: Sync, R: Send>(items: &[T], look: impl Fn(&T) -> R + Sync) -> Vec<R> {
    map_on(items.len().div_ceil(WORTH_A_THREAD).min(MOST_FOR_TIMES), items, look)
}

fn map_on<T: Sync, R: Send>(most: usize, items: &[T], look: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let threads = thread::available_parallelism().map_or(1, usize::from).min(most);
    if threads <= 1 {
        return items.iter().map(look).collect();
    }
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
    let here = Here::now();
    let work = || here.look(work);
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

/// Each thread sorts a part. The sort at the end finds these parts, and only merges.
pub(crate) fn sort<T: Send>(items: &mut [T], order: impl Fn(&T, &T) -> cmp::Ordering + Sync) {
    let part = items.len().div_ceil(MOST_FOR_TIMES).max(WORTH_A_THREAD);
    thread::scope(|scope| {
        for part in items.chunks_mut(part) {
            scope.spawn(|| part.sort_unstable_by(&order));
        }
    });
    items.sort_by(order);
}

/// Two looks at once, `first` on a thread of its own.
pub fn both<A: Send, B>(first: impl FnOnce() -> A + Send, second: impl FnOnce() -> B) -> (A, B) {
    let here = Here::now();
    let ((first, notes), second) = thread::scope(|scope| {
        let first = scope.spawn(move || here.look(first));
        let second = second();
        (first.join().expect("looking doesn't panic"), second)
    });
    add(notes);
    (first, second)
}

/// What another thread has to know of this one.
struct Here {
    is_noting: bool,
    unwritten: Option<Arc<Unwritten>>,
    planned: Option<Arc<Planned>>,
}

impl Here {
    fn now() -> Self {
        Self { is_noting: is_noting(), unwritten: unwritten_here(), planned: planned_here() }
    }

    fn look<T>(&self, look: impl FnOnce() -> T) -> (T, Notes) {
        let look = || match &self.unwritten {
            Some(files) => beside(Arc::clone(files), look),
            None => look(),
        };
        let look = || match &self.planned {
            Some(planned) => planned.look(look),
            None => look(),
        };
        if self.is_noting { noting(look) } else { (look(), Notes::default()) }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Duration;
    use std::{fs, thread};

    use crate::{Clock, Planned, Remembered, Unwritten, beside, exists, noting};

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
                super::both(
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
    fn each_thread_finds_the_unwritten_files() {
        let folder = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(folder.path()).unwrap();
        let read = |_: &str| Ok(Vec::new());
        let files = Unwritten::new(&root, [("a.ts", true)].into_iter(), Box::new(read)).unwrap();
        let file = root.join("a.ts");
        let found = beside(Arc::new(files), || {
            super::both(|| exists(&file), || super::map(&[(); 100], |()| exists(&file)))
        });
        assert_eq!(found, (true, vec![true; 100]));
        assert!(!exists(&file));
    }

    #[test]
    fn each_thread_finds_the_planned_move() {
        let folder = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(folder.path()).unwrap();
        let (old, new) = (root.join("a.ts"), root.join("lib/a.ts"));
        fs::write(&old, "").unwrap();
        let planned = Arc::new(Planned::new(&[(old.clone(), new.clone())], &[]));
        let is_moved = || exists(&new) && !exists(&old);
        let found =
            planned.look(|| super::both(is_moved, || super::map(&[(); 100], |()| is_moved())));
        assert_eq!(found, (true, vec![true; 100]));
        assert!(exists(&old));
    }

    #[test]
    fn many_items_are_sorted() {
        for count in [0, 1, 2000, 10_000] {
            let mut items: Vec<u64> = (0..count).map(|item| item * 7919 % 10_007).collect();
            let mut sorted = items.clone();
            sorted.sort_unstable();
            super::sort(&mut items, u64::cmp);
            assert_eq!(items, sorted);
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
