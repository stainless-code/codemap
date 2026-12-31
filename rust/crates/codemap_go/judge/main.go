// Says what the files of a folder declare, import and call, with go/ast alone.
// One line for each: file, kind, name, first line, last line.
//
// `compare.ts` runs it.
package main

import (
	"bufio"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

type judge struct {
	files *token.FileSet
	path  string
	out   *bufio.Writer
}

func (j *judge) add(kind, name string, start, end token.Pos) {
	line := func(at token.Pos) int { return j.files.PositionFor(at, false).Line }
	fmt.Fprintf(j.out, "%s\t%s\t%s\t%d\t%d\n", j.path, kind, name, line(start), line(end))
}

func main() {
	root := os.Args[1]
	out := bufio.NewWriter(os.Stdout)
	defer out.Flush()
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			name := entry.Name()
			if path != root && (strings.HasPrefix(name, ".") || name == "vendor" || name == "node_modules") {
				return filepath.SkipDir
			}
			return nil
		}
		if !entry.Type().IsRegular() || !strings.HasSuffix(path, ".go") {
			return nil
		}
		relative, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		j := &judge{files: token.NewFileSet(), path: filepath.ToSlash(relative), out: out}
		file, err := parser.ParseFile(j.files, path, nil, parser.ParseComments|parser.SkipObjectResolution)
		if err != nil {
			fmt.Fprintf(out, "%s\tbroken\t\t0\t0\n", j.path)
			return nil
		}
		j.file(file)
		return nil
	})
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func (j *judge) file(file *ast.File) {
	for _, one := range file.Imports {
		j.add("import", strings.Trim(one.Path.Value, "\"`"), one.Path.Pos(), one.Path.Pos())
	}
	for _, declaration := range file.Decls {
		switch one := declaration.(type) {
		case *ast.FuncDecl:
			j.function(one)
		case *ast.GenDecl:
			for _, spec := range one.Specs {
				j.spec(one.Tok, spec)
			}
		}
		ast.Inspect(declaration, func(node ast.Node) bool {
			if call, ok := node.(*ast.CallExpr); ok {
				if name := called(call.Fun); name != nil {
					j.add("call", name.Name, name.Pos(), name.Pos())
				}
			}
			return true
		})
	}
}

func (j *judge) function(one *ast.FuncDecl) {
	name, kind := one.Name.Name, "function"
	if one.Recv != nil && len(one.Recv.List) > 0 {
		kind = "method"
		if receiver := called(one.Recv.List[0].Type); receiver != nil {
			name = receiver.Name + "." + name
		}
	}
	j.add(kind, name, one.Pos(), one.End()-1)
	if one.Name.IsExported() {
		j.add("exported", name, one.Pos(), one.Pos())
	}
	for _, field := range one.Type.Params.List {
		for _, parameter := range field.Names {
			j.add("parameter", one.Name.Name+" "+parameter.Name, parameter.Pos(), parameter.Pos())
		}
	}
}

func (j *judge) spec(word token.Token, spec ast.Spec) {
	switch one := spec.(type) {
	case *ast.TypeSpec:
		kind := "type"
		switch typ := one.Type.(type) {
		case *ast.StructType:
			kind = "struct"
			j.members("property", one, typ.Fields)
		case *ast.InterfaceType:
			kind = "interface"
			j.members("member", one, typ.Methods)
		}
		j.add(kind, one.Name.Name, one.Name.Pos(), one.End()-1)
	case *ast.ValueSpec:
		for _, name := range one.Names {
			if name.Name != "_" {
				j.add(word.String(), name.Name, name.Pos(), name.Pos())
			}
		}
	}
}

func (j *judge) members(kind string, of *ast.TypeSpec, fields *ast.FieldList) {
	if of.Assign.IsValid() {
		return
	}
	for _, field := range fields.List {
		for _, name := range field.Names {
			j.add(kind, of.Name.Name+"."+name.Name, name.Pos(), name.Pos())
		}
	}
}

// The last name in front of the brackets. A conversion such as `[]byte(x)` or
// `(*T)(x)` has none, but the receiver `*T` has one.
func called(expression ast.Expr) *ast.Ident {
	switch one := expression.(type) {
	case *ast.Ident:
		return one
	case *ast.SelectorExpr:
		return one.Sel
	case *ast.IndexExpr:
		return called(one.X)
	case *ast.IndexListExpr:
		return called(one.X)
	case *ast.StarExpr:
		return called(one.X)
	case *ast.ParenExpr:
		if _, ok := one.X.(*ast.StarExpr); !ok {
			return called(one.X)
		}
	}
	return nil
}
