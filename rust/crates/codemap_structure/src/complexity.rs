//! How many ways lead through a function, and how hard it is to follow.

#[derive(Debug, Default)]
pub(crate) struct Complexity {
    /// Ways through it, without the first.
    pub(crate) branches: u32,
    pub(crate) cognitive: u32,
    pub(crate) deepest: u32,
    depth: u32,
}

impl Complexity {
    /// An `if`, a loop and so on: the deeper it is, the harder to follow.
    pub(crate) fn structure(&mut self) {
        self.cognitive += 1 + self.depth;
    }

    pub(crate) fn enter(&mut self) {
        self.depth += 1;
        self.deepest = self.deepest.max(self.depth);
    }

    pub(crate) fn leave(&mut self) {
        self.depth -= 1;
    }
}
