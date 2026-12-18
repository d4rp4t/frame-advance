"use strict";

importScripts("wasm_exec.js");

const ready = (async () => {
  const go = new Go();
  const { instance } = await WebAssembly.instantiateStreaming(fetch("frame-advance.wasm"), go.importObject);
  go.run(instance);
})();

onmessage = async (e) => {
  const { id, fn, arg } = e.data;
  try {
    await ready;
    postMessage({ id, result: self.frameAdvance[fn](arg) });
  } catch (err) {
    postMessage({ id, error: String(err && err.message || err) });
  }
};
