package debugger

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"math/big"
	"strings"

	"github.com/arkade-os/emulator/pkg/arkade"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"golang.org/x/crypto/ripemd160"
)

// ToolRequest asks for a test value. Op is one of preimage, key, hash, sign, num.
type ToolRequest struct {
	Op    string `json:"op"`
	Input string `json:"input"`
	Key   string `json:"key"`
	Text  bool   `json:"text"` // hash: Input is text, not hex
	Hex   bool   `json:"hex"`  // num: Input is a script number in hex
}

func hashes(data []byte) map[string]string {
	single := sha256.Sum256(data)
	double := sha256.Sum256(single[:])
	ripe := ripemd160.New()
	ripe.Write(single[:])
	return map[string]string{
		"sha256":  hex.EncodeToString(single[:]),
		"hash160": hex.EncodeToString(ripe.Sum(nil)),
		"hash256": hex.EncodeToString(double[:]),
	}
}

func Tool(req ToolRequest) (map[string]string, error) {
	switch req.Op {
	case "preimage":
		preimage := make([]byte, 32)
		if _, err := rand.Read(preimage); err != nil {
			return nil, err
		}
		out := hashes(preimage)
		delete(out, "hash256")
		out["preimage"] = hex.EncodeToString(preimage)
		return out, nil

	case "key":
		priv, err := btcec.NewPrivateKey()
		if err != nil {
			return nil, err
		}
		return map[string]string{
			"private": hex.EncodeToString(priv.Serialize()),
			"public":  hex.EncodeToString(schnorr.SerializePubKey(priv.PubKey())),
		}, nil

	case "hash":
		data := []byte(req.Input)
		if !req.Text {
			var err error
			if data, err = parseHex(req.Input); err != nil {
				return nil, fmt.Errorf("expected pairs of hex digits")
			}
		}
		return hashes(data), nil

	case "sign":
		priv, err := parsePrivKey(req.Key)
		if err != nil {
			return nil, err
		}
		msg, err := parseHex(req.Input)
		if err != nil || len(msg) != 32 {
			return nil, fmt.Errorf("message must be 32 bytes of hex")
		}
		sig, err := schnorr.Sign(priv, msg)
		if err != nil {
			return nil, err
		}
		return map[string]string{
			"signature": hex.EncodeToString(sig.Serialize()),
			"public":    hex.EncodeToString(schnorr.SerializePubKey(priv.PubKey())),
		}, nil

	case "num":
		input := strings.TrimSpace(req.Input)
		if req.Hex {
			raw, err := parseHex(input)
			if err != nil {
				return nil, err
			}
			return map[string]string{"int": arkade.DecodeNum(raw).String(), "hex": hex.EncodeToString(raw)}, nil
		}
		v, ok := new(big.Int).SetString(input, 10)
		if !ok {
			return nil, fmt.Errorf("invalid integer %q", input)
		}
		return map[string]string{"int": v.String(), "hex": hex.EncodeToString(arkade.EncodeNum(v))}, nil
	}
	return nil, fmt.Errorf("unknown tool %q", req.Op)
}
