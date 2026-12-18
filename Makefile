EMULATOR ?= ../arkade/emulator
REF ?= origin/master

.PHONY: wasm serve test vendor

wasm:
	GOOS=js GOARCH=wasm go build -ldflags="-s -w" -o web/frame-advance.wasm ./cmd/wasm
	cp -f "$$(go env GOROOT)/lib/wasm/wasm_exec.js" web/wasm_exec.js

serve: wasm
	go run ./cmd/serve

test:
	go test ./debugger

vendor:
	./scripts/vendor.sh $(EMULATOR) $(REF)
	go mod tidy
