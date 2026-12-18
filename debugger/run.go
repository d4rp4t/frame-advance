package debugger

import (
	"bytes"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"

	"github.com/arkade-os/emulator/pkg/arkade"

	"github.com/arkade-os/arkd/pkg/ark-lib/extension"
	"github.com/arkade-os/arkd/pkg/ark-lib/txutils"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/chainhash/v2"
	"github.com/btcsuite/btcd/txscript/v2"
	"github.com/btcsuite/btcd/wire/v2"
)

// Value is a typed stack value in ParseValue syntax. Two extra forms derive
// from a private key: "pub:<hex>" is its x-only key and "sig:<hex>" a Schnorr
// signature over the input's sighash (witness only).
type Value struct {
	Name  string `json:"name,omitempty"`
	Type  string `json:"type,omitempty"`
	Value string `json:"value"`
}

type InputSpec struct {
	Txid             string  `json:"txid"`
	Vout             uint32  `json:"vout"`
	Sequence         *uint32 `json:"sequence"`
	Value            int64   `json:"value"`
	ScriptPubKey     string  `json:"scriptPubKey"`
	VtxoScriptPubKey string  `json:"vtxoScriptPubKey"`
	PrevTx           string  `json:"prevTx"`
}

type OutputSpec struct {
	Value        int64  `json:"value"`
	ScriptPubKey string `json:"scriptPubKey"`
}

// TxSpec describes the spending transaction. With Hex set, the transaction is
// taken from it and Inputs only supply the prevouts by index.
type TxSpec struct {
	Hex      string       `json:"hex"`
	Version  int32        `json:"version"`
	LockTime uint32       `json:"locktime"`
	Inputs   []InputSpec  `json:"inputs"`
	Outputs  []OutputSpec `json:"outputs"`
}

type Request struct {
	Asm        []string         `json:"asm"`
	Bindings   map[string]Value `json:"bindings"`
	Witness    []Value          `json:"witness"` // bottom of the stack first
	Tx         TxSpec           `json:"tx"`
	InputIndex int              `json:"inputIndex"`
	LeafScript string           `json:"leafScript"`
	// AttachPacket adds the emulator packet carrying this script and witness,
	// as a real Arkade transaction has.
	AttachPacket  bool    `json:"attachPacket"`
	Expiry        *int64  `json:"expiry"`
	CurrentTime   *int64  `json:"currentTime"`
	IntentMessage *string `json:"intentMessage"`
}

type Token struct {
	Offset int    `json:"offset"`
	Name   string `json:"name"`
	Data   string `json:"data,omitempty"`
}

// Delta turns the previous step's stack into this one: keep the bottom Keep
// items, then push Push. Popped holds what was removed, to step backwards.
// Items are indexes into Response.Values.
type Delta struct {
	Keep   int   `json:"keep"`
	Push   []int `json:"push"`
	Popped []int `json:"popped"`
}

// Step is the engine state before the opcode at Pc runs. The first step's
// deltas are relative to empty stacks.
type Step struct {
	Pc        int   `json:"pc"` // index into Tokens, len(Tokens) once done
	Done      bool  `json:"done"`
	Executing bool  `json:"executing"`
	Work      int   `json:"work"`
	Stack     Delta `json:"stack"`
	Alt       Delta `json:"alt"`
}

type Failure struct {
	Pc      int    `json:"pc"`
	Opcode  string `json:"opcode"`
	Message string `json:"message"`
}

type Response struct {
	Error      string   `json:"error,omitempty"`
	Ok         bool     `json:"ok"`
	ScriptHex  string   `json:"scriptHex,omitempty"`
	ScriptHash string   `json:"scriptHash,omitempty"`
	Witness    []string `json:"witness,omitempty"`
	TxHex      string   `json:"txHex,omitempty"`
	Txid       string   `json:"txid,omitempty"`
	Tokens     []Token  `json:"tokens,omitempty"`
	Values     []string `json:"values,omitempty"`
	Steps      []Step   `json:"steps,omitempty"`
	Failure    *Failure `json:"failure,omitempty"`
}

