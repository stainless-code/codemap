//! Tests of pytest and unittest.

use ruff_python_ast::{Decorator, Expr, Stmt, StmtClassDef, StmtFunctionDef};
use ruff_text_size::Ranged;

use crate::walk::{AroundKind, FileKind, Walk};
use codemap_facts::Suite;

/// Classes of unittest, Django and its REST framework, which have no test.
const LIBRARY_BASES: [&str; 8] = [
    "APITestCase",
    "APITransactionTestCase",
    "IsolatedAsyncioTestCase",
    "LiveServerTestCase",
    "SimpleTestCase",
    "StaticLiveServerTestCase",
    "TestCase",
    "TransactionTestCase",
];

/// What the file says about its tests.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Tests {
    /// pytest looks for them only in files with certain names, but which ones is
    /// a setting. A file that imports pytest or unittest, or has a test of its
    /// own at the top level, counts too.
    is_unittest: bool,
    has_pytest: bool,
}

impl Tests {
    pub(crate) fn of(body: &[Stmt]) -> Self {
        let mut tests = Self::default();
        for statement in body {
            match statement {
                Stmt::Import(import) => {
                    import.names.iter().for_each(|one| tests.imports(&one.name.id));
                }
                Stmt::ImportFrom(import) => {
                    if let Some(module) = &import.module {
                        tests.imports(&module.id);
                    }
                }
                _ => {}
            }
        }
        tests
    }

    fn imports(&mut self, module: &str) {
        self.has_pytest |= module.split('.').next() == Some("pytest");
        self.is_unittest |= module.split('.').next() == Some("unittest");
    }
}

#[derive(Clone, Copy, Default)]
struct Skipped {
    always: bool,
    sometimes: bool,
}

impl<'a> Walk<'a> {
    /// `test_…` at the top level is one of pytest, in a class one of the class.
    /// Whether pytest runs it.
    pub(crate) fn test(&mut self, function: &StmtFunctionDef, lines: (u32, u32)) -> bool {
        let name = self.text(function.name.range());
        let around = self.innermost();
        let parent = around.suite;
        let is_test = name.starts_with("test")
            && match around.kind {
                AroundKind::Module => self.can_have_tests(),
                AroundKind::Class => parent.is_some(),
                AroundKind::Function => false,
            };
        if !is_test {
            return false;
        }
        let framework = parent.map_or("pytest", |class| self.facts.suites[class].framework);
        self.add_suite(name, lines, false, &function.decorator_list, framework);
        framework == "pytest"
    }

    /// `class TestApi`, or one with a base such as `SimpleTestCase`. One without
    /// a test of its own may get them from its base.
    pub(crate) fn test_class(&mut self, class: &StmtClassDef, lines: (u32, u32)) -> Option<usize> {
        let name = self.text(class.name.range());
        let has_test_base = class.bases().iter().any(|base| {
            let base = self.text(base.range());
            base.rsplit('.').next().unwrap_or(base).ends_with("TestCase")
        });
        let has_tests = class.body.iter().any(|statement| match statement {
            Stmt::FunctionDef(function) => function.name.id.starts_with("test"),
            _ => false,
        });
        // The base of other tests: a library's class gives it none.
        let is_empty_base = !has_tests
            && matches!(class.bases(), [base] if {
                let base = self.text(base.range());
                LIBRARY_BASES.contains(&base.rsplit('.').next().unwrap_or(base))
            });
        let is_test = has_test_base && !is_empty_base || (has_tests && self.can_have_tests());
        if !is_test {
            return None;
        }
        let is_unittest = has_test_base || (self.tests.is_unittest && !self.tests.has_pytest);
        let framework = if is_unittest { "unittest" } else { "pytest" };
        Some(self.add_suite(name, lines, true, &class.decorator_list, framework))
    }

    /// Whether the name of the file, or what it imports, speaks for tests.
    fn can_have_tests(&self) -> bool {
        self.file == FileKind::Test || self.tests.has_pytest || self.tests.is_unittest
    }

    fn add_suite(
        &mut self,
        name: &'a str,
        (line_start, line_end): (u32, u32),
        is_class: bool,
        decorators: &[Decorator],
        framework: &'static str,
    ) -> usize {
        let skipped = self.skipped(decorators);
        self.facts.suites.push(Suite {
            name,
            line_start,
            line_end,
            parent: self.innermost().suite,
            is_class,
            is_skipped: skipped.always,
            is_conditional: skipped.sometimes,
            framework,
        });
        self.facts.suites.len() - 1
    }

    /// `@pytest.mark.skip`, `@unittest.skipIf(…)`, `@skipUnlessDBFeature(…)`
    fn skipped(&self, decorators: &[Decorator]) -> Skipped {
        let mut skipped = Skipped::default();
        for decorator in decorators {
            let (name, _) = self.parts_of(decorator);
            match name.rsplit('.').next().unwrap_or(name) {
                "skip" => skipped.always |= !is_condition(&decorator.expression),
                name if name.starts_with("skip") => skipped.sometimes = true,
                _ => {}
            }
        }
        skipped
    }
}

/// `@skip(False)` skips nothing.
fn is_condition(decorator: &Expr) -> bool {
    let Expr::Call(call) = decorator else { return false };
    matches!(call.arguments.args.first(), Some(Expr::BooleanLiteral(value)) if !value.value)
}

/// `test_api.py`, `api_test.py`, `tests.py`, and all below a folder `tests`.
pub(crate) fn is_test_file(path: &str) -> bool {
    let (folders, name) = path.rsplit_once('/').unwrap_or(("", path));
    let stem = name.split('.').next().unwrap_or(name);
    stem.starts_with("test_")
        || stem.ends_with("_test")
        || matches!(stem, "test" | "tests")
        || folders.split('/').any(|folder| matches!(folder, "test" | "tests"))
}
