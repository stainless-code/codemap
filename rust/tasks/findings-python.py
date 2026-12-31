"""Whether the lists of unused code are right about Python, and what they miss. Without
codemap: Python's own `ast` says who takes a name.

usage: findings-python.py <program> <project folder> [--rows] [--missing [count]]

--rows     each row with "no", and what speaks against it
--missing  names that look unused here and that no list has, by the reason of codemap,
           with a random sample to read, or with all for a high count
Without either, only the counts.
"""

import ast
import collections
import json
import os
import random
import re
import subprocess
import sys
import warnings

warnings.simplefilter("ignore")
PROGRAM, ROOT, *REST = sys.argv[1:]
LISTS = ["unimported-exports", "exported-functions-without-callers", "unreached-files", "unused-imports"]
TEST = re.compile(r"(^|/)(tests?|testing)/|(^|/)(test_[^/]*|[^/]*_test|conftest)\.py$")


def out(*command: str) -> str:
    return subprocess.run(command, cwd=ROOT, capture_output=True, text=True, errors="replace").stdout


def ask() -> dict:
    config = os.path.join(ROOT, ".codemap", "config.json")
    os.makedirs(os.path.dirname(config), exist_ok=True)
    with open(config, "w") as file:
        json.dump({"python": True}, file)
    out(PROGRAM)
    rows = {}
    for name in LISTS:
        params = "row_limit=-1" + ("" if name == "unused-imports" else ",include_uncertain=1")
        rows[name] = json.loads(out(PROGRAM, "query", "--json", "--recipe", name, "--params", params) or "[]")
    return rows


class File(ast.NodeVisitor):
    def __init__(self, path: str, tree: ast.AST):
        self.path = path
        self.module = re.sub(r"(/__init__)?\.py$", "", path).replace("/", ".")
        self.taken = []  # (module as written, level, name)
        self.modules = {}  # local name of a module: its full name
        self.attributes = collections.Counter()
        self.loaded = collections.defaultdict(set)  # local name: the ends of the texts that loaded it
        self.pairs = set()  # (what stands before the dot, name)
        self.names = collections.Counter()
        self.texts = set()
        self.defined = {}
        for node in tree.body:
            self.define(node)
        self.visit(tree)

    def define(self, node: ast.AST) -> None:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            kind = "class" if isinstance(node, ast.ClassDef) else "function"
            based = kind == "class" and bool(node.bases or node.keywords)
            self.defined[node.name] = (kind, node.lineno, bool(node.decorator_list), based)
        elif isinstance(node, (ast.If, ast.Try)):
            for inner in [*node.body, *node.orelse, *getattr(node, "finalbody", [])]:
                self.define(inner)
        elif isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name):
                    self.defined[target.id] = ("variable", node.lineno, False, False)
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            self.defined[node.target.id] = ("variable", node.lineno, False, False)

    def visit_ImportFrom(self, node: ast.ImportFrom) -> None:
        for one in node.names:
            self.taken.append((node.module or "", node.level, one.name))
            self.modules[one.asname or one.name] = f"{node.module or ''}.{one.name}"

    def visit_Import(self, node: ast.Import) -> None:
        for one in node.names:
            self.taken.append((one.name, 0, ""))
            self.modules[one.asname or one.name.split(".")[0]] = one.name

    def visit_Assign(self, node: ast.Assign) -> None:
        # `tools = load("core.tools")` and `load(ROOT / "core" / "tools.py")`
        if isinstance(node.value, (ast.Call, ast.IfExp)) and len(node.targets) == 1:
            target = node.targets[0]
            name = getattr(target, "id", getattr(target, "attr", None))
            texts = [n.value for n in ast.walk(node.value) if isinstance(n, ast.Constant) and isinstance(n.value, str)]
            named = [text for text in texts if re.fullmatch(r"[\w./-]*\.?\w+(\.py)?", text)]
            if name and named:
                self.loaded[name].update(re.sub(r"\.py$", "", text).replace("/", ".").split(".")[-1] for text in named)
        self.generic_visit(node)

    def visit_Attribute(self, node: ast.Attribute) -> None:
        self.attributes[node.attr] += 1
        before = node.value
        if isinstance(before, ast.Name):
            self.pairs.add((before.id, node.attr))
        elif isinstance(before, ast.Attribute):
            self.pairs.add((before.attr, node.attr))
        self.generic_visit(node)

    def visit_Name(self, node: ast.Name) -> None:
        if isinstance(node.ctx, ast.Load):
            self.names[node.id] += 1

    def visit_Constant(self, node: ast.Constant) -> None:
        if isinstance(node.value, str) and len(node.value) < 300:
            self.texts.update(re.findall(r"[A-Za-z_]\w*", node.value) if re.fullmatch(r"[\w.:/-]+", node.value) else [])
            # A type in quotes.
            if re.fullmatch(r"[\w.\[\], |]+", node.value):
                self.texts.update(re.findall(r"[A-Za-z_]\w*", node.value))


