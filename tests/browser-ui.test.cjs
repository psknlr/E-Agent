"use strict";

const assert = require("node:assert/strict");
const { webcrypto } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

// Exercise the shipped UI and its transport decisions without real API keys,
// browser extensions, or network access. The browser runtime is tested separately.
class Element {
  constructor(tag = "div") {
    this.tagName = tag; this.children = []; this.listeners = {}; this.value = "";
    this.hidden = false; this.style = {}; this.dataset = {}; this.textContent = "";
    this.scrollHeight = 50; this.files = [];
    this.className = "";
    this.classList = {
      add: (...names) => { this.className = [...new Set([...String(this.className).split(/\s+/).filter(Boolean), ...names])].join(" "); },
      remove: (...names) => { this.className = String(this.className).split(/\s+/).filter((name) => name && !names.includes(name)).join(" "); },
      contains: (name) => String(this.className).split(/\s+/).includes(name),
    };
  }
  addEventListener(event, fn) { this.listeners[event] = fn; }
  setAttribute(name, value) { this[name] = value; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  click() { return this.listeners.click?.({ preventDefault() {} }); }
  focus() {}
  get childElementCount() { return this.children.length; }
  get firstElementChild() { return this.children[0]; }
  get lastElementChild() { return this.children.at(-1); }
  get selectedIndex() { return this.options ? this.options.findIndex((option) => option.value === this.value) : 0; }
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
// What the shipped runtime says the setting offers, read from the real file so
// that the page tests cannot drift from it: the levels, the default, and the
// models MiniMax documents it for.
const effortSettings = (() => {
  const context = vm.createContext({ window: {}, URL, TextEncoder, TextDecoder, AbortController, Response, Headers, Uint8Array, performance, crypto: webcrypto, console, setTimeout, clearTimeout,
    fetch: async () => { throw new Error("No request should occur."); } });
  context.window = context;
  for (const filename of ["endpoint.js", "reference-tools.js", "browser-agent.js"]) vm.runInContext(fs.readFileSync(path.join(__dirname, "../web", filename), "utf8"), context);
  return context.window.EAgentBrowserRuntime.reasoningEffort;
})();
const event = { preventDefault() {} };

// What the compute engine reports when it is up, and the worker that reports it.
const catalogFile = JSON.parse(fs.readFileSync(path.join(__dirname, "../web/agent-catalog.json"), "utf8"));
const engineInfo = { python: "3.14.2", pyodide: "314.0.7", agents: catalogFile.agents.map((agent) => agent.name), integrity: "verified", selftest: 4, timings: { total_ms: 6400 }, bundle_sha256: "dc7634b33bb1" + "0".repeat(52) };
const digest = "ab".repeat(32);
const engineManifest = {
  schema: "eagent.engine.manifest.v1", engine_schema: "eagent.engine.v1", python: "3.14.2", pyodide: "314.0.7", total_bytes: 19630000,
  install: { wheels: [], site_packages_zips: [], project: "eagent-project.zip" },
  selftest: [{ agent: "wilson_interval", arguments: "{}", sha256: digest }],
  files: Object.fromEntries(["eagent-project.zip", "pyodide/pyodide.mjs", "pyodide/pyodide.asm.mjs", "pyodide/pyodide.asm.wasm", "pyodide/python_stdlib.zip"].map((name) => [name, { bytes: 1, sha256: digest }])),
};

async function harness(options = {}) {
  const workers = [];
  class EngineWorker {
    constructor(url, settings) { this.url = url; this.settings = settings; workers.push(this); }
    postMessage(message) {
      setImmediate(() => {
        if (this.terminated) return;
        const reply = (extra) => this.onmessage({ data: { id: message.id, ...extra } });
        if (message.type === "init") { reply({ type: "progress", stage: "runtime", label: "Starting the Python runtime (WebAssembly)" }); reply(options.engineFails ? { type: "error", kind: "integrity", message: "wheels/x.whl does not match the build manifest" } : { type: "ready", info: engineInfo }); }
        else if (message.type === "catalog") reply({ type: "result", json: JSON.stringify({ schema: "eagent.engine.v1", agents: catalogFile.agents.map(({ name, description, parameters }) => ({ name, description, parameters })), limits: catalogFile.limits }) });
      });
    }
    terminate() { this.terminated = true; }
  }
  const elements = new Map();
  const ui = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  ui("model-provider").options = ["tao", "minimax", "minimax_cn", "openai", "anthropic", "custom", "server_default"].map((value) => ({ value, text: value }));
  ui("model-provider").value = "tao";
  ui("reasoning-effort").options = ["", ...effortSettings.levels].map((value) => ({ value, text: value || "Provider default" }));
  const storage = new Map(options.seed || []);
  const exports = [];
  const browserCalls = [];
  const requests = [];
  const testCalls = [];
  const localCalls = [];
  const openCalls = [];
  const backend = "https://test-backend.example";
  // The page's own address, and what the site serves at it now: a token for app.js
  // (or null for a site that cannot be reached, "" for a page with no token).
  const pageUrl = "https://" + (options.host || "example.org") + "/E-Agent/";
  const documentListeners = {};
  const delays = [];
  const reloads = [];
  const runtime = {
    local: async (args) => {
      localCalls.push(args);
      if (options.local) return options.local(args);
      return { answer: "Ran 1 stored-reference tool in this browser. No model or API was used and nothing was interpreted.", notes: [], completion_verified: false, execution: "browser-local", transcript: { turns: [{ turn: 0, results: [{ tool: "calculate", ok: true, rationale: "The message contains an expression.", value: { value: 10 } }] }], tool_calls_made: 1 } };
    },
    testConnection: async (args) => {
      testCalls.push(args);
      if (options.testConnection) return options.testConnection(args);
      return { verdict: "reachable", endpoint: args.api_url, summary: "The API answered this browser with HTTP 401. Network and CORS are fine.", advice: "Your real key is checked on the first question." };
    },
    prepare: options.prepare || (async () => ({ runtime_ready: true, tools: ["calculate", "inspect_structure"], execution: "browser" })),
    OPEN_HISTORY_MARK: "[open answer — the model’s own knowledge, not E-Agent evidence]\n",
    reasoningEffort: effortSettings,
    openChat: async (args) => {
      openCalls.push(args);
      if (options.openChat) return options.openChat(args);
      args.onProgress("Asking minimax without the evidence tools…");
      return { answer: "I would start from a short-chain dehydrogenase scaffold.", completion_verified: true, evidence_backed: false,
        model_config: { provider: "minimax", model: "MiniMax-M4" },
        transcript: { execution: "browser-open", evidence_backed: false, tools_offered: [], turns: [], tool_calls_made: 0,
          citation_guard: "not applied — an open answer quotes no E-Agent evidence, so there is nothing to check it against.",
          caveat: "This answer is not evidence-backed.", stopped_because: "the model answered in open mode, with no tool offered and no evidence consulted" } };
    },
    chat: async (args) => {
      browserCalls.push(args);
      if (options.chat) return options.chat(args);
      args.onProgress("Running calculate");
      return { answer: "2 * 3 + 4 = 10", completion_verified: true, model_config: { provider: "minimax", model: "MiniMax-M2.7" }, transcript: { turns: [{ turn: 1, results: [{ tool: "calculate", ok: true, value: 10 }] }], tool_calls_made: 1 } };
    },
  };
  class TestURL extends URL {
    static createObjectURL(blob) { exports.push(blob); return "blob:test-export"; }
    static revokeObjectURL() {}
  }
  const fetch = async (url, request = {}) => {
    requests.push({ url, ...request });
    if (url === "./config.json") return { ok: true, json: async () => ({ backend_url: backend }) };
    if (options.served !== undefined && url === pageUrl) {
      if (options.served === null) throw new TypeError("Failed to fetch");
      return { ok: true, text: async () => '<script src="./app.js' + (options.served ? "?v=" + options.served : "") + '" defer></script>' };
    }
    if (options.compute && url === "./agent-catalog.json") return { ok: true, json: async () => catalogFile };
    if (options.compute && url === "engine/manifest.json") return options.noEngine ? { ok: false, status: 404 } : { ok: true, status: 200, json: async () => engineManifest };
    if (options.realRuntime && url === "./reference-data.json") return new Response(fs.readFileSync(path.join(__dirname, "../web/reference-data.json"), "utf8"), { status: 200 });
    if (options.realRuntime && url === "https://api.minimax.io/v1/chat/completions") {
      if (options.providerError) throw new TypeError("Mock browser network/CORS failure");
      const body = JSON.parse(request.body);
      const latest = body.messages.at(-1).content;
      let turn;
      if (latest.startsWith("Tool results:\n")) {
        const result = JSON.parse(latest.slice("Tool results:\n".length))[0];
        assert.equal(result.tool, "calculate");
        assert.equal(result.ok, true);
        assert.equal(result.value.computed, true);
        assert.equal(result.value.value, 10);
        turn = { reasoning: "The local calculator returned ten.", tool_calls: [] };
      } else turn = { reasoning: "I will use the local calculator.", tool_calls: [{ interface: "calculate", arguments: { expression: "2 * 3 + 4" }, rationale: "Compute locally." }] };
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(turn) }, finish_reason: "stop" }] }), { status: 200 });
    }
    if (url === backend + "/api/health") return { ok: true, json: async () => ({ service: "eagent", runtime_ready: true, ready: true, authentication_required: true, provider: "minimax", model: "server-model", tools: ["python_tool"], ...(options.health || {}) }) };
    if (url === backend + "/api/chat") return { ok: true, json: async () => ({ answer: "Python backend response", completion_verified: true, transcript: { turns: [], tool_calls_made: 0 } }) };
    throw new Error("Unexpected network request: " + url);
  };
  const context = vm.createContext({
    document: { getElementById: ui, createElement: (tag) => new Element(tag), createTextNode: (text) => ({ textContent: text }), querySelectorAll: (selector) => (selector === ".starter-card" ? options.starters || [] : []),
      addEventListener: (name, listener) => { documentListeners[name] = listener; }, visibilityState: "visible",
      ...(options.build ? { currentScript: { src: pageUrl + "app.js?v=" + options.build } } : {}) },
    window: { EAgentBrowserRuntime: runtime, matchMedia: () => ({ matches: false }), location: { hostname: options.host || "example.org", protocol: "https:", origin: "https://" + (options.host || "example.org"),
      ...(options.build ? { href: pageUrl + "?q=1#top", reload: () => reloads.push(1) } : {}) } },
    localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    URL: TestURL, Blob, TextEncoder, TextDecoder, AbortController, crypto: webcrypto, fetch,
    setTimeout: (callback, delay) => { delays.push(delay); return 1; }, clearTimeout() {}, requestAnimationFrame: (fn) => fn(),
  });
  // In a real page, window and globalThis address the same browser global.
  Object.assign(context, context.window);
  context.window = context;
  if (options.compute) Object.assign(context, { Worker: EngineWorker, WebAssembly });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../web/endpoint.js"), "utf8"), context);
  if (options.compute) for (const filename of ["engine-install.js", "engine-client.js", "agents.js", "compute-ui.js"]) vm.runInContext(fs.readFileSync(path.join(__dirname, "../web", filename), "utf8"), context);
  if (options.realRuntime) {
    for (const filename of ["reference-tools.js", "browser-agent.js"]) vm.runInContext(fs.readFileSync(path.join(__dirname, "../web", filename), "utf8"), context);
  }
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../web/app.js"), "utf8"), context);
  await flush();
  const input = (id, value) => { ui(id).value = value; return ui(id).listeners.input?.(event); };
  const chooseMode = async (value) => { ui("execution-mode").value = value; await ui("execution-mode").listeners.change(event); await flush(); };
  const send = async (message) => { input("message", message); await ui("chat-form").listeners.submit(event); };
  const askOpen = async (message) => { input("message", message); await ui("ask-open").click(); await flush(); };
  return { ui, storage, exports, browserCalls, testCalls, localCalls, openCalls, requests, backend, input, chooseMode, send, askOpen, workers, documentListeners, reloads, pageUrl, delays };
}

test("default Browser + API prepares local tools and chats without a backend connection", async () => {
  const h = await harness();
  assert.equal(h.ui("execution-mode").value, "browser");
  assert.equal(h.ui("connection-settings").hidden, true);
  assert.equal(h.ui("status-label").textContent, "Browser tools loaded");
  assert.deepEqual(h.requests.map((request) => request.url), ["./config.json"]);
  assert.equal(h.ui("tools-list").children[0].textContent, "calculate");
  h.input("provider-key", "test-provider-key");
  assert.equal(h.ui("status-label").textContent, "Ready to verify");
  await h.send("Calculate 2 * 3 + 4");
  assert.equal(h.browserCalls.length, 1);
  assert.equal(h.browserCalls[0].model_config.api_key, "test-provider-key");
  assert.equal(h.browserCalls[0].model_config.api_url, "https://api.minimax.io/v1/chat/completions");
  assert.equal(h.ui("status-label").textContent, "Chat ready", h.ui("status-detail").textContent);
  assert.equal(h.ui("progress-label").textContent, "Running calculate");
  assert.equal(h.ui("messages").childElementCount, 2);
  assert.equal(h.requests.length, 1);
});

