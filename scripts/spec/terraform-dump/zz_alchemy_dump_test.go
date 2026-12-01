// Dumps the Better Stack Terraform provider's exact wire bindings and attribute schemas as JSON.
//
// This file is NOT part of this repository's build. scripts/spec/dump-terraform.ts compiles it into
// the provider package of the read-only reference checkout (../refs/terraform-provider-betterstack)
// with `go test -overlay`, so it can read the unexported bindings and call every resource's Schema()
// without modifying the checkout. Output: the path in $ALCHEMY_DUMP_OUT.
package provider

import (
	"context"
	"encoding/json"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
	"unsafe"

	"github.com/hashicorp/terraform-plugin-framework/attr"
	"github.com/hashicorp/terraform-plugin-framework/datasource"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/defaults"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

type dumpAttr struct {
	Kind          string               `json:"kind"`
	GoType        string               `json:"goType"`
	TfType        json.RawMessage      `json:"tfType"`
	Required      bool                 `json:"required,omitempty"`
	Optional      bool                 `json:"optional,omitempty"`
	Computed      bool                 `json:"computed,omitempty"`
	Sensitive     bool                 `json:"sensitive,omitempty"`
	WriteOnly     bool                 `json:"writeOnly,omitempty"`
	Description   string               `json:"description,omitempty"`
	Markdown      string               `json:"markdownDescription,omitempty"`
	Deprecation   string               `json:"deprecationMessage,omitempty"`
	Default       interface{}          `json:"default,omitempty"`
	HasDefault    bool                 `json:"hasDefault,omitempty"`
	PlanModifiers []dumpModifier       `json:"planModifiers,omitempty"`
	Validators    []dumpModifier       `json:"validators,omitempty"`
	Enum          []interface{}        `json:"enum,omitempty"`
	Nesting       string               `json:"nesting,omitempty"`
	Attributes    map[string]*dumpAttr `json:"attributes,omitempty"`
}

type dumpModifier struct {
	Type        string `json:"type"`
	Inner       string `json:"inner,omitempty"`
	Description string `json:"description"`
}

type dumpSchema struct {
	TypeName         string               `json:"typeName"`
	Description      string               `json:"description"`
	Markdown         string               `json:"markdownDescription,omitempty"`
	Attributes       map[string]*dumpAttr `json:"attributes"`
	ConfigValidators []string             `json:"configValidators,omitempty"`
	// Source facts read from the generated Go file (go/ast, exact).
	File            string              `json:"file"`
	Bindings        []string            `json:"bindings"`
	BodyKeys        map[string][]string `json:"bodyKeys"`
	ReadWriteOnly   []string            `json:"readWriteOnly,omitempty"`
	UsesTeam        bool                `json:"usesTeam"`
	KeptOnRemoval   []string            `json:"keptOnRemoval,omitempty"`
	ClientCalls     []string            `json:"clientCalls"`
	StatusChecks    []string            `json:"statusChecks,omitempty"`
	Methods         []string            `json:"methods"`
	ErrorMessages   []string            `json:"errorMessages,omitempty"`
	// PathVars maps each path variable the file fills to the attribute that fills it.
	PathVars map[string][]string `json:"pathVars,omitempty"`
	// ReadKeys are the wire keys the file reads from an API object (attrs["x"]).
	ReadKeys []string `json:"readKeys,omitempty"`
	// ReadHelpers are the conversions applied to each read key (datetimeValue, int64FromAPI, ...).
	ReadHelpers map[string][]string `json:"readHelpers,omitempty"`
}

type dumpBinding struct {
	Var     string                 `json:"var"`
	Binding *apiBinding            `json:"binding"`
	Waits   map[string]interface{} `json:"waitsParsed,omitempty"`
	InPlace []map[string]interface{} `json:"inPlaceParsed,omitempty"`
}

type dumpOut struct {
	Bindings    []dumpBinding `json:"bindings"`
	Resources   []dumpSchema  `json:"resources"`
	DataSources []dumpSchema  `json:"dataSources"`
}

// readable returns a copy of v whose unexported fields can be read through reflection.
func readable(v reflect.Value) reflect.Value {
	cp := reflect.New(v.Type()).Elem()
	cp.Set(v)
	return cp
}

func unexported(v reflect.Value, name string) reflect.Value {
	f := v.FieldByName(name)
	if !f.IsValid() {
		return f
	}
	return reflect.NewAt(f.Type(), unsafe.Pointer(f.UnsafeAddr())).Elem()
}

func describe(ctx context.Context, x interface{}) string {
	if d, ok := x.(interface{ Description(context.Context) string }); ok {
		return d.Description(ctx)
	}
	return ""
}

func typeName(x interface{}) string { return reflect.TypeOf(x).String() }

func modifiers(ctx context.Context, list reflect.Value) []dumpModifier {
	out := []dumpModifier{}
	if !list.IsValid() || list.Kind() != reflect.Slice {
		return out
	}
	for i := 0; i < list.Len(); i++ {
		el := list.Index(i).Interface()
		m := dumpModifier{Type: typeName(el), Description: describe(ctx, el)}
		// replaceWarning* wrappers embed the real modifier as their first field.
		rv := readable(reflect.ValueOf(el))
		if rv.Kind() == reflect.Struct && rv.NumField() > 0 && strings.Contains(m.Type, "replaceWarning") {
			inner := unexported(rv, rv.Type().Field(0).Name)
			if inner.IsValid() && !inner.IsNil() {
				m.Inner = typeName(inner.Interface())
				m.Description = describe(ctx, inner.Interface())
			}
		}
		out = append(out, m)
	}
	return out
}

func enumFrom(validators reflect.Value) []interface{} {
	if !validators.IsValid() || validators.Kind() != reflect.Slice {
		return nil
	}
	for i := 0; i < validators.Len(); i++ {
		el := validators.Index(i).Elem()
		if !strings.HasSuffix(el.Type().String(), "oneOfValidator") {
			continue
		}
		vals := unexported(readable(el), "values")
		out := []interface{}{}
		for j := 0; j < vals.Len(); j++ {
			switch x := vals.Index(j).Interface().(type) {
			case types.String:
				out = append(out, x.ValueString())
			case types.Int64:
				out = append(out, x.ValueInt64())
			}
		}
		return out
	}
	return nil
}

func defaultValue(ctx context.Context, d interface{}) interface{} {
	switch x := d.(type) {
	case defaults.String:
		r := &defaults.StringResponse{}
		x.DefaultString(ctx, defaults.StringRequest{}, r)
		return r.PlanValue.ValueString()
	case defaults.Bool:
		r := &defaults.BoolResponse{}
		x.DefaultBool(ctx, defaults.BoolRequest{}, r)
		return r.PlanValue.ValueBool()
	case defaults.Int64:
		r := &defaults.Int64Response{}
		x.DefaultInt64(ctx, defaults.Int64Request{}, r)
		return r.PlanValue.ValueInt64()
	case defaults.Float64:
		r := &defaults.Float64Response{}
		x.DefaultFloat64(ctx, defaults.Float64Request{}, r)
		return r.PlanValue.ValueFloat64()
	case defaults.List:
		r := &defaults.ListResponse{}
		x.DefaultList(ctx, defaults.ListRequest{}, r)
		return attrJSON(ctx, r.PlanValue)
	case defaults.Set:
		r := &defaults.SetResponse{}
		x.DefaultSet(ctx, defaults.SetRequest{}, r)
		return attrJSON(ctx, r.PlanValue)
	}
	return describe(ctx, d)
}

func attrJSON(ctx context.Context, v attr.Value) interface{} {
	// Collection defaults hold strings or numbers only; their String() form is JSON.
	var out interface{}
	if err := json.Unmarshal([]byte(v.String()), &out); err == nil {
		return out
	}
	return v.String()
}

type schemaAttr interface {
	GetType() attr.Type
	IsRequired() bool
	IsOptional() bool
	IsComputed() bool
	IsSensitive() bool
	GetDescription() string
	GetMarkdownDescription() string
	GetDeprecationMessage() string
}

func dumpAttribute(ctx context.Context, a interface{}) *dumpAttr {
	sa := a.(schemaAttr)
	tft, _ := sa.GetType().TerraformType(ctx).MarshalJSON()
	d := &dumpAttr{
		GoType:      sa.GetType().String(),
		TfType:      tft,
		Required:    sa.IsRequired(),
		Optional:    sa.IsOptional(),
		Computed:    sa.IsComputed(),
		Sensitive:   sa.IsSensitive(),
		Description: sa.GetDescription(),
		Deprecation: sa.GetDeprecationMessage(),
	}
	if md := sa.GetMarkdownDescription(); md != d.Description {
		d.Markdown = md
	}
	if w, ok := a.(interface{ IsWriteOnly() bool }); ok {
		d.WriteOnly = w.IsWriteOnly()
	}
	rv := reflect.ValueOf(a)
	if rv.Kind() == reflect.Pointer {
		rv = rv.Elem()
	}
	d.PlanModifiers = modifiers(ctx, rv.FieldByName("PlanModifiers"))
	d.Validators = modifiers(ctx, rv.FieldByName("Validators"))
	d.Enum = enumFrom(rv.FieldByName("Validators"))
	if def := rv.FieldByName("Default"); def.IsValid() && !def.IsNil() {
		d.HasDefault = true
		d.Default = defaultValue(ctx, def.Interface())
	}
	t := rv.Type().Name()
	d.Kind = t
	var nested reflect.Value
	switch {
	case t == "SingleNestedAttribute":
		d.Nesting = "single"
		nested = rv.FieldByName("Attributes")
	case strings.HasSuffix(t, "NestedAttribute"):
		d.Nesting = strings.ToLower(strings.TrimSuffix(t, "NestedAttribute"))
		nested = rv.FieldByName("NestedObject").FieldByName("Attributes")
	}
	if nested.IsValid() {
		d.Attributes = map[string]*dumpAttr{}
		for _, k := range nested.MapKeys() {
			d.Attributes[k.String()] = dumpAttribute(ctx, nested.MapIndex(k).Interface())
		}
	}
	return d
}

func dumpAttributes(ctx context.Context, attrs reflect.Value) map[string]*dumpAttr {
	out := map[string]*dumpAttr{}
	for _, k := range attrs.MapKeys() {
		out[k.String()] = dumpAttribute(ctx, attrs.MapIndex(k).Interface())
	}
	return out
}

// sourceFacts reads the generated Go file of one resource/data source with go/ast.
func sourceFacts(t *testing.T, file string, s *dumpSchema) {
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, file, nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	s.File = filepath.Base(file)
	s.BodyKeys = map[string][]string{}
	bindings := map[string]bool{}
	calls := map[string]bool{}
	writeOnly := map[string]bool{}
	statuses := map[string]bool{}
	errs := map[string]bool{}
	tags := map[string]string{}
	pathVars := map[string]map[string]bool{}
	readKeys := map[string]bool{}
	readHelpers := map[string]map[string]bool{}
	for _, decl := range f.Decls {
		gd, ok := decl.(*ast.GenDecl)
		if !ok {
			continue
		}
		for _, spec := range gd.Specs {
			ts, ok := spec.(*ast.TypeSpec)
			if !ok || !strings.HasSuffix(ts.Name.Name, "Model") {
				continue
			}
			st, ok := ts.Type.(*ast.StructType)
			if !ok {
				continue
			}
			for _, fld := range st.Fields.List {
				if fld.Tag == nil || len(fld.Names) != 1 {
					continue
				}
				tag, _ := strconv.Unquote(fld.Tag.Value)
				if m := tfsdkTag.FindStringSubmatch(tag); m != nil {
					tags[ts.Name.Name+"."+fld.Names[0].Name] = m[1]
					if _, seen := tags[fld.Names[0].Name]; !seen {
						tags[fld.Names[0].Name] = m[1]
					}
				}
			}
		}
	}
	for _, decl := range f.Decls {
		switch dd := decl.(type) {
		case *ast.FuncDecl:
			if dd.Recv != nil {
				s.Methods = append(s.Methods, dd.Name.Name)
			}
			name := dd.Name.Name
			keys := map[string]bool{}
			ast.Inspect(dd, func(n ast.Node) bool {
				switch x := n.(type) {
				case *ast.Ident:
					if strings.HasSuffix(x.Name, "Binding") && x.Name != "apiBinding" && x.Obj == nil {
						bindings[x.Name] = true
					}
				case *ast.SelectorExpr:
					if inner, ok := x.X.(*ast.SelectorExpr); ok {
						if id, ok := inner.X.(*ast.Ident); ok && id.Name == "r" && inner.Sel.Name == "client" {
							calls[x.Sel.Name] = true
						}
					}
					if id, ok := x.X.(*ast.Ident); ok && id.Name == "client" {
						calls[x.Sel.Name] = true
					}
				case *ast.CallExpr:
					if id, ok := x.Fun.(*ast.Ident); ok && id.Name == "inTeam" {
						s.UsesTeam = true
					}
					// mergeAPIRead(raw, prior, apiValueShape{WriteOnly: true}) assigned to attrs["x"]
				case *ast.AssignStmt:
					if len(x.Lhs) == 1 {
						if ix, ok := x.Lhs[0].(*ast.IndexExpr); ok {
							if id, ok := ix.X.(*ast.Ident); ok {
								if lit, ok := ix.Index.(*ast.BasicLit); ok && lit.Kind == token.STRING {
									key, _ := strconv.Unquote(lit.Value)
									if id.Name == "body" {
										keys[key] = true
									}
									if id.Name == "vars" && len(x.Rhs) == 1 {
										if c, ok := x.Rhs[0].(*ast.CallExpr); ok {
											if sel, ok := c.Fun.(*ast.SelectorExpr); ok {
												if inner, ok := sel.X.(*ast.SelectorExpr); ok {
													attr := tags[inner.Sel.Name]
													if attr == "" {
														attr = "?" + inner.Sel.Name
													}
													if pathVars[key] == nil {
														pathVars[key] = map[string]bool{}
													}
													pathVars[key][attr] = true
												}
											}
										}
									}
									if id.Name == "attrs" && len(x.Rhs) == 1 {
										if c, ok := x.Rhs[0].(*ast.CallExpr); ok && len(c.Args) == 3 {
											if cl, ok := c.Args[2].(*ast.CompositeLit); ok {
												for _, e := range cl.Elts {
													if kv, ok := e.(*ast.KeyValueExpr); ok {
														if k, ok := kv.Key.(*ast.Ident); ok && k.Name == "WriteOnly" {
															if v, ok := kv.Value.(*ast.Ident); ok && v.Name == "true" {
																writeOnly[key] = true
															}
														}
													}
												}
											}
										}
									}
								}
							}
						}
					}
				case *ast.IfStmt:
					if as, ok := x.Init.(*ast.AssignStmt); ok && len(as.Rhs) == 1 {
						if c, ok := as.Rhs[0].(*ast.CallExpr); ok && len(c.Args) >= 1 {
							if ix, ok := c.Args[0].(*ast.IndexExpr); ok {
								if id, ok := ix.X.(*ast.Ident); ok && id.Name == "attrs" {
									if lit, ok := ix.Index.(*ast.BasicLit); ok && lit.Kind == token.STRING {
										key, _ := strconv.Unquote(lit.Value)
										if readHelpers[key] == nil {
											readHelpers[key] = map[string]bool{}
										}
										if fn, ok := c.Fun.(*ast.Ident); ok {
											readHelpers[key][fn.Name] = true
										}
										ast.Inspect(x.Body, func(n ast.Node) bool {
											if cc, ok := n.(*ast.CallExpr); ok {
												if fn, ok := cc.Fun.(*ast.Ident); ok && strings.HasSuffix(fn.Name, "Value") {
													readHelpers[key][fn.Name] = true
												}
											}
											return true
										})
									}
								}
							}
						}
					}
				case *ast.IndexExpr:
					if id, ok := x.X.(*ast.Ident); ok && id.Name == "attrs" {
						if lit, ok := x.Index.(*ast.BasicLit); ok && lit.Kind == token.STRING {
							key, _ := strconv.Unquote(lit.Value)
							readKeys[key] = true
						}
					}
				case *ast.BinaryExpr:
					if id, ok := x.X.(*ast.Ident); ok && id.Name == "status" {
						if lit, ok := x.Y.(*ast.BasicLit); ok {
							statuses[x.Op.String()+lit.Value] = true
						}
					}
				case *ast.BasicLit:
					if x.Kind == token.STRING && (strings.Contains(x.Value, "already exists") || strings.Contains(x.Value, "can't be") || strings.Contains(x.Value, "cannot")) {
						v, _ := strconv.Unquote(x.Value)
						errs[v] = true
					}
				}
				return true
			})
			if dd.Recv != nil && (name == "body" || name == "bodyForUpdate" || name == "postCreateBody" || name == "updateBody") {
				s.BodyKeys[name] = sortedSet(keys)
			}
		case *ast.GenDecl:
			for _, spec := range dd.Specs {
				vs, ok := spec.(*ast.ValueSpec)
				if !ok || len(vs.Names) != 1 || !strings.HasSuffix(vs.Names[0].Name, "KeptOnRemoval") || len(vs.Values) != 1 {
					continue
				}
				ast.Inspect(vs.Values[0], func(n ast.Node) bool {
					if lit, ok := n.(*ast.BasicLit); ok && lit.Kind == token.STRING {
						v, _ := strconv.Unquote(lit.Value)
						s.KeptOnRemoval = append(s.KeptOnRemoval, v)
					}
					return true
				})
			}
		}
	}
	if len(pathVars) > 0 {
		s.PathVars = map[string][]string{}
		for k, v := range pathVars {
			s.PathVars[k] = sortedSet(v)
		}
	}
	s.ReadKeys = sortedSet(readKeys)
	if len(readHelpers) > 0 {
		s.ReadHelpers = map[string][]string{}
		for k, v := range readHelpers {
			s.ReadHelpers[k] = sortedSet(v)
		}
	}
	s.Bindings = sortedSet(bindings)
	s.ClientCalls = sortedSet(calls)
	s.ReadWriteOnly = sortedSet(writeOnly)
	s.StatusChecks = sortedSet(statuses)
	s.ErrorMessages = sortedSet(errs)
	sort.Strings(s.Methods)
	sort.Strings(s.KeptOnRemoval)
}

var tfsdkTag = regexp.MustCompile(`tfsdk:"([^"]+)"`)

func sortedSet(m map[string]bool) []string {
	out := []string{}
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func bindingVarNames(t *testing.T) []string {
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, "bindings.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, decl := range f.Decls {
		gd, ok := decl.(*ast.GenDecl)
		if !ok {
			continue
		}
		for _, spec := range gd.Specs {
			vs := spec.(*ast.ValueSpec)
			if vs.Names[0].Name != "allBindings" {
				continue
			}
			names := []string{}
			for _, e := range vs.Values[0].(*ast.CompositeLit).Elts {
				names = append(names, e.(*ast.Ident).Name)
			}
			return names
		}
	}
	t.Fatal("allBindings not found")
	return nil
}

func parseJSON(s string) interface{} {
	if s == "" {
		return nil
	}
	var out interface{}
	if err := json.Unmarshal([]byte(s), &out); err != nil {
		panic(err)
	}
	return out
}

func TestAlchemyDump(t *testing.T) {
	outPath := os.Getenv("ALCHEMY_DUMP_OUT")
	if outPath == "" {
		t.Skip("ALCHEMY_DUMP_OUT not set")
	}
	ctx := context.Background()
	out := dumpOut{}
	names := bindingVarNames(t)
	if len(names) != len(allBindings) {
		t.Fatalf("allBindings: %d names, %d values", len(names), len(allBindings))
	}
	for i, b := range allBindings {
		db := dumpBinding{Var: names[i], Binding: b}
		if len(b.Waits) > 0 {
			db.Waits = map[string]interface{}{}
			for k, v := range b.Waits {
				db.Waits[k] = parseJSON(v)
			}
		}
		for _, ip := range b.InPlace {
			db.InPlace = append(db.InPlace, map[string]interface{}{"field": ip.Field, "wait": parseJSON(ip.Wait), "unsetWait": parseJSON(ip.UnsetWait)})
		}
		out.Bindings = append(out.Bindings, db)
	}
	p := &BetterStackProvider{}
	for _, nf := range p.Resources(ctx) {
		r := nf()
		mr := &resource.MetadataResponse{}
		r.Metadata(ctx, resource.MetadataRequest{ProviderTypeName: "betterstack"}, mr)
		sr := &resource.SchemaResponse{}
		r.Schema(ctx, resource.SchemaRequest{}, sr)
		s := dumpSchema{TypeName: mr.TypeName, Description: sr.Schema.Description, Attributes: dumpAttributes(ctx, reflect.ValueOf(sr.Schema.Attributes))}
		if sr.Schema.MarkdownDescription != s.Description {
			s.Markdown = sr.Schema.MarkdownDescription
		}
		if cv, ok := r.(resource.ResourceWithConfigValidators); ok {
			for _, v := range cv.ConfigValidators(ctx) {
				s.ConfigValidators = append(s.ConfigValidators, v.Description(ctx))
			}
		}
		sourceFacts(t, "resource_"+strings.TrimPrefix(mr.TypeName, "betterstack_")+".go", &s)
		out.Resources = append(out.Resources, s)
	}
	for _, nf := range p.DataSources(ctx) {
		r := nf()
		mr := &datasource.MetadataResponse{}
		r.Metadata(ctx, datasource.MetadataRequest{ProviderTypeName: "betterstack"}, mr)
		sr := &datasource.SchemaResponse{}
		r.Schema(ctx, datasource.SchemaRequest{}, sr)
		s := dumpSchema{TypeName: mr.TypeName, Description: sr.Schema.Description, Attributes: dumpAttributes(ctx, reflect.ValueOf(sr.Schema.Attributes))}
		if sr.Schema.MarkdownDescription != s.Description {
			s.Markdown = sr.Schema.MarkdownDescription
		}
		if cv, ok := r.(datasource.DataSourceWithConfigValidators); ok {
			for _, v := range cv.ConfigValidators(ctx) {
				s.ConfigValidators = append(s.ConfigValidators, v.Description(ctx))
			}
		}
		sourceFacts(t, "data_source_"+strings.TrimPrefix(mr.TypeName, "betterstack_")+".go", &s)
		out.DataSources = append(out.DataSources, s)
	}
	sort.Slice(out.Resources, func(i, j int) bool { return out.Resources[i].TypeName < out.Resources[j].TypeName })
	sort.Slice(out.DataSources, func(i, j int) bool { return out.DataSources[i].TypeName < out.DataSources[j].TypeName })
	data, err := json.MarshalIndent(out, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(outPath, append(data, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
}