type prevOut struct {
	out        *wire.TxOut
	arkTx      *wire.MsgTx
	vtxoScript []byte
}

type prevOuts map[wire.OutPoint]prevOut

func (p prevOuts) FetchPrevOutput(op wire.OutPoint) *wire.TxOut {
	return p[op].out
}

func (p prevOuts) FetchPrevOutArkTx(op wire.OutPoint) *wire.MsgTx {
	return p[op].arkTx
}

func (p prevOuts) FetchVtxoPrevOutPkScript(op wire.OutPoint) []byte {
	return p[op].vtxoScript
}

func parsePrivKey(s string) (*btcec.PrivateKey, error) {
	b, err := parseHex(s)
	if err != nil {
		return nil, err
	}
	if len(b) != 32 {
		return nil, fmt.Errorf("private key must be 32 bytes, got %d", len(b))
	}
	priv, _ := btcec.PrivKeyFromBytes(b)
	return priv, nil
}

// resolveValue returns the value's bytes, or the signing key of a "sig:" value.
func resolveValue(v Value) ([]byte, *btcec.PrivateKey, error) {
	s := strings.TrimSpace(v.Value)
	if rest, ok := strings.CutPrefix(s, "pub:"); ok {
		priv, err := parsePrivKey(rest)
		if err != nil {
			return nil, nil, err
		}
		return schnorr.SerializePubKey(priv.PubKey()), nil, nil
	}
	if rest, ok := strings.CutPrefix(s, "sig:"); ok {
		priv, err := parsePrivKey(rest)
		return nil, priv, err
	}
	b, err := ParseValue(s, v.Type)
	return b, nil, err
}

func buildTx(spec TxSpec) (*wire.MsgTx, prevOuts, error) {
	var tx *wire.MsgTx
	if strings.TrimSpace(spec.Hex) != "" {
		raw, err := parseHex(spec.Hex)
		if err != nil {
			return nil, nil, fmt.Errorf("tx hex: %w", err)
		}
		tx = &wire.MsgTx{}
		if err := tx.Deserialize(bytes.NewReader(raw)); err != nil {
			return nil, nil, fmt.Errorf("tx hex: %w", err)
		}
		if len(spec.Inputs) < len(tx.TxIn) {
			return nil, nil, fmt.Errorf("tx has %d inputs but %d prevouts are described",
				len(tx.TxIn), len(spec.Inputs))
		}
	} else {
		version := spec.Version
		if version == 0 {
			version = 3
		}
		tx = wire.NewMsgTx(version)
		tx.LockTime = spec.LockTime
		for i, in := range spec.Inputs {
			var hash chainhash.Hash
			if in.Txid == "" {
				hash[0] = byte(i + 1)
			} else if err := chainhash.Decode(&hash, in.Txid); err != nil {
				return nil, nil, fmt.Errorf("input %d txid: %w", i, err)
			}
			txIn := wire.NewTxIn(wire.NewOutPoint(&hash, in.Vout), nil, nil)
			if in.Sequence != nil {
				txIn.Sequence = *in.Sequence
			}
			tx.AddTxIn(txIn)
		}
		for i, out := range spec.Outputs {
			script, err := parseHex(out.ScriptPubKey)
			if err != nil {
				return nil, nil, fmt.Errorf("output %d scriptPubKey: %w", i, err)
			}
			tx.AddTxOut(wire.NewTxOut(out.Value, script))
		}
	}
	if len(tx.TxIn) == 0 {
		return nil, nil, fmt.Errorf("transaction needs at least one input")
	}

	prev := prevOuts{}
	for i, txIn := range tx.TxIn {
		in := spec.Inputs[i]
		script, err := parseHex(in.ScriptPubKey)
		if err != nil {
			return nil, nil, fmt.Errorf("input %d scriptPubKey: %w", i, err)
		}
		entry := prevOut{out: wire.NewTxOut(in.Value, script), vtxoScript: script}
		if in.VtxoScriptPubKey != "" {
			if entry.vtxoScript, err = parseHex(in.VtxoScriptPubKey); err != nil {
				return nil, nil, fmt.Errorf("input %d vtxoScriptPubKey: %w", i, err)
			}
		}
		if in.PrevTx != "" {
			raw, err := parseHex(in.PrevTx)
			if err != nil {
				return nil, nil, fmt.Errorf("input %d prevTx: %w", i, err)
			}
			entry.arkTx = &wire.MsgTx{}
			if err := entry.arkTx.Deserialize(bytes.NewReader(raw)); err != nil {
				return nil, nil, fmt.Errorf("input %d prevTx: %w", i, err)
			}
		}
		prev[txIn.PreviousOutPoint] = entry
	}
	return tx, prev, nil
}

