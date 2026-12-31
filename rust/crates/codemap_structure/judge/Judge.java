// What javac's own parser finds in Java files, one line for each symbol and call:
// java Judge.java <folder>. Files that it can't read are named in `errors`.

import com.sun.source.tree.*;
import com.sun.source.util.*;
import java.io.*;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import javax.tools.*;

public class Judge {
    public static void main(String[] args) throws Exception {
        Path root = Path.of(args[0]).toRealPath();
        List<Path> files;
        try (var all = Files.walk(root)) {
            files = all.filter(file -> file.toString().endsWith(".java") && Files.isRegularFile(file)).sorted().toList();
        }
        JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
        PrintStream out = new PrintStream(new BufferedOutputStream(System.out), false, StandardCharsets.UTF_8);
        for (Path file : files) {
            String path = root.relativize(file).toString();
            String text = new String(Files.readAllBytes(file), StandardCharsets.UTF_8);
            var source = new SimpleJavaFileObject(URI.create("string:///A.java"), JavaFileObject.Kind.SOURCE) {
                @Override
                public CharSequence getCharContent(boolean ignored) {
                    return text;
                }
            };
            var problems = new DiagnosticCollector<JavaFileObject>();
            var task = (JavacTask) compiler.getTask(null, null, problems, List.of("-proc:none", "--enable-preview", "--release", "" + Runtime.version().feature()), null, List.of(source));
            CompilationUnitTree unit = task.parse().iterator().next();
            if (problems.getDiagnostics().stream().anyMatch(one -> one.getKind() == Diagnostic.Kind.ERROR)) {
                out.println("errors\t" + path);
                continue;
            }
            new Finder(unit, Trees.instance(task).getSourcePositions(), path, out).scan(unit, null);
        }
        out.flush();
    }

    static class Finder extends TreeScanner<Void, Void> {
        final CompilationUnitTree unit;
        final SourcePositions places;
        final String path;
        final PrintStream out;
        /** Types and methods, the innermost last. */
        final Deque<String> around = new ArrayDeque<>();
        String lastType = "";

        Finder(CompilationUnitTree unit, SourcePositions places, String path, PrintStream out) {
            this.unit = unit;
            this.places = places;
            this.path = path;
            this.out = out;
        }

        long line(long at) {
            return unit.getLineMap().getLineNumber(at);
        }

        void print(String kind, String name, Tree tree, String more) {
            long start = places.getStartPosition(unit, tree), end = places.getEndPosition(unit, tree);
            String parent = around.isEmpty() ? "" : around.peekLast();
            out.println(String.join("\t", kind, path, parent, name, "" + line(start), "" + line(Math.max(start, end - 1)), more));
        }

        @Override
        public Void visitClass(ClassTree type, Void nothing) {
            String name = type.getSimpleName().toString();
            if (name.isEmpty()) {
                return super.visitClass(type, null);
            }
            String kind = switch (type.getKind()) {
                case INTERFACE, ANNOTATION_TYPE -> "interface";
                case ENUM -> "enum";
                case RECORD -> "record";
                default -> "class";
            };
            print(kind, name, type, "");
            around.addLast(name);
            String before = lastType;
            lastType = name;
            super.visitClass(type, null);
            lastType = before;
            around.removeLast();
            return null;
        }

        @Override
        public Void visitMethod(MethodTree method, Void nothing) {
            // Nobody has written it.
            if (places.getEndPosition(unit, method) < 0) {
                return null;
            }
            String name = method.getName().contentEquals("<init>") ? lastType : method.getName().toString();
            var ways = new Ways();
            if (method.getBody() != null) {
                ways.scan(method.getBody(), null);
            }
            print("method", name, method, method.getBody() == null ? "-" : method.getParameters().size() + " " + ways.count);
            around.addLast(name);
            super.visitMethod(method, null);
            around.removeLast();
            return null;
        }

        @Override
        public Void visitVariable(VariableTree variable, Void nothing) {
            if (!isField(variable)) {
                return super.visitVariable(variable, null);
            }
            String name = variable.getName().toString();
            print("property", name, variable, "");
            // How javac writes a value of an enum, for which it makes up a call.
            if (!variable.toString().startsWith("/*public static final*/")) {
                return super.visitVariable(variable, null);
            }
            var value = (NewClassTree) variable.getInitializer();
            scan(variable.getModifiers(), null);
            scan(value.getArguments(), null);
            around.addLast(name);
            scan(value.getClassBody(), null);
            around.removeLast();
            return null;
        }

        final Set<Tree> fields = Collections.newSetFromMap(new IdentityHashMap<>());

        boolean isField(VariableTree variable) {
            return fields.contains(variable);
        }

        @Override
        public Void scan(Tree tree, Void nothing) {
            if (tree instanceof ClassTree type) {
                type.getMembers().stream().filter(one -> one instanceof VariableTree).forEach(fields::add);
            }
            return super.scan(tree, null);
        }

        @Override
        public Void visitMethodInvocation(MethodInvocationTree call, Void nothing) {
            var called = call.getMethodSelect();
            String name = called instanceof MemberSelectTree member ? member.getIdentifier().toString() : called.toString();
            if (!name.equals("super") && !name.equals("this")) {
                call(name, call.getArguments().size(), called);
            }
            return super.visitMethodInvocation(call, null);
        }

        @Override
        public Void visitNewClass(NewClassTree call, Void nothing) {
            Tree type = call.getIdentifier();
            while (!(type instanceof IdentifierTree || type instanceof MemberSelectTree)) {
                type = type instanceof ParameterizedTypeTree generic ? generic.getType() : ((AnnotatedTypeTree) type).getUnderlyingType();
            }
            String name = type instanceof MemberSelectTree member ? member.getIdentifier().toString() : type.toString();
            call(name, call.getArguments().size(), null);
            return super.visitNewClass(call, null);
        }

        void call(String name, int args, Tree called) {
            out.println(String.join("\t", "call", path, around.isEmpty() ? "" : around.peekLast(), name, "" + args));
        }
    }

    /** The cyclomatic complexity: ways through the code, with those of functions in it. */
    static class Ways extends TreeScanner<Void, Void> {
        int count = 1;

        @Override
        public Void scan(Tree tree, Void nothing) {
            if (tree != null) {
                switch (tree.getKind()) {
                    case IF, FOR_LOOP, ENHANCED_FOR_LOOP, WHILE_LOOP, DO_WHILE_LOOP, CATCH, CONDITIONAL_EXPRESSION, CONDITIONAL_AND, CONDITIONAL_OR -> count++;
                    case CASE -> count += ((CaseTree) tree).getExpressions().isEmpty() ? 0 : 1;
                    default -> { }
                }
            }
            return super.scan(tree, null);
        }
    }
}
