// What javac's analysis says about a project, one line for each fact, with tabs:
//
//   java --add-exports jdk.compiler/com.sun.source.util=ALL-UNNAMED -Xss64m Links.java <root> <folders> [<jars>]
//
//   method  <file> <line> <Type.method> <parameters> <static|private|abstract|constructor|test ...>
//   type    <file> <line> <Type> <kind>
//   base    <file> <Type> <file> <Type>          what a type extends or implements itself
//   call    <file> <line> <in> <file> <Type.method> <line of the method>
//   uses    <file> <file>                        a type or a member of the other one is named
//   unknown <file> <line> <in> <name>            a library is missing, so nobody knows
//
// <in> is the innermost method with a name, or the type for a field. The folders are
// separated by commas, and the jars by colons.

import com.sun.source.tree.*;
import com.sun.source.util.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import javax.lang.model.element.*;
import javax.lang.model.type.*;
import javax.lang.model.util.Types;
import javax.tools.*;

public class Links {
    static Path root;
    static Trees trees;
    static Types types;
    static final Set<String> lines = new LinkedHashSet<>();

    public static void main(String[] args) throws Exception {
        root = Path.of(args[0]).toRealPath();
        List<Path> files = new ArrayList<>();
        for (String folder : args[1].split(",")) {
            try (var all = Files.walk(root.resolve(folder))) {
                all.filter(file -> file.toString().endsWith(".java") && !file.endsWith("module-info.java")).sorted().forEach(files::add);
            }
        }
        JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
        var manager = compiler.getStandardFileManager(problem -> {}, null, StandardCharsets.UTF_8);
        // Without these, it stops at the first library that is missing.
        var options = new ArrayList<>(List.of("-proc:none", "-nowarn", "-XDshould-stop.ifError=FLOW"));
        if (args.length > 2) {
            options.addAll(List.of("-cp", args[2]));
        }
        var task = (JavacTask) compiler.getTask(null, manager, problem -> {}, options, null, manager.getJavaFileObjectsFromPaths(files));
        List<CompilationUnitTree> units = new ArrayList<>();
        task.parse().forEach(units::add);
        task.analyze();
        trees = Trees.instance(task);
        types = task.getTypes();
        for (var unit : units) {
            new Finder(unit).scan(unit, null);
        }
        var out = new PrintStream(new BufferedOutputStream(System.out), false, StandardCharsets.UTF_8);
        lines.forEach(out::println);
        out.flush();
    }

    static String file(CompilationUnitTree unit) {
        return root.relativize(Path.of(unit.getSourceFile().toUri())).toString();
    }

    /** Where an element stands in the project. Nothing for one of a library. */
    static String[] place(Element element) {
        var path = trees.getPath(element);
        if (path == null) {
            return null;
        }
        var unit = path.getCompilationUnit();
        long at = trees.getSourcePositions().getStartPosition(unit, path.getLeaf());
        return new String[] {file(unit), "" + unit.getLineMap().getLineNumber(Math.max(at, 0))};
    }

    static String name(Element element) {
        return switch (element.getKind()) {
            case CONSTRUCTOR -> typeName(element.getEnclosingElement()) + "." + element.getEnclosingElement().getSimpleName();
            case METHOD, FIELD, ENUM_CONSTANT -> typeName(element.getEnclosingElement()) + "." + element.getSimpleName();
            default -> typeName(element);
        };
    }

    static String typeName(Element element) {
        return element.getSimpleName().toString();
    }

    static class Finder extends TreePathScanner<Void, Void> {
        final CompilationUnitTree unit;
        final String file;
        final Deque<String> around = new ArrayDeque<>();

        Finder(CompilationUnitTree unit) {
            this.unit = unit;
            this.file = file(unit);
        }

        long line(Tree tree) {
            return unit.getLineMap().getLineNumber(Math.max(trees.getSourcePositions().getStartPosition(unit, tree), 0));
        }

        void print(Object... parts) {
            lines.add(String.join("\t", Arrays.stream(parts).map(String::valueOf).toList()));
        }

        String in() {
            return around.isEmpty() ? "" : around.peekLast();
        }

        @Override
        public Void visitClass(ClassTree tree, Void nothing) {
            var element = (TypeElement) trees.getElement(getCurrentPath());
            boolean isNamed = element != null && !tree.getSimpleName().isEmpty();
            if (isNamed) {
                print("type", file, line(tree), typeName(element), element.getKind().toString().toLowerCase());
                around.addLast(typeName(element));
            }
            if (element != null) {
                for (TypeMirror base : types.directSupertypes(element.asType())) {
                    var above = types.asElement(base);
                    String[] place = above == null ? null : place(above);
                    if (place != null && isNamed) {
                        print("base", file, typeName(element), place[0], typeName(above));
                    }
                }
            }
            super.visitClass(tree, null);
            if (isNamed) {
                around.removeLast();
            }
            return null;
        }

