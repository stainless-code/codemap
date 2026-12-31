// How far do the types that a Java project writes down lead, and is that right? For each
// call, first what the text alone says, then what javac's analysis says about it.
// Only a probe: it goes by simple names and reads no imports.
//
//   java --enable-preview -Xss64m -cp <out> Ways <folder with sources> [<jars>]

import com.sun.source.tree.*;
import com.sun.source.util.*;
import java.net.URI;
import java.nio.file.*;
import java.util.*;
import javax.tools.*;

public class Ways {
    static final Map<String, Integer> count = new TreeMap<>();
    /** Types of the project, by simple name, with the names of their methods and what they extend. */
    static final Map<String, List<Type>> types = new HashMap<>();
    record Type(String pkg, String name, Map<String, List<Integer>> methods, List<String> bases, Map<String, String> fields, Map<String, String> returns) {}
    static Trees trees;
    static CompilationUnitTree now;
    static final Map<String, Integer> right = new TreeMap<>();
    static final List<String> wrong = new ArrayList<>();
    static Set<String> known;
    static Set<String> known() { if (known == null) { known = new HashSet<>(); types.values().forEach(l -> l.forEach(t -> known.addAll(t.methods().keySet()))); } return known; }
    static MethodInvocationTree call;
    static void add(String what) { check(what);  count.merge(what, 1, Integer::sum); }
    /** What the compiler says about the same call. */
    static void check(String what) {
        var path = TreePath.getPath(now, call);
        var element = path == null ? null : trees.getElement(path);
        String truth;
        if (element == null || element.asType().getKind() == javax.lang.model.type.TypeKind.ERROR || element.getKind() == javax.lang.model.element.ElementKind.CLASS) truth = "?";
        else {
            var in = element.getEnclosingElement();
            var top = trees.getPath(element);
            truth = top == null ? "outside" : in.getSimpleName().toString();
        }
        String verdict;
        if (truth.equals("?")) verdict = "compiler doesn't know";
        else if (what.equals("ONE METHOD")) verdict = truth.equals(owner) ? "right" : "WRONG";
        else if (what.startsWith("library") || what.startsWith("its own")) verdict = truth.equals("outside") ? "right" : "WRONG";
        else verdict = "open";
        right.merge(what + " -> " + verdict, 1, Integer::sum);
        if (verdict.equals("WRONG") && wrong.size() < 4000) wrong.add(what + ": " + call.toString().split("\n")[0] + " is " + truth + ", said " + owner + " in " + now.getSourceFile().getName().replaceAll(".*/", "") + ":" + now.getLineMap().getLineNumber(trees.getSourcePositions().getStartPosition(now, call)));
    }
    static String simple(Tree t) {
        return switch (t) {
            case null -> null;
            case IdentifierTree i -> i.getName().toString();
            case MemberSelectTree m -> m.getIdentifier().toString();
            case ParameterizedTypeTree p -> simple(p.getType());
            case AnnotatedTypeTree a -> simple(a.getUnderlyingType());
            default -> null;
        };
    }
    public static void main(String[] args) throws Exception {
        Path root = Path.of(args[0]).toRealPath();
        List<Path> files;
        try (var all = Files.walk(root)) { files = all.filter(f -> f.toString().endsWith(".java")).filter(Files::isRegularFile).toList(); }
        JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
        files = files.stream().filter(f -> !f.endsWith("module-info.java") && !f.endsWith("package-info.java")).toList();
        var manager = compiler.getStandardFileManager(d -> {}, null, null);
        var options = new ArrayList<>(List.of("-proc:none", "-XDshould-stop.ifError=FLOW", "-Xmaxerrs", "1", "-nowarn"));
        if (args.length > 1) options.addAll(List.of("-cp", args[1]));
        var task = (JavacTask) compiler.getTask(null, manager, d -> {}, options, null, manager.getJavaFileObjectsFromPaths(files));
        List<CompilationUnitTree> units = new ArrayList<>();
        task.parse().forEach(units::add);
        task.analyze();
        trees = Trees.instance(task);
        for (var unit : units) new TreeScanner<Void, Void>() {
            public Void visitClass(ClassTree c, Void v) {
                if (!c.getSimpleName().isEmpty()) {
                    var type = new Type("" + unit.getPackageName(), c.getSimpleName().toString(), new HashMap<>(), new ArrayList<>(), new HashMap<>(), new HashMap<>());
                    if (c.getExtendsClause() != null) type.bases.add(simple(c.getExtendsClause()));
                    c.getImplementsClause().forEach(i -> type.bases.add(simple(i)));
                    for (Tree m : c.getMembers()) {
                        if (m instanceof MethodTree method) {
                            type.methods.computeIfAbsent(method.getName().toString(), k -> new ArrayList<>()).add(method.getParameters().size());
                            String returned = simple(method.getReturnType());
                            if (returned != null) type.returns.merge(method.getName().toString(), returned, (a, b) -> a.equals(b) ? a : "?");
                        }
                        if (m instanceof VariableTree f && simple(f.getType()) != null) type.fields.put(f.getName().toString(), simple(f.getType()));
                    }
                    types.computeIfAbsent(type.name, k -> new ArrayList<>()).add(type);
                }
                return super.visitClass(c, v);
            }
        }.scan(unit, null);
        for (var unit : units) { now = unit; new Calls().scan(unit, null); }
        int all = count.values().stream().mapToInt(i -> i).sum();
        System.out.println(root.getFileName() + ": " + files.size() + " files, " + all + " calls");
        right.forEach((k, v) -> System.out.printf("  %6d  %s%n", v, k));
        Collections.shuffle(wrong, new Random(7));
        wrong.stream().limit(25).forEach(w -> System.out.println("    " + w));
    }
    /** The type of the project that has the method, or one it extends. */
    static String owner;
    static String find(String type, String method, int args, int depth) {
        var found = types.get(type);
        if (found == null) return "library";
        if (found.size() > 1) return "several types with the name";
        var one = found.get(0);
        var overloads = one.methods.get(method);
        if (overloads != null) {
            long fit = overloads.stream().filter(n -> n == args).count();
            owner = type;
            return fit == 1 || overloads.size() == 1 ? "ONE METHOD" : fit > 1 ? "overloads with as many parameters" : "overloads, none with as many";
        }
        if (depth > 8) return "library";
        for (String base : one.bases) { String r = find(base, method, args, depth + 1); if (!r.equals("library")) return r; }
        return "library";
    }
    static class Calls extends TreeScanner<Void, Void> {
        final Deque<Map<String, String>> names = new ArrayDeque<>();
        final Deque<String> classes = new ArrayDeque<>();
        String lookup(String name) {
            for (var it = names.descendingIterator(); it.hasNext();) { var scope = it.next(); if (scope.containsKey(name)) return scope.get(name); }
            for (var it = classes.descendingIterator(); it.hasNext();) {
                String c = it.next(); for (int i = 0; i < 8 && c != null; i++) { var t = types.get(c); if (t == null || t.size() > 1) break; var f = t.get(0).fields.get(name); if (f != null) return f; c = t.get(0).bases.isEmpty() ? null : t.get(0).bases.get(0); }
            }
            return null;
        }
        String typeOf(ExpressionTree e, int depth) {
            if (depth > 12) return null;
            return switch (e) {
                case IdentifierTree i && i.getName().contentEquals("this") -> classes.peekLast();
                case IdentifierTree i && i.getName().contentEquals("super") -> { var t = types.get(classes.peekLast()); yield t != null && t.size() == 1 && !t.get(0).bases.isEmpty() ? t.get(0).bases.get(0) : null; }
                case IdentifierTree i -> { String t = lookup(i.getName().toString()); yield t != null ? t : Character.isUpperCase(i.getName().charAt(0)) ? i.getName().toString() : null; }
                case MemberSelectTree m -> { String o = typeOf(m.getExpression(), depth + 1); var t = o == null ? null : types.get(o); String f = t != null && t.size() == 1 ? t.get(0).fields.get(m.getIdentifier().toString()) : null; yield f != null ? f : Character.isUpperCase(m.getIdentifier().charAt(0)) ? m.getIdentifier().toString() : null; }
                case NewClassTree n -> simple(n.getIdentifier());
                case ParenthesizedTree p -> typeOf(p.getExpression(), depth + 1);
                case TypeCastTree c -> simple(c.getType());
                case LiteralTree l -> "String";
                case MethodInvocationTree c -> {
                    String on = c.getMethodSelect() instanceof MemberSelectTree m ? typeOf(m.getExpression(), depth + 1) : classes.peekLast();
                    String name = c.getMethodSelect() instanceof MemberSelectTree m ? m.getIdentifier().toString() : c.getMethodSelect().toString();
                    for (int i = 0; i < 8 && on != null; i++) { var t = types.get(on); if (t == null) yield "a library's"; if (t.size() > 1) yield null; var r = t.get(0).returns.get(name); if (r != null) yield r.equals("?") ? null : r; on = t.get(0).bases.isEmpty() ? null : t.get(0).bases.get(0); }
                    yield null;
                }
                default -> null;
            };
        }
        public Void visitClass(ClassTree c, Void v) { boolean named = !c.getSimpleName().isEmpty(); if (named) classes.addLast(c.getSimpleName().toString()); names.addLast(new HashMap<>()); super.visitClass(c, v); names.removeLast(); if (named) classes.removeLast(); return null; }
        public Void visitMethod(MethodTree m, Void v) { names.addLast(new HashMap<>()); super.visitMethod(m, v); names.removeLast(); return null; }
        public Void visitBlock(BlockTree b, Void v) { names.addLast(new HashMap<>()); super.visitBlock(b, v); names.removeLast(); return null; }
        public Void visitLambdaExpression(LambdaExpressionTree l, Void v) { names.addLast(new HashMap<>()); super.visitLambdaExpression(l, v); names.removeLast(); return null; }
        public Void visitVariable(VariableTree x, Void v) {
            if (!names.isEmpty()) { String t = simple(x.getType()); if (t == null && x.getInitializer() != null) t = typeOf(x.getInitializer(), 0); names.peekLast().put(x.getName().toString(), t == null ? "" : t); }
            return super.visitVariable(x, v);
        }
        public Void visitMethodInvocation(MethodInvocationTree c, Void v) {
            call = c; owner = null;
            var called = c.getMethodSelect(); int args = c.getArguments().size();
            if (called instanceof IdentifierTree i) {
                String n = i.getName().toString();
                if (!n.equals("this") && !n.equals("super")) {
                    String r = "library";
                    for (var it = classes.descendingIterator(); it.hasNext() && r.equals("library");) r = find(it.next(), n, args, 0);
                    add(r.equals("library") ? "its own class or a static import, not in the project" : r);
                }
            } else if (called instanceof MemberSelectTree m) {
                String type = typeOf(m.getExpression(), 0);
                if (type == null || type.isEmpty()) add(known().contains(m.getIdentifier().toString()) ? "OPEN: a method of the project has the name" : "library, by its name alone");
                else { String r = find(type, m.getIdentifier().toString(), args, 0); add(r); }
            }
            return super.visitMethodInvocation(c, v);
        }
    }
}
