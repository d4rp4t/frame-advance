package debugger

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const (
	testKey = "0101010101010101010101010101010101010101010101010101010101010101"
	testSpk = "5120" + "aa11aa11aa11aa11aa11aa11aa11aa11aa11aa11aa11aa11aa11aa11aa11aa11"
)

func baseRequest(asm string) Request {
	return Request{
		Asm: strings.Fields(asm),
		Tx: TxSpec{
			Inputs:  []InputSpec{{Value: 1000, ScriptPubKey: testSpk}},
			Outputs: []OutputSpec{{Value: 1000, ScriptPubKey: testSpk}},
		},
		AttachPacket: true,
	}
}

func TestRunTracesEveryOpcode(t *testing.T) {
	resp := Run(baseRequest("2 3 OP_ADD 5 OP_EQUAL"))
	if resp.Error != "" || !resp.Ok {
		t.Fatalf("run failed: %+v", resp)
	}
	if len(resp.Tokens) != 5 || len(resp.States) != 6 {
		t.Fatalf("got %d tokens, %d states", len(resp.Tokens), len(resp.States))
	}
	for i, s := range resp.States {
		if s.Pc != i {
			t.Fatalf("state %d has pc %d", i, s.Pc)
		}
	}
	afterAdd := resp.States[3].Stack
	if len(afterAdd) != 1 || afterAdd[0] != "05" {
		t.Fatalf("stack after OP_ADD: %v", afterAdd)
	}
	last := resp.States[5]
	if !last.Done || len(last.Stack) != 1 || last.Stack[0] != "01" {
		t.Fatalf("final state: %+v", last)
	}
}

func TestRunLocatesFailure(t *testing.T) {
	resp := Run(baseRequest("1 2 OP_EQUALVERIFY 1"))
	if resp.Error != "" || resp.Ok || resp.Failure == nil {
		t.Fatalf("expected a script failure: %+v", resp)
	}
	if resp.Failure.Pc != 2 || resp.Failure.Opcode != "OP_EQUALVERIFY" {
		t.Fatalf("failure: %+v", resp.Failure)
	}
	if len(resp.States) != 3 {
		t.Fatalf("got %d states before the failure", len(resp.States))
	}
}

func TestRunSkippedBranch(t *testing.T) {
	resp := Run(baseRequest("0 OP_IF 7 OP_ELSE 9 OP_ENDIF 9 OP_EQUAL"))
	if !resp.Ok {
		t.Fatalf("run failed: %+v", resp)
	}
	if resp.States[2].Executing || !resp.States[4].Executing {
		t.Fatalf("branch flags: %+v", resp.States)
	}
}

func TestRunIntrospection(t *testing.T) {
	req := baseRequest("0 OP_INSPECTOUTPUTVALUE 0 OP_INSPECTINPUTVALUE OP_GREATERTHANOREQUAL")
	if resp := Run(req); !resp.Ok {
		t.Fatalf("run failed: %+v", resp)
	}
	req.Tx.Outputs[0].Value = 999
	if resp := Run(req); resp.Ok || resp.Failure == nil {
		t.Fatalf("expected failure with a smaller output: %+v", resp)
	}
}

func TestRunSignsWitness(t *testing.T) {
	req := baseRequest("<user> OP_CHECKSIG")
	req.Bindings = map[string]Value{"user": {Type: "pubkey", Value: "pub:" + testKey}}
	req.Witness = []Value{{Name: "userSig", Type: "signature", Value: "sig:" + testKey}}
	if resp := Run(req); !resp.Ok {
		t.Fatalf("signed spend failed: %+v", resp)
	}
	req.Witness[0].Value = strings.Repeat("11", 64)
	if resp := Run(req); resp.Ok {
		t.Fatal("garbage signature passed OP_CHECKSIG")
	}
}

func TestAssembleErrors(t *testing.T) {
	for _, asm := range []string{"OP_NOPE", "<missing>", "0xzz", "OP_DATA_2", "abc"} {
		if resp := Run(baseRequest(asm)); resp.Error == "" {
			t.Errorf("%q assembled", asm)
		}
	}
}

func TestLayoutFlattensStructs(t *testing.T) {
	raw, err := os.ReadFile("testdata/struct_vault.json")
	if err != nil {
		t.Fatal(err)
	}
	layout, err := ReadLayout(raw)
	if err != nil {
		t.Fatal(err)
	}
	for _, fn := range layout.Functions {
		for _, p := range fn.Placeholders {
			if p.Type == "" {
				t.Errorf("%s: placeholder <%s> has no scalar type", fn.Name, p.Name)
			}
		}
	}
	for _, p := range layout.Constructor {
		if strings.ContainsAny(p.Type, "[]") {
			t.Errorf("constructor input %s kept composite type %s", p.Name, p.Type)
		}
	}
}

// Every Arkade Script of the compiler's golden artifacts must assemble.
func TestGoldenArtifactsAssemble(t *testing.T) {
	root := os.Getenv("ARKADE_COMPILER_GOLDEN")
	if root == "" {
		root = "testdata"
	}
	var files []string
	_ = filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err == nil && strings.HasSuffix(path, ".json") && !strings.HasSuffix(path, ".debug.json") {
			files = append(files, path)
		}
		return nil
	})
	if len(files) == 0 {
		t.Fatal("no artifacts found")
	}
	scripts := 0
	for _, file := range files {
		raw, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		var a artifact
		if err := json.Unmarshal(raw, &a); err != nil || len(a.Functions) == 0 {
			continue
		}
		if _, err := ReadLayout(raw); err != nil {
			t.Errorf("%s: %v", file, err)
			continue
		}
		for _, fn := range a.Functions {
			if fn.Arkade == nil {
				continue
			}
			_, err := Assemble(fn.Arkade.Asm, func(string) ([]byte, error) {
				return make([]byte, 32), nil
			})
			if err != nil {
				t.Errorf("%s %s: %v", file, fn.Name, err)
			}
			scripts++
		}
	}
	t.Logf("assembled %d scripts from %d files", scripts, len(files))
}