test("the MiniMax China preset is ready to send: a documented model and the full endpoint", async () => {
  const h = await harness();
  assert.equal(h.ui("api-url-resolved").hidden, true, "a full endpoint needs no notice");
  h.ui("model-provider").value = "minimax_cn";
  h.ui("model-provider").listeners.change(event);
  // The model name comes from MiniMax's own list for this host. A preset that
  // named a retired model would fail on the reader's first question.
  assert.equal(h.ui("model-name").value, "MiniMax-M4");
  assert.equal(h.ui("api-url").value, "https://api.minimax.cn/v1/chat/completions");
  assert.equal(h.ui("api-url-resolved").hidden, true, "nothing is left to complete");
  h.input("provider-key", "test-provider-key");
  await h.send("Calculate 2 * 3 + 4");
  assert.equal(h.browserCalls[0].model_config.provider, "minimax_cn");
  assert.equal(h.browserCalls[0].model_config.api_url, "https://api.minimax.cn/v1/chat/completions");
});

test("a base URL typed for either MiniMax host is completed, shown, and sent completed", async () => {
  for (const [provider, base] of [["minimax", "https://api.minimax.io/v1"], ["minimax_cn", "https://api.minimax.cn/v1"]]) {
    const h = await harness();
    h.ui("model-provider").value = provider;
    h.ui("model-provider").listeners.change(event);
    h.input("api-url", base);
    assert.equal(h.ui("api-url-resolved").hidden, false, provider);
    assert.equal(h.ui("api-url-resolved").textContent, "Requests will be sent to " + base + "/chat/completions");
    h.input("provider-key", "test-provider-key");
    await h.send("Calculate 2 * 3 + 4");
    assert.equal(h.browserCalls[0].model_config.api_url, base + "/chat/completions", provider);
    h.input("api-url", base + "/chat/completions");
    assert.equal(h.ui("api-url-resolved").hidden, true, provider);
  }
});

test("templates keep the completed China endpoint and import back into the same preset", async () => {
  const h = await harness();
  h.ui("model-provider").value = "minimax_cn";
  h.ui("model-provider").listeners.change(event);
  h.ui("template-name").value = "China M4";
  h.ui("save-template").click();
  const saved = JSON.parse(h.storage.get("eagent.model_templates.v1"))[0];
  assert.equal(saved.provider, "minimax_cn");
  assert.equal(saved.model, "MiniMax-M4");
  assert.equal(saved.api_url, "https://api.minimax.cn/v1/chat/completions");
  h.ui("model-provider").value = "openai";
  h.ui("model-provider").listeners.change(event);
  h.ui("template-file").files = [{ size: 500, text: async () => JSON.stringify(saved) }];
  await h.ui("template-file").listeners.change(event);
  assert.equal(h.ui("model-provider").value, "minimax_cn");
  assert.equal(h.ui("api-url").value, "https://api.minimax.cn/v1/chat/completions");
});

const visibleText = (node) => [node.textContent, ...(node.children || []).map(visibleText)].join("\n");

test("Test connection sends only the URL and format, shows the verdict, and never touches the typed key", async () => {
  const h = await harness();
  h.input("provider-key", "typed-secret-key");
  await h.ui("test-connection").click();
  assert.equal(h.testCalls.length, 1);
  assert.deepEqual(Object.keys(h.testCalls[0]).sort(), ["api_url", "protocol", "signal"]);
  assert.equal(h.testCalls[0].api_url, "https://api.minimax.io/v1/chat/completions");
  assert.equal(h.testCalls[0].protocol, "openai_chat");
  assert.equal(JSON.stringify(h.testCalls[0]).includes("typed-secret-key"), false);
  assert.equal(h.ui("connection-test").hidden, false);
  assert.match(visibleText(h.ui("connection-test")), /Network and CORS are fine/);
  assert.match(h.ui("connection-test").className, /\bok\b/);
  assert.equal(h.ui("test-connection").textContent, "Test connection");
  assert.equal(h.ui("test-connection").disabled, false);
  assert.equal(h.requests.some((request) => request.url.includes("minimax")), false, "the page itself makes no provider request; the runtime does");
});

test("Test connection completes a pasted base URL before probing it", async () => {
  const h = await harness();
  h.ui("model-provider").value = "minimax_cn";
  h.ui("model-provider").listeners.change(event);
  await h.ui("test-connection").click();
  assert.equal(h.testCalls[0].api_url, "https://api.minimax.cn/v1/chat/completions");
});

test("Test connection shows each kind of failure distinctly and clears when the URL changes", async () => {
  for (const [verdict, kind] of [["blocked", "bad"], ["unreachable", "bad"], ["timeout", "bad"], ["wrong_path", "warn"], ["provider_error", "warn"]]) {
    const h = await harness({ testConnection: async () => ({ verdict, summary: "Summary for " + verdict, advice: "Advice for " + verdict }) });
    await h.ui("test-connection").click();
    assert.match(h.ui("connection-test").className, new RegExp("\\b" + kind + "\\b"), verdict);
    assert.match(visibleText(h.ui("connection-test")), new RegExp("Summary for " + verdict));
    assert.match(visibleText(h.ui("connection-test")), new RegExp("Advice for " + verdict));
    h.input("api-url", "https://api.minimax.io/v1/other");
    assert.equal(h.ui("connection-test").hidden, true, verdict + " result should be stale after the URL changed");
  }
});

test("typing a key does not discard a connection verdict, because the verdict does not involve the key", async () => {
  const h = await harness();
  await h.ui("test-connection").click();
  h.input("provider-key", "typed-after-the-test");
  assert.equal(h.ui("connection-test").hidden, false);
});

test("Test connection reports a runtime failure, and incomplete settings, without calling the runtime", async () => {
  const failing = await harness({ testConnection: async () => { throw new Error("Use a full HTTPS API endpoint."); } });
  await failing.ui("test-connection").click();
  assert.match(visibleText(failing.ui("connection-test")), /could not run/);
  assert.match(visibleText(failing.ui("connection-test")), /full HTTPS API endpoint/);
  assert.match(failing.ui("connection-test").className, /\bbad\b/);
  assert.equal(failing.ui("test-connection").disabled, false, "the control must recover after a failure");

  const incomplete = await harness();
  incomplete.input("model-name", "");
  await incomplete.ui("test-connection").click();
  assert.equal(incomplete.testCalls.length, 0);
  assert.match(visibleText(incomplete.ui("connection-test")), /Complete the settings first/);
});

test("Test connection is offered only in Browser + API mode and a mode switch discards its verdict", async () => {
  const h = await harness();
  assert.equal(h.ui("connection-test-box").hidden, false);
  await h.ui("test-connection").click();
  assert.equal(h.ui("connection-test").hidden, false);
  await h.chooseMode("backend");
  assert.equal(h.ui("connection-test-box").hidden, true);
  assert.equal(h.ui("connection-test").hidden, true);
  await h.chooseMode("browser");
  assert.equal(h.ui("connection-test-box").hidden, false);
  assert.equal(h.ui("connection-test").hidden, true);
});

const descendants = (node) => [node, ...(node.children || []).flatMap(descendants)];
const withClass = (root, name) => descendants(root).filter((node) => node.className === name || String(node.className).split(" ").includes(name));

test("Run in browser works with no API key, calls no model, and is neither verification nor model history", async () => {
  const h = await harness();
  assert.equal(h.ui("run-local").disabled, true, "nothing to run yet");
  h.input("message", "Calculate 2 * 3 + 4");
  assert.equal(h.ui("send-button").disabled, true, "sending to a model still needs a key");
  assert.equal(h.ui("run-local").disabled, false, "running locally does not");
  assert.match(h.ui("composer-notice").textContent, /Run in browser needs no API key/);
  await h.ui("run-local").click();
  assert.equal(h.localCalls.length, 1);
  assert.deepEqual(Object.keys(h.localCalls[0]), ["message"], "no key, model settings or URL are passed");
  assert.equal(h.localCalls[0].message, "Calculate 2 * 3 + 4");
  assert.equal(h.browserCalls.length, 0, "no model request");
  assert.equal(h.ui("messages").childElementCount, 2);
  assert.equal(h.ui("message").value, "");
  const shown = visibleText(h.ui("messages"));
  assert.match(shown, /BROWSER TOOLS · NO MODEL/);
  assert.match(shown, /View research trace · 1 tool call/);
  assert.match(shown, /nothing was interpreted/);
  assert.equal(withClass(h.ui("messages"), "trace").every((node) => node.open === true), true, "the evidence is the answer, so it opens");
  assert.notEqual(h.ui("status-label").textContent, "Chat ready");
  assert.equal(h.ui("run-local").disabled, true, "re-enabled only by a new question");
  h.input("provider-key", "test-provider-key");
  await h.send("Now ask the model");
  assert.equal(h.browserCalls[0].history.length, 0, "the local exchange is not part of the model's context");
});

test("a browser run that ends after the conversation was cleared does not answer into the new one", async () => {
  let finish;
  const h = await harness({ local: () => new Promise((resolve) => { finish = resolve; }) });
  h.input("message", "Calculate 2 * 3 + 4");
  const running = h.ui("run-local").click();
  await flush();
  assert.equal(h.ui("messages").childElementCount, 1, "the question is shown while it runs");
  h.ui("reset-chat").click();
  assert.equal(h.ui("messages").childElementCount, 0);
  finish({ answer: "Ran 1 stored-reference tool in this browser.", notes: [], completion_verified: false, execution: "browser-local", transcript: { turns: [], tool_calls_made: 0 } });
  await running;
  await flush();
  assert.equal(h.ui("messages").childElementCount, 0, "the old run's answer is not added to the cleared conversation");
  assert.equal(h.ui("welcome").hidden, false);
  h.input("message", "Calculate 1 + 1");
  assert.equal(h.ui("run-local").disabled, false, "a new run can start");
});

test("after a failed model request one click runs the same question locally, without repeating it", async () => {
  const h = await harness({ chat: async () => { throw new Error("The browser could not reach this model API. CORS may block it."); } });
  h.input("provider-key", "test-provider-key");
  await h.send("List the audited structures");
  const actions = withClass(h.ui("messages"), "notice-action");
  assert.equal(actions.length, 1);
  assert.equal(h.ui("message").value, "List the audited structures", "the draft is kept so the model can be retried after fixing settings");
  await actions[0].click();
  await flush();
  assert.equal(actions[0].disabled, true);
  assert.equal(h.localCalls[0].message, "List the audited structures");
  assert.equal(withClass(h.ui("messages"), "user").length, 1, "the question is not shown twice");
  assert.match(visibleText(h.ui("messages")), /BROWSER TOOLS · NO MODEL/);
  assert.equal(h.ui("message").value, "List the audited structures", "a recovery run leaves the draft alone");
  assert.equal(h.ui("status-label").textContent, "Model request failed", "the model failure is still reported as a failure");
});

test("Run in browser is offered only in Browser + API mode, once the tools have loaded", async () => {
  const h = await harness();
  h.input("message", "inspect 6ZZO");
  assert.equal(h.ui("run-local").hidden, false);
  await h.chooseMode("backend");
  assert.equal(h.ui("run-local").hidden, true);
  await h.chooseMode("browser");
  assert.equal(h.ui("run-local").hidden, false);

  const unloaded = await harness({ prepare: async () => { throw new Error("The published reference bundle is unavailable (HTTP 404)."); } });
  unloaded.input("message", "inspect 6ZZO");
  assert.equal(unloaded.ui("run-local").disabled, true, "no tools, nothing to run");
  await unloaded.ui("run-local").click();
  assert.equal(unloaded.localCalls.length, 0);
});

test("a question the router cannot place shows its guidance and no empty trace", async () => {
  const h = await harness({ local: async () => ({ answer: "I could not match this to a stored tool. Try a structure id.", notes: ["x"], completion_verified: false, execution: "browser-local", transcript: { turns: [{ turn: 0, results: [] }], tool_calls_made: 0 } }) });
  h.input("message", "Why is the sky blue?");
  await h.ui("run-local").click();
  assert.match(visibleText(h.ui("messages")), /could not match this to a stored tool/);
  assert.equal(withClass(h.ui("messages"), "trace").length, 0);
});

test("a local run that fails is reported, and the control recovers", async () => {
  const h = await harness({ local: async () => { throw new Error("The browser reference tools cannot route questions. Reload the page."); } });
  h.input("message", "inspect 6ZZO");
  await h.ui("run-local").click();
  assert.match(visibleText(h.ui("messages")), /cannot route questions/);
  assert.equal(withClass(h.ui("messages"), "error").length, 1);
  h.input("message", "inspect 1IPF");
  assert.equal(h.ui("run-local").disabled, false);
});

