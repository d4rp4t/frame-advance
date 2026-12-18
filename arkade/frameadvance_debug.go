package arkade

// Frame Advance addition, not part of upstream pkg/arkade: scripts/vendor.sh keeps
// frameadvance_*.go across re-vendoring. It only reads engine state.

import (
	"fmt"
	"math/big"

	"github.com/btcsuite/btcd/txscript/v2"
	"github.com/btcsuite/btcd/wire/v2"
)

type DebugParams struct {
	Script        []byte
	Witness       [][]byte
	Tx            *wire.MsgTx
	InputIndex    int
	PrevOuts      ArkPrevOutFetcher
	LeafScript    []byte
	Expiry        *int64
	CurrentTime   *int64
	IntentMessage *string
}

// DebugState is the engine state before the opcode at Offset runs. Done marks
// the state after the last opcode.
type DebugState struct {
	OpcodeIndex int
	Offset      int
	Done        bool
	Executing   bool
	Stack       [][]byte
	AltStack    [][]byte
	Work        int
}

// newDebugEngine mirrors the setup of ArkadeScript.Execute without the PSBT
// and tweaked-key checks.
func newDebugEngine(p DebugParams) (*Engine, error) {
	engine, err := NewEngine(
		p.Script, p.Tx, p.InputIndex, txscript.NewSigCache(100), nil, 0, p.PrevOuts,
	)
	if err != nil {
		return nil, fmt.Errorf("failed to create engine: %w", err)
	}

	engine.taprootCtx = newTaprootExecutionCtxForLeaf(txscript.NewBaseTapLeaf(p.LeafScript))
	engine.expiry = p.Expiry
	if p.CurrentTime != nil {
		engine.currentTime = BigNumFromInt64(*p.CurrentTime)
	}
	if p.IntentMessage != nil {
		engine.intentMessage = []byte(*p.IntentMessage)
	}

	cache := engine.txCache()
	engine.hashCache, err = cache.sigHashes(p.PrevOuts)
	if err != nil {
		return nil, err
	}
	prevOut := p.PrevOuts.FetchPrevOutput(p.Tx.TxIn[p.InputIndex].PreviousOutPoint)
	engine.inputAmount = prevOut.Value

	engine.assetPacket, engine.assetWork, engine.emulatorPacket, err = cache.packets()
	if err != nil {
		return nil, err
	}

	for i, item := range p.Witness {
		if len(item) > txscript.MaxScriptElementSize {
			return nil, scriptError(txscript.ErrElementTooBig,
				fmt.Sprintf("witness item %d size %d exceeds max allowed size %d",
					i, len(item), txscript.MaxScriptElementSize))
		}
	}
	if len(p.Witness) > 0 {
		engine.SetStack(p.Witness)
	}
	return engine, nil
}

// DebugExecute reports the state before every opcode and after the last one.
func DebugExecute(p DebugParams, onState func(DebugState)) error {
	engine, err := newDebugEngine(p)
	if err != nil {
		return err
	}

	lastOpcodeIdx := 0
	engine.stepCallback = func(step *StepInfo) error {
		done := engine.scriptIdx >= len(engine.scripts)
		state := DebugState{
			OpcodeIndex: step.OpcodeIndex,
			Done:        done,
			Executing:   engine.isBranchExecuting(),
			Stack:       step.Stack,
			AltStack:    step.AltStack,
			Work:        engine.taprootCtx.work,
		}
		if done {
			state.OpcodeIndex = lastOpcodeIdx + 1
			state.Offset = len(p.Script)
		} else {
			state.Offset = int(engine.tokenizer.ByteIndex())
		}
		lastOpcodeIdx = state.OpcodeIndex
		onState(state)
		return nil
	}

	return engine.Execute()
}

// DebugSigHash is the digest OP_CHECKSIG verifies for p's input, assuming no
// OP_CODESEPARATOR ran before it.
func DebugSigHash(p DebugParams, hashType txscript.SigHashType) ([]byte, error) {
	engine, err := newDebugEngine(p)
	if err != nil {
		return nil, err
	}
	return computeArkadeSighash(engine, hashType)
}

type DebugToken struct {
	Offset int
	Opcode byte
	Name   string
	Data   []byte
}

func Tokenize(script []byte) ([]DebugToken, error) {
	var tokens []DebugToken
	t := MakeScriptTokenizer(0, script)
	offset := 0
	for t.Next() {
		tokens = append(tokens, DebugToken{
			Offset: offset,
			Opcode: t.Opcode(),
			Name:   opcodeArray[t.Opcode()].name,
			Data:   t.Data(),
		})
		offset = int(t.ByteIndex())
	}
	return tokens, t.Err()
}

func EncodeNum(v *big.Int) []byte {
	return encodeBig(v)
}

// DecodeNum reads b as a script number of any length, minimal or not.
func DecodeNum(b []byte) *big.Int {
	if len(b) == 0 {
		return new(big.Int)
	}
	return decodeBig(b).BigInt()
}
