use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;

use codemap_disk::Notes;

/// With fewer, starting the threads takes longer than the work.
const WORTH_THREADS: usize = 64;
const AT_ONCE: usize = 32;

/// Looks at many files at once. The results have the order of the items.
pub(crate) fn map<T: Sync, R: Send>(items: &[T], look: impl Fn(&T) -> R + Sync) -> Vec<R> {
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
    // Each thread notes for itself what it looks at on the disk.
    let is_noting = codemap_disk::is_noting();
    let work = || if is_noting { codemap_disk::noting(work) } else { (work(), Notes::default()) };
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
        codemap_disk::add(notes);
    }
    pieces.sort_unstable_by_key(|&(start, _)| start);
    pieces.into_iter().flat_map(|(_, results)| results).collect()
}

#[cfg(test)]
mod tests {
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
