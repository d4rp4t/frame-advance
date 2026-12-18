# Frame Advance

A step-through debugger for Arkade Script that runs in the browser. It executes scripts on the real engine: `pkg/arkade` from [arkade-os/emulator](https://github.com/arkade-os/emulator), vendored and compiled to WebAssembly.

- Load an `arkadec` artifact (and optionally its `.debug.json`), pick a function, fill in constructor values and function inputs.
- Or type ASM directly in Freeform mode.
- Step forwards and backwards through the script and watch the stack, alt stack and skipped branches. A failing opcode is marked with the engine's error.
- Edit the spending transaction the introspection opcodes see.

## Run

```bash
make serve   # builds web/frame-advance.wasm, serves http://localhost:8090
make test
```

`?example=escrow` opens a bundled example and `?mode=free` opens Freeform mode.

## Values

| Type | Syntax |
|---|---|
| `int`, `bool` | decimal |
| `bytes`, `pubkey`, `bytes32`, … | hex, `0x` optional |
| untyped (Freeform stack) | decimal, or `0x`-prefixed hex |
| `pub:<privkey hex>` | the key's x-only public key |
| `sig:<privkey hex>` | a Schnorr signature over this input's sighash (witness only, `SIGHASH_DEFAULT`) |

## Transaction context

A JSON description of the spending transaction. Each input also describes the output it spends:

```json
{
  "version": 3,
  "locktime": 0,
  "inputs": [{ "txid": "…", "vout": 0, "sequence": 4294967295, "value": 10000,
               "scriptPubKey": "5120…", "vtxoScriptPubKey": "5120…", "prevTx": "raw tx hex" }],
  "outputs": [{ "value": 10000, "scriptPubKey": "5120…" }]
}
```

- `prevTx` is the previous Arkade transaction, needed by `OP_INSPECTINPUTPACKET`.
- `hex` at the top level supplies a raw transaction instead; `inputs` then only describe the prevouts.
- With "Attach emulator packet" on, the script and witness are added to the transaction's extension output, as in a real Arkade transaction. It counts as an output.

## Deploy

Pushing to `main` builds the WebAssembly binary and publishes `web/` to GitHub Pages (`.github/workflows/pages.yml`). Enable it once under Settings → Pages → Source: GitHub Actions. Pull requests run the tests and the build (`.github/workflows/ci.yml`).

## Updating the engine

```bash
make vendor EMULATOR=../arkade/emulator REF=origin/master
```

This replaces the sources in `arkade/` and records the commit in `arkade/UPSTREAM`. `arkade/frameadvance_debug.go` is the only local file in that package and is kept. It reads engine state and changes no rule.

## Layout

| Path | Contents |
|---|---|
| `arkade/` | vendored engine plus the debug hook |
| `debugger/` | ASM assembler, artifact layout, trace runner |
| `cmd/wasm/` | WebAssembly entry point |
| `web/` | the page |
