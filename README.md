# Frame Advance

A step-through debugger for Arkade Script that runs in the browser. It executes scripts on the real engine: `pkg/arkade` from [arkade-os/emulator](https://github.com/arkade-os/emulator), pulled in as a git submodule and compiled to WebAssembly.

- **Freeform**: type opcodes directly, with `<hex>` for data pushes, and give an initial stack.
- **Artifact**: load an `arkadec` artifact (and optionally its `.debug.json`), pick a function, fill in constructor values and function inputs.
- Step forwards and backwards through the script and watch the stack, alt stack and skipped branches. A failing opcode shows the engine's error under its row.
- Edit the spending transaction the introspection opcodes see.
- **Tools**: test preimages and key pairs, SHA256 / HASH160 / HASH256, BIP-340 signatures, and integers as script numbers. A copied value can be pasted into every field it fits.

## Run

```bash
git submodule update --init
make serve   # builds web/frame-advance.wasm, serves http://localhost:8090
make test
```

`?example=Escrow.complete` opens an entry of the Examples menu, and `&step=12` jumps to a step.

## Values

| Type | Syntax |
|---|---|
| `int`, `bool` | decimal |
| `bytes`, `pubkey`, `bytes32`, … | hex, `0x` optional |
| Freeform initial stack | hex, one item per line, top item first |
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

Pushing to `master` builds the WebAssembly binary and publishes `web/` to GitHub Pages (`.github/workflows/pages.yml`). Enable it once under Settings → Pages → Source: GitHub Actions. Pull requests run the tests and the build (`.github/workflows/ci.yml`).

## Updating the engine

The engine is the submodule `emulator`, pinned to a commit:

```bash
git -C emulator fetch && git -C emulator checkout origin/master
make test && git add emulator
```

The debugger needs unexported engine state, so `_hook/debug.go` is compiled into the engine's package through `overlay.json` (`go build -overlay`). The submodule stays untouched and the hook changes no rule. The Makefile sets the flag; when running `go` directly, pass `-overlay overlay.json`.

## How it runs

The engine runs in a Web Worker and executes the script once per change. A trace holds one delta per step (items kept, pushed and popped) over a table of distinct values, so stepping either way costs the size of the change; jumps replay from a checkpoint kept every √n steps. The opcode list renders only the rows in view.

## Layout

| Path | Contents |
|---|---|
| `emulator/` | the engine, as a submodule |
| `_hook/` | debug hook, overlaid into the engine's package |
| `debugger/` | ASM assembler, artifact layout, trace runner, tools |
| `cmd/wasm/` | WebAssembly entry point |
| `web/` | the page; `worker.js` hosts the engine |
