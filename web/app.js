"use strict";

const TEST_KEY = "0101010101010101010101010101010101010101010101010101010101010101";
const TEST_SPK = "5120" + "aa11".repeat(16);
const STORE = "frame-advance.v1";

const DEFAULT_TX = JSON.stringify({
  version: 3,
  locktime: 0,
  inputs: [{ vout: 0, sequence: 4294967295, value: 10000, scriptPubKey: TEST_SPK }],
  outputs: [{ value: 10000, scriptPubKey: TEST_SPK }],
}, null, 2);

const DEFAULT_FREE = "# one opcode or push per token\n2 3 OP_ADD\n5 OP_EQUAL";

const $ = (id) => document.getElementById(id);

function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "dataset") Object.assign(el.dataset, v);
    else if (v !== false && v != null) el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children) if (c != null) el.append(c);
  return el;
}

const saved = (() => {
  try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch { return {}; }
})();

const state = {
  mode: saved.mode || "artifact",
  artifactText: saved.artifactText || "",
  debugText: saved.debugText || "",
  artifact: null,
  layout: null,
  debug: null,
  fn: saved.fn || "",
  values: saved.values || {},
  trace: null,
  asm: [],
  cursor: 0,
  followEnd: true,
};

function persist() {
  const data = {
    mode: state.mode, artifactText: state.artifactText, debugText: state.debugText,
    fn: state.fn, values: state.values, tx: $("tx").value,
    freeAsm: $("free-asm").value, freeStack: $("free-stack").value,
    inputIndex: $("input-index").value, expiry: $("expiry").value,
    currentTime: $("current-time").value, attachPacket: $("attach-packet").checked,
    leafScript: $("leaf-script").value, intentMessage: $("intent-message").value,
  };
  try { localStorage.setItem(STORE, JSON.stringify(data)); } catch { /* quota: keep running unsaved */ }
}

function valueKey(kind, name) {
  const contract = state.artifact ? state.artifact.contractName : "";
  const scope = kind === "in" ? `${contract}.${state.fn}` : contract;
  return `${kind}:${scope}:${name}`;
}

function setArtifact(text, debugText) {
  let artifact;
  try { artifact = JSON.parse(text); } catch (e) { return showError(`Artifact is not valid JSON: ${e.message}`); }
  const layout = JSON.parse(window.frameAdvance.layout(text));
  if (layout.error) return showError(layout.error);
  if (!layout.functions.length) return showError("This artifact has no Arkade Script functions to debug.");

  state.artifact = artifact;
  state.artifactText = text;
  state.layout = layout;
  state.debugText = debugText || "";
  state.debug = null;
  if (debugText) {
    try { state.debug = JSON.parse(debugText); } catch { state.debugText = ""; }
  }
  if (!layout.functions.some((f) => f.name === state.fn)) state.fn = layout.functions[0].name;
  state.followEnd = true;
  renderContract();
  run();
}

function currentLayout() {
  return state.layout && state.layout.functions.find((f) => f.name === state.fn);
}

function valueField(kind, param) {
  const key = valueKey(kind, param.name);
  const input = h("input", {
    type: "text", spellcheck: "false", value: state.values[key] || "",
    placeholder: param.type === "int" || param.type === "bool" ? "0" : "hex",
    oninput: (e) => { state.values[key] = e.target.value; scheduleRun(); },
  });
  return h("label", { class: "field" },
    h("span", null, param.name, h("span", { class: "type" }, param.type || "bytes")),
    input);
}

function renderContract() {
  const { artifact, layout } = state;
  const has = !!artifact;
  $("fn-field").hidden = !has;
  if (!has) return;

  const compiler = artifact.compiler ? ` · ${artifact.compiler.name} ${artifact.compiler.version}` : "";
  $("contract-info").textContent = `${artifact.contractName}${compiler}${state.debug ? " · source map" : ""}`;
  $("contract-info").className = "";

  $("fn").replaceChildren(...layout.functions.map((f) =>
    h("option", { value: f.name, selected: f.name === state.fn }, f.name)));

  const fn = currentLayout();
  $("ctor-panel").hidden = !fn.placeholders.length;
  $("ctor").replaceChildren(...fn.placeholders.map((p) => valueField("ctor", p)));
  $("inputs-panel").hidden = !fn.inputs.length;
  $("inputs").replaceChildren(...fn.inputs.map((p) => valueField("in", p)));
}

function fillTestKeys() {
  const fn = currentLayout();
  if (!fn) return;
  const fill = (kind, params) => {
    for (const p of params) {
      const key = valueKey(kind, p.name);
      if (state.values[key]) continue;
      if (p.type === "pubkey") state.values[key] = `pub:${TEST_KEY}`;
      if (p.type === "signature") state.values[key] = `sig:${TEST_KEY}`;
    }
  };
  fill("ctor", fn.placeholders);
  fill("in", fn.inputs);
  renderContract();
  run();
}