// attachPacket merges the emulator packet into the transaction's extension
// output, or adds one before a trailing anchor.
func attachPacket(tx *wire.MsgTx, vin int, script []byte, witness [][]byte) error {
	packet, err := arkade.NewPacket(arkade.EmulatorEntry{
		Vin: uint16(vin), Script: script, Witness: witness,
	})
	if err != nil {
		return err
	}
	for _, out := range tx.TxOut {
		if !extension.IsExtension(out.PkScript) {
			continue
		}
		ext, err := extension.NewExtensionFromBytes(out.PkScript)
		if err != nil {
			return fmt.Errorf("existing extension output: %w", err)
		}
		if ext.GetPacketByType(arkade.PacketType) != nil {
			return nil
		}
		out.PkScript, err = append(ext, packet).Serialize()
		return err
	}
	txOut, err := extension.Extension{packet}.TxOut()
	if err != nil {
		return err
	}
	last := len(tx.TxOut) - 1
	if last >= 0 && bytes.Equal(tx.TxOut[last].PkScript, txutils.ANCHOR_PKSCRIPT) {
		anchor := tx.TxOut[last]
		tx.TxOut[last] = txOut
		tx.AddTxOut(anchor)
		return nil
	}
	tx.AddTxOut(txOut)
	return nil
}

func hexAll(items [][]byte) []string {
	out := make([]string, len(items))
	for i, item := range items {
		out[i] = hex.EncodeToString(item)
	}
	return out
}

type deltaTracker struct {
	resp *Response
	ids  map[string]int
	prev []int
}

func newDeltaTracker(resp *Response) *deltaTracker {
	return &deltaTracker{resp: resp}
}

func (t *deltaTracker) next(items [][]byte) Delta {
	cur := make([]int, len(items))
	for i, item := range items {
		key := string(item)
		id, ok := t.ids[key]
		if !ok {
			id = len(t.resp.Values)
			t.ids[key] = id
			t.resp.Values = append(t.resp.Values, hex.EncodeToString(item))
		}
		cur[i] = id
	}
	keep := 0
	for keep < len(cur) && keep < len(t.prev) && cur[keep] == t.prev[keep] {
		keep++
	}
	d := Delta{Keep: keep, Push: cur[keep:], Popped: t.prev[keep:]}
	t.prev = cur
	return d
}

func Run(req Request) (resp Response) {
	defer func() {
		if r := recover(); r != nil {
			resp = Response{Error: fmt.Sprintf("engine panic: %v", r)}
		}
	}()
	if err := run(req, &resp); err != nil {
		return Response{Error: err.Error()}
	}
	return resp
}

