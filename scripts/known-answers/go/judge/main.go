// Command judge writes down what Go's type checker knows about the packages in one
// module or workspace: definitions, uses with the function around them, packages.
//
//	judge <root of the project> <folder to load> <GOOS/tag+tag,...> [<packages>]
//
// One run for each system: a file for Windows is invisible on a Mac. The last argument is
// `work` for a project with a go.work. It loads the modules that the project needs, so give
// it a GOPATH of its own.
package main

import (
	"encoding/json"
	"fmt"
	"go/ast"
	"go/token"
	"go/types"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"golang.org/x/tools/go/packages"
)

type def struct {
	T, At, Name, Kind, Recv, Pkg string
	Exported                     bool
}
type use struct {
	T, Of, In, Fn, Kind string
	Line                int
	Alt                 string `json:",omitempty"` // the closure with a name inside of Fn
}
type impl struct {
	T, Iface, Of string
	Pointer      bool // only the pointer has all the methods
}
type pkg struct {
	T, ID, Path, Name, Dir string
	Files, Imports         []string
}

func main() {
	pattern := "./..."
	if len(os.Args) > 4 {
		pattern = os.Args[4]
	}
	root, _ := filepath.EvalSymlinks(os.Args[1])
	out := json.NewEncoder(os.Stdout)
	seen := map[string]bool{}
	emit := func(v any) {
		b, _ := json.Marshal(v)
		if !seen[string(b)] {
			seen[string(b)] = true
			out.Encode(v)
		}
	}
	for _, conf := range strings.Split(os.Args[3], ",") {
		goos, tags, _ := strings.Cut(conf, "/")
		fset := token.NewFileSet()
		cfg := &packages.Config{
			Mode: packages.NeedName | packages.NeedFiles | packages.NeedCompiledGoFiles | packages.NeedImports |
				packages.NeedDeps | packages.NeedTypes | packages.NeedSyntax | packages.NeedTypesInfo | packages.NeedForTest,
			Dir: os.Args[2], Fset: fset, Tests: true,
			Env: append(os.Environ(), "GOOS="+goos, "GOARCH=amd64", "CGO_ENABLED=0"),
		}
		if tags != "" {
			cfg.BuildFlags = []string{"-tags=" + strings.ReplaceAll(tags, "+", ",")}
		}
		list, err := packages.Load(cfg, pattern)
		if err != nil {
			fmt.Fprintln(os.Stderr, conf, err)
			continue
		}
		place := func(p token.Pos) (string, int, bool) {
			at := fset.Position(p)
			rel, err := filepath.Rel(root, at.Filename)
			if err != nil || strings.HasPrefix(rel, "..") {
				return "", 0, false
			}
			return rel, at.Line, true
		}
		key := func(p token.Pos) string {
			f, l, ok := place(p)
			if !ok {
				return ""
			}
			return fmt.Sprintf("%s:%d:%d", f, l, fset.Position(p).Column)
		}
		bad := 0
		for _, p := range list {
			for _, e := range p.Errors {
				if bad++; bad < 6 {
					fmt.Fprintln(os.Stderr, conf, p.ID, e)
				}
			}
			var files, imports []string
			for _, f := range p.Syntax {
				if r, _, ok := place(f.Package); ok {
					files = append(files, r)
				}
			}
			if len(files) == 0 {
				continue
			}
			for _, i := range p.Imports {
				imports = append(imports, i.ID)
			}
			sort.Strings(files)
			sort.Strings(imports)
			emit(pkg{"pkg", conf + " " + p.ID, p.PkgPath, p.Name, filepath.Dir(files[0]), files, imports})
			walk(p, place, key, emit)
		}
		implementers(list, key, emit)
		fmt.Fprintln(os.Stderr, conf, len(list), "packages,", bad, "errors")
	}
}

func recvOf(o types.Object) string {
	f, ok := o.(*types.Func)
	if !ok || f.Signature().Recv() == nil {
		return ""
	}
	t := f.Signature().Recv().Type()
	if q, ok := t.(*types.Pointer); ok {
		t = q.Elem()
	}
	if n, ok := types.Unalias(t).(*types.Named); ok {
		return n.Obj().Name()
	}
	return "?"
}

func kindOf(o types.Object) string {
	switch o := o.(type) {
	case *types.Func:
		if o.Signature().Recv() != nil {
			if types.IsInterface(o.Signature().Recv().Type()) {
				return "interface method"
			}
			return "method"
		}
		return "func"
	case *types.Var:
		if o.IsField() {
			return "field"
		}
		return "var"
	case *types.Const:
		return "const"
	case *types.TypeName:
		return "type"
	}
	return ""
}

func isTop(o types.Object) bool {
	k := kindOf(o)
	if k == "" || o.Pkg() == nil {
		return false
	}
	return k == "method" || k == "interface method" || k == "field" || o.Parent() == o.Pkg().Scope()
}