function optionalInt(id) {
  const raw = $(id).value.trim();
  if (raw === "") return null;
  if (!/^-?\d+$/.test(raw)) throw new Error(`${id.replace("-", " ")} must be an integer`);
  return Number(raw);
}

function buildRequest() {
  let tx;
  try {
    tx = JSON.parse($("tx").value);
    $("tx").classList.remove("invalid");
  } catch (e) {
    $("tx").classList.add("invalid");
    throw new Error(`Transaction context is not valid JSON: ${e.message}`);
  }
  const intent = $("intent-message").value;
  const req = {
    tx,
    inputIndex: Number($("input-index").value) || 0,
    attachPacket: $("attach-packet").checked,
    leafScript: $("leaf-script").value.trim(),
    expiry: optionalInt("expiry"),
    currentTime: optionalInt("current-time"),
    intentMessage: intent === "" ? null : intent,
  };

  if (state.mode === "free") {
    req.asm = $("free-asm").value.split("\n")
      .map((line) => line.replace(/#.*/, "")).join(" ").split(/\s+/).filter(Boolean);
    req.witness = $("free-stack").value.split("\n").map((l) => l.trim()).filter(Boolean)
      .map((value) => ({ value }));
    return req;
  }

  const fn = currentLayout();
  if (!fn) throw new Error("");
  req.asm = state.artifact.functions.find((f) => f.name === fn.name).arkade.asm;
  req.bindings = {};
  for (const p of fn.placeholders) {
    req.bindings[p.name] = { type: p.type, value: state.values[valueKey("ctor", p.name)] || "" };
  }
  // The first scalar input ends up on top of the stack.
  req.witness = fn.inputs.map((p) => ({
    name: p.name, type: p.type, value: state.values[valueKey("in", p.name)] || "",
  })).reverse();
  return req;
}

let runTimer = 0;
function scheduleRun() {
  clearTimeout(runTimer);
  runTimer = setTimeout(run, 150);
}

function run() {
  if (!window.frameAdvance) return;
  persist();
  let req;
  try {
    req = buildRequest();
  } catch (e) {
    state.trace = null;
    state.asm = [];
    showError(e.message);
    return render();
  }
  state.asm = req.asm;
  const trace = JSON.parse(window.frameAdvance.run(JSON.stringify(req)));
  if (trace.error) {
    state.trace = null;
    showError(trace.error);
    return render();
  }
  showError("");
  state.trace = trace;
  const last = trace.states.length - 1;
  state.cursor = state.followEnd ? last : Math.min(state.cursor, last);
  render();
}

function showError(message) {
  $("error").hidden = !message;
  $("error").textContent = message;
}

function moveTo(cursor) {
  if (!state.trace) return;
  const last = state.trace.states.length - 1;
  state.cursor = Math.max(0, Math.min(cursor, last));
  state.followEnd = state.cursor === last;
  render();
}

function decodeNum(hex) {
  if (hex.length === 0) return 0n;
  const bytes = hex.match(/../g).map((b) => parseInt(b, 16));
  const negative = (bytes[bytes.length - 1] & 0x80) !== 0;
  bytes[bytes.length - 1] &= 0x7f;
  let n = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i]);
  return negative ? -n : n;
}

function describeItem(hex) {
  const len = hex.length / 2;
  if (len === 0) return "empty · 0 / false";
  const parts = [`${len} byte${len === 1 ? "" : "s"}`];
  if (len <= 8) parts.push(`int ${decodeNum(hex)}`);
  const bytes = hex.match(/../g).map((b) => parseInt(b, 16));
  if (len >= 3 && bytes.every((b) => b >= 0x20 && b < 0x7f)) {
    parts.push(`"${String.fromCharCode(...bytes)}"`);
  }
  return parts.join(" · ");
}

function renderStack(target, depthEl, items, previous) {
  depthEl.textContent = items.length ? `${items.length}` : "";
  if (!items.length) {
    return target.replaceChildren(h("li", { class: "none" }, "empty"));
  }
  let common = 0;
  while (previous && common < items.length && common < previous.length && items[common] === previous[common]) common++;
  const rows = [];
  for (let i = items.length - 1; i >= 0; i--) {
    rows.push(h("li", { class: previous && i >= common ? "new" : "" },
      h("span", { class: "pos" }, String(items.length - 1 - i)),
      h("div", null,
        h("div", { class: "hex" }, items[i] || "∅"),
        h("div", { class: "as" }, describeItem(items[i])))));
  }
  target.replaceChildren(...rows);
}

function sourceRanges() {
  if (state.mode !== "artifact" || !state.debug || !state.debug.functions) return [];
  const fn = state.debug.functions[state.fn];
  return (fn && fn.sourceMap) || [];
}

