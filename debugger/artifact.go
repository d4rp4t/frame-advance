package debugger

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

type Param struct {
	Name string `json:"name"`
	Type string `json:"type"`
}

type artifact struct {
	Structs []struct {
		Name   string  `json:"name"`
		Fields []Param `json:"fields"`
	} `json:"structs"`
	ConstructorInputs []Param `json:"constructorInputs"`
	Functions         []struct {
		Name   string `json:"name"`
		Arkade *struct {
			Inputs []Param  `json:"inputs"`
			Asm    []string `json:"asm"`
		} `json:"arkade"`
	} `json:"functions"`
}

type FunctionLayout struct {
	Name         string  `json:"name"`
	Inputs       []Param `json:"inputs"`
	Placeholders []Param `json:"placeholders"`
}

// Layout is the scalar view of an artifact's ABI: composite parameters
// expanded the way the compiler flattens them.
type Layout struct {
	Constructor []Param          `json:"constructor"`
	Functions   []FunctionLayout `json:"functions"`
}

// Field order as the compiler flattens its builtin structs.
var nativeStructs = map[string][]Param{
	"AssetId":          {{"txid", "bytes32"}, {"gidx", "int"}},
	"Outpoint":         {{"txid", "bytes32"}, {"vout", "int"}},
	"ECPoint":          {{"x", "int"}, {"y", "int"}},
	"ScriptPubKey":     {{"program", "bytes"}, {"version", "int"}},
	"AssetEntry":       {{"assetId", "AssetId"}, {"amount", "int"}},
	"AssetLookup":      {{"amount", "int"}, {"found", "bool"}},
	"AssetGroupInput":  {{"type", "int"}, {"index", "int"}, {"amount", "int"}},
	"AssetGroupOutput": {{"type", "int"}, {"index", "int"}, {"amount", "int"}},
	"G2Point":          {{"xC1", "int"}, {"xC0", "int"}, {"yC1", "int"}, {"yC0", "int"}},
}

var arrayRe = regexp.MustCompile(`^([^\[\]]+)\[(\d+)\]((?:\[\d+\])*)$`)

const maxFlattened = 4096

func flatten(p Param, structs map[string][]Param, depth int, out *[]Param) error {
	if depth > 32 || len(*out) > maxFlattened {
		return fmt.Errorf("layout of %q is too large or recursive", p.Name)
	}
	if m := arrayRe.FindStringSubmatch(p.Type); m != nil {
		n, err := strconv.Atoi(m[2])
		if err != nil || n <= 0 || n > maxFlattened {
			return fmt.Errorf("invalid array type %q", p.Type)
		}
		for i := range n {
			elem := Param{Name: fmt.Sprintf("%s.%d", p.Name, i), Type: m[1] + m[3]}
			if err := flatten(elem, structs, depth+1, out); err != nil {
				return err
			}
		}
		return nil
	}
	fields, ok := nativeStructs[p.Type]
	if !ok {
		fields, ok = structs[p.Type]
	}
	if ok {
		for _, f := range fields {
			field := Param{Name: p.Name + "." + f.Name, Type: f.Type}
			if err := flatten(field, structs, depth+1, out); err != nil {
				return err
			}
		}
		return nil
	}
	*out = append(*out, p)
	return nil
}

func flattenAll(params []Param, structs map[string][]Param) ([]Param, error) {
	out := []Param{}
	for _, p := range params {
		if err := flatten(p, structs, 0, &out); err != nil {
			return nil, err
		}
	}
	return out, nil
}

func ReadLayout(artifactJSON []byte) (*Layout, error) {
	var a artifact
	if err := json.Unmarshal(artifactJSON, &a); err != nil {
		return nil, fmt.Errorf("invalid artifact JSON: %w", err)
	}
	if len(a.Functions) == 0 {
		return nil, fmt.Errorf("artifact has no functions")
	}
	structs := make(map[string][]Param, len(a.Structs))
	for _, s := range a.Structs {
		structs[s.Name] = s.Fields
	}

	ctor, err := flattenAll(a.ConstructorInputs, structs)
	if err != nil {
		return nil, err
	}
	ctorTypes := make(map[string]string, len(ctor))
	for _, p := range ctor {
		ctorTypes[p.Name] = p.Type
	}

	layout := &Layout{Constructor: ctor, Functions: []FunctionLayout{}}
	for _, fn := range a.Functions {
		if fn.Arkade == nil {
			continue
		}
		inputs, err := flattenAll(fn.Arkade.Inputs, structs)
		if err != nil {
			return nil, fmt.Errorf("function %s: %w", fn.Name, err)
		}
		fl := FunctionLayout{Name: fn.Name, Inputs: inputs, Placeholders: []Param{}}
		seen := map[string]bool{}
		for _, tok := range fn.Arkade.Asm {
			if !strings.HasPrefix(tok, "<") || !strings.HasSuffix(tok, ">") {
				continue
			}
			name := tok[1 : len(tok)-1]
			if seen[name] {
				continue
			}
			seen[name] = true
			typ := ctorTypes[name]
			if strings.HasPrefix(name, "CONTRACT:") {
				typ = "bytes32"
			}
			fl.Placeholders = append(fl.Placeholders, Param{Name: name, Type: typ})
		}
		layout.Functions = append(layout.Functions, fl)
	}
	return layout, nil
}
