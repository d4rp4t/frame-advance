// Package debugger assembles arkadec artifact ASM and traces its execution on
// the vendored Arkade script engine.
package debugger

import (
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"math/big"
	"regexp"
	"strings"

	"github.com/arkade-os/emulator/pkg/arkade"
)

var decimalRe = regexp.MustCompile(`^-?[0-9]+$`)

var scriptNumTypes = map[string]bool{"int": true, "bool": true, "AssetGroup": true}

var byteLengths = map[string]int{
	"pubkey": 32, "signature": 64, "bytes20": 20, "bytes32": 32, "asset": 32,
}

// pushData encodes the only push the engine's minimal-data rule accepts.
func pushData(data []byte) []byte {
	n := len(data)
	switch {
	case n == 0:
		return []byte{arkade.OP_0}
	case n == 1 && data[0] >= 1 && data[0] <= 16:
		return []byte{arkade.OP_1 + data[0] - 1}
	case n == 1 && data[0] == 0x81:
		return []byte{arkade.OP_1NEGATE}
	case n <= 75:
		return append([]byte{byte(n)}, data...)
	case n <= 0xff:
		return append([]byte{arkade.OP_PUSHDATA1, byte(n)}, data...)
	case n <= 0xffff:
		out := binary.LittleEndian.AppendUint16([]byte{arkade.OP_PUSHDATA2}, uint16(n))
		return append(out, data...)
	default:
		out := binary.LittleEndian.AppendUint32([]byte{arkade.OP_PUSHDATA4}, uint32(n))
		return append(out, data...)
	}
}

func parseHex(s string) ([]byte, error) {
	s = strings.TrimPrefix(strings.TrimSpace(s), "0x")
	b, err := hex.DecodeString(s)
	if err != nil {
		return nil, fmt.Errorf("invalid hex %q", s)
	}
	return b, nil
}

func parseNum(s string) ([]byte, error) {
	v, ok := new(big.Int).SetString(s, 10)
	if !ok {
		return nil, fmt.Errorf("invalid integer %q", s)
	}
	return arkade.EncodeNum(v), nil
}

// ParseValue reads a stack value: decimal for script-number types, hex for
// byte types. With no type, bare digits are a number and hex needs 0x.
func ParseValue(s, typ string) ([]byte, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		if typ == "" || typ == "bytes" {
			return nil, nil
		}
		return nil, fmt.Errorf("missing %s value", typ)
	}
	if scriptNumTypes[typ] || (typ == "" && decimalRe.MatchString(s)) {
		if strings.HasPrefix(s, "0x") {
			return parseHex(s)
		}
		switch s {
		case "true":
			s = "1"
		case "false":
			s = "0"
		}
		b, err := parseNum(s)
		if err != nil {
			return nil, err
		}
		if typ == "bool" && len(b) > 0 && (len(b) != 1 || b[0] != 1) {
			return nil, fmt.Errorf("bool must be 0 or 1")
		}
		return b, nil
	}
	b, err := parseHex(s)
	if err != nil {
		return nil, err
	}
	if want, ok := byteLengths[typ]; ok && len(b) != want {
		return nil, fmt.Errorf("%s must be %d bytes, got %d", typ, want, len(b))
	}
	return b, nil
}

// Assemble encodes artifact ASM tokens, one opcode or push per token.
func Assemble(tokens []string, bind func(name string) ([]byte, error)) ([]byte, error) {
	var script []byte
	for i, tok := range tokens {
		enc, err := assembleToken(tok, bind)
		if err != nil {
			return nil, fmt.Errorf("token %d: %w", i, err)
		}
		script = append(script, enc...)
	}
	return script, nil
}

func assembleToken(tok string, bind func(string) ([]byte, error)) ([]byte, error) {
	switch {
	case strings.HasPrefix(tok, "OP_"):
		op, ok := arkade.OpcodeByName[tok]
		if !ok {
			return nil, fmt.Errorf("unknown opcode %s", tok)
		}
		if op >= arkade.OP_DATA_1 && op <= arkade.OP_PUSHDATA4 {
			return nil, fmt.Errorf("%s needs data, write the push as 0x<hex>", tok)
		}
		return []byte{op}, nil
	case strings.HasPrefix(tok, "<") && strings.HasSuffix(tok, ">"):
		data, err := bind(tok[1 : len(tok)-1])
		if err != nil {
			return nil, err
		}
		return pushData(data), nil
	case strings.HasPrefix(tok, "0x"):
		data, err := parseHex(tok)
		if err != nil {
			return nil, err
		}
		return pushData(data), nil
	case decimalRe.MatchString(tok):
		data, err := parseNum(tok)
		if err != nil {
			return nil, err
		}
		return pushData(data), nil
	}
	return nil, fmt.Errorf("unrecognized token %q", tok)
}
