// Offline go/types driver. The project is JSON input, never a build target.
// No go list, module fetching, processors or repository command is invoked.
package main

import (
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"go/types"
	"os"
	"path"
	"runtime"
	"sort"
	"strings"
	"unicode/utf16"
)

type Source struct{ Path, Text string }
type Request struct {
	Module string
	Files  []Source
}
type Unit struct {
	files []*ast.File
	name  string
	pkg   *types.Package
	busy  bool
}
type Issue struct {
	File    string `json:"file"`
	Line    int    `json:"line"`
	Col     int    `json:"col"`
	Message string `json:"message"`
}
type Entry struct {
	File     string `json:"file"`
	Line     int    `json:"line"`
	Col      int    `json:"col"`
	Name     string `json:"name"`
	Target   string `json:"target"`
	DLine    int    `json:"dline"`
	DCol     int    `json:"dcol"`
	Role     string `json:"role"`
	Provider string `json:"provider"`
}
type Resolver struct {
	fset        *token.FileSet
	packages    map[string]*Unit
	src         map[string][]string
	diagnostics []Issue
	issues      map[string]map[int]bool
	errors      int
	entries     []Entry
}

func (r *Resolver) pos(pos token.Pos) token.Position {
	p := r.fset.PositionFor(pos, false)
	if rows, ok := r.src[p.Filename]; ok && p.Line > 0 && p.Line <= len(rows) && p.Column > 0 && p.Column <= len(rows[p.Line-1])+1 {
		p.Column = 1 + len(utf16.Encode([]rune(rows[p.Line-1][:p.Column-1])))
	}
	return p
}
func (r *Resolver) errorAt(p token.Position, message string) {
	if _, ok := r.src[p.Filename]; !ok {
		return
	}
	r.errors++
	if r.issues[p.Filename] == nil {
		r.issues[p.Filename] = make(map[int]bool)
	}
	r.issues[p.Filename][p.Line] = true
	if len(r.diagnostics) < 80 {
		if len(message) > 180 {
			message = message[:180]
		}
		r.diagnostics = append(r.diagnostics, Issue{p.Filename, p.Line, p.Column, message})
	}
}
func leaf(e ast.Expr) *ast.Ident {
	switch x := e.(type) {
	case *ast.Ident:
		return x
	case *ast.SelectorExpr:
		return x.Sel
	case *ast.IndexExpr:
		return leaf(x.X)
	case *ast.IndexListExpr:
		return leaf(x.X)
	case *ast.ParenExpr:
		return leaf(x.X)
	}
	return nil
}
func (r *Resolver) Import(key string) (*types.Package, error) {
	if key == "unsafe" {
		return types.Unsafe, nil
	}
	u := r.packages[key]
	if u == nil {
		return nil, fmt.Errorf("dependency %q outside analysis scope", key)
	}
	if u.pkg != nil {
		return u.pkg, nil
	}
	if u.busy {
		return nil, fmt.Errorf("import cycle at %s", key)
	}
	u.busy = true
	defer func() { u.busy = false }()
	cfg := &types.Config{
		Importer: r, DisableUnusedImportCheck: true,
		Error: func(err error) {
			if e, ok := err.(types.Error); ok {
				r.errorAt(r.pos(e.Pos), e.Msg)
			}
		},
	}
	info := &types.Info{Uses: make(map[*ast.Ident]types.Object)}
	pkg, err := cfg.Check(key, r.fset, u.files, info)
	u.pkg = pkg
	calls := make(map[*ast.Ident]bool)
	for _, f := range u.files {
		ast.Inspect(f, func(n ast.Node) bool {
			if c, ok := n.(*ast.CallExpr); ok {
				if id := leaf(c.Fun); id != nil {
					calls[id] = true
				}
			}
			return true
		})
	}
	for id, obj := range info.Uses {
		if !obj.Pos().IsValid() {
			continue
		}
		switch obj.(type) {
		case *types.Func, *types.TypeName, *types.Var, *types.Const:
		default:
			continue
		}
		a, b := r.pos(id.Pos()), r.pos(obj.Pos())
		// go/types can return the first object in a redeclaration even
		// when that declaration is invalid. Neither side may be in error.
		if _, ok := r.src[b.Filename]; !ok || r.issues[a.Filename][a.Line] || r.issues[b.Filename][b.Line] {
			continue
		}
		role := "reference"
		if _, ok := obj.(*types.Func); ok && calls[id] {
			role = "call"
		}
		r.entries = append(r.entries, Entry{a.Filename, a.Line, a.Column, id.Name, b.Filename, b.Line, b.Column, role, "gotypes"})
	}
	if pkg == nil {
		return nil, err
	}
	return pkg, nil
}
func main() {
	var req Request
	if err := json.NewDecoder(os.Stdin).Decode(&req); err != nil {
		panic(err)
	}
	r := Resolver{fset: token.NewFileSet(), packages: map[string]*Unit{}, src: map[string][]string{}, issues: map[string]map[int]bool{},
		entries: []Entry{}, diagnostics: []Issue{}}
	for _, src := range req.Files {
		r.src[src.Path] = strings.Split(src.Text, "\n")
		f, err := parser.ParseFile(r.fset, src.Path, src.Text, parser.SkipObjectResolution)
		if err != nil {
			r.errorAt(token.Position{Filename: src.Path, Line: 1, Column: 1}, "Go parse error")
			continue
		}
		key := path.Join(req.Module, path.Dir(src.Path))
		if strings.HasSuffix(f.Name.Name, "_test") {
			key += "#external-tests"
		}
		unit := r.packages[key]
		if unit == nil {
			unit = &Unit{name: f.Name.Name}
			r.packages[key] = unit
		}
		unit.files = append(unit.files, f)
	}
	var keys []string
	for k := range r.packages {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		r.Import(k)
	}
	sort.Slice(r.entries, func(i, j int) bool {
		a, b := r.entries[i], r.entries[j]
		if a.File != b.File {
			return a.File < b.File
		}
		if a.Line != b.Line {
			return a.Line < b.Line
		}
		return a.Col < b.Col
	})
	err := json.NewEncoder(os.Stdout).Encode(map[string]interface{}{"status": "go/types " + runtime.Version(), "issues": len(r.issues), "diagnostics": r.diagnostics,
		"errors": r.errors, "entries": r.entries, "files": len(req.Files)})
	if err != nil {
		panic(err)
	}
}
