//! What code in Python means to somebody who only reads it.

/// Decorators that give back what they get, or another function for it, and keep
/// nothing. Any other one may note the function somewhere.
pub const PLAIN_DECORATORS: [&str; 25] = [
    "abstractmethod",
    "asynccontextmanager",
    "cache",
    "cached",
    "cached_property",
    "classmethod",
    "contextmanager",
    "coroutine",
    "dataclass",
    "define",
    "deprecated",
    "final",
    "fixture",
    "frozen",
    "lru_cache",
    "no_type_check",
    "overload",
    "override",
    "property",
    "runtime_checkable",
    "singledispatch",
    "staticmethod",
    "total_ordering",
    "unique",
    "wraps",
];

/// Without the underscores. Each operator has one with `r` and one with `i` in front too.
const OPERATORS: [&str; 14] = [
    "add", "and", "divmod", "floordiv", "lshift", "matmul", "mod", "mul", "or", "pow", "rshift",
    "sub", "truediv", "xor",
];

/// The other methods that Python, or its own library, calls without their names.
/// <https://docs.python.org/3/reference/datamodel.html#special-method-names>
const SPECIAL_METHODS: [&str; 80] = [
    "abs",
    "aenter",
    "aexit",
    "aiter",
    "anext",
    "annotate",
    "await",
    "bool",
    "buffer",
    "bytes",
    "call",
    "ceil",
    "class_getitem",
    "complex",
    "contains",
    "copy",
    "deepcopy",
    "del",
    "delattr",
    "delete",
    "delitem",
    "dir",
    "enter",
    "eq",
    "exit",
    "float",
    "floor",
    "format",
    "fspath",
    "ge",
    "get",
    "getattr",
    "getattribute",
    "getinitargs",
    "getitem",
    "getnewargs",
    "getnewargs_ex",
    "getstate",
    "gt",
    "hash",
    "index",
    "init",
    "init_subclass",
    "instancecheck",
    "int",
    "invert",
    "iter",
    "le",
    "len",
    "length_hint",
    "lt",
    "missing",
    "mro_entries",
    "ne",
    "neg",
    "new",
    "next",
    "pos",
    "post_init",
    "prepare",
    "reduce",
    "reduce_ex",
    "release_buffer",
    "replace",
    "repr",
    "reversed",
    "round",
    "set",
    "set_name",
    "setattr",
    "setitem",
    "setstate",
    "sizeof",
    "str",
    "subclasscheck",
    "subclasshook",
    "trunc",
    "getformat",
    "setformat",
    "subclasses",
];

/// What a method with two underscores on both sides is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dunder {
    /// `__len__`
    OfPython,
    /// `__rich_repr__`: a package asks for it by this name.
    OfOthers,
}

impl Dunder {
    /// Nothing for any other name.
    pub fn of(name: &str) -> Option<Self> {
        let name = name.strip_prefix("__")?.strip_suffix("__").filter(|name| !name.is_empty())?;
        let is_operator = |name: &str| OPERATORS.contains(&name);
        let is_of_python = SPECIAL_METHODS.contains(&name)
            || is_operator(name)
            || name.strip_prefix(['r', 'i']).is_some_and(is_operator);
        Some(if is_of_python { Self::OfPython } else { Self::OfOthers })
    }
}

/// Whether a word hardly means something else than a name: `ParentApp`, `page_size` and `_find`, but not `remove`, `Name` or `DEBUG`.
pub fn is_distinctive(name: &str) -> bool {
    let inner = name.trim_matches('_');
    if name.starts_with('_') && !name.starts_with("__") && inner.len() > 1 {
        return true;
    }
    let has_upper_inside = inner.chars().skip(1).any(char::is_uppercase);
    inner.contains('_') || has_upper_inside && inner.contains(char::is_lowercase)
}

/// A base class that isn't in the project. What nobody knows can have any member.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OutsideBase {
    /// `ABC`, `Generic` and `Protocol`
    Empty,
    Enum,
    TestCase,
    Unknown,
}

impl OutsideBase {
    /// `source` is the module of the import, `written` the name in the code.
    pub fn of(source: Option<&str>, written: &str) -> Self {
        let name = written.rsplit('.').next().unwrap_or(written);
        match (source, name) {
            (Some("abc"), "ABC")
            | (Some("typing" | "typing_extensions"), "Generic" | "Protocol") => Self::Empty,
            (Some("enum"), "Enum" | "Flag") => Self::Enum,
            (Some("unittest"), "TestCase" | "IsolatedAsyncioTestCase") => Self::TestCase,
            _ => Self::Unknown,
        }
    }