test("a mode switch while a local run is pending drops its result", async () => {
  let finish;
  const h = await harness({ local: () => new Promise((resolve) => { finish = resolve; }) });
  h.input("message", "inspect 6ZZO");
  const pending = h.ui("run-local").click();
  await h.chooseMode("backend");
  finish({ answer: "Stale local answer", notes: [], completion_verified: false, execution: "browser-local", transcript: { turns: [], tool_calls_made: 0 } });
  await pending;
  assert.equal(h.ui("messages").childElementCount, 0);
});

test("the shipped UI and real runtime answer the 6ZZO question with no key and no model request", async () => {
  const h = await harness({ realRuntime: true });
  assert.equal(h.ui("status-label").textContent, "Browser tools loaded");
  h.input("message", "List the audited structures and inspect 6ZZO. What evidence and limitations are recorded for its cofactor and ligand?");
  await h.ui("run-local").click();
  await flush();
  const shown = visibleText(h.ui("messages"));
  assert.match(shown, /View research trace · 2 tool calls/);
  assert.match(shown, /list_structure_entries/);
  assert.match(shown, /structure_entry/);
  assert.match(shown, /"pdb_id": "6ZZO"/);
  assert.match(shown, /BROWSER TOOLS · NO MODEL/);
  assert.equal(h.requests.some((request) => /minimax|openai|anthropic/.test(request.url)), false, "no provider was contacted");
  assert.equal(h.ui("provider-key").value, "", "and no key was needed");
});

test("a reach or CORS failure points to Test connection once, and does not repeat itself as 'Run ended'", async () => {
  const sentence = "The browser could not reach this model API. CORS may block it.";
  const h = await harness({ chat: async () => {
    const error = new Error(sentence);
    error.data = { transcript: { turns: [{ turn: 0, provider_error: sentence }], tool_calls_made: 0, stopped_because: "The provider call failed: " + sentence } };
    throw error;
  } });
  h.input("provider-key", "test-provider-key");
  await h.send("Anything");
  // Only what is on screen: the message and its notices. The collapsed "Full
  // transcript" holds the same strings as JSON and is not displayed.
  const shown = [...withClass(h.ui("messages"), "message-body"), ...withClass(h.ui("messages"), "run-notice")].map((node) => node.textContent).join("\n");
  assert.equal(shown.split("could not reach this model API").length - 1, 2, "once as the notice and once as the provider error, not three times");
  assert.equal((shown.match(/Press Test connection/g) || []).length, 1);
  assert.equal(/Run ended/.test(shown), false);
});

test("a provider error shows what the failed reply carried, so 'no answer' is not left unexplained", async () => {
  const sentence = "The provider reply holds no final message content: the stream ended before the model finished.";
  const reply = { http_status: 200, streamed: true, events: 3120, thinking_chars: 41203, answer_chars: 0, finish_reason: "", end_marker: false, tool_calls: 0, elapsed_ms: 96200 };
  const h = await harness({ chat: async () => {
    const error = new Error(sentence);
    error.data = { transcript: { turns: [{ turn: 0, provider_error: sentence, provider_reply: reply }], tool_calls_made: 0, stopped_because: "The provider call failed: " + sentence } };
    throw error;
  } });
  h.input("provider-key", "test-provider-key");
  await h.send("Anything");
  const shown = withClass(h.ui("messages"), "run-notice").map((node) => node.textContent).join("\n");
  assert.match(shown, /Provider error on turn 0: The provider reply holds no final message content/);
  assert.match(shown, /What the reply carried: 3,120 stream events · 41,203 characters of reasoning · 0 of answer · no finish reason · no end-of-stream marker · 96\.2 s\./);
  // A finished, whole reply reads differently, and a native tool call is named.
  const whole = await harness({ chat: async () => {
    const error = new Error("The provider reply holds no final message content (finish reason stop).");
    error.data = { transcript: { turns: [{ turn: 0, provider_error: error.message, provider_reply: { streamed: false, thinking_chars: 0, answer_chars: 0, finish_reason: "stop", tool_calls: 2 } }], tool_calls_made: 0, stopped_because: "The provider call failed: " + error.message } };
    throw error;
  } });
  whole.input("provider-key", "test-provider-key");
  await whole.send("Anything");
  const second = withClass(whole.ui("messages"), "run-notice").map((node) => node.textContent).join("\n");
  assert.match(second, /What the reply carried: one JSON body · 0 characters of reasoning · 0 of answer · finish reason stop · 2 tool calls through the provider’s own channel\./);
  // An error recorded before this existed has no reply to describe, and shows as it did.
  const old = await harness({ chat: async () => {
    const error = new Error("Old failure.");
    error.data = { transcript: { turns: [{ turn: 0, provider_error: "Old failure." }], tool_calls_made: 0, stopped_because: "The provider call failed: Old failure." } };
    throw error;
  } });
  old.input("provider-key", "test-provider-key");
  await old.send("Anything");
  assert.equal(/What the reply carried/.test(withClass(old.ui("messages"), "run-notice").map((node) => node.textContent).join("\n")), false);
});

test("a reply that was asked for again is shown, and one that stays unreadable is not blamed on the settings", async () => {
  const failed = "The provider returned malformed JSON in the agent protocol.";
  const h = await harness({ chat: async () => {
    const error = new Error(failed);
    error.data = { transcript: { limits: { max_corrections: 2 }, tool_calls_made: 0,
      stopped_because: "The provider call failed: " + failed + " It was still unreadable after 1 correction.",
      turns: [
        { turn: 0, protocol_error: "The provider returned no supported agent JSON fields.", provider_reply: { streamed: true, events: 3, answer_head: "{\"answer\":1}", end_marker: true }, correction: { attempt: 1, sent: "The agent could not read your last reply." } },
        { turn: 1, provider_error: failed, provider_reply: { streamed: true, events: 4, answer_head: "prose", end_marker: true } },
      ] } };
    throw error;
  } });
  h.input("provider-key", "test-provider-key");
  await h.send("Anything");
  const shown = withClass(h.ui("messages"), "run-notice").map((node) => node.textContent).join("\n");
  assert.match(shown, /Unreadable reply on turn 0: The provider returned no supported agent JSON fields\.\nWhat the reply carried: 3 stream events/);
  assert.match(shown, /asked the model to answer again in the agent’s format \(correction 1 of 2\)\./);
  assert.match(shown, /Provider error on turn 1: The provider returned malformed JSON/);
  assert.match(shown, /Run ended: The provider call failed: .*still unreadable after 1 correction\./);
  assert.equal(h.ui("status-label").textContent, "Reply not readable");
  assert.match(h.ui("status-detail").textContent, /The model answered, so the connection and settings work\. The question can be sent again\./);
  assert.doesNotMatch(h.ui("status-detail").textContent, /Check Model settings/);
  assert.equal(h.ui("send-button").disabled, false);
  assert.equal(h.ui("message").value, "Anything");
});

test("a notice for a reply the agent could not read says how the reply began, so a pasted report says what the model wrote", async () => {
  const failed = "The provider returned malformed JSON in the agent protocol.";
  const prose = "I'll align the two sequences column by column.\n\nSequence 1: MKTAYIAKQRQISFVKSHFSRQ\nSequence 2: MKTAYLAKQRQVSFVKSHFSRQ\n\nBoth are 22 residues, so a gapless alignment is enough. They differ at position 6 and position 12; the other 20 columns are identical, so identity over aligned columns is 20/22.";
  const h = await harness({ chat: async () => {
    const error = new Error(failed);
    error.data = { transcript: { limits: { max_corrections: 2 }, tool_calls_made: 0, stopped_because: "The provider call failed: " + failed,
      turns: [{ turn: 0, provider_error: failed, provider_reply: { streamed: true, events: 7, thinking_chars: 235, answer_chars: 428, finish_reason: "stop", end_marker: false, answer_head: prose.slice(0, 400) } }] } };
    throw error;
  } });
  h.input("provider-key", "test-provider-key");
  await h.send("Align MKTAYIAKQRQISFVKSHFSRQ with MKTAYLAKQRQVSFVKSHFSRQ.");
  const shown = withClass(h.ui("messages"), "run-notice").map((node) => node.textContent).join("\n");
  assert.match(shown, /What the reply carried: 7 stream events · 235 characters of reasoning · 428 of answer · finish reason stop · no end-of-stream marker\.\nThe reply began: “I'll align the two sequences column by column\. Sequence 1: MKTAYIAKQRQISFVKSHFSRQ Sequence 2: MKTAYLAKQRQVSFVKSHFSRQ/);
  const quoted = /The reply began: “([^”]*)”/.exec(shown)[1];
  assert.equal(quoted.length, 241, "cut at 240 characters, and says so with an ellipsis");
  assert.ok(quoted.endsWith("…"));
  // A reply that is shorter than the cut is quoted whole, with no ellipsis, and one
  // with no head to show (an empty reply) adds nothing.
  const short = await harness({ chat: async () => {
    const error = new Error(failed);
    error.data = { transcript: { tool_calls_made: 0, stopped_because: "The provider call failed: " + failed,
      turns: [{ turn: 0, protocol_error: failed, provider_reply: { streamed: false, answer_chars: 5, answer_head: "Hello" }, correction: { attempt: 1 } }, { turn: 1, provider_error: "The provider reply holds no final message content.", provider_reply: { streamed: false, answer_chars: 3, answer_head: " \n " } }] } };
    throw error;
  } });
  short.input("provider-key", "test-provider-key");
  await short.send("Anything");
  const second = withClass(short.ui("messages"), "run-notice").map((node) => node.textContent).join("\n");
  assert.match(second, /Unreadable reply on turn 0: .*\nWhat the reply carried: one JSON body.*\nThe reply began: “Hello”\n/);
  assert.equal((second.match(/The reply began/g) || []).length, 1, "a reply of white space has nothing to quote");
  // The same reply written again after a correction is quoted once; the later turns say they repeat it.
  const again = await harness({ chat: async () => {
    const error = new Error(failed);
    const reply = (extra) => ({ streamed: true, events: 7, answer_chars: 32, finish_reason: "stop", end_marker: false, answer_head: "Sure! I will align them by hand.", ...extra });
    error.data = { transcript: { limits: { max_corrections: 2 }, tool_calls_made: 0, stopped_because: "The provider call failed: " + failed + " It was still unreadable after 2 corrections.",
      turns: [{ turn: 0, protocol_error: failed, provider_reply: reply(), correction: { attempt: 1 } }, { turn: 1, protocol_error: failed, provider_reply: reply(), correction: { attempt: 2 } },
        { turn: 2, provider_error: failed, provider_reply: reply({ answer_head: "A different reply, at last.", answer_chars: 27 }) }] } };
    throw error;
  } });
  again.input("provider-key", "test-provider-key");
  await again.send("Anything");
  const third = withClass(again.ui("messages"), "run-notice").map((node) => node.textContent).join("\n");
  assert.equal((third.match(/The reply began: “Sure! I will align them by hand\.”/g) || []).length, 1, "quoted once");
  assert.match(third, /Unreadable reply on turn 1: [\s\S]*?The reply began the same way as on turn 0\./);
  assert.match(third, /Provider error on turn 2: [\s\S]*?The reply began: “A different reply, at last\.”/, "a different reply is quoted again");
});

test("a transcript says which build of the page showed it, near the top, in the page and in the download", async () => {
  const h = await harness({ build: "20261223-calls1", served: "20261223-calls1" });
  h.input("provider-key", "test-provider-key");
  await h.send("Anything");
  const full = withClass(h.ui("messages"), "trace-footer")[0].children[0].children[1].textContent;
  const keys = Object.keys(JSON.parse(full));
  assert.equal(JSON.parse(full).page_build, "20261223-calls1");
  assert.deepEqual(keys.slice(0, 1), ["page_build"], "no question or provider in this stub, so the build leads");
  const download = withClass(h.ui("messages"), "trace-footer")[0].children.at(-1);
  await download.click();
  assert.equal(JSON.parse(await h.exports.at(-1).text()).page_build, "20261223-calls1");
  // With the question and provider present they come first and the build follows them.
  const named = await harness({ build: "20261223-calls1", served: "20261223-calls1", chat: async () => ({ answer: "ok", completion_verified: true, transcript: { turns: [], tool_calls_made: 0, tools_offered: ["a"], question: "Q", provider: "minimax:M" } }) });
  named.input("provider-key", "test-provider-key");
  await named.send("Anything");
  const namedFull = JSON.parse(withClass(named.ui("messages"), "trace-footer")[0].children[0].children[1].textContent);
  assert.deepEqual(Object.keys(namedFull).slice(0, 4), ["question", "provider", "page_build", "turns"]);
  // A page that does not know its build adds nothing, and a runtime that already said one is not overwritten.
  const unknown = await harness({});
  unknown.input("provider-key", "test-provider-key");
  await unknown.send("Anything");
  assert.equal("page_build" in JSON.parse(withClass(unknown.ui("messages"), "trace-footer")[0].children[0].children[1].textContent), false);
});

test("a tab older than the site says so when it comes back to the front, and Reload reloads", async () => {
  const h = await harness({ build: "20261222-reply2", served: "20261223-calls1" });
  h.ui("update-notice").hidden = true;
  await h.documentListeners.visibilitychange();
  await flush();
  assert.equal(h.ui("update-notice").hidden, false);
  assert.match(h.ui("update-text").textContent, /This tab is running build 20261222-reply2 of the page, and the site now serves build 20261223-calls1\. Reload to use the current one/);
  // The request asked the site for its own page, with no query or fragment, uncached, and no credentials.
  const asked = h.requests.filter((entry) => entry.url === h.pageUrl);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].cache, "no-store");
  assert.equal(asked[0].credentials, "omit");
  assert.equal(h.reloads.length, 0);
  await h.ui("update-reload").click();
  assert.equal(h.reloads.length, 1);
  // Coming to the front again within five minutes does not ask again.
  await h.documentListeners.visibilitychange();
  await flush();
  assert.equal(h.requests.filter((entry) => entry.url === h.pageUrl).length, 1);
});