        @Override
        public Void visitMethod(MethodTree tree, Void nothing) {
            var element = (ExecutableElement) trees.getElement(getCurrentPath());
            // Nobody has written it.
            if (element == null || trees.getSourcePositions().getEndPosition(unit, tree) < 0) {
                return null;
            }
            boolean isNamed = !element.getEnclosingElement().getSimpleName().isEmpty();
            if (isNamed) {
                var words = new ArrayList<String>();
                element.getModifiers().forEach(word -> words.add(word.toString()));
                if (element.getKind() == ElementKind.CONSTRUCTOR) {
                    words.add("constructor");
                }
                for (var annotation : tree.getModifiers().getAnnotations()) {
                    words.add("@" + annotation.getAnnotationType());
                }
                print("method", file, line(tree), name(element), element.getParameters().size(), String.join(" ", words));
            }
            // In a class without a name, a method has only its own.
            around.addLast(isNamed ? name(element) : in() + "." + element.getSimpleName());
            super.visitMethod(tree, null);
            around.removeLast();
            return null;
        }

        void call(long line, Element element, String called) {
            var type = element == null ? null : element.asType();
            boolean isKnown = element != null && type.getKind() != TypeKind.ERROR && (element instanceof ExecutableElement);
            if (!isKnown) {
                print("unknown", file, line, in(), called);
                return;
            }
            String[] place = place(element);
            if (place == null && element.getKind() == ElementKind.CONSTRUCTOR) {
                // One that nobody has written belongs to its type.
                place = place(element.getEnclosingElement());
            }
            if (place != null) {
                print("call", file, line, in(), place[0], name(element), place[1]);
            }
        }

        @Override
        public Void visitMethodInvocation(MethodInvocationTree tree, Void nothing) {
            var selected = tree.getMethodSelect();
            String called = selected instanceof MemberSelectTree member ? member.getIdentifier().toString() : selected.toString();
            if (!called.equals("this") && !called.equals("super")) {
                // In a chain over many lines, the one with the name.
                long end = trees.getSourcePositions().getEndPosition(unit, selected);
                call(unit.getLineMap().getLineNumber(end - 1), trees.getElement(getCurrentPath()), called);
            }
            return super.visitMethodInvocation(tree, null);
        }

        @Override
        public Void visitNewClass(NewClassTree tree, Void nothing) {
            var element = trees.getElement(getCurrentPath());
            if (element != null && element.getEnclosingElement() != null && element.getEnclosingElement().getSimpleName().isEmpty()) {
                // `new Base() { … }` makes a class of its own.
                element = trees.getElement(new TreePath(getCurrentPath(), tree.getIdentifier()));
                if (element instanceof TypeElement && place(element) != null) {
                    String[] place = place(element);
                    print("call", file, line(tree), in(), place[0], typeName(element) + "." + typeName(element), place[1]);
                }
            } else {
                call(line(tree), element, tree.getIdentifier().toString());
            }
            return super.visitNewClass(tree, null);
        }

        @Override
        public Void visitMemberReference(MemberReferenceTree tree, Void nothing) {
            var element = trees.getElement(getCurrentPath());
            String[] place = element == null ? null : place(element);
            if (place != null) {
                print("reference", file, line(tree), in(), place[0], name(element), place[1]);
            }
            return super.visitMemberReference(tree, null);
        }

        void uses(Element element) {
            if (element == null || element.getKind() == ElementKind.PACKAGE || element.asType().getKind() == TypeKind.ERROR) {
                return;
            }
            boolean isShared = element.getKind().isClass() || element.getKind().isInterface() || element.getEnclosingElement() instanceof TypeElement;
            String[] place = isShared ? place(element) : null;
            if (place != null && !place[0].equals(file)) {
                print("uses", file, place[0]);
            }
        }

        @Override
        public Void visitIdentifier(IdentifierTree tree, Void nothing) {
            uses(trees.getElement(getCurrentPath()));
            return super.visitIdentifier(tree, null);
        }

        @Override
        public Void visitMemberSelect(MemberSelectTree tree, Void nothing) {
            uses(trees.getElement(getCurrentPath()));
            return super.visitMemberSelect(tree, null);
        }
    }
}