    pub fn may_have(self, member: &str) -> bool {
        #[rustfmt::skip]
        const OF_TEST_CASE: [&str; 28] = [
            "addAsyncCleanup", "addClassCleanup", "addCleanup", "addTypeEqualityFunc", "asyncSetUp",
            "asyncTearDown", "countTestCases", "debug", "defaultTestResult", "doClassCleanups",
            "doCleanups", "enterAsyncContext", "enterClassContext", "enterContext",
            "failureException", "id", "longMessage", "loop_factory", "maxDiff", "run", "setUp",
            "setUpClass", "shortDescription", "skipTest", "subTest", "tearDown", "tearDownClass",
            "fail",
        ];
        match self {
            Self::Empty => matches!(member, "__init_subclass__" | "__class_getitem__"),
            Self::Enum => member.starts_with('_') || matches!(member, "name" | "value"),
            // Of the names with a `_` in front, each version of Python has others.
            Self::TestCase => {
                member.starts_with('_')
                    || member.starts_with("assert")
                    || OF_TEST_CASE.contains(&member)
            }
            Self::Unknown => true,
        }
    }
}

/// `import_module(f"plugins.{name}")`: which modules a name can mean that Python puts
/// together when it runs. The same for the path of a file that it loads.
///
/// As a pattern for `GLOB`, for paths that begin with `/` and have no ending.
/// Nothing if the expression has no fixed name, because it can mean any module.
pub fn load_pattern_of(expression: &str, file: &str) -> Option<String> {
    let name = with_stars(expression)?;
    if name.contains('/') {
        return path_pattern(&name);
    }
    let is_plain = |c: char| c.is_alphanumeric() || matches!(c, '_' | '.' | '*');
    if !name.chars().all(is_plain) {
        return None;
    }
    let path = name.trim_start_matches('.');
    let dots = name.len() - path.len();
    let path = path.replace('.', "/");
    if dots > 0 {
        // From the package of the file.
        let folder = file.rsplitn(dots + 1, '/').nth(dots).unwrap_or_default();
        let slash = if folder.is_empty() { "" } else { "/" };
        return path.contains('*').then(|| format!("{slash}{folder}/{path}"));
    }
    (path.contains('*') && path.contains(char::is_alphanumeric)).then(|| {
        let start = if path.starts_with('*') { "" } else { "*/" };
        format!("{start}{path}")
    })
}

/// `f"{HERE}/plugins/{name}.py"`
fn path_pattern(name: &str) -> Option<String> {
    let is_plain = |c: char| c.is_alphanumeric() || matches!(c, '_' | '-' | '.' | '*' | '/');
    let path = name.strip_suffix(".py").unwrap_or(name).trim_start_matches(['*', '/', '.']);
    let has_name = path.contains(char::is_alphanumeric);
    (has_name && path.contains('*') && path.chars().all(is_plain)).then(|| format!("*/{path}"))
}

/// The text of the expression, with `*` for each part that isn't fixed.
fn with_stars(expression: &str) -> Option<String> {
    let mut name = String::new();
    let mut rest = expression.trim_ascii();
    let mut is_first = true;
    while !rest.is_empty() {
        if !is_first {
            rest = rest.strip_prefix('+')?.trim_ascii_start();
        }
        let part = if let Some((text, after)) = literal(rest) {
            rest = after;
            text
        } else {
            let (value, after) = rest.split_at(rest.find('+').unwrap_or(rest.len()));
            rest = after;
            placeholder(value.trim_ascii()).to_owned()
        };
        // `__package__ + ".a"`, where the dot is there already.
        name.push_str(if name == "." { part.trim_start_matches('.') } else { &part });
        is_first = false;
    }
    Some(name)
}

/// The package of the file, or something that nobody knows.
fn placeholder(expression: &str) -> &'static str {
    if matches!(expression, "__package__" | "__name__") { "." } else { "*" }
}

/// `f"a.{b}"`, `"a.%s" % b` and `"a.{}".format(b)`, and what follows.
fn literal(text: &str) -> Option<(String, &str)> {
    let start = text.find(['"', '\''])?;
    let prefix = &text[..start];
    if !matches!(prefix, "" | "f" | "F" | "r" | "u") {
        return None;
    }
    let quote = text[start..].chars().next()?;
    let (inside, after) = text[start + 1..].split_once(quote)?;
    let after = after.trim_ascii_start();
    if after.starts_with('%') {
        // Its values go on to the end.
        let mut parts = inside.split("%s");
        let first = parts.next()?.to_owned();
        return Some((parts.fold(first, |name, part| name + "*" + part), ""));
    }
    let is_filled = prefix.eq_ignore_ascii_case("f") || after.starts_with(".format(");
    if !is_filled && after.starts_with('.') {
        // `".".join(parts)`
        return Some(("*".to_owned(), &after[after.find('+').unwrap_or(after.len())..]));
    }
    if !is_filled {
        return Some((inside.to_owned(), after));
    }
    let mut name = String::new();
    let mut rest = inside;
    while let Some((before, more)) = rest.split_once('{') {
        let (value, more) = more.split_once('}')?;
        name.push_str(before);
        let value = placeholder(value);
        rest = if value == "." { more.trim_start_matches('.') } else { more };
        name.push_str(value);
    }
    name.push_str(rest);
    Some((name, if after.starts_with('.') { "" } else { after }))
}