test("a tab that is current, a site that cannot be asked, and a page with no token each say nothing", async () => {
  for (const [name, options] of [["current", { build: "20261223-calls1", served: "20261223-calls1" }], ["unreachable", { build: "20261223-calls1", served: null }], ["no token on the site", { build: "20261223-calls1", served: "" }], ["this tab has no build", { served: "20261223-calls1" }]]) {
    const h = await harness(options);
    h.ui("update-notice").hidden = true;
    await h.documentListeners.visibilitychange();
    await flush();
    assert.equal(h.ui("update-notice").hidden, true, name);
    h.input("provider-key", "test-provider-key");
    await h.send("Anything");
    assert.equal(h.ui("status-label").textContent, "Chat ready", name);
  }
});

test("a failed request from a tab older than the site is told so under its message, and a current tab is not", async () => {
  const failed = "The provider returned malformed JSON in the agent protocol.";
  const throwing = async () => {
    const error = new Error(failed);
    error.data = { transcript: { tool_calls_made: 0, stopped_because: "The provider call failed: " + failed, turns: [{ turn: 0, provider_error: failed, provider_reply: { streamed: true, events: 7, answer_chars: 428, finish_reason: "stop", end_marker: false, answer_head: "I'll align them." } }] } };
    throw error;
  };
  const options = { build: "20261222-reply2", served: "20261223-calls1", chat: throwing };
  const old = await harness(options);
  // The tab came to the front a minute ago and was told build calls1 was current; then the
  // site was deployed again. A failure is checked afresh, so it names the build served now.
  await old.documentListeners.visibilitychange();
  await flush();
  options.served = "20261224-next";
  old.input("provider-key", "test-provider-key");
  await old.send("Align these.");
  await flush();
  const shown = withClass(old.ui("messages"), "run-notice").map((node) => node.textContent).join("\n");
  assert.match(shown, /This tab is running build 20261222-reply2 of the page, and the site now serves build 20261224-next\. What failed above may already be fixed in it: reload the page and send the question again\./);
  assert.equal(old.ui("update-notice").hidden, false, "and the banner is up for the next question");
  assert.match(old.ui("update-text").textContent, /now serves build 20261224-next/, "and says the same");
  // It is checked at the moment of the failure, not answered from the check a minute before.
  assert.equal(old.requests.filter((entry) => entry.url === old.pageUrl).length, 2);
  const current = await harness({ build: "20261223-calls1", served: "20261223-calls1", chat: throwing });
  current.input("provider-key", "test-provider-key");
  await current.send("Align these.");
  await flush();
  assert.doesNotMatch(withClass(current.ui("messages"), "run-notice").map((node) => node.textContent).join("\n"), /This tab is running build/);
  // The failure message itself is unchanged by any of this.
  assert.match(withClass(old.ui("messages"), "message-body").map((node) => node.textContent).join("\n"), /The provider returned malformed JSON in the agent protocol\./);
});

test("a failure that is not about reaching the API gets no connection hint, and a different stop reason still shows", async () => {
  const h = await harness({ chat: async () => {
    const error = new Error("The provider returned malformed JSON in the agent protocol.");
    error.data = { transcript: { turns: [{ turn: 0, provider_error: "The provider returned malformed JSON in the agent protocol." }], tool_calls_made: 0, stopped_because: "The agent’s 900 s wall-clock limit was reached, and the 300 s allowed after it for an answer ran out; no completion was verified." } };
    throw error;
  } });
  h.input("provider-key", "test-provider-key");
  await h.send("Anything");
  const shown = [...withClass(h.ui("messages"), "message-body"), ...withClass(h.ui("messages"), "run-notice")].map((node) => node.textContent).join("\n");
  assert.equal(/Press Test connection/.test(shown), false);
  assert.match(shown, /Run ended: The agent’s 900 s wall-clock limit was reached, and the 300 s allowed after it for an answer ran out/);
});

test("provider failure retains browser tools and permits retry without a backend token", async () => {
  const h = await harness({ chat: async () => { const error = new Error("Model API rejected the API key."); error.status = 401; throw error; } });
  h.input("provider-key", "invalid-test-key");
  await h.send("Test failure");
  assert.equal(h.ui("status-label").textContent, "Model request failed");
  assert.match(h.ui("status-detail").textContent, /Browser tools remain loaded/);
  assert.equal(h.ui("send-button").disabled, false);
  assert.equal(h.ui("prepare-browser").hidden, true);
  assert.equal(h.ui("connection-settings").hidden, true);
  assert.equal(h.ui("message").value, "Test failure");
});

test("mode switch aborts a pending browser run and clears history and credentials", async () => {
  let resolveRun;
  const h = await harness({ chat: () => new Promise((resolve) => { resolveRun = resolve; }) });
  h.input("provider-key", "test-provider-key");
  h.ui("access-token").value = "test-backend-token";
  const pending = h.send("Pending calculation");
  assert.equal(h.ui("cancel-request").hidden, false);
  await h.chooseMode("backend");
  assert.equal(h.browserCalls[0].signal.aborted, true);
  assert.equal(h.ui("provider-key").value, "");
  assert.equal(h.ui("access-token").value, "");
  assert.equal(h.ui("messages").childElementCount, 0);
  assert.equal(h.ui("connection-settings").hidden, false);
  resolveRun({ answer: "Stale answer", completion_verified: true });
  await pending;
  assert.equal(h.ui("messages").childElementCount, 0);
  assert.equal(h.ui("status-label").textContent, "Not connected");
});

test("cancelling a browser request retains the runtime’s completed tool trace", async () => {
  const h = await harness({ chat: ({ signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => {
      const error = new Error("Request cancelled after local calculation.");
      error.status = 408;
      error.data = { completion_verified: false, transcript: { turns: [{ turn: 0, results: [{ tool: "calculate", ok: true, value: { computed: true, value: 10 } }] }], tool_calls_made: 1, stopped_because: "Request cancelled." } };
      reject(error);
    }, { once: true });
  }) });
  h.input("provider-key", "test-provider-key");
  const pending = h.send("Keep the calculation trace");
  h.ui("cancel-request").click();
  await pending;
  assert.equal(h.ui("status-label").textContent, "Request cancelled");
  assert.equal(h.ui("message").value, "Keep the calculation trace");
  const text = (node) => [node.textContent, ...(node.children || []).map(text)].join("\n");
  const visibleConversation = text(h.ui("messages"));
  assert.match(visibleConversation, /View research trace · 1 tool call/);
  assert.match(visibleConversation, /calculate/);
  assert.match(visibleConversation, /"computed": true/);
  assert.match(visibleConversation, /"value": 10/);
});

test("optional Python backend and server default still use authenticated backend transport", async () => {
  const h = await harness();
  await h.chooseMode("backend");
  h.ui("model-provider").value = "server_default";
  h.ui("model-provider").listeners.change(event);
  h.input("access-token", "test-backend-token");
  await h.ui("connection-settings").listeners.submit(event);
  await h.send("Ask the Python agent");
  const request = h.requests.find((entry) => entry.url.endsWith("/api/chat"));
  assert.equal(request.headers.Authorization, "Bearer test-backend-token");
  assert.equal(Object.hasOwn(JSON.parse(request.body), "model_config"), false);
  assert.equal(h.browserCalls.length, 0);
  await h.chooseMode("browser");
  assert.equal(h.ui("model-provider").value, "minimax");
  assert.equal(h.ui("manual-model-fields").hidden, false);
  assert.equal(h.ui("access-token").value, "");
});

test("version 2 templates preserve run mode, exclude credentials and import old templates", async () => {
  const h = await harness();
  h.input("provider-key", "test-provider-secret");
  h.ui("access-token").value = "test-backend-secret";
  h.ui("template-name").value = "Browser model";
  h.ui("save-template").click();
  const saved = JSON.parse(h.storage.get("eagent.model_templates.v1"))[0];
  assert.equal(saved.version, 2);
  assert.equal(saved.execution_mode, "browser");
  assert.equal(JSON.stringify(saved).includes("secret"), false);
  h.ui("export-template").click();
  assert.deepEqual(JSON.parse(await h.exports[0].text()), saved);
  const old = { ...saved, version: 1 };
  delete old.execution_mode;
  h.ui("template-file").files = [{ size: 500, text: async () => JSON.stringify(old) }];
  await h.ui("template-file").listeners.change(event);
  assert.equal(h.ui("execution-mode").value, "backend");
  assert.equal(h.ui("provider-key").value, "");
  assert.equal(h.ui("access-token").value, "");
  const secret = { ...saved, api_key: "do-not-import" };
  h.ui("template-file").files = [{ size: 500, text: async () => JSON.stringify(secret) }];
  await h.ui("template-file").listeners.change(event);
  assert.match(h.ui("model-feedback").textContent, /contains a key or token/);
  const invalidBrowserDefault = { ...saved, provider: "server_default", model: "", api_url: "" };
  h.ui("template-file").files = [{ size: 500, text: async () => JSON.stringify(invalidBrowserDefault) }];
  await h.ui("template-file").listeners.change(event);
  assert.match(h.ui("model-feedback").textContent, /only in Python backend mode/);
  assert.equal(h.ui("execution-mode").value, "backend");
});

test("save and export refuse a currently typed credential pasted into public template fields", async () => {
  const h = await harness();
  const key = 'test"provider\\key';
  h.input("provider-key", key);
  h.ui("template-name").value = "Profile " + key;
  h.ui("save-template").click();
  assert.match(h.ui("model-feedback").textContent, /Remove your API key or backend token/);
  assert.equal(h.storage.has("eagent.model_templates.v1"), false);
  h.ui("template-name").value = "Safe profile name";
  h.input("api-url", "https://provider.example/" + encodeURIComponent(key) + "/chat/completions");
  h.ui("export-template").click();
  assert.match(h.ui("model-feedback").textContent, /Remove your API key or backend token/);
  assert.equal(h.exports.length, 0);
  h.input("api-url", "https://provider.example/v1/chat/completions");
  h.ui("access-token").value = "test-backend-token";
  h.input("model-name", "model-test-backend-token");
  h.ui("save-template").click();
  assert.match(h.ui("model-feedback").textContent, /Remove your API key or backend token/);
  assert.equal(h.storage.has("eagent.model_templates.v1"), false);
});

test("shipped UI and real browser runtime calculate using the real reference tools; only provider transport is mocked", async () => {
  const h = await harness({ realRuntime: true });
  assert.equal(h.ui("status-label").textContent, "Browser tools loaded");
  assert.equal(h.ui("connection-settings").hidden, true);
  h.input("provider-key", "deliberately-invalid-test-key");
  await h.send("Calculate 2 * 3 + 4 using the local calculator");
  const modelRequests = h.requests.filter((request) => request.url === "https://api.minimax.io/v1/chat/completions");
  assert.equal(modelRequests.length, 2);
  assert.equal(modelRequests[0].headers.Authorization, "Bearer deliberately-invalid-test-key");
  assert.equal(h.ui("status-label").textContent, "Chat ready");
  assert.equal(h.ui("messages").childElementCount, 2);
  assert.equal(h.requests.some((request) => request.url.includes("/api/health") || request.url.includes("/api/chat")), false);
  const text = (node) => [node.textContent, ...(node.children || []).map(text)].join("\n");
  assert.match(text(h.ui("messages")), /View research trace · 1 tool call/);
  assert.match(text(h.ui("messages")), /"computed": true/);
  assert.match(text(h.ui("messages")), /"value": 10/);
});

test("real browser runtime reports CORS/network failure without a false ready status", async () => {
  const h = await harness({ realRuntime: true, providerError: true });
  h.input("provider-key", "deliberately-invalid-test-key");
  await h.send("Calculate a value");
  assert.equal(h.ui("status-label").textContent, "Model request failed");
  assert.match(h.ui("status-detail").textContent, /CORS/);
  assert.equal(h.ui("send-button").disabled, false);
  assert.equal(h.ui("prepare-browser").hidden, true);
});

// ---- the compute engine, as the page wires it -----------------------------------
const untilReady = async (h) => { for (let turn = 0; turn < 50 && h.ui("engine-chip").textContent !== "RUNNING"; turn += 1) await flush(); };
const startEngine = async (h) => { await h.ui("engine-start").click(); await untilReady(h); assert.equal(h.ui("engine-chip").textContent, "RUNNING"); };