function shorten(hex) {
  return hex.length > 40 ? `${hex.slice(0, 18)}…${hex.slice(-18)}` : hex;
}

function renderScript() {
  const { trace, asm } = state;
  const list = $("script");
  if (!asm.length) {
    const hint = state.mode === "free" ? "Type a script on the left." : "Load an artifact to see its Arkade Script.";
    return list.replaceChildren(h("li", { class: "empty" }, hint));
  }
  const ranges = sourceRanges();
  const starts = new Map(ranges.map((r) => [r.asm[0], r]));
  const current = trace ? trace.states[state.cursor] : null;
  const failedAt = trace && trace.failure && state.cursor === trace.states.length - 1 ? trace.failure.pc : -1;
  const skipped = new Set();
  if (trace) {
    for (let i = 0; i < state.cursor; i++) {
      if (!trace.states[i].executing) skipped.add(trace.states[i].pc);
    }
  }

  const rows = asm.map((text, i) => {
    const token = trace && trace.tokens[i];
    const cls = [];
    if (current && i < current.pc) cls.push(skipped.has(i) ? "done skipped" : "done");
    if (current && !current.done && i === current.pc) cls.push("current");
    if (i === failedAt) cls.push("failed");
    if (starts.has(i)) cls.push("stmt");

    const isPlaceholder = text.startsWith("<");
    const isPush = !text.startsWith("OP_") && !isPlaceholder;
    const tok = h("span", { class: "tok" },
      h("span", { class: isPlaceholder ? "ph" : isPush ? "push" : "" }, text));
    if (isPlaceholder && token) {
      tok.append(h("span", { class: "data" }, token.data ? shorten(token.data) : token.name));
    }
    const range = starts.get(i);
    const note = range ? `L${range.start[0]}${range.message ? ` · ${range.message}` : ""}` : "";
    return h("li", {
      class: cls.join(" "),
      title: trace ? "Run to this opcode" : "",
      onclick: () => {
        if (!trace) return;
        const at = trace.states.findIndex((s) => s.pc === i);
        if (at >= 0) moveTo(at);
      },
    },
      h("span", { class: "idx" }, String(i)),
      h("span", { class: "off" }, token ? token.offset.toString(16).padStart(4, "0") : ""),
      tok,
      h("span", { class: "note" }, note));
  });
  list.replaceChildren(...rows);
  const focus = list.querySelector(".failed") || list.querySelector(".current");
  if (focus) focus.scrollIntoView({ block: "nearest" });
}

function renderSource() {
  const source = state.mode === "artifact" && state.artifact && state.artifact.source;
  $("source-panel").hidden = !source;
  if (!source) return;
  const text = source.files[source.entry] || "";
  const pc = state.trace ? state.trace.states[state.cursor].pc : -1;
  const failedPc = state.trace && state.trace.failure ? state.trace.failure.pc : -1;
  const at = pc >= state.asm.length && failedPc >= 0 ? failedPc : pc;
  const hit = sourceRanges().find((r) => at >= r.asm[0] && at < r.asm[1]);
  $("source-title").textContent = source.entry + (state.debug ? "" : " — load the .debug.json next to the artifact to follow statements");
  $("source").replaceChildren(...text.split("\n").map((line, i) => {
    const n = i + 1;
    const on = hit && n >= hit.start[0] && n <= hit.end[0];
    return h("span", { class: on ? "ln hit" : "ln", dataset: { n } }, line || " ");
  }));
  const line = $("source").querySelector(".hit");
  if (line) line.scrollIntoView({ block: "nearest" });
}

function renderMeta() {
  const { trace } = state;
  const rows = [];
  const add = (k, v) => rows.push(h("dt", null, k), h("dd", null, v));
  if (trace) {
    add("size", `${trace.scriptHex.length / 2} bytes · ${trace.tokens.length} opcodes`);
    add("hash", trace.scriptHash);
    add("work", String(trace.states[state.cursor].work));
    add("txid", trace.txid);
    add("hex", shorten(trace.scriptHex));
  }
  $("meta").replaceChildren(...rows);
}

