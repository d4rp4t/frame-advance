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

// replay rebuilds the full stacks of every step from the deltas.
func replay(t *testing.T, resp Response) (stacks, alts [][]string) {
	t.Helper()
	apply := func(cur []string, d Delta) []string {
		if d.Keep > len(cur) || len(cur)-d.Keep != len(d.Popped) {
			t.Fatalf("delta %+v does not fit a stack of %d", d, len(cur))
		}
		next := append([]string{}, cur[:d.Keep]...)
		for _, id := range d.Push {
			next = append(next, resp.Values[id])
		}
		return next
	}
	var stack, alt []string
	for _, step := range resp.Steps {
		stack, alt = apply(stack, step.Stack), apply(alt, step.Alt)
		stacks, alts = append(stacks, stack), append(alts, alt)
	}
	return stacks, alts
}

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
	if len(resp.Tokens) != 5 || len(resp.Steps) != 6 {
		t.Fatalf("got %d tokens, %d steps", len(resp.Tokens), len(resp.Steps))
	}
	for i, s := range resp.Steps {
		if s.Pc != i {
			t.Fatalf("step %d has pc %d", i, s.Pc)
		}
	}
	stacks, _ := replay(t, resp)
	if afterAdd := stacks[3]; len(afterAdd) != 1 || afterAdd[0] != "05" {
		t.Fatalf("stack after OP_ADD: %v", afterAdd)
	}
	if last := stacks[5]; !resp.Steps[5].Done || len(last) != 1 || last[0] != "01" {
		t.Fatalf("final stack: %v", last)
	}
	if popped := resp.Steps[3].Stack.Popped; len(popped) != 2 {
		t.Fatalf("OP_ADD should record two popped items, got %v", popped)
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
	if len(resp.Steps) != 3 {
		t.Fatalf("got %d steps before the failure", len(resp.Steps))
	}
}

func TestRunSkippedBranch(t *testing.T) {
	resp := Run(baseRequest("0 OP_IF 7 OP_ELSE 9 OP_ENDIF 9 OP_EQUAL"))
	if !resp.Ok {
		t.Fatalf("run failed: %+v", resp)
	}
	if resp.Steps[2].Executing || !resp.Steps[4].Executing {
		t.Fatalf("branch flags: %+v", resp.Steps)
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

func TestAltStackDeltas(t *testing.T) {
	resp := Run(baseRequest("7 OP_TOALTSTACK 1 OP_FROMALTSTACK OP_DROP"))
	if !resp.Ok {
		t.Fatalf("run failed: %+v", resp)
	}
	_, alts := replay(t, resp)
	if len(alts[2]) != 1 || alts[2][0] != "07" || len(alts[4]) != 0 {
		t.Fatalf("alt stacks: %v", alts)
	}
}

func TestTools(t *testing.T) {
	hashes, err := Tool(ToolRequest{Op: "hash", Input: "hello", Text: true})
	if err != nil {
		t.Fatal(err)
	}
	if hashes["sha256"] != "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824" ||
		hashes["hash160"] != "b6a9c8c230722b7c748331a8b450f05566dc7d0f" {
		t.Fatalf("hashes: %v", hashes)
	}

	num, err := Tool(ToolRequest{Op: "num", Input: "49800"})
	if err != nil || num["hex"] != "88c200" {
		t.Fatalf("num: %v %v", num, err)
	}
	back, err := Tool(ToolRequest{Op: "num", Input: "88c200", Hex: true})
	if err != nil || back["int"] != "49800" {
		t.Fatalf("num from hex: %v %v", back, err)
	}

	key, err := Tool(ToolRequest{Op: "key"})
	if err != nil || len(key["private"]) != 64 || len(key["public"]) != 64 {
		t.Fatalf("key: %v %v", key, err)
	}

	// A tool signature must satisfy the engine's OP_CHECKSIGFROMSTACK.
	msg := strings.Repeat("ab", 32)
	signed, err := Tool(ToolRequest{Op: "sign", Key: key["private"], Input: msg})
	if err != nil {
		t.Fatal(err)
	}
	req := baseRequest("0x" + signed["signature"] + " 0x" + msg + " 0x" + key["public"] + " OP_CHECKSIGFROMSTACK")
	if resp := Run(req); !resp.Ok {
		t.Fatalf("tool signature rejected: %+v", resp.Failure)
	}

	for _, bad := range []ToolRequest{
		{Op: "sign", Key: "01", Input: msg}, {Op: "hash", Input: "zz"}, {Op: "num", Input: "x"}, {Op: "nope"},
	} {
		if _, err := Tool(bad); err == nil {
			t.Errorf("%+v succeeded", bad)
		}
	}
}
