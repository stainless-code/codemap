// decl prints what a Go file declares, each with its code from go/printer, without comments.
package main

import (
	"bytes"
	"encoding/json"
	"go/ast"
	"go/parser"
	"go/printer"
	"go/token"
	"io"
	"os"
)

func main() {
	src, _ := io.ReadAll(os.Stdin)
	set := token.NewFileSet()
	file, err := parser.ParseFile(set, "a.go", src, 0)
	if err != nil {
		os.Exit(3)
	}
	out := map[string][]string{}
	add := func(name string, node any) {
		var b bytes.Buffer
		printer.Fprint(&b, token.NewFileSet(), node)
		if name != "_" {
			out[name] = append(out[name], b.String())
		}
	}
	for _, d := range file.Decls {
		switch d := d.(type) {
		case *ast.FuncDecl:
			name := d.Name.Name
			if d.Recv != nil && len(d.Recv.List) > 0 {
				t := d.Recv.List[0].Type
				for {
					switch x := t.(type) {
					case *ast.StarExpr:
						t = x.X
						continue
					case *ast.IndexExpr:
						t = x.X
						continue
					case *ast.IndexListExpr:
						t = x.X
						continue
					case *ast.ParenExpr:
						t = x.X
						continue
					case *ast.Ident:
						name = x.Name + "." + name
					}
					break
				}
			}
			add(name, d)
		case *ast.GenDecl:
			for _, s := range d.Specs {
				switch s := s.(type) {
				case *ast.TypeSpec:
					add(s.Name.Name, s)
				case *ast.ValueSpec:
					for _, n := range s.Names {
						add(n.Name, s)
					}
				}
			}
		}
	}
	json.NewEncoder(os.Stdout).Encode(out)
}
