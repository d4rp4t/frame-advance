//go:build js && wasm

package main

import (
	"encoding/json"
	"syscall/js"

	"frame-advance/debugger"
)

func reply(v any) any {
	out, err := json.Marshal(v)
	if err != nil {
		out, _ = json.Marshal(map[string]string{"error": err.Error()})
	}
	return string(out)
}

func layout(_ js.Value, args []js.Value) any {
	l, err := debugger.ReadLayout([]byte(args[0].String()))
	if err != nil {
		return reply(map[string]string{"error": err.Error()})
	}
	return reply(l)
}

func run(_ js.Value, args []js.Value) any {
	var req debugger.Request
	if err := json.Unmarshal([]byte(args[0].String()), &req); err != nil {
		return reply(debugger.Response{Error: "invalid request: " + err.Error()})
	}
	return reply(debugger.Run(req))
}

func tool(_ js.Value, args []js.Value) any {
	var req debugger.ToolRequest
	if err := json.Unmarshal([]byte(args[0].String()), &req); err != nil {
		return reply(map[string]string{"error": err.Error()})
	}
	out, err := debugger.Tool(req)
	if err != nil {
		return reply(map[string]string{"error": err.Error()})
	}
	return reply(out)
}

func main() {
	js.Global().Set("frameAdvance", js.ValueOf(map[string]any{
		"layout": js.FuncOf(layout),
		"run":    js.FuncOf(run),
		"tool":   js.FuncOf(tool),
	}))
	select {}
}