func run(req Request, resp *Response) error {
	script, err := Assemble(req.Asm, func(name string) ([]byte, error) {
		v, ok := req.Bindings[name]
		if !ok {
			return nil, fmt.Errorf("no value for <%s>", name)
		}
		b, signer, err := resolveValue(v)
		if err != nil {
			return nil, fmt.Errorf("<%s>: %w", name, err)
		}
		if signer != nil {
			return nil, fmt.Errorf("<%s>: sig: is only valid in the witness", name)
		}
		return b, nil
	})
	if err != nil {
		return err
	}
	if len(script) == 0 {
		return fmt.Errorf("script is empty")
	}

	witness := make([][]byte, len(req.Witness))
	signers := map[int]*btcec.PrivateKey{}
	for i, v := range req.Witness {
		b, signer, err := resolveValue(v)
		if err != nil {
			label := v.Name
			if label == "" {
				label = fmt.Sprintf("#%d", i)
			}
			return fmt.Errorf("witness %s: %w", label, err)
		}
		if signer != nil {
			signers[i] = signer
			b = make([]byte, schnorr.SignatureSize)
		}
		witness[i] = b
	}

	leafScript, err := parseHex(req.LeafScript)
	if err != nil {
		return fmt.Errorf("leaf script: %w", err)
	}

	build := func() (arkade.DebugParams, error) {
		tx, prev, err := buildTx(req.Tx)
		if err != nil {
			return arkade.DebugParams{}, err
		}
		if req.InputIndex < 0 || req.InputIndex >= len(tx.TxIn) {
			return arkade.DebugParams{}, fmt.Errorf("input index %d out of range", req.InputIndex)
		}
		if req.AttachPacket {
			if err := attachPacket(tx, req.InputIndex, script, witness); err != nil {
				return arkade.DebugParams{}, fmt.Errorf("emulator packet: %w", err)
			}
		}
		return arkade.DebugParams{
			Script:        script,
			Witness:       witness,
			Tx:            tx,
			InputIndex:    req.InputIndex,
			PrevOuts:      prev,
			LeafScript:    leafScript,
			Expiry:        req.Expiry,
			CurrentTime:   req.CurrentTime,
			IntentMessage: req.IntentMessage,
		}, nil
	}

	params, err := build()
	if err != nil {
		return err
	}
	if len(signers) > 0 {
		// The sighash masks packet witnesses, so signing over placeholder
		// signatures yields the digest of the final transaction.
		digest, err := arkade.DebugSigHash(params, txscript.SigHashDefault)
		if err != nil {
			return fmt.Errorf("sighash: %w", err)
		}
		for i, priv := range signers {
			sig, err := schnorr.Sign(priv, digest)
			if err != nil {
				return fmt.Errorf("sign: %w", err)
			}
			witness[i] = sig.Serialize()
		}
		if params, err = build(); err != nil {
			return err
		}
	}

	tokens, err := arkade.Tokenize(script)
	if err != nil {
		return fmt.Errorf("script does not parse: %w", err)
	}
	pcAt := make(map[int]int, len(tokens)+1)
	for i, tok := range tokens {
		pcAt[tok.Offset] = i
		resp.Tokens = append(resp.Tokens, Token{
			Offset: tok.Offset, Name: tok.Name, Data: hex.EncodeToString(tok.Data),
		})
	}
	pcAt[len(script)] = len(tokens)

	var txBuf bytes.Buffer
	if err := params.Tx.Serialize(&txBuf); err != nil {
		return err
	}
	resp.TxHex = hex.EncodeToString(txBuf.Bytes())
	resp.Txid = params.Tx.TxHash().String()
	resp.ScriptHex = hex.EncodeToString(script)
	resp.ScriptHash = hex.EncodeToString(arkade.ArkadeScriptHash(script))
	resp.Witness = hexAll(witness)

	stack, alt := newDeltaTracker(resp), newDeltaTracker(resp)
	stack.ids = map[string]int{}
	alt.ids = stack.ids
	execErr := arkade.DebugExecute(params, func(s arkade.DebugState) {
		resp.Steps = append(resp.Steps, Step{
			Pc:        pcAt[s.Offset],
			Done:      s.Done,
			Executing: s.Executing,
			Work:      s.Work,
			Stack:     stack.next(s.Stack),
			Alt:       alt.next(s.AltStack),
		})
	})
	if execErr == nil {
		resp.Ok = true
		return nil
	}

	failure := &Failure{Pc: -1, Message: execErr.Error()}
	var located *arkade.ExecutionError
	if errors.As(execErr, &located) {
		failure.Pc = pcAt[located.Position]
		failure.Opcode = located.Opcode
		failure.Message = located.Err.Error()
	}
	resp.Failure = failure
	return nil
}