def read() -> tuple[dict, dict]:
    files, others = {}, collections.defaultdict(set)
    for path in out("git", "ls-files").split("\n"):
        full = os.path.join(ROOT, path)
        if not path or not os.path.isfile(full) or not path.endswith(".py") and os.path.getsize(full) > 1_000_000:
            continue
        try:
            text = open(full, encoding="utf-8").read()
        except (UnicodeDecodeError, OSError):
            continue
        if path.endswith(".py"):
            try:
                files[path] = File(path, ast.parse(text))
                continue
            except (SyntaxError, ValueError, RecursionError) as error:
                print("only its words are known:", path, type(error).__name__)
        for word in set(re.findall(r"[A-Za-z_]\w{3,}", text)):
            others[word].add(path)
    return files, others


def main() -> None:
    files, others = read()
    takers = collections.defaultdict(list)
    for file in files.values():
        for module, level, name in file.taken:
            takers[name].append((file, module, level))

    def fits(module: str, level: int, file: "File", target: "File") -> bool:
        last = (module or "").split(".")[-1]
        own = target.module.split(".")
        if not module:  # `from . import name`
            return os.path.dirname(file.path).split("/")[-1:] == own[-1:] or own[-1] == os.path.basename(os.path.dirname(file.path))
        # Also through a package that passes it on.
        return last in own

    def against(path: str, name: str) -> list[str]:
        target = files[path]
        found = [f"import {f.path}" for f, module, level in takers[name] if f is not target and fits(module, level, f, target)]
        found += [f"import * {f.path}" for f, module, level in takers["*"] if f is not target and fits(module, level, f, target) and (f.names[name] or name in f.texts)]
        own = target.module.split(".")[-1]
        for f in files.values():
            if f is target or name not in f.attributes:
                continue
            for before, _ in [pair for pair in f.pairs if pair[1] == name]:
                if before == own or f.modules.get(before, "").split(".")[-1] == own:
                    found.append(f"{before}.{name} {f.path}")
                elif own in f.loaded.get(before, ()):
                    found.append(f"loaded {before}.{name} {f.path}")
        return found

    def weak(path: str, name: str) -> list[str]:
        target = files[path]
        found = [f"text {f.path}" for f in files.values() if name in f.texts]
        found += [f"elsewhere imported {f.path}" for f, *_ in takers[name] if f is not target and not any(name in g.defined for g in files.values() if g is not target)]
        found += [f"other file {p}" for p in sorted(others.get(name, ()))]
        return found

    rows = ask()
    shown, held = collections.defaultdict(set), {}
    for recipe in LISTS:
        for row in rows[recipe]:
            path = row["file_path"]
            if not path.endswith(".py"):
                continue
            name = row.get("name") or ""
            used = row.get("used", "no")
            if recipe == "unused-imports":
                shown[recipe].update((path, name, row["why"]) for name in json.loads(row["unused_names"]))
            elif used == "no":
                shown[recipe].add((path, name, row.get("why", "")))
            else:
                held.setdefault((path, name), (f"{used} {row.get('why')}", row.get("seen_at")))
    print("rows with no:", {recipe: len(shown[recipe]) for recipe in LISTS})

    if "--rows" in REST:
        for recipe in LISTS:
            for path, name, why in sorted(shown[recipe]):
                if recipe == "unreached-files":
                    stem = files[path].module.split(".")[-1] if path in files else path
                    speaks = [f"import {f.path}" for f in files.values() if f.path != path and any(stem in (m.split(".")[-1], n) for m, _, n in f.taken)]
                    speaks += [f"other file {p}" for p in sorted(others.get(stem, ()))]
                elif path not in files:
                    speaks = ["can't be parsed"]
                elif recipe == "unused-imports":
                    speaks = [f"own file uses it {files[path].names[name]}x"] if files[path].names[name] else []
                    speaks += [f"import {f.path}" for f, m, l in takers[name] if f.path != path and fits(m, l, f, files[path])]
                else:
                    speaks = against(path, name) + ([f"own file {files[path].names[name]}x"] if files[path].names[name] else []) + weak(path, name)
                print(recipe[:9], path, name, why, "|", " ; ".join(speaks[:4]))

    seen = {(path, name) for recipe in LISTS[:2] for path, name, _ in shown[recipe]}
    unreached = {path for path, *_ in shown["unreached-files"]}
    missing, total, nowhere = [], 0, 0
    for path, file in files.items():
        if TEST.search(path):
            continue
        for name, (kind, line, decorated, based) in file.defined.items():
            if name.startswith("__") or name == "_" or file.names[name] or against(path, name):
                continue
            total += 1
            doubt = weak(path, name)
            alone = not doubt and not any(name in f.attributes or name in f.names or name in f.defined for f in files.values() if f is not file)
            nowhere += alone
            if (path, name) not in seen:
                state, at = ("in an unreached file", None) if path in unreached else held.get((path, name), ("in no list", None))
                missing.append((state, path, line, kind, name, "decorated" if decorated else "with a base" if based else "plain", "nowhere else" if alone else "word stands elsewhere", at, doubt[:2]))
    print("unused by this check:", total, "of them the word stands nowhere else:", nowhere, "| not shown:", len(missing))
    for key, count in collections.Counter((m[0], m[5], m[6]) for m in missing).most_common(40):
        print(f"{count:5}", *key, sep=" | ")
    if "--missing" in REST:
        at = REST.index("--missing") + 1
        wanted = int(REST[at]) if len(REST) > at else 30
        random.Random(20261231).shuffle(missing)
        for one in missing[:wanted]:
            print(*one, sep=" | ")


main()
