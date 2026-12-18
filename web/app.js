"use strict";

const TEST_KEY = "01".repeat(32);
const SPK_A = "aa11".repeat(16);
const SPK_B = "bb22".repeat(16);
const STORE = "frame-advance.v2";
const ROW = 24;

const tx = (outputs) => JSON.stringify({
  version: 3,
  locktime: 0,
  inputs: [{ vout: 0, sequence: 4294967295, value: 10000, scriptPubKey: `5120${SPK_A}` }],
  outputs,
}, null, 2);

const DEFAULT_TX = tx([{ value: 10000, scriptPubKey: `5120${SPK_A}` }]);
const FREE_SCRIPT = "OP_SHA256\n<2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824>\nOP_EQUAL";
const FREE_STACK = "68656c6c6f";

const GLYPHS = (() => {
  const sq = (...cells) => cells.map(([x, y]) => `M${x * 3} ${y * 3}h3v3h-3z`).join("");
  return {
    next: [9, 7, 5, 3, 1].map((n, x) => `M${x + 2} ${(9 - n) / 2}h1v${n}h-1z`).join(""),
    fail: sq([0, 0], [2, 0], [1, 1], [0, 2], [2, 2]),
    ran: sq([1, 1]),
    skip: sq([0, 1], [2, 1]),
    wait: "",
  };
})();
const STATE_LABEL = { ran: "Already run", skip: "Skipped", wait: "Not run yet", next: "About to run", fail: "Failed" };
const CONDITIONALS = new Set(["OP_IF", "OP_NOTIF", "OP_ELSE", "OP_ENDIF"]);
const BYTE_LENGTHS = { pubkey: 32, signature: 64, bytes20: 20, bytes32: 32, asset: 32 };
const NUM_TYPES = new Set(["int", "bool", "AssetGroup"]);

const $ = (id) => document.getElementById(id);
const SVG = "http://www.w3.org/2000/svg";

function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === false || v == null) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "value") el.value = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat(Infinity)) if (c != null && c !== false) el.append(c);
  return el;
}

function glyph(kind) {
  const svg = document.createElementNS(SVG, "svg");
  for (const [k, v] of Object.entries({ width: 9, height: 9, viewBox: "0 0 9 9", "shape-rendering": "crispEdges", role: "img", "aria-label": STATE_LABEL[kind] })) {
    svg.setAttribute(k, v);
  }
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("d", GLYPHS[kind]);
  path.setAttribute("fill", "currentColor");
  svg.append(path);
  return svg;
}

function chevron() {
  const svg = document.createElementNS(SVG, "svg");
  for (const [k, v] of Object.entries({ width: 12, height: 8, viewBox: "0 0 3 2", "shape-rendering": "crispEdges", "aria-hidden": "true" })) {
    svg.setAttribute(k, v);
  }
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("d", "M0 0h1v1h-1zM1 1h1v1h-1zM2 0h1v1h-1z");
  path.setAttribute("fill", "currentColor");
  svg.append(path);
  return svg;
}

const isHex = (s) => /^([0-9a-fA-F]{2})*$/.test(s);
const short = (hex, a = 6, b = 4) => (hex.length > a + b + 6 ? `${hex.slice(0, a)}…${hex.slice(-b)}` : hex);
const pad = (n, width) => String(n).padStart(Math.max(2, width), "0");

// ---- engine: Go compiled to WASM, in a worker ----

const engine = (() => {
  const worker = new Worker("worker.js");
  const pending = new Map();
  let seq = 0;
  worker.onmessage = (e) => {
    const { id, result, error } = e.data;
    const job = pending.get(id);
    pending.delete(id);
    if (error) job.reject(new Error(error));
    else job.resolve(JSON.parse(result));
  };
  worker.onerror = (e) => {
    for (const job of pending.values()) job.reject(new Error(e.message || "engine failed to load"));
    pending.clear();
  };
  return (fn, arg) => new Promise((resolve, reject) => {
    pending.set(++seq, { resolve, reject });
    worker.postMessage({ id: seq, fn, arg: typeof arg === "string" ? arg : JSON.stringify(arg) });
  });
})();

// ---- trace player ----

// Replays the per-step deltas. Stepping costs O(delta); a jump restores the
// nearest checkpoint, kept every ~sqrt(n) steps, and replays from there.
class Player {
  constructor(steps) {
    this.steps = steps;
    this.every = Math.max(1, Math.ceil(Math.sqrt(steps.length)));
    this.checkpoints = [];
    this.i = -1;
    this.stack = [];
    this.alt = [];
    for (let i = 0; i < steps.length; i++) {
      this.forward();
      if (i % this.every === 0) this.checkpoints.push([this.stack.slice(), this.alt.slice()]);
    }
  }