function render() {
  for (const mode of ["artifact", "free"]) {
    $(`mode-${mode}`).classList.toggle("active", state.mode === mode);
    $(`${mode}-pane`).hidden = state.mode !== mode;
  }
  const { trace } = state;
  const last = trace ? trace.states.length - 1 : 0;
  for (const id of ["first", "back"]) $(id).disabled = !trace || state.cursor === 0;
  for (const id of ["step", "last"]) $(id).disabled = !trace || state.cursor === last;

  const verdict = $("verdict");
  verdict.className = "";
  verdict.textContent = "";
  $("position").textContent = trace ? `step ${state.cursor} / ${last}` : "";
  if (trace && state.cursor === last) {
    verdict.className = trace.ok ? "ok" : "bad";
    verdict.textContent = trace.ok ? "✓ script succeeds" : "✗ script fails";
    if (trace.failure) {
      const where = trace.failure.opcode ? `${trace.failure.opcode} at #${trace.failure.pc}: ` : "";
      showError(where + trace.failure.message);
    }
  } else if (trace) {
    showError("");
  }

  renderScript();
  renderSource();
  const now = trace ? trace.states[state.cursor] : { stack: [], altStack: [] };
  const before = trace && state.cursor > 0 ? trace.states[state.cursor - 1] : null;
  renderStack($("stack"), $("stack-depth"), now.stack, before && before.stack);
  renderStack($("alt"), $("alt-depth"), now.altStack, before && before.altStack);
  renderMeta();
}

async function readFiles(files) {
  let artifact = "";
  let debug = "";
  for (const file of files) {
    const text = await file.text();
    let parsed;
    try { parsed = JSON.parse(text); } catch { continue; }
    if (parsed && parsed.artifactFingerprint !== undefined && !parsed.contractName) debug = text;
    else artifact = text;
  }
  if (artifact) {
    state.mode = "artifact";
    setArtifact(artifact, debug);
  } else if (debug && state.artifact) {
    setArtifact(state.artifactText, debug);
  } else {
    showError("No arkadec artifact found in the dropped files.");
  }
}

async function loadExample(name) {
  const res = await fetch(`examples/${encodeURIComponent(name)}.json`);
  if (!res.ok) return showError(`No bundled example named ${name}.`);
  state.mode = "artifact";
  setArtifact(await res.text(), "");
}

function bind() {
  $("mode-artifact").onclick = () => { state.mode = "artifact"; state.followEnd = true; run(); };
  $("mode-free").onclick = () => { state.mode = "free"; state.followEnd = true; run(); };
  $("fn").onchange = (e) => { state.fn = e.target.value; state.followEnd = true; renderContract(); run(); };
  $("fill-keys").onclick = fillTestKeys;
  $("first").onclick = () => moveTo(0);
  $("back").onclick = () => moveTo(state.cursor - 1);
  $("step").onclick = () => moveTo(state.cursor + 1);
  $("last").onclick = () => moveTo(Infinity);
  $("file").onchange = (e) => { readFiles(e.target.files); e.target.value = ""; };
  $("example").onchange = (e) => {
    const name = e.target.value;
    e.target.value = "";
    if (name) loadExample(name);
  };
  for (const id of ["tx", "free-asm", "free-stack", "input-index", "expiry", "current-time", "leaf-script", "intent-message"]) {
    $(id).addEventListener("input", scheduleRun);
  }
  $("attach-packet").onchange = run;

  document.addEventListener("keydown", (e) => {
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.metaKey || e.ctrlKey || e.altKey) return;
    const moves = { ArrowRight: state.cursor + 1, ArrowLeft: state.cursor - 1, Home: 0, End: Infinity };
    if (e.key in moves) { e.preventDefault(); moveTo(moves[e.key]); }
  });

  let depth = 0;
  document.addEventListener("dragenter", (e) => { e.preventDefault(); depth++; document.body.classList.add("dragging"); });
  document.addEventListener("dragleave", () => { if (--depth <= 0) { depth = 0; document.body.classList.remove("dragging"); } });
  document.addEventListener("dragover", (e) => e.preventDefault());
  document.addEventListener("drop", (e) => {
    e.preventDefault();
    depth = 0;
    document.body.classList.remove("dragging");
    readFiles(e.dataTransfer.files);
  });
}

async function boot() {
  $("tx").value = saved.tx || DEFAULT_TX;
  $("free-asm").value = saved.freeAsm ?? DEFAULT_FREE;
  $("free-stack").value = saved.freeStack || "";
  $("input-index").value = saved.inputIndex || "0";
  $("expiry").value = saved.expiry || "";
  $("current-time").value = saved.currentTime || "";
  $("attach-packet").checked = saved.attachPacket !== false;
  $("leaf-script").value = saved.leafScript || "";
  $("intent-message").value = saved.intentMessage || "";
  bind();
  render();

  try {
    const go = new Go();
    const source = fetch("frame-advance.wasm");
    const { instance } = await WebAssembly.instantiateStreaming(source, go.importObject);
    go.run(instance);
    $("engine").textContent = "engine ready";
  } catch (e) {
    $("engine").textContent = "engine failed to load";
    return showError(`Could not load frame-advance.wasm: ${e.message}. Run \`make wasm\` and serve over HTTP.`);
  }

  const query = new URLSearchParams(location.search);
  if (query.get("mode") === "free") state.mode = "free";
  if (query.get("example")) await loadExample(query.get("example"));
  else if (state.artifactText) setArtifact(state.artifactText, state.debugText);
  else run();
}

boot();