/// Names that Python has in every file.
#[rustfmt::skip]
pub const PYTHON_BUILTINS: &[&str] = &[
    "ArithmeticError", "AssertionError", "AttributeError", "BaseException", "BaseExceptionGroup",
    "BlockingIOError", "BrokenPipeError", "BufferError", "BytesWarning", "ChildProcessError",
    "ConnectionAbortedError", "ConnectionError", "ConnectionRefusedError", "ConnectionResetError",
    "DeprecationWarning", "EOFError", "Ellipsis", "EncodingWarning", "EnvironmentError",
    "Exception", "ExceptionGroup", "False", "FileExistsError", "FileNotFoundError",
    "FloatingPointError", "FutureWarning", "GeneratorExit", "IOError", "ImportError",
    "ImportWarning", "IndentationError", "IndexError", "InterruptedError", "IsADirectoryError",
    "KeyError", "KeyboardInterrupt", "LookupError", "MemoryError", "ModuleNotFoundError",
    "NameError", "None", "NotADirectoryError", "NotImplemented", "NotImplementedError", "OSError",
    "OverflowError", "PendingDeprecationWarning", "PermissionError", "ProcessLookupError",
    "PythonFinalizationError", "RecursionError", "ReferenceError", "ResourceWarning",
    "RuntimeError", "RuntimeWarning", "StopAsyncIteration", "StopIteration", "SyntaxError",
    "SyntaxWarning", "SystemError", "SystemExit", "TabError", "TimeoutError", "True", "TypeError",
    "UnboundLocalError", "UnicodeDecodeError", "UnicodeEncodeError", "UnicodeError",
    "UnicodeTranslateError", "UnicodeWarning", "UserWarning", "ValueError", "Warning",
    "WindowsError", "ZeroDivisionError", "__build_class__", "__debug__", "__doc__", "__file__",
    "__import__", "__loader__", "__name__", "__package__", "__path__", "__spec__", "abs", "aiter",
    "all", "anext", "any", "ascii", "bin", "bool", "breakpoint", "bytearray", "bytes", "callable",
    "chr", "classmethod", "compile", "complex", "copyright", "credits", "delattr", "dict", "dir",
    "divmod", "enumerate", "eval", "exec", "exit", "filter", "float", "format", "frozenset",
    "getattr", "globals", "hasattr", "hash", "help", "hex", "id", "input", "int", "isinstance",
    "issubclass", "iter", "len", "license", "list", "locals", "map", "max", "memoryview", "min",
    "next", "object", "oct", "open", "ord", "pow", "print", "property", "quit", "range",
    "reveal_type", "repr", "reversed", "round", "set", "setattr", "slice", "sorted",
    "staticmethod", "str", "sum", "super", "tuple", "type", "vars", "zip",
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_a_base_from_outside_has() {
        for (source, written, member, may_have) in [
            (Some("typing"), "Generic", "__init__", false),
            (Some("typing"), "typing.Protocol", "run", false),
            (Some("asyncio"), "asyncio.Protocol", "run", true),
            (Some("abc"), "ABC", "run", false),
            (Some("enum"), "Enum", "label", false),
            (Some("enum"), "Enum", "__str__", true),
            (Some("unittest"), "TestCase", "make_user", false),
            (Some("unittest"), "unittest.TestCase", "setUp", true),
            (Some("django.test"), "TestCase", "make_user", true),
            (None, "Base", "run", true),
        ] {
            let base = OutsideBase::of(source, written);
            assert_eq!(base.may_have(member), may_have, "{written} {member}");
        }
    }

    #[test]
    fn a_name_that_is_put_together_fits_some_modules() {
        let cases = [
            (r#""%s.formats" % (location % loc)"#, Some("*/formats")),
            (r#"f"{app}.management.commands.{name}""#, Some("*/management/commands/*")),
            (r#"f"plugins.{name}""#, Some("*/plugins/*")),
            (r#""plugins." + name"#, Some("*/plugins/*")),
            (r#""plugins." + ".".join(words)"#, Some("*/plugins/*")),
            (r#"base + ".urls""#, Some("*/urls")),
            ("'{}.models'.format(app)", Some("*/models")),
            (r#"f".{name}""#, Some("/shop/web/*")),
            (r#"f"..{name}""#, Some("/shop/*")),
            (r#"f"{__name__}.{name}""#, Some("/shop/web/*")),
            (r#"__package__ + ".parts." + name"#, Some("/shop/web/parts/*")),
            (r#"f"{HERE}/plugins/{name}.py""#, Some("*/plugins/*")),
            // Any module, or nobody knows.
            (r#"f"{folder}/{name}.py""#, None),
            (r#""%s.%s" % (app, name)"#, None),
            ("name", None),
            ("settings.ENGINE", None),
            (r#"f"{a}.{b}""#, None),
            (r#"names["a"]"#, None),
            (r#"".".join(parts)"#, None),
            (r#""plugins.fixed""#, None),
        ];
        for (expression, expected) in cases {
            let found = load_pattern_of(expression, "shop/web/__init__.py");
            assert_eq!(found.as_deref(), expected, "{expression}");
        }
        assert_eq!(load_pattern_of(r#"f".{name}""#, "main.py").as_deref(), Some("/*"));
    }
}