test("the page finds the engine and its catalog at boot, and starts nothing without being asked", async () => {
  const h = await harness({ compute: true });
  assert.deepEqual(h.requests.map((request) => request.url).sort(), ["./agent-catalog.json", "./config.json", "engine/manifest.json"]);
  assert.equal(h.workers.length, 0, "no worker, no download: starting is the visitor's choice");
  assert.equal(h.ui("engine-chip").textContent, "OFF");
  assert.equal(h.ui("engine-start").hidden, false);
  assert.equal(h.ui("engine-start").textContent, "Start on this device · 19.6 MB");
  assert.equal(h.ui("flow-agent-count").textContent, `${2 + catalogFile.agents.length} agents`, "the diagram counts the page's own two reference tools in this harness");
  h.input("provider-key", "test-provider-key");
  await h.send("Calculate 2 * 3 + 4");
  assert.equal("compute" in h.browserCalls[0], false, "a model is offered no compute agents before the engine runs");
  assert.match(h.ui("progress-label").textContent, /Running calculate|Calling your model API and running browser tools/);
});

test("once the engine runs, the model and Run in browser are both offered the compute agents", async () => {
  const h = await harness({ compute: true });
  await startEngine(h);
  assert.equal(h.workers.length, 1);
  assert.equal(JSON.stringify(h.workers[0].settings), '{"type":"module"}', "the runtime's loader needs a module worker");
  assert.equal(h.ui("composer-compute").hidden, false);
  h.input("provider-key", "test-provider-key");
  assert.match(h.ui("composer-notice").textContent, /Compute agents are on: Python runs on this device’s CPU\./);
  await h.send("Align two sequences");
  assert.deepEqual(Object.keys(h.browserCalls[0].compute), ["engine", "catalog"]);
  assert.equal(h.browserCalls[0].compute.catalog.agents.length, catalogFile.agents.length);
  assert.equal(h.browserCalls[0].compute.engine.state.status, "ready");
  h.input("message", "Align MKTAYIAKQR with MKTAYLAKQR");
  await h.ui("run-local").click();
  assert.deepEqual(Object.keys(h.localCalls[0]), ["message", "compute"]);
  assert.match(visibleText(h.ui("messages")), /BROWSER AGENTS · NO MODEL/);
});

test("switching the offer off, stopping the engine or leaving the browser mode takes the compute agents away", async () => {
  const h = await harness({ compute: true });
  await startEngine(h);
  h.input("provider-key", "test-provider-key");
  h.ui("engine-offer").checked = false;
  await h.ui("engine-offer").listeners.change(event);
  await h.send("Calculate 2 * 3 + 4");
  assert.equal("compute" in h.browserCalls[0], false, "switched off");
  assert.equal(h.ui("composer-compute").hidden, true);
  h.ui("engine-offer").checked = true;
  await h.ui("engine-offer").listeners.change(event);
  await h.chooseMode("backend");
  for (const id of ["engine-panel", "device-panel", "flow-panel", "agents-panel"]) assert.equal(h.ui(id).hidden, true, id + " describes the browser, so it is hidden for the Python backend");
  await h.chooseMode("browser");
  for (const id of ["engine-panel", "device-panel", "flow-panel", "agents-panel"]) assert.equal(h.ui(id).hidden, false, id);
  assert.equal(h.ui("tools-panel").hidden, true, "the agents panel replaces the plain list in the browser mode");
  await h.ui("engine-stop").click();
  for (let turn = 0; turn < 5; turn += 1) await flush();
  assert.equal(h.ui("engine-chip").textContent, "OFF");
  h.input("provider-key", "test-provider-key");
  await h.send("Calculate again");
  assert.equal("compute" in h.browserCalls.at(-1), false, "a stopped engine is not offered");
  assert.equal(h.workers[0].terminated, true);
});

test("a site published without the engine says so and works exactly as before", async () => {
  const h = await harness({ compute: true, noEngine: true });
  assert.equal(h.ui("engine-chip").textContent, "NOT PUBLISHED");
  assert.equal(h.ui("engine-start").hidden, true);
  assert.match(h.ui("engine-summary").textContent, /published without the engine files/);
  h.input("provider-key", "test-provider-key");
  await h.send("Calculate 2 * 3 + 4");
  assert.equal(h.browserCalls.length, 1);
  assert.equal("compute" in h.browserCalls[0], false);
  assert.equal(h.workers.length, 0);
});

test("an engine that fails to start is reported on its card and the page keeps working", async () => {
  const h = await harness({ compute: true, engineFails: true });
  await h.ui("engine-start").click();
  for (let turn = 0; turn < 10; turn += 1) await flush();
  assert.equal(h.ui("engine-chip").textContent, "FAILED");
  assert.match(h.ui("engine-error").textContent, /does not match the build manifest/);
  assert.equal(h.ui("engine-start").textContent, "Try again");
  h.input("provider-key", "test-provider-key");
  await h.send("Calculate 2 * 3 + 4");
  assert.equal("compute" in h.browserCalls[0], false);
  assert.equal(h.ui("status-label").textContent, "Chat ready");
});

test("a saved preference starts the engine on its own, and only in the browser mode", async () => {
  const stored = new Map([["eagent.engine.auto", "on"]]);
  const h = await harness({ compute: true, seed: stored });
  for (let turn = 0; turn < 50 && h.ui("engine-chip").textContent !== "RUNNING"; turn += 1) await flush();
  assert.equal(h.ui("engine-chip").textContent, "RUNNING");
  assert.equal(h.workers.length, 1);
});

test("a compute example reminds the visitor to start the engine, and stops saying so once it runs", async () => {
  const starter = (prompt, className) => ({ dataset: { prompt }, className, listeners: {}, addEventListener(name, fn) { this.listeners[name] = fn; }, click() { return this.listeners.click(); } });
  const compute = starter("Align MKTAYIAKQR with MKTAYLAKQR", "starter-card compute");
  const plain = starter("Calculate 2 * 3 + 4", "starter-card");
  const h = await harness({ compute: true, starters: [compute, plain] });
  h.input("provider-key", "test-provider-key");
  compute.click();
  assert.equal(h.ui("message").value, "Align MKTAYIAKQR with MKTAYLAKQR");
  assert.match(h.ui("composer-notice").textContent, /This example uses compute agents: start the compute engine in the sidebar/);
  plain.click();
  assert.doesNotMatch(h.ui("composer-notice").textContent, /compute agents: start/);
  compute.click();
  await startEngine(h);
  compute.click();
  assert.doesNotMatch(h.ui("composer-notice").textContent, /compute agents: start/, "nothing to remind once the engine is on");
  compute.click();
  h.input("message", "Align MKTAYIAKQR with MKTAYLAKQR now");
  assert.doesNotMatch(h.ui("composer-notice").textContent, /compute agents: start/);
});

const citation = (field, extra = "") => `[cite artifact=engine_compute sha256=${"ab".repeat(32)} row=align_sequences-abababababababab field=${field} method=read${extra}]`;

test("citations in an answer become chips that name the field and open to the whole citation", async () => {
  const answer = `Identity is 90.9 percent ${citation("identity_percent_over_aligned_columns")}, with 0 gaps ${citation("gap_columns")}. See [cite row=x] and [brackets].`;
  const h = await harness({ chat: async () => ({ answer, completion_verified: true, transcript: { turns: [], tool_calls_made: 0 } }) });
  h.input("provider-key", "test-provider-key");
  await h.send("Align them");
  const body = withClass(h.ui("messages"), "message-body").at(-1);
  const chips = body.children.filter((node) => node.tagName === "button");
  assert.deepEqual(chips.map((chip) => chip.textContent), ["identity_percent_over_aligned_columns", "gap_columns"]);
  assert.equal(chips[0].title, citation("identity_percent_over_aligned_columns"), "hover shows the whole citation");
  assert.equal(chips[0].type, "button");
  assert.match(chips[0]["aria-label"], /Citation to identity_percent_over_aligned_columns in engine_compute/);
  assert.equal(chips[0].className, "cite");
  chips[0].click();
  assert.equal(chips[0].textContent, citation("identity_percent_over_aligned_columns"));
  assert.equal(chips[0].className, "cite open");
  chips[0].click();
  assert.equal(chips[0].textContent, "identity_percent_over_aligned_columns");
  const text = body.children.filter((node) => node.tagName !== "button").map((node) => node.textContent).join("");
  assert.equal(text, "Identity is 90.9 percent , with 0 gaps . See [cite row=x] and [brackets].", "everything else, including a malformed citation, is left as written");
});