func walk(p *packages.Package, place func(token.Pos) (string, int, bool), key func(token.Pos) string, emit func(any)) {
	for _, file := range p.Syntax {
		name, _, ok := place(file.Package)
		if !ok {
			continue
		}
		// What is called: the identifier in front of the arguments.
		called := map[*ast.Ident]bool{}
		ast.Inspect(file, func(n ast.Node) bool {
			if c, ok := n.(*ast.CallExpr); ok {
				f := ast.Unparen(c.Fun)
				if i, ok := f.(*ast.IndexExpr); ok {
					f = i.X
				}
				if i, ok := f.(*ast.IndexListExpr); ok {
					f = i.X
				}
				switch f := f.(type) {
				case *ast.Ident:
					called[f] = true
				case *ast.SelectorExpr:
					called[f.Sel] = true
				}
			}
			return true
		})
		for _, d := range file.Decls {
			fn := "(top)"
			if f, ok := d.(*ast.FuncDecl); ok {
				fn = f.Name.Name
				if o := p.TypesInfo.Defs[f.Name]; o != nil {
					if r := recvOf(o); r != "" {
						fn = r + "." + fn
					}
				}
			}
			// `run := func() { … }`
			type span struct {
				from, to token.Pos
				name     string
			}
			var closures []span
			named := func(l ast.Expr, r ast.Expr) {
				if i, ok := l.(*ast.Ident); ok {
					if f, ok := ast.Unparen(r).(*ast.FuncLit); ok {
						closures = append(closures, span{f.Pos(), f.End(), i.Name})
					}
				}
			}
			ast.Inspect(d, func(n ast.Node) bool {
				switch n := n.(type) {
				case *ast.AssignStmt:
					if len(n.Lhs) == len(n.Rhs) {
						for i := range n.Lhs {
							named(n.Lhs[i], n.Rhs[i])
						}
					}
				case *ast.ValueSpec:
					if len(n.Names) == len(n.Values) {
						for i := range n.Names {
							named(n.Names[i], n.Values[i])
						}
					}
				}
				return true
			})
			altOf := func(p token.Pos) string {
				alt := ""
				for _, c := range closures {
					if c.from <= p && p < c.to {
						if alt != "" {
							alt += "."
						}
						alt += c.name
					}
				}
				return alt
			}
			ast.Inspect(d, func(n ast.Node) bool {
				id, ok := n.(*ast.Ident)
				if !ok {
					return true
				}
				if o := p.TypesInfo.Defs[id]; o != nil && isTop(o) {
					emit(def{"def", key(o.Pos()), o.Name(), kindOf(o), recvOf(o), p.PkgPath, o.Exported()})
				}
				o := p.TypesInfo.Uses[id]
				if v, ok := o.(*types.Var); ok && !isTop(o) && called[id] {
					// A function in a variable or a parameter.
					if at := key(v.Pos()); at != "" {
						_, line, _ := place(id.Pos())
						emit(use{"use", at, name, fn, "local", line, ""})
					}
					return true
				}
				if o == nil || !isTop(o) {
					return true
				}
				if f, ok := o.(*types.Func); ok {
					o = f.Origin()
				}
				if v, ok := o.(*types.Var); ok {
					o = v.Origin()
				}
				at := key(o.Pos())
				if at == "" {
					return true
				}
				kind := "ref"
				if called[id] && (kindOf(o) == "func" || strings.HasSuffix(kindOf(o), "method")) {
					kind = "call"
				}
				_, line, _ := place(id.Pos())
				emit(use{"use", at, name, fn, kind, line, altOf(id.Pos())})
				return true
			})
		}
	}
}

// implementers compares each type of the project with each of its interfaces.
func implementers(list []*packages.Package, key func(token.Pos) string, emit func(any)) {
	type named struct {
		at string
		t  *types.Named
	}
	var ifaces, others []named
	for _, p := range list {
		if p.Types == nil {
			continue
		}
		for _, n := range p.Types.Scope().Names() {
			o, ok := p.Types.Scope().Lookup(n).(*types.TypeName)
			if !ok || o.IsAlias() {
				continue
			}
			t, ok := o.Type().(*types.Named)
			if !ok || t.TypeParams().Len() > 0 || key(o.Pos()) == "" {
				continue
			}
			if i, ok := t.Underlying().(*types.Interface); ok {
				if i.NumMethods() > 0 && i.IsMethodSet() {
					ifaces = append(ifaces, named{key(o.Pos()), t})
				}
			} else {
				others = append(others, named{key(o.Pos()), t})
			}
		}
	}
	for _, i := range ifaces {
		u := i.t.Underlying().(*types.Interface)
		for _, o := range others {
			switch {
			case types.Implements(o.t, u):
				emit(impl{"impl", i.at, o.at, false})
			case types.Implements(types.NewPointer(o.t), u):
				emit(impl{"impl", i.at, o.at, true})
			}
		}
	}
}