  forward() {
    const step = this.steps[++this.i];
    for (const [stack, d] of [[this.stack, step.stack], [this.alt, step.alt]]) {
      stack.length = d.keep;
      for (const id of d.push) stack.push(id);
    }
  }

  backward() {
    const step = this.steps[this.i--];
    for (const [stack, d] of [[this.stack, step.stack], [this.alt, step.alt]]) {
      stack.length = d.keep;
      for (const id of d.popped) stack.push(id);
    }
  }

  seek(target) {
    if (Math.abs(target - this.i) > this.every) {
      const k = Math.floor(target / this.every);
      this.i = k * this.every;
      this.stack = this.checkpoints[k][0].slice();
      this.alt = this.checkpoints[k][1].slice();
    }
    while (this.i < target) this.forward();
    while (this.i > target) this.backward();
  }
}

// ---- state ----

const saved = (() => {
  try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch { return {}; }
})();

const state = {
  mode: saved.mode || "free",
  artifactText: saved.artifactText || "",
  debugText: saved.debugText || "",
  artifact: null,
  layout: null,
  debug: null,
  fn: saved.fn || "",
  values: saved.values || {},
  ctx: {
    tx: DEFAULT_TX, inputIndex: "0", clock: "", expiry: "", leafScript: "", intentMessage: "", attachPacket: true,
    ...saved.ctx,
  },
  free: { script: FREE_SCRIPT, stack: FREE_STACK, ...saved.free },
  open: { ctor: true, inputs: true, tx: false, ...saved.open },
  toolsOpen: false,
  tools: { gen: [], hashIn: "hello", hashMode: "text", hash: [], signKey: "", signMsg: "", sign: [], numInt: "49800", numHex: "88c200", note: {} },
  clip: "",
  copied: "",
  asm: [],
  names: [],
  trace: null,
  player: null,
  setupError: "",
  cursor: 0,
  followEnd: false,
  errHeight: 0,
};

function persist() {
  const { mode, artifactText, debugText, fn, values, ctx, free, open } = state;
  try {
    localStorage.setItem(STORE, JSON.stringify({ mode, artifactText, debugText, fn, values, ctx, free, open }));
  } catch { /* quota: keep running unsaved */ }
}

function valueKey(kind, name) {
  const contract = state.artifact ? state.artifact.contractName : "";
  return `${kind}:${kind === "in" ? `${contract}.${state.fn}` : contract}:${name}`;
}

const fnLayout = () => state.layout && state.layout.functions.find((f) => f.name === state.fn);

// ---- validation ----

function fieldError(type, value) {
  const v = value.trim();
  if (v === "") return "";
  const derived = /^(pub|sig):(.*)$/.exec(v);
  if (derived) return isHex(derived[2]) && derived[2].length === 64 ? "" : "Needs a 32 byte private key";
  if (NUM_TYPES.has(type)) {
    return /^-?\d+$/.test(v) || (type === "bool" && /^(true|false)$/.test(v)) ? "" : "Needs an integer";
  }
  const hex = v.replace(/^0x/, "");
  if (!isHex(hex)) return "Needs pairs of hex digits";
  const want = BYTE_LENGTHS[type];
  return want && hex.length !== want * 2 ? `Needs ${want} bytes, has ${hex.length / 2}` : "";
}

const canPaste = (type, value) =>
  !!state.clip && state.clip !== value && !NUM_TYPES.has(type) && !fieldError(type, state.clip);

// ---- running ----