test("only an assistant's answer is rendered with chips: questions, errors and plain answers are untouched", async () => {
  const h = await harness({ chat: async () => ({ answer: "A plain answer with 3 numbers and no citation.", completion_verified: true, transcript: { turns: [], tool_calls_made: 0 } }) });
  h.input("provider-key", "test-provider-key");
  const asked = `My own text with ${citation("x")} in it`;
  await h.send(asked);
  const bodies = withClass(h.ui("messages"), "message-body");
  assert.equal(bodies[0].textContent, asked, "the user's message is shown as typed");
  assert.equal(bodies[0].children.length, 0);
  assert.equal(bodies[1].textContent, "A plain answer with 3 numbers and no citation.");
  assert.equal(bodies[1].children.length, 0, "no citation, no chips");
  const failing = await harness({ chat: async () => { throw new Error(`The model said ${citation("x")}`); } });
  failing.input("provider-key", "test-provider-key");
  await failing.send("anything");
  const error = withClass(failing.ui("messages"), "message-body").at(-1);
  assert.match(error.textContent, /\[cite artifact=engine_compute/);
  assert.equal(error.children.length, 0);
});

test("the trace says where each result ran and which project function produced it", async () => {
  const results = [
    { tool: "align_sequences", ok: true, executor: "browser-wasm", wraps: "eagent.science.numbering.needleman_wunsch", compute_ms: 1.5, elapsed_ms: 12, value: { identity: 0.9 } },
    { tool: "reference_summary", ok: true, executor: "browser-js", elapsed_ms: 3, value: {} },
    { tool: "older_result", ok: true, value: {} },
  ];
  const h = await harness({ compute: true, chat: async () => ({ answer: "Done.", completion_verified: true, transcript: { turns: [{ turn: 1, results }], tool_calls_made: 3 } }) });
  h.input("provider-key", "test-provider-key");
  await h.send("Align");
  const chips = withClass(h.ui("messages"), "executor");
  assert.deepEqual(chips.map((chip) => [chip.textContent, chip.className]), [["WASM · CPU", "executor wasm"], ["JS", "executor js"]]);
  assert.match(chips[0].title, /WebAssembly.*CPU/);
  const shown = visibleText(h.ui("messages"));
  assert.match(shown, /Runs eagent\.science\.numbering\.needleman_wunsch · computed in 1\.50 ms on this device/);
  assert.equal((shown.match(/Runs eagent/g) || []).length, 1, "a result without provenance claims none");
});

const refusedGuard = (broken) => ({ clean: false, refused: true, fully_verified: false, summary: `1 verified, 0 declared but unchecked, 0 uncited, ${broken.length} broken citation(s)`,
  uncited_quantities: [], broken_citations: broken, declared_quantities: [] });
const refusal = (turns, message = "The numeric guard refused the model’s output: 1 verified, 0 declared but unchecked, 0 uncited, 2 broken citation(s); it was still refused after 2 corrections") =>
  Object.assign(new Error(message), { data: { completion_verified: false, transcript: { limits: { max_corrections: 2 }, guard_corrections: 2, turns, tool_calls_made: 1 } } });

test("a model that kept asking for tools after being told none could run is not reported as a failed model request either", async () => {
  const turns = [{ turn: 3, results: [] },
    { turn: 4, not_run: ["calculate"], correction: { attempt: 1, sent: "No tool call can run in this run." } },
    { turn: 5, not_run: ["calculate"] }];
  const stopped = "The model asked for tool calls instead of answering, after it was told that none could run (the model asked for the same tool calls again, 3 turns in a row).";
  const h = await harness({ chat: async () => { throw Object.assign(new Error(stopped), { data: { completion_verified: false, transcript: { limits: { max_corrections: 2 }, wrap_up_refusals: 2, wrapped_up: "the model asked for the same tool calls again, 3 turns in a row", stopped_because: stopped, turns, tool_calls_made: 4 } } }); } });
  h.input("provider-key", "test-provider-key");
  await h.send("Check the sum.");
  assert.equal(h.ui("status-label").textContent, "Reply not accepted");
  const detail = h.ui("status-detail").textContent;
  assert.match(detail, /The model asked for tool calls instead of answering/);
  assert.match(detail, /The model answered, so the connection and settings work/);
  assert.match(detail, /asked for tools again, and the question can be sent again/);
  assert.doesNotMatch(detail, /Check Model settings|Check your settings/);
  assert.match(visibleText(h.ui("messages")), /On turn 4 the model asked for tools \(calculate\) after the agent told it that no more tool calls could run\. None was run; the agent discarded that reply and asked again \(correction 1 of 2\)/);
  assert.equal(h.ui("message").value, "Check the sum.", "the question is still in the box");
  // The same words with some other cause are not this: a cancelled or failed request is still one.
  const other = await harness({ chat: async () => { throw Object.assign(new Error("Request cancelled."), { data: { transcript: { stopped_because: "Request cancelled.", wrap_up_refusals: 1, turns: [] } } }); } });
  other.input("provider-key", "test-provider-key");
  await other.send("Anything");
  assert.equal(other.ui("status-label").textContent, "Request cancelled");
});

test("a reply the guard would not accept is not reported as a failed model request, and does not send anyone to their settings", async () => {
  const guard = refusedGuard(["a: there is no field “x”", "b: there is no field “y”"]);
  const h = await harness({ chat: async () => { throw refusal([{ turn: 1, guard }]); } });
  h.input("provider-key", "test-provider-key");
  await h.send("Ligand?");
  assert.equal(h.ui("status-label").textContent, "Reply not accepted");
  const detail = h.ui("status-detail").textContent;
  assert.match(detail, /The numeric guard refused the model’s output/);
  assert.match(detail, /The model answered, so the connection and settings work/);
  assert.doesNotMatch(detail, /Check Model settings|Check your settings/);
  assert.equal(h.ui("send-button").disabled, false, "the question can be sent again");
  assert.equal(h.ui("message").value, "Ligand?", "and it is still in the box");
  assert.match(visibleText(h.ui("messages")), /Your question was not added to the model’s conversation history/);
  // A run that failed for another reason is still a failed request.
  const other = await harness({ chat: async () => { throw Object.assign(new Error("Model API rejected the API key."), { status: 401, data: { transcript: { turns: [{ turn: 1, guard: { clean: true } }] } } }); } });
  other.input("provider-key", "invalid-test-key");
  await other.send("Anything");
  assert.equal(other.ui("status-label").textContent, "Model request failed");
  assert.match(other.ui("status-detail").textContent, /Check Model settings/);
});

test("a model refused for the same findings again is shown the findings once, and the later turns say they repeat them", async () => {
  const same = refusedGuard(["a: there is no field “x”", "b: there is no field “y”"]);
  const other = refusedGuard(["c: there is no such row"]);
  const h = await harness({ chat: async () => { throw refusal([
    { turn: 1, guard: same, correction: { attempt: 1, sent: "…" } },
    { turn: 2, guard: { ...same }, correction: { attempt: 2, sent: "…" } },
    { turn: 3, guard: other },
    { turn: 4, guard: { ...other } }]); } });
  h.input("provider-key", "test-provider-key");
  await h.send("Ligand?");
  const notices = withClass(h.ui("messages"), "run-notice").map((node) => node.textContent).join("\n");
  assert.equal((notices.match(/there is no field “x”/g) || []).length, 1, "a list that repeats is shown once");
  assert.match(notices, /Citation guard on turn 2: 1 verified, 0 declared but unchecked, 0 uncited, 2 broken citation\(s\)\. The same findings as on turn 1\./);
  assert.match(notices, /Citation guard on turn 3: [^\n]*1 broken citation\(s\)\n/, "different findings are shown in full");
  assert.equal((notices.match(/there is no such row/g) || []).length, 1);
  assert.match(notices, /Citation guard on turn 4: [^\n]*\. The same findings as on turn 3\./);
  assert.match(notices, /correction 1 of 2/);
  assert.match(notices, /correction 2 of 2/, "each correction is still said");
  // Two turns that are refused with no findings listed at all are not said to repeat anything.
  const empty = { clean: false, refused: true, summary: "0 verified, 0 declared but unchecked, 0 uncited, 0 broken citation(s)", uncited_quantities: [], broken_citations: [] };
  const bare = await harness({ chat: async () => { throw refusal([{ turn: 1, guard: empty }, { turn: 2, guard: { ...empty } }]); } });
  bare.input("provider-key", "test-provider-key");
  await bare.send("x");
  assert.doesNotMatch(withClass(bare.ui("messages"), "run-notice").map((node) => node.textContent).join("\n"), /The same findings/);
});

test("a reply the guard refused and the agent handed back is shown as refused, with how often it may be, above the answer that followed", async () => {
  const refused = { clean: false, refused: true, fully_verified: false, summary: "4 verified, 0 declared but unchecked, 0 uncited, 1 broken citation(s)", uncited_quantities: [],
    broken_citations: ["browser_structure row r: there is no field “model.ligands”; did you mean “ligands”?"], declared_quantities: [] };
  const accepted = { clean: true, fully_verified: true, summary: "5 verified, 0 declared but unchecked, 0 uncited, 0 broken citation(s)", uncited_quantities: [], broken_citations: [], declared_quantities: [] };
  const caveat = "Review the evidence. The numeric guard refused the model’s reply once: the agent told the model which citations or numbers failed and asked it to answer again, and the refused reply was discarded.";
  const h = await harness({ chat: async () => ({ answer: "The ligand is NAD.", completion_verified: true, transcript: {
    limits: { max_corrections: 2 }, guard_corrections: 1, caveat,
    turns: [{ turn: 1, guard: refused, correction: { attempt: 1, sent: "…" }, results: [] }, { turn: 2, guard: accepted }], tool_calls_made: 1 } }) });
  h.input("provider-key", "test-provider-key");
  await h.send("Ligand?");
  const notices = withClass(h.ui("messages"), "run-notice").map((node) => node.textContent).join("\n");
  assert.match(notices, /Citation guard on turn 1: 4 verified, 0 declared but unchecked, 0 uncited, 1 broken citation\(s\)/);
  assert.match(notices, /did you mean “ligands”\?/, "the page shows the finding the model was sent");
  assert.match(notices, /The agent discarded that reply, sent the model these findings and asked it to answer again \(correction 1 of 2\)\./);
  assert.doesNotMatch(notices, /Citation guard on turn 2/, "the answer that followed was clean");
  assert.match(notices, /The numeric guard refused the model’s reply once/, "and the caveat says the answer was corrected");
  assert.match(visibleText(h.ui("messages")), /The ligand is NAD\./);
  // A transcript from before corrections existed shows no such line.
  const old = await harness({ chat: async () => ({ answer: "x", completion_verified: true, transcript: { turns: [{ turn: 1, guard: refused }], tool_calls_made: 0 } }) });
  old.input("provider-key", "test-provider-key");
  await old.send("x");
  assert.doesNotMatch(withClass(old.ui("messages"), "run-notice").map((node) => node.textContent).join("\n"), /asked it to answer again/);
});

test("a number cited only to a calculation of itself is shown as not independently verified", async () => {
  const guard = { clean: true, fully_verified: false, summary: "0 verified, 1 declared but unchecked, 0 uncited, 0 broken citation(s)", uncited_quantities: [], broken_citations: [], declared_quantities: ["87.5 %"] };
  const h = await harness({ chat: async () => ({ answer: "Identity is 87.5 %.", completion_verified: true, transcript: { turns: [{ turn: 1, guard, results: [] }], tool_calls_made: 1 } }) });
  h.input("provider-key", "test-provider-key");
  await h.send("Identity?");
  const notices = withClass(h.ui("messages"), "run-notice").map((node) => node.textContent).join("\n");
  assert.match(notices, /Not independently verified on turn 1: 87\.5 %\./);
  assert.match(notices, /restates it and does not check it/);
  assert.doesNotMatch(notices, /Citation guard on turn/, "it is not presented as a refusal");
  // A fully verified turn says nothing.
  const quiet = await harness({ chat: async () => ({ answer: "Identity is 87.5 %.", completion_verified: true, transcript: { turns: [{ turn: 1, guard: { ...guard, declared_quantities: [], fully_verified: true }, results: [] }], tool_calls_made: 1 } }) });
  quiet.input("provider-key", "test-provider-key");
  await quiet.send("Identity?");
  assert.doesNotMatch(withClass(quiet.ui("messages"), "run-notice").map((node) => node.textContent).join("\n"), /independently verified/);
});

test("Ask without evidence needs the key, uses no tools, and is labelled where the eye lands", async () => {
  const h = await harness();
  h.input("message", "Design a carbonyltransferase from the gut microbiota.");
  assert.equal(h.ui("ask-open").hidden, false);
  assert.equal(h.ui("ask-open").disabled, true, "an open answer still goes to the selected API, so it still needs the key");
  h.input("provider-key", "test-provider-key");
  assert.equal(h.ui("ask-open").disabled, false);
  await h.askOpen("Design a carbonyltransferase from the gut microbiota.");
  assert.equal(h.openCalls.length, 1);
  assert.equal(h.browserCalls.length, 0, "the evidence-mode loop was not used");
  assert.equal(h.localCalls.length, 0);
  assert.equal(h.openCalls[0].message, "Design a carbonyltransferase from the gut microbiota.");
  assert.equal(h.openCalls[0].model_config.api_key, "test-provider-key");
  assert.equal(h.openCalls[0].compute, undefined, "no compute agents, no structures, no tools of any kind");
  assert.equal(h.openCalls[0].structures, undefined);
  assert.equal(h.openCalls[0].onResult, undefined);
  const shown = visibleText(h.ui("messages"));
  assert.match(shown, /OPEN ANSWER · NOT EVIDENCE-BACKED/);
  assert.match(shown, /short-chain dehydrogenase scaffold/);
  assert.match(shown, /not evidence-backed/);
  assert.match(shown, /Citation guard: not applied/);
  assert.equal(withClass(h.ui("messages"), "open-answer").length, 1, "the message itself is marked, not only the text under it");
  const caveats = descendants(h.ui("messages")).filter((node) => String(node.textContent).startsWith("This answer is not evidence-backed"));
  assert.equal(caveats.length, 1);
  assert.equal(caveats[0].className, "run-notice", "the caveat is not dressed as background the way an evidence-backed one is");
});

test("an open answer enters the conversation marked, so a later sourced request cannot cite it", async () => {
  const h = await harness();
  h.input("provider-key", "test-provider-key");
  await h.askOpen("Design a carbonyltransferase.");
  await h.send("Now check that against the bundle.");
  assert.equal(h.browserCalls.length, 1);
  const history = h.browserCalls[0].history;
  assert.equal(history.length, 2);
  assert.equal(history[0].content, "Design a carbonyltransferase.");
  assert.match(history[1].content, /^\[open answer /, "the assistant turn carries its mark into the next request");
  assert.match(history[1].content, /not E-Agent evidence/);
  assert.match(history[1].content, /short-chain dehydrogenase scaffold/);
});

test("an evidence-backed answer is never marked as open, and keeps its background caveat", async () => {
  const h = await harness({ chat: async () => ({ answer: "The stored endpoint is 30 s-1.", completion_verified: true, transcript: { turns: [], tool_calls_made: 1, caveat: "The model used a browser port of E-Agent's read-only reference tools." } }) });
  h.input("provider-key", "test-provider-key");
  await h.send("What is the stored endpoint?");
  assert.equal(withClass(h.ui("messages"), "open-answer").length, 0);
  const shown = visibleText(h.ui("messages"));
  assert.ok(!/NOT EVIDENCE-BACKED/.test(shown));
  assert.ok(!/Citation guard: not applied/.test(shown));
  const caveats = descendants(h.ui("messages")).filter((node) => String(node.textContent).startsWith("The model used a browser port"));
  assert.equal(caveats[0].className, "run-notice neutral");
});

test("Ask without evidence is offered only in Browser + API mode and reports its own failures", async () => {
  const h = await harness();
  h.input("provider-key", "test-provider-key");
  h.input("message", "Design it.");
  assert.equal(h.ui("ask-open").hidden, false);
  await h.chooseMode("backend");
  assert.equal(h.ui("ask-open").hidden, true, "the backend has no open mode");
  await h.chooseMode("browser");
  assert.equal(h.ui("ask-open").hidden, false);

  const failing = await harness({ openChat: async () => { const error = new Error("HTTP 401 from minimax: login fail"); error.status = 401; throw error; } });
  failing.input("provider-key", "test-provider-key");
  await failing.askOpen("Design it.");
  assert.match(visibleText(failing.ui("messages")), /login fail/);
  assert.equal(withClass(failing.ui("messages"), "error").length, 1);
  assert.equal(failing.ui("message").value, "Design it.", "the question comes back for editing");
  assert.notEqual(failing.ui("status-label").textContent, "Chat ready");
  assert.equal(failing.ui("ask-open").disabled, false, "and the control recovers");
});

test("a pending open answer shows Cancel, aborts on cancel, and is dropped on a mode switch", async () => {
  const h = await harness({ openChat: ({ signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => {
      const error = new Error("Request cancelled. The API may still finish work already started.");
      error.data = { transcript: { execution: "browser-open", evidence_backed: false, turns: [], tool_calls_made: 0, citation_guard: "not applied \u2014 nothing to check it against." }, completion_verified: false, evidence_backed: false };
      reject(error);
    });
  }) });
  h.input("provider-key", "test-provider-key");
  const pending = h.askOpen("Design it.");
  assert.equal(h.ui("cancel-request").hidden, false, "an open answer is cancellable like any API request");
  assert.equal(h.ui("reset-chat").disabled, true, "and the conversation is not reset out from under it");
  h.ui("cancel-request").click();
  await pending;
  assert.equal(h.openCalls[0].signal.aborted, true);
  const shown = visibleText(h.ui("messages"));
  assert.match(shown, /Request cancelled/);
  assert.match(shown, /Citation guard: not applied/, "the cancelled run still says it was never checked");
  assert.equal(h.ui("status-label").textContent, "Request cancelled");
  assert.equal(h.ui("cancel-request").hidden, true);

  let resolveOpen;
  const switched = await harness({ openChat: () => new Promise((resolve) => { resolveOpen = resolve; }) });
  switched.input("provider-key", "test-provider-key");
  const running = switched.askOpen("Design it.");
  await switched.chooseMode("backend");
  assert.equal(switched.ui("messages").childElementCount, 0);
  resolveOpen({ answer: "Stale open answer", completion_verified: true, evidence_backed: false, transcript: { turns: [], tool_calls_made: 0 } });
  await running;
  assert.equal(switched.ui("messages").childElementCount, 0, "nothing was added to the cleared conversation");
});

// ---- reasoning effort, as the page wires it -------------------------------------
// MiniMax's models tune how long they think through one setting. The page offers
// it for MiniMax and for no one else, sends it only once chosen, and never lets
// a stale value follow the user to a provider that has no such thing.
const effortField = (h) => h.ui("reasoning-effort");
const effortNote = (h) => h.ui("reasoning-effort-note");
const chooseEffort = (h, level) => { effortField(h).value = level; return effortField(h).listeners.change(event); };
const chooseProvider = (h, provider) => { h.ui("model-provider").value = provider; h.ui("model-provider").listeners.change(event); };
const importFile = async (h, value) => { h.ui("template-file").files = [{ size: 500, text: async () => JSON.stringify(value) }]; await h.ui("template-file").listeners.change(event); };
const chatEcho = async (args) => ({ answer: "2 * 3 + 4 = 10", completion_verified: true, model_config: { provider: args.model_config.provider, model: args.model_config.model, ...(args.model_config.reasoning_effort ? { reasoning_effort: args.model_config.reasoning_effort } : {}) }, transcript: { turns: [], tool_calls_made: 0 } });

test("the setting is offered for both MiniMax hosts and for no other provider", async () => {
  const h = await harness();
  assert.equal(h.ui("reasoning-effort-field").hidden, false, "portable copies start with MiniMax");
  for (const [provider, shown] of [["minimax_cn", true], ["openai", false], ["anthropic", false], ["custom", false], ["minimax", true]]) {
    chooseProvider(h, provider);
    assert.equal(h.ui("reasoning-effort-field").hidden, !shown, provider);
  }
  await h.chooseMode("backend");
  chooseProvider(h, "server_default");
  assert.equal(h.ui("reasoning-effort-field").hidden, true, "the server's own model has none to choose");
});

test("nothing is sent for it by default, and every level reaches the runtime on both hosts once chosen", async () => {
  for (const provider of ["minimax", "minimax_cn"]) {
    const h = await harness();
    chooseProvider(h, provider);
    h.input("provider-key", "test-provider-key");
    await h.send("Calculate 2 * 3 + 4");
    assert.equal(Object.hasOwn(h.browserCalls[0].model_config, "reasoning_effort"), false, provider + ": the provider's own default sends nothing");
    for (const level of effortSettings.levels) {
      chooseEffort(h, level);
      await h.send("Calculate 2 * 3 + 4 again");
      assert.equal(h.browserCalls.at(-1).model_config.reasoning_effort, level, provider + " " + level);
    }
    chooseEffort(h, "");
    await h.send("Calculate once more");
    assert.equal(Object.hasOwn(h.browserCalls.at(-1).model_config, "reasoning_effort"), false, provider + ": choosing the default again sends nothing again");
  }
});

test("choosing a level keeps the conversation and asks the next reply to verify it", async () => {
  const h = await harness();
  h.input("provider-key", "test-provider-key");
  await h.send("Calculate 2 * 3 + 4");
  assert.equal(h.ui("status-label").textContent, "Chat ready");
  const shown = h.ui("messages").childElementCount;
  assert.ok(shown > 0);
  chooseEffort(h, "medium");
  assert.equal(h.ui("messages").childElementCount, shown, "a level is not a different model, so the conversation stays");
  assert.equal(h.ui("status-label").textContent, "Ready to verify", "but the setting is verified by the next reply, not assumed");
  await h.send("And once more");
  assert.ok(h.browserCalls[1].history.length > 0, "the earlier turns still go with the question");
  assert.equal(h.browserCalls[1].model_config.reasoning_effort, "medium");
  h.input("model-name", "MiniMax-M4-Highspeed");
  assert.equal(h.ui("messages").childElementCount, 0, "a different model is a different conversation");
});

test("a level carries from one MiniMax host to the other, and never to a provider that has none", async () => {
  const h = await harness();
  chooseEffort(h, "high");
  chooseProvider(h, "minimax_cn");
  assert.equal(effortField(h).value, "high", "the two hosts are one API");
  chooseProvider(h, "openai");
  assert.equal(effortField(h).value, "", "a provider with no such setting starts clean");
  chooseProvider(h, "minimax");
  assert.equal(effortField(h).value, "", "and the level does not come back by itself");
  // Even a value left behind by anything else is not sent where it means nothing.
  chooseProvider(h, "openai");
  h.input("model-name", "gpt-test-model");
  h.input("provider-key", "test-provider-key");
  effortField(h).value = "high";
  await h.send("Calculate 2 * 3 + 4");
  assert.equal(Object.hasOwn(h.browserCalls[0].model_config, "reasoning_effort"), false);
});

test("a change of run mode starts again from the provider's default", async () => {
  const h = await harness();
  chooseEffort(h, "xhigh");
  await h.chooseMode("backend");
  assert.equal(effortField(h).value, "");
  chooseEffort(h, "low");
  await h.chooseMode("browser");
  assert.equal(effortField(h).value, "");
});

test("a backend is sent the setting only if it reports that it takes it", async (parent) => {
  const connect = async (h) => { h.input("access-token", "test-backend-token"); await h.ui("connection-settings").listeners.submit(event); };
  const questionBody = (h) => JSON.parse(h.requests.find((entry) => entry.url.endsWith("/api/chat")).body);
  await parent.test("before a connection it says so, and nothing is sent", async () => {
    const h = await harness();
    await h.chooseMode("backend");
    assert.equal(effortField(h).disabled, true);
    assert.match(effortNote(h).textContent, /A backend says whether it takes this setting when it is connected/);
    assert.equal(effortNote(h).hidden, false);
  });
  await parent.test("a backend that does not report support is told nothing, however the select is set", async () => {
    const h = await harness();
    await h.chooseMode("backend");
    await connect(h);
    assert.equal(effortField(h).disabled, true);
    assert.match(effortNote(h).textContent, /This backend does not report support for this setting, so nothing is sent for it\. Update the backend to use it\./);
    effortField(h).value = "low";
    h.input("provider-key", "test-provider-key");
    await h.send("Ask the Python agent");
    assert.equal(Object.hasOwn(questionBody(h).model_config, "reasoning_effort"), false);
    assert.doesNotMatch(h.ui("backend-meta").textContent, /effort/);
  });
  await parent.test("a backend that lists its levels takes the chosen one in model_config, with the key it always took", async () => {
    const h = await harness({ health: { reasoning_effort_levels: [...effortSettings.levels] } });
    await h.chooseMode("backend");
    await connect(h);
    assert.equal(effortField(h).disabled, false);
    assert.equal(effortNote(h).hidden, true);
    chooseEffort(h, "medium");
    h.input("provider-key", "test-provider-key");
    await h.send("Ask the Python agent");
    const config = questionBody(h).model_config;
    assert.equal(config.reasoning_effort, "medium");
    assert.equal(config.api_key, "test-provider-key");
    assert.deepEqual(Object.keys(config).sort(), ["api_key", "api_url", "model", "protocol", "provider", "reasoning_effort"]);
  });
  await parent.test("and when none is chosen the payload is exactly what it was", async () => {
    const h = await harness({ health: { reasoning_effort_levels: [...effortSettings.levels] } });
    await h.chooseMode("backend");
    await connect(h);
    h.input("provider-key", "test-provider-key");
    await h.send("Ask the Python agent");
    assert.deepEqual(Object.keys(questionBody(h).model_config).sort(), ["api_key", "api_url", "model", "protocol", "provider"]);
  });
});

test("the select is locked while a request runs and free again afterwards", async () => {
  let finish;
  const h = await harness({ chat: () => new Promise((resolve) => { finish = resolve; }) });
  h.input("provider-key", "test-provider-key");
  const pending = h.send("Calculate 2 * 3 + 4");
  assert.equal(effortField(h).disabled, true);
  finish({ answer: "10", completion_verified: true, transcript: { turns: [], tool_calls_made: 0 } });
  await pending;
  assert.equal(effortField(h).disabled, false);
});

test("for a model MiniMax does not document it for, the page says so and still sends what was chosen", async () => {
  const h = await harness();
  chooseProvider(h, "minimax_cn");
  assert.equal(h.ui("model-name").value, "MiniMax-M4");
  assert.equal(effortNote(h).hidden, true, "nothing chosen, nothing to say");
  chooseEffort(h, "low");
  assert.equal(effortNote(h).hidden, true, "MiniMax-M4 is one the setting is documented for");
  h.input("model-name", "model-example");
  assert.equal(effortNote(h).hidden, false);
  assert.equal(effortNote(h).textContent, "MiniMax documents this setting for MiniMax-M4, MiniMax-M4-Highspeed, MiniMax-M3.1-Flash. “model-example” is not one of them, so it may ignore the setting or refuse it; a refusal is reported in the trace.");
  h.input("provider-key", "test-provider-key");
  await h.send("Calculate 2 * 3 + 4");
  assert.equal(h.browserCalls[0].model_config.reasoning_effort, "low", "a choice is not taken away");
  chooseEffort(h, "");
  assert.equal(effortNote(h).hidden, true);
  chooseEffort(h, "high");
  h.input("model-name", "MiniMax-M4-Highspeed");
  assert.equal(effortNote(h).hidden, true);
});

test("the model line names the level in force, and only when one was chosen", async () => {
  const h = await harness({ chat: chatEcho });
  chooseProvider(h, "minimax_cn");
  assert.doesNotMatch(h.ui("backend-meta").textContent, /effort/);
  chooseEffort(h, "low");
  assert.equal(h.ui("backend-meta").textContent, "minimax_cn · MiniMax-M4 · effort low");
  h.input("provider-key", "test-provider-key");
  await h.send("Calculate 2 * 3 + 4");
  assert.equal(h.ui("backend-meta").textContent, "minimax_cn · MiniMax-M4 · effort low", "the reply says the level it was asked at");
  chooseEffort(h, "");
  await h.send("Again");
  assert.equal(h.ui("backend-meta").textContent, "minimax_cn · MiniMax-M4");
});

test("a template carries the level only when one was chosen, keeps its version, and imports back", async () => {
  const h = await harness();
  chooseProvider(h, "minimax_cn");
  h.ui("template-name").value = "No effort";
  h.ui("save-template").click();
  chooseEffort(h, "low");
  h.ui("template-name").value = "Low effort";
  h.ui("save-template").click();
  const [none, low] = JSON.parse(h.storage.get("eagent.model_templates.v1"));
  assert.equal(Object.hasOwn(none, "reasoning_effort"), false, "a template that sets none reads exactly as it always did");
  assert.equal(none.version, 2);
  assert.equal(low.reasoning_effort, "low");
  assert.equal(low.version, 2, "the version is unchanged, so an older copy of the page still reads the rest");
  assert.equal(JSON.stringify(low).includes("test-provider-key"), false);
  h.ui("export-template").click();
  assert.deepEqual(JSON.parse(await h.exports.at(-1).text()), low);
  const fresh = await harness();
  await importFile(fresh, low);
  assert.equal(fresh.ui("model-provider").value, "minimax_cn");
  assert.equal(effortField(fresh).value, "low");
  assert.equal(fresh.ui("reasoning-effort-field").hidden, false);
  await importFile(fresh, none);
  assert.equal(effortField(fresh).value, "", "a template that sets none starts at the provider's default");
  fresh.ui("template-name").value = "Saved again";
  fresh.ui("save-template").click();
  assert.equal(Object.hasOwn(JSON.parse(fresh.storage.get("eagent.model_templates.v1")).at(-1), "reasoning_effort"), false);
});

test("a template that sets the level wrongly is refused with a reason, and changes nothing", async (parent) => {
  const h = await harness();
  chooseProvider(h, "minimax_cn");
  h.ui("template-name").value = "Base";
  h.ui("save-template").click();
  const base = JSON.parse(h.storage.get("eagent.model_templates.v1"))[0];
  const { execution_mode, version, ...v1 } = base;
  for (const [name, template, message] of [
    ["none", { ...base, reasoning_effort: "none" }, /not one of the levels this page offers/],
    ["an unknown level", { ...base, reasoning_effort: "ultra" }, /not one of the levels this page offers/],
    ["upper case", { ...base, reasoning_effort: "HIGH" }, /not one of the levels this page offers/],
    ["not text", { ...base, reasoning_effort: 3 }, /not one of the levels this page offers/],
    ["null", { ...base, reasoning_effort: null }, /not one of the levels this page offers/],
    ["a provider that has none", { ...base, provider: "openai", protocol: "openai_chat", model: "gpt-test-model", api_url: "https://api.openai.com/v1/chat/completions", reasoning_effort: "low" }, /for a provider that has none\. Reasoning effort is a MiniMax setting/],
    ["an old version", { ...v1, version: 1, reasoning_effort: "low" }, /unrecognized or missing fields/],
    ["a field that is not the setting", { ...base, effort: "low" }, /unrecognized or missing fields/],
  ]) {
    await parent.test(name, async () => {
      const other = await harness();
      other.ui("model-name").value = "kept-model";
      effortField(other).value = "high";
      await importFile(other, template);
      assert.match(other.ui("model-feedback").textContent, message);
      assert.equal(other.ui("model-name").value, "kept-model", "nothing was applied");
      assert.equal(effortField(other).value, "high");
    });
  }
  await parent.test("an empty level is the provider's default, and is accepted", async () => {
    const other = await harness();
    effortField(other).value = "high";
    await importFile(other, { ...base, reasoning_effort: "" });
    assert.equal(effortField(other).value, "");
    assert.equal(other.ui("model-provider").value, "minimax_cn");
  });
});

test("the shipped page and runtime send the chosen level to the provider's own URL, and nothing when none is chosen", async () => {
  for (const level of ["", "low", "xhigh"]) {
    const h = await harness({ realRuntime: true });
    if (level) chooseEffort(h, level);
    h.input("provider-key", "deliberately-invalid-test-key");
    await h.send("Calculate 2 * 3 + 4 using the local calculator");
    const wire = h.requests.filter((request) => request.url === "https://api.minimax.io/v1/chat/completions").map((request) => JSON.parse(request.body));
    assert.equal(wire.length, 2, "the model is called twice: once for the tool, once for the answer");
    for (const body of wire) {
      assert.equal(body.reasoning_effort, level || undefined, "every request carries it, or none does");
      for (const other of ["thinking", "effort", "output_config"]) assert.equal(Object.hasOwn(body, other), false);
    }
    assert.equal(h.ui("status-label").textContent, "Chat ready");
    assert.equal(/effort/.test(h.ui("backend-meta").textContent), Boolean(level));
  }
});

test("the page's own select offers exactly the levels the runtime accepts, led by the provider's default", () => {
  const html = fs.readFileSync(path.join(__dirname, "../web/index.html"), "utf8");
  const select = html.match(/<select id="reasoning-effort"[^>]*>([\s\S]*?)<\/select>/);
  assert.ok(select, "the select is on the page");
  const options = [...select[1].matchAll(/<option value="([^"]*)"([^>]*)>([^<]*)<\/option>/g)].map((match) => ({ value: match[1], attributes: match[2], label: match[3] }));
  assert.deepEqual(options.map((option) => option.value), ["", ...effortSettings.levels]);
  assert.equal(options[0].label, "Provider default");
  assert.match(options[0].attributes, /\bselected\b/, "what the page starts with is the provider's own default");
  assert.equal(options.filter((option) => /\bselected\b/.test(option.attributes)).length, 1);
  assert.ok(!options.some((option) => /^(none|off|disabled?)$/i.test(option.value)), "no spelling of turning thinking off is offered");
  // The field starts hidden and is shown by the page for MiniMax only; the
  // note is announced politely and the help is tied to the select.
  assert.match(html, /<div id="reasoning-effort-field" class="field" hidden>/);
  assert.match(html, /<select id="reasoning-effort" aria-describedby="reasoning-effort-help reasoning-effort-note">/);
  assert.match(html, /<p id="reasoning-effort-note"[^>]*role="status"[^>]*aria-live="polite"[^>]*hidden/);
  // What the help says about the default is what the runtime applies.
  assert.match(html, new RegExp("MiniMax-M4 then thinks at " + effortSettings.defaultLevel + ","));
});

test("every script and stylesheet shares one cache-buster, so a new build is fetched whole", () => {
  const html = fs.readFileSync(path.join(__dirname, "../web/index.html"), "utf8");
  const versions = [...html.matchAll(/(?:src|href)="[^"]+\?v=([^"]+)"/g)].map((match) => match[1]);
  assert.ok(versions.length >= 10, "the page's own files are versioned");
  assert.equal(new Set(versions).size, 1, "one value on every tag");
});

test("Tao-R1 on the official site works without a key and is isolated from other providers and Python", async () => {
  const h = await harness({ host: "enzyme.impf.ai", realRuntime: true });
  assert.equal(h.ui("model-provider").value, "tao");
  assert.equal(h.ui("model-name").value, "Tao-R1");
  assert.equal(h.ui("api-url").value, "https://chat-api.impf.ai/v1/chat/completions");
  assert.equal(h.ui("provider-fields").hidden, true);
  assert.equal(h.ui("reasoning-effort-field").hidden, true);
  assert.equal(h.ui("tao-account").hidden, false);
  h.input("message", "Hello");
  assert.equal(h.ui("send-button").disabled, false);
  assert.equal(h.ui("ask-open").disabled, false);
  assert.ok(!h.requests.some(x => x.url.includes("impf.ai")), "no automatic model requests");
  h.ui("save-template").click();
  const [profile] = JSON.parse(h.storage.get("eagent.model_templates.v1"));
  assert.equal(profile.provider, "tao");
  assert.equal(Object.hasOwn(profile, "api_key"), false);
  chooseProvider(h, "custom");
  h.input("provider-key", "private-key-for-tests");
  chooseProvider(h, "tao");
  assert.equal(h.ui("provider-key").value, "");
  await h.chooseMode("backend");
  assert.equal(h.ui("model-provider").value, "server_default");
  assert.equal(h.ui("tao-account").hidden, true);
  await h.chooseMode("browser");
  assert.equal(h.ui("model-provider").value, "tao");
  chooseProvider(h, "openai");
  for (const change of [{ model: "not-Tao" }, { api_url: "https://example.org/v1/chat/completions" }, { execution_mode: "backend" }]) {
    await importFile(h, { ...profile, ...change });
    assert.equal(h.ui("model-provider").value, "openai");
    assert.match(h.ui("model-feedback").textContent, /official browser/);
  }
  await importFile(h, profile);
  assert.equal(h.ui("model-provider").value, "tao");
});

test("Tao-R1 is unavailable on untrusted copies and lookalike sites", async () => {
  const h = await harness({ host: "enzyme.impf.ai.example.net", realRuntime: true });
  assert.equal(h.ui("model-provider").value, "minimax");
  assert.equal(h.ui("model-provider").options.find(opt => opt.value === "tao").disabled, true);
  assert.equal(h.ui("tao-account").hidden, true);
});

// ---------------------------------------------------------------------------
// A run with no count limits is a long one, and one that is stopped is answered.
// The page waits longer than the runtime does, and says what happened when the
// model was asked for its answer, which calls were not run, and what a refused
// call had been sent with.
// ---------------------------------------------------------------------------
test("the page waits longer than the runtime's time and the time it allows for an answer after it", async () => {
  // The runtime stops running tools after 900 s and then allows 300 s for an answer.
  const runtimeEnds = (900 + 300) * 1000;
  const browser = await harness();
  browser.input("provider-key", "test-provider-key");
  await browser.send("Anything");
  const waits = browser.delays.filter((delay) => delay >= 900000);
  assert.ok(waits.length > 0 && waits.every((delay) => delay > runtimeEnds), "the page's own limit on a browser run comes after the runtime's: " + JSON.stringify(waits));
  const backend = await harness();
  await backend.chooseMode("backend");
  backend.ui("model-provider").value = "server_default";
  backend.ui("model-provider").listeners.change(event);
  backend.input("access-token", "test-backend-token");
  await backend.ui("connection-settings").listeners.submit(event);
  await backend.send("Ask the Python agent");
  const patient = backend.delays.filter((delay) => delay >= 900000);
  assert.ok(patient.length > 0 && patient.every((delay) => delay > runtimeEnds), "and so is its limit on a backend run: " + JSON.stringify(patient));
});

const WRAPPED = "the agent stopped running tools (the total limit of 20 tool calls was reached) and the model answered from the evidence gathered up to then";
test("a run that was stopped and answered from what it had shows its answer, with a warning that it was stopped and which calls were not run", async () => {
  const caveat = "The model used a browser port of E-Agent’s read-only reference tools. The run was stopped before the model chose to answer (the total limit of 20 tool calls was reached), so the answer was written from the 20 tool results gathered up to then.";
  const turns = [
    { turn: 0, results: [{ tool: "calculate", ok: true, value: 3 }], clipped: "Only the first 1 of 4 tool calls were executed: the per-turn limit of 1 tool calls was reached." },
    { turn: 1, results: [{ tool: "calculate", ok: true, value: 3 }], repeated: true },
    { turn: 2, requested: ["calculate"], not_run: ["calculate"], correction: { attempt: 1, sent: "…" } },
    { turn: 3, reasoning: "From what was gathered, nothing here settles it." },
  ];
  const h = await harness({ chat: async () => ({ answer: "From what was gathered, nothing here settles it.", completion_verified: true,
    transcript: { limits: { max_corrections: 2 }, turns, tool_calls_made: 2, wrapped_up: "the total limit of 20 tool calls was reached", stopped_because: WRAPPED, caveat } }) });
  h.input("provider-key", "test-provider-key");
  await h.send("Anything");
  assert.match(withClass(h.ui("messages"), "message-body").map((node) => node.textContent).join("\n"), /From what was gathered, nothing here settles it\./);
  const notices = withClass(h.ui("messages"), "run-notice");
  const text = notices.map((node) => node.textContent).join("\n");
  assert.match(text, /Turn 0: Only the first 1 of 4 tool calls were executed: the per-turn limit of 1 tool calls was reached\./);
  assert.match(text, /Turn 1 asked only for calls the model had already made, with the same arguments\. They were run again and the model was told they were repeats\./);
  assert.match(text, /On turn 2 the model asked for tools \(calculate\) after the agent told it that no more tool calls could run\. None was run; the agent discarded that reply and asked again \(correction 1 of 2\)\./);
  const ended = notices.find((node) => node.textContent === "Run ended: " + WRAPPED);
  assert.ok(ended, "how the run ended is said");
  assert.equal(ended.className, "run-notice", "and it is a warning, not background: the answer is not the model's own choice to stop");
  const said = notices.find((node) => node.textContent === caveat);
  assert.equal(said.className, "run-notice neutral");
});

test("a run the model ended itself is still quiet about how it ended", async () => {
  const h = await harness({ chat: async () => ({ answer: "Done.", completion_verified: true, transcript: { turns: [{ turn: 0, results: [{ tool: "calculate", ok: true, value: 3 }] }, { turn: 1 }], tool_calls_made: 1, stopped_because: "the model answered without asking for another tool" } }) });
  h.input("provider-key", "test-provider-key");
  await h.send("Anything");
  const notices = withClass(h.ui("messages"), "run-notice");
  assert.equal(notices.find((node) => node.textContent.startsWith("Run ended:")).className, "run-notice neutral");
  assert.doesNotMatch(notices.map((node) => node.textContent).join("\n"), /Only the first|asked only for calls|after the agent told it/);
});

test("a call refused for its arguments shows what the model sent beside the refusal", async () => {
  const results = [
    { tool: "calculate", ok: false, arguments: {}, arguments_sent: { expression: 5 }, refusal: "Tool arguments must be strings. “expression” was sent as a number (5). Send every argument as a JSON string, for example \"expression\": \"5\".", elapsed_ms: 0 },
    { tool: "calculate", ok: true, arguments: { expression: "2+2" }, value: 4, elapsed_ms: 1 },
  ];
  const h = await harness({ chat: async () => ({ answer: "Done.", completion_verified: true, transcript: { turns: [{ turn: 0, results }], tool_calls_made: 2 } }) });
  h.input("provider-key", "test-provider-key");
  await h.send("Anything");
  const sections = withClass(h.ui("messages"), "tool-result");
  assert.equal(sections.length, 2);
  const titles = (section) => descendants(section).filter((node) => node.tagName === "SUMMARY" || node.tagName === "summary").map((node) => node.textContent);
  assert.ok(titles(sections[0]).includes("Arguments the model sent (refused, so not run with these)"), JSON.stringify(titles(sections[0])));
  assert.match(visibleText(sections[0]), /“expression” was sent as a number \(5\)/);
  assert.match(visibleText(sections[0]), /"expression": 5/);
  assert.ok(!titles(sections[1]).some((title) => title.startsWith("Arguments the model sent")), "a call that ran has no such section");
});
