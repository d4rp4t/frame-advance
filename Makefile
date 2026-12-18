# The debug hook is compiled into the submodule's package without touching it.
export GOFLAGS := -overlay=overlay.json

.PHONY: wasm serve test vet

wasm:
	GOOS=js GOARCH=wasm go build -ldflags="-s -w" -o web/frame-advance.wasm ./cmd/wasm
	cp -f "$$(go env GOROOT)/lib/wasm/wasm_exec.js" web/wasm_exec.js

serve: wasm
	go run ./cmd/serve

test:
	go test ./debugger

vet:
	go vet ./debugger ./cmd/...