function buildRequest() {
  const { ctx } = state;
  let txSpec;
  try { txSpec = JSON.parse(ctx.tx); } catch (e) { throw new Error(`Transaction JSON does not parse: ${e.message}`); }
  const int = (label, raw) => {
    if (raw.trim() === "") return null;
    if (!/^-?\d+$/.test(raw.trim())) throw new Error(`${label} must be an integer`);
    return Number(raw);
  };
  const req = {
    tx: txSpec,
    inputIndex: int("Input", ctx.inputIndex) || 0,
    attachPacket: ctx.attachPacket,
    leafScript: ctx.leafScript.trim(),
    expiry: int("Expiry", ctx.expiry),
    currentTime: int("Clock", ctx.clock),
    intentMessage: ctx.intentMessage === "" ? null : ctx.intentMessage,
  };

  if (state.mode === "free") {
    const words = state.free.script.split("\n").map((l) => l.replace(/#.*/, "")).join(" ").match(/<[^>]*>|\S+/g) || [];
    req.asm = words.map((w) => (/^<[0-9a-fA-F]*>$/.test(w) ? `0x${w.slice(1, -1)}` : w));
    state.names = words.map(() => "");
    const items = state.free.stack.split("\n").map((l) => l.trim()).filter(Boolean);
    if (!items.every((s) => isHex(s.replace(/^0x/, "")))) throw new Error("The initial stack takes hex only");
    // Written top item first; the engine wants the bottom first.
    req.witness = items.map((s) => ({ value: `0x${s.replace(/^0x/, "")}` })).reverse();
    return req;
  }

  const fn = fnLayout();
  if (!fn) return null;
  req.asm = state.artifact.functions.find((f) => f.name === fn.name).arkade.asm;
  state.names = req.asm.map((t) => (t.startsWith("<") ? t.slice(1, -1) : ""));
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
let runSeq = 0;
function scheduleRun() {
  clearTimeout(runTimer);
  runTimer = setTimeout(run, 150);
}

async function run() {
  persist();
  const seq = ++runSeq;
  let req = null;
  let trace = null;
  let setupError = "";
  try {
    req = buildRequest();
    if (req) {
      trace = await engine("run", req);
      if (trace.error) { setupError = trace.error; trace = null; }
    }
  } catch (e) {
    setupError = e.message;
  }
  // A newer run started while this one was in the worker.
  if (seq !== runSeq) return;

  state.asm = req ? req.asm : [];
  state.setupError = setupError;
  state.trace = trace;
  state.player = trace ? new Player(trace.steps) : null;
  state.valueNames = new Map();
  if (trace) {
    trace.tokens.forEach((tok, i) => { if (state.names[i] && tok.data) state.valueNames.set(tok.data, state.names[i]); });
    (req.witness || []).forEach((w, i) => { if (w.name) state.valueNames.set(trace.witness[i], w.name); });
    const last = trace.steps.length - 1;
    state.cursor = state.followEnd ? last : Math.min(state.cursor, last);
  } else {
    state.cursor = 0;
  }
  state.errHeight = 0;
  render(true);
}

function moveTo(cursor) {
  if (!state.trace) return;
  const last = state.trace.steps.length - 1;
  state.cursor = Math.max(0, Math.min(cursor, last));
  state.followEnd = false;
  render(true);
}

// ---- artifact ----

async function setArtifact(text, debugText) {
  let artifact;
  try { artifact = JSON.parse(text); } catch (e) { return fail(`That file is not valid JSON: ${e.message}`); }
  const layout = await engine("layout", text);
  if (layout.error) return fail(layout.error);
  if (!layout.functions.length) return fail("This artifact has no Arkade Script functions to step through.");

  state.mode = "artifact";
  state.artifact = artifact;
  state.artifactText = text;
  state.layout = layout;
  state.debugText = "";
  state.debug = null;
  if (debugText) {
    try { state.debug = JSON.parse(debugText); state.debugText = debugText; } catch { /* ignore a broken map */ }
  }
  if (!layout.functions.some((f) => f.name === state.fn)) state.fn = layout.functions[0].name;
  state.cursor = 0;
  renderLeft();
  return run();
}

function fail(message) {
  state.setupError = message;
  state.trace = null;
  state.player = null;
  render(true);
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
  if (artifact) return setArtifact(artifact, debug);
  if (debug && state.artifact) return setArtifact(state.artifactText, debug);
  return fail("No arkadec artifact found in those files.");
}

// ---- examples ----

const EXAMPLES = [
  { label: "Escrow.complete", load: () => escrow(6000) },
  { label: "Escrow.complete, underpaid", load: () => escrow(5000) },
  { label: "SingleSig.spend", load: () => preset("single_sig", "spend", { user: `pub:${TEST_KEY}` }, { userSig: `sig:${TEST_KEY}` }, DEFAULT_TX) },
  { label: "HTLC.claim", load: () => preset("htlc", "claim", {}, {}, DEFAULT_TX) },
  { label: "Hash check, freeform", load: () => {
    state.mode = "free";
    state.free = { script: FREE_SCRIPT, stack: FREE_STACK };
    state.cursor = 0;
    renderLeft();
    return run();
  } },
];

async function preset(file, fn, ctor, inputs, txText) {
  const res = await fetch(`examples/${file}.json`);
  if (!res.ok) return fail(`Example ${file} is missing.`);
  const text = await res.text();
  const contract = JSON.parse(text).contractName;
  for (const [name, value] of Object.entries(ctor)) state.values[`ctor:${contract}:${name}`] = value;
  for (const [name, value] of Object.entries(inputs)) state.values[`in:${contract}.${fn}:${name}`] = value;
  state.fn = fn;
  state.ctx.tx = txText;
  return setArtifact(text, "");
}

async function escrow(paid) {
  const message = "ab".repeat(32);
  const [hash, signed] = await Promise.all([
    engine("tool", { op: "hash", input: message }),
    engine("tool", { op: "sign", key: TEST_KEY, input: message }),
  ]);
  return preset("escrow", "complete", {
    amount: "6000", oracleMessageHash: hash.sha256, oraclePk: signed.public,
    partyBScript: SPK_B, partyAScript: SPK_A,
  }, { oracleMsg: message, oracleSig: signed.signature }, tx([
    { value: paid, scriptPubKey: `5120${SPK_B}` },
    { value: 10000 - paid, scriptPubKey: `5120${SPK_A}` },
  ]));
}

// ---- clipboard ----

function copy(value, id) {
  state.clip = value;
  state.copied = id;
  if (navigator.clipboard) navigator.clipboard.writeText(value).catch(() => {});
  renderLeft();
  renderTools();
  render(false);
  setTimeout(() => {
    if (state.copied !== id) return;
    state.copied = "";
    renderTools();
    render(false);
  }, 1200);
}

// ---- left column ----

function valueField(kind, param) {
  const key = valueKey(kind, param.name);
  const value = state.values[key] || "";
  const error = fieldError(param.type, value);
  const input = h("input", {
    type: "text", spellcheck: "false", autocomplete: "off", value, "aria-label": param.name,
    oninput: (e) => { state.values[key] = e.target.value.trim(); scheduleRun(); },
    onchange: renderLeft,
  });
  return h("label", { class: NUM_TYPES.has(param.type) ? "field half" : "field" },
    h("span", { class: "cap" }, h("span", null, param.name), h("span", { class: "t" }, param.type || "bytes")),
    h("span", { class: "in" }, input,
      canPaste(param.type, value) && h("button", {
        type: "button", class: "small",
        onclick: () => { state.values[key] = state.clip; state.clip = ""; renderLeft(); run(); },
      }, "Paste")),
    error && h("span", { class: "alert", role: "alert" }, error));
}

function section(key, title, ...body) {
  return h("details", { open: state.open[key], ontoggle: (e) => { state.open[key] = e.target.open; persist(); } },
    h("summary", null, h("h2", null, title), chevron()),
    h("div", { class: "body" }, body));
}

function ctxField(label, key, placeholder, half) {
  return h("label", { class: half ? "field half" : "field" },
    h("span", { class: "cap" }, h("span", null, label)),
    h("input", {
      type: "text", spellcheck: "false", value: state.ctx[key], placeholder,
      oninput: (e) => { state.ctx[key] = e.target.value; scheduleRun(); },
    }));
}

function contextSection() {
  return section("tx", "Transaction context",
    ctxField("Input", "inputIndex", "0", true),
    ctxField("Clock", "clock", "now", true),
    h("label", { class: "field" },
      h("span", { class: "cap" }, h("span", null, "Transaction JSON")),
      h("textarea", {
        rows: 11, spellcheck: "false", value: state.ctx.tx,
        oninput: (e) => { state.ctx.tx = e.target.value; scheduleRun(); },
      })),
    ctxField("Expiry", "expiry", "unset", true),
    ctxField("Tapscript leaf", "leafScript", "hex", true),
    ctxField("Intent message", "intentMessage", "unset", false),
    h("label", { class: "field check" },
      h("input", {
        type: "checkbox", checked: state.ctx.attachPacket,
        onchange: (e) => { state.ctx.attachPacket = e.target.checked; run(); },
      }),
      h("span", null, "Attach the emulator packet")));
}

function freeBlock(title, key, rows, note) {
  return h("div", { class: "block" },
    h("span", { class: "cap" }, h("span", { class: "sub-head" }, title),
      state.clip && h("button", {
        type: "button", class: "small",
        onclick: () => {
          const add = key === "script" ? `<${state.clip}>` : state.clip;
          state.free[key] = `${state.free[key].replace(/\s+$/, "")}${state.free[key].trim() ? "\n" : ""}${add}`;
          state.clip = "";
          renderLeft();
          run();
        },
      }, "Paste")),
    note && h("span", { class: "note" }, note),
    h("textarea", {
      rows, spellcheck: "false", "aria-label": title, value: state.free[key],
      oninput: (e) => { state.free[key] = e.target.value; scheduleRun(); },
    }));
}

function renderLeft() {
  const left = $("left");
  if (state.mode === "free") {
    return left.replaceChildren(
      h("div", { class: "intro" },
        h("h1", null, "Freeform script"),
        h("p", { class: "lead" }, "Write opcodes directly. Hex in angle brackets is pushed as data.")),
      freeBlock("Script", "script", 14),
      freeBlock("Initial stack", "stack", 4, "One hex item per line, top item first."),
      contextSection());
  }
  if (!state.artifact) {
    return left.replaceChildren(
      h("p", { class: "lead" }, "No contract loaded. Its functions, constructor values and inputs appear here."));
  }
  const fn = fnLayout();
  left.replaceChildren(
    h("div", { class: "intro" },
      h("h1", null, state.artifact.contractName),
      h("label", { class: "fn" }, h("span", null, "Function"),
        h("select", {
          onchange: (e) => { state.fn = e.target.value; state.cursor = 0; renderLeft(); run(); },
        }, state.layout.functions.map((f) => h("option", { value: f.name, selected: f.name === state.fn }, f.name))))),
    fn.placeholders.length ? section("ctor", "Constructor values", fn.placeholders.map((p) => valueField("ctor", p))) : null,
    fn.inputs.length ? section("inputs", "Function inputs", fn.inputs.map((p) => valueField("in", p)),
      h("span", { class: "note" }, "sig:<private key> signs this input, pub:<private key> gives its key.")) : null,
    contextSection());
}

// ---- tools ----

function toolRow(label, value, id) {
  return h("div", { class: "line" }, h("span", null, label),
    h("input", { type: "text", readonly: true, value, "aria-label": label }),
    h("button", { type: "button", class: "small copy", disabled: !value, onclick: () => copy(value, id) },
      state.copied === id ? "Copied" : "Copy"));
}

async function tool(group, req, rows) {
  const out = await engine("tool", req);
  state.tools.note[group] = out.error || "";
  state.tools[group] = out.error ? [] : rows(out);
  renderTools();
  return out;
}

const refreshHash = () => tool("hash", { op: "hash", input: state.tools.hashIn, text: state.tools.hashMode === "text" },
  (o) => [["SHA256", o.sha256], ["HASH160", o.hash160], ["HASH256", o.hash256]]);

const refreshSign = () => tool("sign", { op: "sign", key: state.tools.signKey, input: state.tools.signMsg },
  (o) => [["Signature", o.signature], ["Public key", o.public]]);

async function generate(op) {
  const out = await tool("gen", { op }, (o) => (op === "key"
    ? [["Private key", o.private], ["Public key", o.public]]
    : [["Preimage", o.preimage], ["SHA256", o.sha256], ["HASH160", o.hash160]]));
  if (op === "key" && !out.error) {
    state.tools.signKey = out.private;
    refreshSign();
  }
}

async function convertNumber(fromHex) {
  const t = state.tools;
  const out = await engine("tool", { op: "num", input: fromHex ? t.numHex : t.numInt, hex: fromHex });
  if (out.error) {
    t.note.num = "Enter an integer or hex";
  } else {
    if (fromHex) t.numInt = out.int; else t.numHex = out.hex;
    t.note.num = `${out.hex.length / 2} bytes on the stack`;
  }
  // Only the note and the other field change, so the caret stays in place.
  $("num-note").textContent = t.note.num;
  $(fromHex ? "num-int" : "num-hex").value = fromHex ? t.numInt : t.numHex;
}

function toolInput(label, key, refresh, id) {
  return h("label", { class: "line two" }, h("span", null, label),
    h("input", {
      type: "text", spellcheck: "false", autocomplete: "off", value: state.tools[key], id,
      oninput: (e) => { state.tools[key] = e.target.value.trim(); refresh(); },
    }));
}

function renderTools() {
  const box = $("tools");
  box.hidden = !state.toolsOpen;
  $("tools-toggle").setAttribute("aria-expanded", String(state.toolsOpen));
  if (!state.toolsOpen) return;
  const t = state.tools;
  const focused = document.activeElement && document.activeElement.id;
  const caret = focused && document.activeElement.selectionStart;
  box.replaceChildren(
    h("div", { class: "group" },
      h("div", { class: "top" }, h("h2", null, "Generate"), h("div", null,
        h("button", { type: "button", class: "small solid", onclick: () => generate("preimage") }, "Preimage"),
        h("button", { type: "button", class: "small solid", onclick: () => generate("key") }, "Key pair"))),
      t.gen.map(([l, v], i) => toolRow(l, v, `gen${i}`)),
      h("p", null, "Throwaway test values. Never fund these keys.")),
    h("div", { class: "group" },
      h("div", { class: "top" }, h("h2", null, "Hash"),
        h("select", {
          "aria-label": "Input format", style: "width:auto",
          onchange: (e) => { t.hashMode = e.target.value; refreshHash(); },
        }, h("option", { value: "text", selected: t.hashMode === "text" }, "Text"),
          h("option", { value: "hex", selected: t.hashMode === "hex" }, "Hex"))),
      toolInput("Input", "hashIn", refreshHash, "hash-in"),
      t.hash.map(([l, v], i) => toolRow(l, v, `hash${i}`)),
      t.note.hash && h("p", { role: "alert" }, "Expected pairs of hex digits.")),
    h("div", { class: "group" },
      h("div", { class: "top" }, h("h2", null, "Sign")),
      toolInput("Private key", "signKey", refreshSign, "sign-key"),
      toolInput("Message", "signMsg", refreshSign, "sign-msg"),
      t.sign.map(([l, v], i) => toolRow(l, v, `sign${i}`)),
      t.note.sign && h("p", { role: "alert" }, "Needs a 32 byte key and a 32 byte hex message.")),
    h("div", { class: "group" },
      h("div", { class: "top" }, h("h2", null, "Script number")),
      toolInput("Integer", "numInt", () => convertNumber(false), "num-int"),
      toolInput("Hex", "numHex", () => convertNumber(true), "num-hex"),
      h("p", { id: "num-note" }, t.note.num || ""),
      h("p", null, "Copy a value and every field it fits shows a paste button.")));
  if (focused && $(focused)) {
    $(focused).focus();
    if (caret != null) $(focused).setSelectionRange(caret, caret);
  }
}

async function openTools() {
  state.toolsOpen = !state.toolsOpen;
  renderTools();
  if (state.toolsOpen && !state.tools.gen.length) {
    state.tools.signMsg = "ab".repeat(32);
    await generate("key");
    refreshHash();
    convertNumber(false);
  }
}

// ---- centre ----

function sourceRanges() {
  if (state.mode !== "artifact" || !state.debug || !state.debug.functions) return [];
  const fn = state.debug.functions[state.fn];
  return (fn && fn.sourceMap) || [];
}

const rangeAt = (pc) => sourceRanges().find((r) => pc >= r.asm[0] && pc < r.asm[1]);

function view() {
  const { trace, cursor } = state;
  if (!trace) return { pc: -1, failPc: -1, total: state.asm.length, atEnd: true, done: false };
  const last = trace.steps.length - 1;
  const step = trace.steps[cursor];
  const failPc = trace.failure && cursor === last ? trace.failure.pc : -1;
  return { pc: step.pc, failPc, total: trace.tokens.length, atEnd: cursor === last, done: cursor === last && trace.ok };
}

function rowState(k, v) {
  if (k === v.failPc) return "fail";
  if (!state.trace || k > v.pc) return "wait";
  if (k === v.pc) return v.failPc >= 0 ? "wait" : "next";
  const step = state.trace.steps[k];
  return step.executing || CONDITIONALS.has(state.trace.tokens[k].name) ? "ran" : "skip";
}

function depths() {
  const names = state.trace ? state.trace.tokens.map((t) => t.name) : state.asm;
  let depth = 0;
  return names.map((n) => {
    if (n === "OP_ENDIF" || n === "OP_ELSE") depth = Math.max(0, depth - 1);
    const d = depth;
    if (n === "OP_IF" || n === "OP_NOTIF" || n === "OP_ELSE") depth++;
    return d;
  });
}

function failureText() {
  const { failure } = state.trace;
  const range = rangeAt(failure.pc);
  return { why: (range && range.message) || "The script stopped here", msg: failure.message };
}

let depthCache = [];
function renderList(scrollToCurrent) {
  const list = $("list");
  const n = state.asm.length;
  const empty = state.mode === "artifact" && !state.artifact;
  $("empty").hidden = !empty;
  list.hidden = empty;
  $("list-head").hidden = empty;
  if (empty) return;

  const v = view();
  const failed = v.failPc;
  const errH = failed >= 0 ? state.errHeight : 0;
  if (scrollToCurrent) {
    depthCache = depths();
    const target = Math.min(Math.max(failed, v.pc, 0), Math.max(n - 1, 0)) * ROW;
    if (target < list.scrollTop || target + ROW + errH > list.scrollTop + list.clientHeight) {
      list.scrollTop = Math.max(0, target - list.clientHeight / 2);
    }
  }
  // Rows have a fixed height, so the window follows from the scroll offset.
  // The error block under a failed row shifts everything after it.
  let top = list.scrollTop;
  if (failed >= 0 && top > (failed + 1) * ROW) top = Math.max((failed + 1) * ROW, top - errH);
  const start = Math.max(0, Math.floor(top / ROW) - 12);
  const end = Math.min(n, start + Math.ceil(list.clientHeight / ROW) + 24);
  list.style.paddingTop = `${start * ROW + (failed >= 0 && failed < start ? errH : 0)}px`;
  list.style.paddingBottom = `${(n - end) * ROW + (failed >= end ? errH : 0) + 8}px`;

  const width = String(Math.max(n - 1, 0)).length;
  const rows = [];
  for (let k = start; k < end; k++) {
    const token = state.trace && state.trace.tokens[k];
    const st = rowState(k, v);
    const li = h("li", {
      class: st, "aria-current": st === "next" || st === "fail" ? "step" : null,
      onclick: () => moveTo(k),
    },
      h("div", { class: "row" },
        h("span", { class: "g" }, GLYPHS[st] ? glyph(st) : null),
        h("span", { class: "r" }, pad(k, width)),
        h("span", { class: "r o" }, token ? String(token.offset) : ""),
        h("span", { class: "name", style: `padding-left:${10 + depthCache[k] * 16}px` }, token ? token.name : state.asm[k]),
        h("span", { class: "d" }, token && token.data ? short(token.data) : ""),
        h("span", { class: "n wide" }, st === "skip" ? "skipped" : state.names[k] || "")));
    if (st === "fail") {
      const { why, msg } = failureText();
      li.append(h("div", { class: "err", role: "alert", id: "err", onclick: (e) => e.stopPropagation() },
        h("div", { class: "why" }, why), h("div", { class: "msg" }, msg)));
    }
    rows.push(li);
  }
  list.replaceChildren(...rows);

  const err = $("err");
  if (err && err.offsetHeight !== state.errHeight) {
    state.errHeight = err.offsetHeight;
    renderList(scrollToCurrent);
  }
}

function renderDeck() {
  const { trace, cursor } = state;
  const v = view();
  const last = trace ? trace.steps.length - 1 : 0;
  for (const id of ["first", "back"]) $(id).disabled = !trace || cursor === 0;
  for (const id of ["step", "last"]) $(id).disabled = !trace || cursor === last;

  const width = String(v.total).length;
  $("count-now").textContent = pad(trace ? cursor : 0, width);
  $("count-all").textContent = ` / ${pad(v.total, width)}`;
  $("counter").setAttribute("aria-label", `Step ${trace ? cursor : 0} of ${v.total}`);

  let verdict;
  let sub;
  if (!trace) {
    verdict = state.setupError ? "Cannot run" : "No script loaded";
    sub = state.setupError || "Load a contract to begin.";
  } else if (v.failPc >= 0) {
    verdict = "Script fails";
    sub = `${failureText().why}, at opcode ${v.failPc}.`;
  } else if (v.done) {
    verdict = "Script succeeds";
    sub = `All ${v.total} opcodes ran and one true item is left.`;
  } else {
    verdict = cursor ? "Paused" : "Ready";
    const name = state.names[v.pc];
    sub = `Next is ${trace.tokens[v.pc].name}${name ? `, ${name}` : ""}.`;
  }
  $("verdict").textContent = verdict;
  $("sub").textContent = sub;
}

function renderSource() {
  const source = state.mode === "artifact" && state.artifact && state.artifact.source;
  $("source-panel").hidden = !source;
  if (!source) return;
  const v = view();
  const hit = rangeAt(v.failPc >= 0 ? v.failPc : Math.min(v.pc, v.total - 1));
  $("source-title").textContent = source.entry;
  $("source-line").textContent = hit ? `Line ${hit.start[0]}` : state.debug ? "" : "No source map loaded";
  const lines = (source.files[source.entry] || "").split("\n");
  $("source").replaceChildren(...lines.map((line, i) => {
    const on = hit && i + 1 >= hit.start[0] && i + 1 <= hit.end[0];
    const comment = line.trimStart().startsWith("//");
    return h("div", { class: on ? "ln hit" : "ln" },
      h("span", { class: "no", "aria-hidden": "true" }, String(i + 1)),
      h("code", { class: comment ? "com" : "" }, line || " "));
  }));
  const line = $("source").querySelector(".hit");
  if (line) line.scrollIntoView({ block: "nearest" });
}

// ---- right column ----

function decodeNum(hex) {
  const bytes = hex.match(/../g).map((b) => parseInt(b, 16));
  const negative = (bytes[bytes.length - 1] & 0x80) !== 0;
  bytes[bytes.length - 1] &= 0x7f;
  let n = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i]);
  return negative ? -n : n;
}

function decode(hex) {
  const len = hex.length / 2;
  if (!len) return "0 bytes · int 0, false";
  const size = `${len} byte${len === 1 ? "" : "s"}`;
  const name = state.valueNames.get(hex);
  if (len > 4 && name) return `${size} · ${name}`;
  if (len <= 8) return `${size} · int ${decodeNum(hex)}`;
  const bytes = hex.match(/../g).map((b) => parseInt(b, 16));
  return bytes.every((b) => b >= 0x20 && b < 0x7f) ? `${size} · "${String.fromCharCode(...bytes)}"` : size;
}

function renderTower(target, countEl, ids, keep, prefix) {
  const n = ids.length;
  countEl.textContent = n === 1 ? "1 item" : `${n} items`;
  if (!n) return target.replaceChildren(h("li", { class: "none" }, "Empty"));
  const { values } = state.trace;
  const rows = [];
  for (let i = n - 1; i >= 0; i--) {
    const hex = values[ids[i]];
    const id = `${prefix}${i}`;
    const fresh = i >= keep;
    rows.push(h("li", { class: fresh ? "new" : "" },
      h("span", { class: "i" }, String(n - 1 - i)),
      h("button", { type: "button", class: "hex", title: "Copy full value", onclick: () => copy(hex, id) },
        state.copied === id ? "Copied" : hex ? short(hex, 12, 8) : "(empty)"),
      fresh ? h("span", { class: "chip" }, "New") : h("span"),
      h("span", { class: "dec" }, decode(hex))));
  }
  target.replaceChildren(...rows);
}

function renderRight() {
  const { trace, player, cursor } = state;
  if (!trace) {
    renderTower($("stack"), $("stack-count"), [], 0, "s");
    renderTower($("alt"), $("alt-count"), [], 0, "a");
    $("facts").hidden = true;
    return;
  }
  player.seek(cursor);
  const step = trace.steps[cursor];
  // On the first step everything is the given stack, not a change.
  renderTower($("stack"), $("stack-count"), player.stack, cursor ? step.stack.keep : Infinity, "s");
  renderTower($("alt"), $("alt-count"), player.alt, cursor ? step.alt.keep : Infinity, "a");
  $("facts").hidden = false;
  const fact = (k, val) => h("div", null, h("dt", null, k), h("dd", { title: val }, val));
  $("meta").replaceChildren(
    fact("Size", `${trace.scriptHex.length / 2} bytes, ${trace.tokens.length} opcodes`),
    fact("Hash", short(trace.scriptHash, 12, 8)),
    fact("Work", String(step.work)));
}

function render(scrollToCurrent) {
  $("mode-free").setAttribute("aria-pressed", String(state.mode === "free"));
  $("mode-artifact").setAttribute("aria-pressed", String(state.mode === "artifact"));
  renderList(scrollToCurrent);
  renderDeck();
  renderSource();
  renderRight();
}

// ---- wiring ----

function setMode(mode) {
  state.mode = mode;
  state.cursor = 0;
  renderLeft();
  run();
}

function bind() {
  $("mode-free").onclick = () => setMode("free");
  $("mode-artifact").onclick = () => setMode("artifact");
  $("tools-toggle").onclick = openTools;
  $("load").onclick = $("choose").onclick = () => $("file").click();
  $("try").onclick = () => EXAMPLES[0].load();
  $("file").onchange = (e) => { readFiles(e.target.files); e.target.value = ""; };
  $("example-list").replaceChildren(...EXAMPLES.map((ex) =>
    h("button", { type: "button", onclick: () => { $("examples").open = false; ex.load(); } }, ex.label)));
  $("first").onclick = () => moveTo(0);
  $("back").onclick = () => moveTo(state.cursor - 1);
  $("step").onclick = () => moveTo(state.cursor + 1);
  $("last").onclick = () => moveTo(Infinity);

  let frame = 0;
  $("list").addEventListener("scroll", () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => renderList(false));
  });
  window.addEventListener("resize", () => renderList(false));

  document.addEventListener("click", (e) => {
    if (!$("examples").contains(e.target)) $("examples").open = false;
  });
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
  state.valueNames = new Map();
  bind();
  renderLeft();
  render(false);

  const query = new URLSearchParams(location.search);
  const example = EXAMPLES.find((ex) => ex.label === query.get("example"));
  try {
    if (example) await example.load();
    else if (state.mode === "artifact" && state.artifactText) await setArtifact(state.artifactText, state.debugText);
    else await run();
  } catch (e) {
    return fail(`The script engine did not load: ${e.message}`);
  }
  if (query.has("step")) moveTo(Number(query.get("step")) || 0);
  if (query.has("tools")) openTools();
}

boot();
