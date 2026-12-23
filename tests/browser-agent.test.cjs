"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");

const project = path.resolve(__dirname, "..");
const bundle = JSON.parse(fs.readFileSync(path.join(project, "web/reference-data.json"), "utf8"));
const key = "test-browser-only-api-key-secret";
const config = (changes = {}) => ({ provider: "minimax", protocol: "openai_chat", api_key: key, model: "model-example", api_url: "https://provider.example/v1/chat/completions", ...changes });
const reply = (turn, { anthropic = false, finish = "stop", thinking = "" } = {}) => new Response(JSON.stringify(anthropic ? { content: [{ type: "thinking", thinking }, { type: "text", text: typeof turn === "string" ? turn : JSON.stringify(turn) }], stop_reason: finish } : { choices: [{ finish_reason: finish, message: { content: thinking + (typeof turn === "string" ? turn : JSON.stringify(turn)) } }] }), { headers: { "Content-Type": "application/json" } });

function harness(provider, { reference = bundle, timers, changeTools } = {}) {
  const calls = [];
  const scheduled = [];
  const armed = new Set();
  const context = vm.createContext({ window: {}, URL, TextEncoder, TextDecoder, AbortController, Response, Headers, Uint8Array, performance, crypto: webcrypto, console,
    setTimeout: (callback, delay) => { scheduled.push(delay); const handle = setTimeout(() => { armed.delete(handle); callback(); }, timers ? timers(delay) : delay); armed.add(handle); return handle; },
    clearTimeout: (handle) => { armed.delete(handle); clearTimeout(handle); },
    fetch: async (url, options) => { calls.push({ url, options }); return url === "./reference-data.json" ? new Response(JSON.stringify(reference), { headers: { "Content-Type": "application/json" } }) : provider(url, options); },
  });
  context.window = context;
  vm.runInContext(fs.readFileSync(path.join(project, "web/endpoint.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(project, "web/reference-tools.js"), "utf8"), context);
  if (changeTools) {
    const original = context.window.EAgentBrowserTools;
    context.window.EAgentBrowserTools = { create: (data) => changeTools(original.create(data)) };
  }
  vm.runInContext(fs.readFileSync(path.join(project, "web/browser-agent.js"), "utf8"), context);
  return { runtime: context.window.EAgentBrowserRuntime, calls, scheduled, context, armed: () => armed.size };
}

test("prepare loads only the public same-origin reference bundle and validates its schema", async () => {
  const { runtime, calls } = harness(() => { throw new Error("No API request should occur."); });
  const metadata = await runtime.prepare();
  assert.equal(metadata.runtime_ready, true);
  assert.equal(metadata.execution, "browser");
  assert.ok(metadata.tools.includes("kinetic_record"));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "./reference-data.json");
  assert.equal(calls[0].options.mode, "same-origin");
  assert.equal(calls[0].options.credentials, "omit");
  assert.equal(calls[0].options.headers.Authorization, undefined);
  await runtime.prepare();
  assert.equal(calls.length, 1);
  const invalid = harness(() => reply({ reasoning: "unused" }), { reference: { ...bundle, schema_version: 999 } });
  await assert.rejects(invalid.runtime.prepare(), /unsupported schema/);
});

test("MiniMax, GPT, Claude and both custom API formats send the selected model, key and URL", async (parent) => {
  for (const [provider, protocol] of [["minimax", "openai_chat"], ["minimax_cn", "openai_chat"], ["openai", "openai_chat"], ["anthropic", "anthropic_messages"], ["custom", "openai_chat"], ["custom", "anthropic_messages"]]) {
    const miniMax = provider.startsWith("minimax");
    await parent.test(provider + " " + protocol, async () => {
      const chosen = config({ provider, protocol });
      const { runtime, calls } = harness(() => reply({ reasoning: "Ready to inspect the reference evidence." }, { anthropic: protocol === "anthropic_messages", thinking: miniMax ? "<think>private thinking</think>" : "" }));
      const result = await runtime.chat({ message: "Can you inspect enzyme evidence?", model_config: chosen });
      assert.equal(result.completion_verified, true);
      assert.equal(result.answer, "Ready to inspect the reference evidence.");
      assert.equal(result.model_config.model, chosen.model);
      assert.equal(result.model_config.api_key, undefined);
      const request = calls.find((entry) => entry.url !== "./reference-data.json");
      const body = JSON.parse(request.options.body);
      assert.equal(request.url, chosen.api_url);
      assert.equal(body.model, chosen.model);
      assert.equal(body.api_key, undefined);
      assert.equal(body.temperature, undefined);
      assert.equal(body.seed, undefined);
      assert.equal(request.options.credentials, "omit");
      assert.equal(request.options.redirect, "error");
      assert.equal(request.options.mode, "cors");
      assert.equal(request.options.referrerPolicy, "no-referrer");
      if (protocol === "anthropic_messages") {
        assert.equal(request.options.headers["x-api-key"], key);
        assert.equal(request.options.headers["anthropic-version"], "2023-06-01");
        assert.equal(request.options.headers["anthropic-dangerous-direct-browser-access"], "true");
        assert.equal(request.options.headers.Authorization, undefined);
        assert.equal(body.max_tokens, 8192);
        assert.equal(body.messages[0].role, "user");
        assert.match(body.system, /Available tool interfaces/);
      } else {
        assert.equal(request.options.headers.Authorization, "Bearer " + key);
        // No output limit: this format makes the field optional, so the
        // selected model answers up to its own maximum rather than a number
        // written into the page. A service that insists on one says so, and
        // adapt() supplies it then (see the adaptation tests below).
        assert.equal(body.max_tokens, undefined);
        assert.equal(body.max_completion_tokens, undefined);
        assert.equal(body.messages[0].role, "system");
        assert.equal(body.reasoning_split, miniMax ? true : undefined);
      }
    });
  }
});

test("a pasted base URL is completed, so the request reaches the real chat endpoint", async (parent) => {
  for (const [provider, protocol, typed, expected] of [
    ["minimax_cn", "openai_chat", "https://api.minimax.cn/v1", "https://api.minimax.cn/v1/chat/completions"],
    ["minimax_cn", "openai_chat", "https://api.minimax.cn/v1/", "https://api.minimax.cn/v1/chat/completions"],
    ["openai", "openai_chat", "https://api.openai.com/v1", "https://api.openai.com/v1/chat/completions"],
    ["custom", "openai_chat", "https://gateway.example/api/v4", "https://gateway.example/api/v4/chat/completions"],
    ["anthropic", "anthropic_messages", "https://api.anthropic.com/v1", "https://api.anthropic.com/v1/messages"],
    ["minimax_cn", "openai_chat", "https://api.minimax.cn/v1/chat/completions", "https://api.minimax.cn/v1/chat/completions"],
  ]) {
    await parent.test(provider + " " + typed, async () => {
      const { runtime, calls } = harness(() => reply({ reasoning: "Ready." }, { anthropic: protocol === "anthropic_messages" }));
      const result = await runtime.chat({ message: "Can you inspect enzyme evidence?", model_config: config({ provider, protocol, api_url: typed }) });
      const request = calls.find((entry) => entry.url !== "./reference-data.json");
      assert.equal(request.url, expected);
      assert.equal(result.model_config.api_url, expected);
    });
  }
});

// ---- connection test ----------------------------------------------------
// A real browser reports a CORS block, a wrong path with no CORS headers, a
// redirect and a dead host with one bare TypeError. These pin how the test
// tells them apart, and that it can only ever carry a placeholder credential.
const json = (body, status) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const refuses = () => { throw new TypeError("Failed to fetch"); };

test("connection test: an answered request means network and CORS are fine, whatever the status", async (parent) => {
  for (const [status, body, verdict] of [
    [401, { error: { message: "Incorrect API key provided" } }, "reachable"],
    [403, {}, "reachable"],
    [400, { base_resp: { status_code: 2013, status_msg: "invalid params" } }, "reachable"],
    [200, {}, "reachable"],
    [404, { error: { message: "no route" } }, "wrong_path"],
    [405, {}, "wrong_path"],
    [429, {}, "provider_error"],
    [503, {}, "provider_error"],
  ]) {
    await parent.test("HTTP " + status, async () => {
      const { runtime } = harness(() => json(body, status));
      const result = await runtime.testConnection({ api_url: "https://provider.example/v1/chat/completions", protocol: "openai_chat" });
      assert.equal(result.verdict, verdict);
      assert.equal(result.status, status);
      assert.equal(result.endpoint, "https://provider.example/v1/chat/completions");
      assert.match(result.summary, new RegExp("HTTP " + status));
    });
  }
});

test("connection test: the provider's own error text is shown, bounded", async () => {
  const { runtime } = harness(() => json({ error: { message: "Incorrect API key provided: " + "x".repeat(500) } }, 401));
  const result = await runtime.testConnection({ api_url: "https://provider.example/v1/chat/completions", protocol: "openai_chat" });
  assert.match(result.advice, /Incorrect API key provided/);
  assert.ok(result.advice.length < 600);
});

test("connection test: a refused reply from a reachable host is CORS or a wrong path, not an unreachable host", async () => {
  const { runtime, calls } = harness((url, options) => { if (options.mode === "no-cors") return new Response(null); return refuses(); });
  const result = await runtime.testConnection({ api_url: "https://provider.example/v1/nope", protocol: "openai_chat" });
  assert.equal(result.verdict, "blocked");
  assert.match(result.advice, /CORS/);
  assert.match(result.advice, /Run in browser/);
  const probe = calls.at(-1);
  assert.equal(probe.url, "https://provider.example/");
  assert.equal(probe.options.method, "GET");
  assert.equal(probe.options.mode, "no-cors");
  assert.equal(probe.options.credentials, "omit");
  assert.equal(probe.options.headers, undefined, "the reachability probe carries no headers at all");
  assert.equal(probe.options.body, undefined);
});

test("connection test: a host that does not answer even a bare request is unreachable", async () => {
  const { runtime, calls } = harness(refuses);
  const result = await runtime.testConnection({ api_url: "https://api.minimax.cn/v1", protocol: "openai_chat" });
  assert.equal(result.verdict, "unreachable");
  assert.match(result.summary, /api\.minimax\.cn/);
  assert.equal(result.endpoint, "https://api.minimax.cn/v1/chat/completions");
  assert.equal(calls.length, 2, "one real attempt and one reachability probe");
});

test("connection test: a silent host times out without a second probe", async () => {
  const { runtime, calls } = harness((url, options) => new Promise((resolve, reject) => options.signal.addEventListener("abort", () => reject(new TypeError("aborted")), { once: true })), { timers: () => 1 });
  const result = await runtime.testConnection({ api_url: "https://provider.example/v1/chat/completions", protocol: "openai_chat" });
  assert.equal(result.verdict, "timeout");
  assert.equal(calls.length, 1);
});

test("connection test: sends a placeholder, never a credential, in the chosen provider's format", async (parent) => {
  for (const [protocol, url] of [["openai_chat", "https://provider.example/v1/chat/completions"], ["anthropic_messages", "https://provider.example/v1/messages"]]) {
    await parent.test(protocol, async () => {
      const { runtime, calls } = harness(() => json({}, 401));
      await runtime.testConnection({ api_url: url, protocol });
      const request = calls.find((entry) => entry.url === url);
      assert.equal(request.options.method, "POST");
      assert.equal(request.options.body, "{}");
      assert.equal(request.options.mode, "cors");
      assert.equal(request.options.credentials, "omit");
      assert.equal(request.options.redirect, "error");
      assert.equal(request.options.referrerPolicy, "no-referrer");
      const sent = JSON.stringify(request.options.headers);
      assert.equal(sent.includes(key), false);
      if (protocol === "anthropic_messages") {
        assert.equal(request.options.headers["x-api-key"], "eagent-connection-test");
        assert.equal(request.options.headers["anthropic-dangerous-direct-browser-access"], "true");
        assert.equal(request.options.headers.Authorization, undefined);
      } else assert.equal(request.options.headers.Authorization, "Bearer eagent-connection-test");
    });
  }
});

test("connection test: completes a pasted base URL and rejects unsafe or unsupported input", async () => {
  const { runtime, calls } = harness(() => json({}, 401));
  const result = await runtime.testConnection({ api_url: "https://api.minimax.cn/v1", protocol: "openai_chat" });
  assert.equal(result.endpoint, "https://api.minimax.cn/v1/chat/completions");
  assert.equal(calls[0].url, "https://api.minimax.cn/v1/chat/completions");
  for (const changes of [{ api_url: "http://provider.example/v1" }, { api_url: "https://provider.example/" }, { api_url: "https://user:pw@provider.example/v1" }, { api_url: "https://provider.example/v1?key=x" }, { api_url: "" }, { protocol: "unsupported" }]) {
    // Errors come from the vm realm, so match by message rather than by class.
    await assert.rejects(runtime.testConnection({ api_url: "https://provider.example/v1", protocol: "openai_chat", ...changes }), /HTTPS API endpoint|complete model API URL|supported API format/, JSON.stringify(changes));
  }
});

test("connection test: a cancelled request is reported as cancelled, not as a network verdict", async () => {
  const controller = new AbortController();
  const { runtime } = harness((url, options) => new Promise((resolve, reject) => options.signal.addEventListener("abort", () => reject(new TypeError("aborted")), { once: true })));
  const pending = runtime.testConnection({ api_url: "https://provider.example/v1/chat/completions", protocol: "openai_chat", signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, /cancelled/i);
});

// ---- Run in browser: the stored tools without any model --------------------
const neverCalled = () => { throw new Error("No model API request should occur."); };
// Values built inside the vm context have that realm's prototypes, which strict
// deep equality rejects; compare their data, not their realm.
const plain = (value) => JSON.parse(JSON.stringify(value));

test("local run answers the 6ZZO question from the stored tools with no model, key or API request", async () => {
  const { runtime, calls } = harness(neverCalled);
  const result = await runtime.local({ message: "List the audited structures and inspect 6ZZO. What evidence and limitations are recorded for its cofactor and ligand?" });
  assert.deepEqual(calls.map((entry) => entry.url), ["./reference-data.json"], "the only request is the same-origin bundle");
  assert.equal(result.completion_verified, false, "a local run is never a model completion");
  assert.equal(result.execution, "browser-local");
  const results = result.transcript.turns[0].results;
  assert.deepEqual(plain(results.map((entry) => entry.tool)), ["list_structure_entries", "structure_entry"]);
  assert.equal(result.transcript.tool_calls_made, 2);
  assert.equal(results.every((entry) => entry.ok === true && entry.rationale.length > 10), true);
  assert.deepEqual(plain(results[1].value), bundle.results.structure_entry['{"pdb_id":"6ZZO"}'].value, "the record is shown exactly as stored");
  assert.equal(result.transcript.provider, "none");
  assert.equal(result.transcript.runs_remotely, false);
  assert.match(result.answer, /^Ran 2 stored-reference tools in this browser\./);
  assert.match(result.answer, /No model or API was used and nothing was interpreted/);
  assert.match(result.transcript.caveat, /No model was called/);
});

test("local run computes arithmetic with a citation the numeric guard accepts", async () => {
  const { runtime, calls } = harness(neverCalled);
  const result = await runtime.local({ message: "calculate (2.5 + 3.5) * 4" });
  const [entry] = result.transcript.turns[0].results;
  assert.equal(entry.tool, "calculate");
  assert.equal(entry.value.value, 24);
  assert.equal(entry.value.computed, true);
  assert.equal(entry.value.cite.artifact, "browser_calculation");
  assert.equal(calls.length, 1);
});

test("local run says it did not understand, rather than guessing a tool", async () => {
  const { runtime } = harness(neverCalled);
  const result = await runtime.local({ message: "Why is the sky blue?" });
  assert.equal(result.transcript.tool_calls_made, 0);
  assert.deepEqual(plain(result.transcript.turns[0].results), []);
  assert.match(result.answer, /could not match this to a stored tool/);
  assert.equal(result.completion_verified, false);
});

test("local run reports a refused tool call as a refusal, and rejects bad input and cancellation", async () => {
  const refusing = harness(neverCalled, { changeTools: (tools) => ({ ...tools, execute: async () => { throw new Error("The tool refused."); } }) });
  const refused = await refusing.runtime.local({ message: "inspect 6ZZO" });
  assert.equal(refused.transcript.turns[0].results[0].ok, false);
  assert.match(refused.transcript.turns[0].results[0].refusal, /The tool refused/);

  const { runtime } = harness(neverCalled);
  for (const message of ["", "   ", "x".repeat(8001), undefined, 7]) await assert.rejects(runtime.local({ message }), /nonempty question/, String(message).slice(0, 20));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(runtime.local({ message: "inspect 6ZZO", signal: controller.signal }), /cancelled/i);

  const stale = harness(neverCalled, { changeTools: (tools) => { const { plan, ...rest } = tools; return rest; } });
  await assert.rejects(stale.runtime.local({ message: "inspect 6ZZO" }), /cannot route questions/);
});

// The first real model run refused with 'Uncited quantities: ["2 a"]': the guard
// read substrate id "2a" as "2 angstroms" in the reasoning a model writes before
// it has called any tool, so no tool ever ran. This drives that exact exchange.
test("a model that names substrate 2a before calling the tool is not refused, and its cited answer verifies", async () => {
  let turn = 0;
  const { runtime } = harness((url, options) => {
    const body = JSON.parse(options.body);
    if (turn++ === 0) {
      return reply({ reasoning: "I will inspect Ssal-KRED activity on substrate 2a first.", tool_calls: [{ interface: "activity_endpoint", arguments: { enzyme_id: "Ssal-KRED", substrate_id: "2a" }, rationale: "Read the stored record for this pair." }] });
    }
    const latest = body.messages.at(-1).content;
    assert.ok(latest.startsWith("Tool results:\n"));
    const record = JSON.parse(latest.slice("Tool results:\n".length))[0];
    assert.equal(record.ok, true);
    const c = record.value.cite;
    return reply({ reasoning: `Ssal-KRED on substrate 2a shows 12.5 ee [cite artifact=${c.artifact} sha256=${c.sha256} row=${c.row} field=ee_reported method=read].` });
  });
  const result = await runtime.chat({ message: "Inspect Ssal-KRED activity on 2a. Explain missing values and detection limits before comparing it with other constructs.", model_config: config() });
  assert.equal(result.completion_verified, true);
  assert.equal(result.transcript.tool_calls_made, 1);
  assert.equal(result.transcript.turns[0].guard.clean, true, "the planning turn names 2a and must not be refused");
  assert.equal(result.transcript.turns[0].results[0].ok, true);
  assert.equal(result.transcript.turns[1].guard.clean, true);
  assert.deepEqual(plain(result.transcript.turns[1].guard.verified_quantities), ["12.5 ee"]);
  assert.match(result.answer, /substrate 2a shows 12\.5 ee/);
});

test("the model drives the real local loader, sees its withheld evidence, and retains follow-up context", async () => {
  let round = 0;
  const { runtime } = harness((url, options) => {
    const body = JSON.parse(options.body);
    if (round++ === 0) {
      assert.match(body.messages[1].content, /Previous conversation/);
      assert.match(body.messages[1].content, /Inspect PaHBDH/);
      return reply({ tool_calls: [{ interface: "kinetic_record", arguments: { label_id: "PaHBDH_H150N_AAE_activity_only" }, rationale: "Inspect the curated row." }] });
    }
    const results = JSON.parse(body.messages.at(-1).content.split("\n").slice(1).join("\n"));
    assert.equal(results[0].tool, "kinetic_record");
    assert.equal(results[0].ok, true);
    assert.equal(results[0].value.km, null);
    assert.match(results[0].value.refusals.km, /bound/i);
    return reply({ reasoning: "The loader withholds this Km because it is a bound." });
  });
  const result = await runtime.chat({ message: "What about its Km?", history: [{ role: "user", content: "Inspect PaHBDH." }, { role: "assistant", content: "I can inspect that record." }], model_config: config() });
  assert.equal(result.transcript.tool_calls_made, 1);
  assert.equal(result.transcript.turns[0].results[0].ok, true);
  assert.equal(result.transcript.stopped_because, "the model answered without asking for another tool");
  assert.equal(result.completion_verified, true);
});

test("the model can execute real bounded arithmetic and cite its instance-local calculation", async () => {
  let requests = 0;
  const { runtime } = harness((url, options) => {
    if (++requests === 1) return reply({ tool_calls: [{ interface: "calculate", arguments: { expression: "2 + 3" } }] });
    const result = JSON.parse(JSON.parse(options.body).messages.at(-1).content.slice("Tool results:\n".length))[0];
    assert.equal(result.ok, true);
    assert.equal(result.value.value, 5);
    const cite = result.value.cite;
    return reply({ reasoning: "Computed value: 5 [cite artifact=" + cite.artifact + " sha256=" + cite.sha256 + " row=" + cite.row + " field=value method=read]." });
  });
  const result = await runtime.chat({ message: "Compute the expression using the local arithmetic tool.", model_config: config() });
  assert.equal(result.completion_verified, true);
  assert.equal(result.transcript.turns.at(-1).guard.fully_verified, true);
  assert.equal(result.transcript.turns.at(-1).guard.verified_quantities.length, 1);
});

test("strict local guard refuses unsourced and forged-citation quantities", async (parent) => {
  for (const reasoning of ["Its kcat is 30 s-1.", "Its kcat is 30 s-1 [cite artifact=unknown sha256=" + "a".repeat(64) + " row=unknown field=kcat method=read]."]) {
    await parent.test(reasoning.slice(0, 30), async () => {
      const { runtime } = harness(() => reply({ reasoning }));
      await assert.rejects(runtime.chat({ message: "What is its kcat?", model_config: config() }), (error) => {
        assert.match(error.message, /numeric guard refused/);
        assert.equal(error.data.completion_verified, false);
        assert.equal(error.data.transcript.answer, "");
        assert.equal(error.data.transcript.turns[0].guard.refused, true);
        return true;
      });
    });
  }
});

// ---- a refused reply is handed back, not thrown away ---------------------------
const FEEDBACK = /^The numeric guard did not accept your last reply/;

test("a reply the numeric guard refuses is handed back with what was wrong, and the corrected answer says it was corrected", async () => {
  const sent = [];
  const progress = [];
  const { runtime } = harness((url, options) => {
    sent.push(JSON.parse(options.body).messages);
    return sent.length === 1
      ? reply({ reasoning: "Its kcat is 30 s-1.", tool_calls: [{ interface: "reference_summary", arguments: {} }] })
      : reply({ reasoning: "No record states a kcat for it." });
  });
  const result = await runtime.chat({ message: "What is its kcat?", model_config: config(), onProgress: (text) => progress.push(text) });
  assert.equal(result.completion_verified, true);
  assert.equal(result.answer, "No record states a kcat for it.");
  assert.equal(result.transcript.stopped_because, "the model answered without asking for another tool");
  assert.equal(result.transcript.guard_corrections, 1);
  assert.equal(result.transcript.limits.max_corrections, 2);
  const [refused, accepted] = result.transcript.turns;
  assert.equal(refused.guard.refused, true, "what was refused stays in the transcript, as refused");
  assert.equal(refused.reasoning, "Its kcat is 30 s-1.");
  assert.deepEqual([...refused.guard.uncited_quantities], ["30 s-1"]);
  assert.equal(refused.correction.attempt, 1);
  assert.equal(refused.results, undefined, "the tool call in a refused reply is not run");
  assert.equal(result.transcript.tool_calls_made, 0);
  assert.equal(accepted.guard.clean, true);
  assert.equal(accepted.correction, undefined);
  // What the model was told is what the transcript records, in the guard's own words.
  const [, , refusedByModel, told] = sent[1].slice(-4).length === 4 ? sent[1].slice(-4) : [null, null, ...sent[1].slice(-2)];
  assert.equal(refusedByModel.role, "assistant");
  assert.match(refusedByModel.content, /30 s-1/, "the model sees its own refused reply");
  assert.equal(told.role, "user");
  assert.match(told.content, FEEDBACK);
  assert.match(told.content, /\(0 verified, 0 declared but unchecked, 1 uncited, 0 broken citation\(s\)\)\. It was discarded: nothing in it was run, shown or kept as an answer\./);
  assert.match(told.content, /\n- 30 s-1: a number with no citation after it; cite the tool result it came from, or leave it out$/);
  assert.match(told.content, /its keys from the top joined by dots, a list item by its number \(ligand_rscc\.0\), and nothing added in front of it\. A number that no tool result holds must not be written\./);
  assert.equal(refused.correction.sent, told.content);
  // Nothing is silent: the caveat says it, and so does the progress line.
  assert.match(result.transcript.caveat, /The numeric guard refused the model’s reply once: the agent told the model which citations or numbers failed and asked it to answer again, and the refused reply was discarded\. The answer shown is the last reply, and it passed the same numeric guard unchanged; the refused reply is in the transcript\./);
  assert.ok(progress.some((text) => /The numeric guard refused that reply \(0 verified, .*\); asking minimax to correct it, 1 of 2/.test(text)), progress.join("\n"));
});

test("while a refused reply is corrected, every line the page shows about that request says so", async () => {
  // The line that names the refusal is replaced by the next request's own line in
  // the same instant, so nobody would read it. The lines that stay on screen for the
  // minute a correction can take have to carry it, or the second request looks like
  // the first one over again.
  const progress = [];
  let count = 0;
  const { runtime } = harness(() => sseStream(chatChunks(JSON.stringify({ reasoning: ++count === 1 ? "Its kcat is 30 s-1." : "No record states a kcat." }), { thinking: "weighing it" })));
  const result = await runtime.chat({ message: "What is its kcat?", model_config: config({ provider: "minimax" }), onProgress: (text) => progress.push(text) });
  assert.equal(result.completion_verified, true);
  const second = progress.findIndex((text) => /agent turn 2/.test(text));
  assert.ok(second > 0, progress.join("\n"));
  const before = progress.slice(0, second).filter((text) => /agent turn|The model is thinking|Receiving the answer/.test(text));
  const after = progress.slice(second);
  assert.ok(before.length >= 3 && before.every((text) => !/correcting/.test(text)), "the first request is not a correction:\n" + before.join("\n"));
  assert.ok(after.length >= 3, "the second request reports its think and its answer too:\n" + after.join("\n"));
  for (const text of after) assert.match(text, / · correcting the refused reply, 1 of 2/, text);
  assert.match(after[0], /^Calling minimax · agent turn 2 · correcting the refused reply, 1 of 2…$/);
  assert.ok(after.some((text) => /^The model is thinking… [\d,]+ characters so far · correcting/.test(text)));
  assert.ok(after.some((text) => /^Receiving the answer from minimax… [\d,]+ characters · correcting/.test(text)));
});

test("a corrected reply may go on to use tools, and is held to the guard like any other", async () => {
  let count = 0;
  const { runtime } = harness(() => {
    count++;
    if (count === 1) return reply({ reasoning: "Its kcat is 30 s-1.", tool_calls: [{ interface: "reference_summary", arguments: {} }] });
    if (count === 2) return reply({ reasoning: "Reading the summary first.", tool_calls: [{ interface: "reference_summary", arguments: {} }] });
    return reply({ reasoning: "Its kcat is 30 s-1." });
  });
  await assert.rejects(runtime.chat({ message: "What is its kcat?", model_config: config() }), (error) => {
    assert.match(error.message, /numeric guard refused/);
    assert.equal(error.data.transcript.tool_calls_made, 1, "the corrected reply's call ran, the refused reply's did not");
    assert.equal(error.data.transcript.turns[0].results, undefined);
    assert.equal(error.data.transcript.turns[1].results.length, 1);
    assert.equal(error.data.transcript.turns[2].guard.refused, true);
    assert.equal(error.data.transcript.guard_corrections, 2);
    return true;
  });
});

test("a model that writes the refused reply again is stopped after two corrections and no answer is shown", async () => {
  let requests = 0;
  const { runtime } = harness(() => { requests++; return reply({ reasoning: "Its kcat is 30 s-1." }); });
  await assert.rejects(runtime.chat({ message: "What is its kcat?", model_config: config() }), (error) => {
    assert.match(error.message, /numeric guard refused the model’s output: 0 verified, 0 declared but unchecked, 1 uncited, 0 broken citation\(s\); it was still refused after 2 corrections/);
    assert.equal(error.data.completion_verified, false);
    assert.equal(error.data.transcript.answer, "");
    assert.equal(error.data.transcript.guard_corrections, 2);
    assert.deepEqual([...error.data.transcript.turns.map((turn) => [turn.guard.refused, turn.correction?.attempt])], [[true, 1], [true, 2], [true, undefined]]);
    assert.match(error.data.transcript.caveat, /refused the model’s reply 2 times/);
    assert.match(error.data.transcript.caveat, /the refused replies were discarded/);
    return true;
  });
  assert.equal(requests, 3, "the first reply and two corrections, no more");
});

test("a refusal on the last turn a limit allows is still handed back, and the request for the answer comes with it", async () => {
  const sent = [];
  const { runtime } = harness((url, options) => {
    sent.push(JSON.parse(options.body).messages);
    return sent.length < 6
      ? reply({ reasoning: "Reading again.", tool_calls: [{ interface: "calculate", arguments: { expression: "1+" + sent.length } }] })
      : sent.length === 6 ? reply({ reasoning: "Its kcat is 30 s-1." }) : reply({ reasoning: "The tool results above do not give a kcat." });
  });
  const result = await runtime.chat({ message: "What is its kcat?", model_config: config(), limits: { max_turns: 6 } });
  assert.equal(result.completion_verified, true);
  assert.equal(result.answer, "The tool results above do not give a kcat.");
  assert.equal(result.transcript.guard_corrections, 1);
  assert.equal(result.transcript.wrapped_up, "the turn limit of 6 was reached");
  assert.equal(sent.length, 7, "five turns of tools, the refused reply, and the corrected answer");
  const last = sent[6].at(-1).content;
  assert.match(last, FEEDBACK, "the guard's findings reach the model");
  assert.match(last, /cannot run any more tool calls in this run: the turn limit of 6 was reached/, "and so does the request for the answer, in the same message");
  assert.match(result.transcript.caveat, /refused the model’s reply once/);
  assert.match(result.transcript.caveat, /stopped before the model chose to answer \(the turn limit of 6 was reached\)/);
});

test("what the model is told about a refusal never carries the API key, and a broken citation is quoted as the guard found it", async () => {
  const sent = [];
  const { runtime } = harness((url, options) => {
    sent.push(options.body);
    return sent.length === 1
      ? reply({ reasoning: `See [cite artifact=kred_reference sha256=zz row=${key} field=x method=read] and 3.4 Å.` })
      : reply({ reasoning: "No number is claimed." });
  });
  const result = await runtime.chat({ message: "What is the distance?", model_config: config() });
  assert.equal(result.completion_verified, true);
  const feedback = JSON.parse(sent[1]).messages.at(-1).content;
  assert.match(feedback, FEEDBACK);
  assert.match(feedback, /malformed citation/, "the guard's finding is passed on");
  assert.match(feedback, /- 3\.4 Å: a number with no citation after it/);
  assert.doesNotMatch(sent[1], new RegExp(key), "neither the feedback nor the refused reply carries the key");
  assert.doesNotMatch(JSON.stringify(result), new RegExp(key));
});

test("the guard's findings sent back are capped, and say how many more there were", async () => {
  const many = Array.from({ length: 30 }, (_, index) => `${index + 1}.5 Å`).join(" and ");
  let seen = "";
  let count = 0;
  const { runtime } = harness((url, options) => { count++; seen = JSON.parse(options.body).messages.at(-1).content; return reply({ reasoning: count === 1 ? many : "None." }); });
  await runtime.chat({ message: "Give distances.", model_config: config() });
  const lines = seen.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(lines.length, 13);
  assert.equal(lines.at(-1), "- …and 18 more like these.");
  assert.match(seen, /- 1\.5 Å: a number with no citation/);
  assert.match(seen, /30 uncited/);
});

test("one finding longer than the notice allows is cut with an ellipsis, so it cannot swamp the correction", async () => {
  // The citation is as long as one can be (500 characters) and lacks its method.
  const long = "[cite artifact=kred_reference sha256=" + "ab".repeat(8) + " row=" + "r".repeat(430) + " field=x]";
  let seen = "";
  let count = 0;
  const { runtime } = harness((url, options) => { count++; seen = JSON.parse(options.body).messages.at(-1).content; return reply({ reasoning: count === 1 ? "The value " + long : "None." }); });
  await runtime.chat({ message: "Give it.", model_config: config() });
  const line = seen.split("\n").find((entry) => entry.startsWith("- [cite"));
  assert.ok(line, "the finding is passed on");
  assert.equal(line.length, 2 + 400, "two for the dash, then at most 400 characters");
  assert.ok(line.endsWith("…"));
  assert.match(line, /^- \[cite artifact=kred_reference sha256=/, "it is still the start of the guard's own sentence");
});

test("a number written twice without a citation is listed once in what the model is told, and counted twice in the summary", async () => {
  let seen = "";
  let count = 0;
  const { runtime } = harness((url, options) => { count++; seen = JSON.parse(options.body).messages.at(-1).content; return reply({ reasoning: count === 1 ? "It is 3.4 Å here and 3.4 Å there." : "None." }); });
  await runtime.chat({ message: "Distance?", model_config: config() });
  assert.equal(seen.split("\n").filter((line) => line.startsWith("- 3.4 Å:")).length, 1);
  assert.match(seen, /2 uncited/);
});

test("the correction names the citation that was wrong, so a model can write the right one", async () => {
  const sent = [];
  const { runtime } = harness((url, options) => {
    sent.push(JSON.parse(options.body).messages);
    if (sent.length === 1) return reply({ tool_calls: [{ interface: "reference_summary", arguments: {} }] });
    if (sent.length === 2) {
      const cite = JSON.parse(sent[1].at(-1).content.slice("Tool results:\n".length))[0].value.cite;
      return reply({ reasoning: `Counts: 5 records [cite artifact=${cite.artifact} sha256=${cite.sha256} row=${cite.row} field=model.counts.kinetic_records method=read].` });
    }
    return reply({ reasoning: "I cannot state a count." });
  });
  const result = await runtime.chat({ message: "How many records?", model_config: config() });
  assert.equal(result.completion_verified, true);
  assert.match(sent[2].at(-1).content, /there is no field “model\.counts\.kinetic_records”/);
  assert.equal(result.transcript.guard_corrections, 1);
});

test("failed model requests keep completed tool evidence and scrub literal and JSON-escaped keys", async () => {
  const specialKey = 'fake-quote"slash\\browser-key';
  let count = 0;
  const { runtime } = harness(() => count++ === 0 ? reply({ tool_calls: [{ interface: "reference_summary", arguments: {} }] }) : new Response(JSON.stringify({ error: specialKey }), { status: 401 }));
  await assert.rejects(runtime.chat({ message: "Read the references.", model_config: config({ api_key: specialKey }) }), (error) => {
    assert.equal(error.status, 401);
    assert.equal(error.data.completion_verified, false);
    assert.equal(error.data.transcript.tool_calls_made, 1);
    assert.equal(error.data.transcript.turns[0].results[0].ok, true);
    assert.ok(error.data.transcript.turns[1].provider_error);
    assert.equal(error.data.transcript.answer, "");
    assert.ok(!JSON.stringify(error.data).includes(specialKey));
    assert.ok(!JSON.stringify(error.data).includes(JSON.stringify(specialKey).slice(1, -1)));
    assert.match(error.message, /credential redacted/);
    return true;
  });
});

test("success answers, user text, progress and transcripts do not expose the supplied key", async () => {
  const specialKey = 'fake-quote"slash\\browser-key';
  const escaped = JSON.stringify(specialKey).slice(1, -1);
  const progress = [];
  const { runtime } = harness(() => reply({ reasoning: "Credential echoes: " + specialKey + " and " + escaped }));
  const result = await runtime.chat({ message: "Echo " + specialKey, model_config: config({ api_key: specialKey }), onProgress: (text) => progress.push(text) });
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes(specialKey));
  assert.ok(!serialized.includes(escaped));
  assert.match(result.answer, /credential redacted/);
  assert.ok(progress.every((text) => !text.includes(specialKey)));
});

test("malformed agent output, empty answers and truncated provider responses never claim completion", async (parent) => {
  for (const turn of ["plain text", '{"questions":', ["Which enzyme?"], { reasoning: null }, { questions: "Which enzyme?" }, { reasoning: "Ignored null questions", questions: null }, { reasoning: "Ignored null calls", tool_calls: null }, { tool_calls: [{ interface: "kinetic_record", arguments: [] }] }, { answer: "unsupported" }, { reasoning: "" }]) {
    await parent.test(JSON.stringify(turn), async () => {
      const { runtime } = harness(() => reply(turn));
      await assert.rejects(runtime.chat({ message: "Can you inspect this?", model_config: config() }), (error) => {
        assert.equal(error.data.completion_verified, false);
        assert.equal(error.data.transcript.answer, "");
        return true;
      });
    });
  }
  for (const [provider, protocol, finish] of [["minimax", "openai_chat", "length"], ["anthropic", "anthropic_messages", "max_tokens"]]) {
    const { runtime } = harness(() => reply({ reasoning: "partial" }, { anthropic: protocol === "anthropic_messages", finish }));
    await assert.rejects(runtime.chat({ message: "Inspect evidence.", model_config: config({ provider, protocol }) }), /token limit/);
  }
});

test("explicit per-turn and total call limits stop the tools, and the model is asked to answer from what it gathered", async () => {
  const bodies = [];
  let serial = 0;
  const { runtime } = harness((url, options) => {
    const body = JSON.parse(options.body);
    bodies.push(body);
    if (/cannot run any more tool calls/.test(body.messages.at(-1).content)) return reply({ reasoning: "Twenty sums were run; none of them gives a kcat." });
    return reply({ reasoning: "Still reading evidence.", tool_calls: Array.from({ length: 8 }, () => ({ interface: "calculate", arguments: { expression: "1+" + serial++ } })) });
  });
  const result = await runtime.chat({ message: "Inspect evidence.", model_config: config(), limits: { max_turns: 6, max_calls_per_turn: 4, max_calls_total: 20 } });
  const transcript = result.transcript;
  assert.equal(result.completion_verified, true);
  assert.equal(result.answer, "Twenty sums were run; none of them gives a kcat.");
  assert.equal(transcript.tool_calls_made, 20);
  assert.equal(bodies.length, 6, "five turns of tools, then the request for the answer");
  assert.deepEqual(plain(transcript.turns.map((turn) => turn.results?.length)), [4, 4, 4, 4, 4, null]);
  assert.ok(transcript.turns.slice(0, 5).every((turn) => turn.clipped === "Only the first 4 of 8 tool calls were executed: the per-turn limit of 4 tool calls was reached."));
  assert.equal(transcript.wrapped_up, "the total limit of 20 tool calls was reached");
  assert.equal(transcript.stopped_because, "the agent stopped running tools (the total limit of 20 tool calls was reached) and the model answered from the evidence gathered up to then");
  assert.deepEqual(plain(transcript.limits), { max_turns: 6, max_calls_per_turn: 4, max_calls_total: 20, max_result_bytes: 8000, max_wall_seconds: 900, max_corrections: 2 });
  assert.match(bodies[1].messages.at(-1).content, /only the first 4 of your 8 tool calls were run, because the per-turn limit of 4 tool calls was reached\. The others were not run/, "the model is told which of its calls did not run");
  assert.match(bodies[5].messages.at(-1).content, /cannot run any more tool calls in this run: the total limit of 20 tool calls was reached\. Do not request tools\. Answer now, from the tool results above/);
  assert.match(transcript.caveat, /The run was stopped before the model chose to answer \(the total limit of 20 tool calls was reached\), so the answer was written from the 20 tool results gathered up to then, and no further tool call was run for it\./);
});

test("a total limit reached in the middle of a turn runs no further call of that turn", async () => {
  const bodies = [];
  let serial = 0;
  const { runtime } = harness((url, options) => {
    const body = JSON.parse(options.body);
    bodies.push(body);
    if (/cannot run any more tool calls/.test(body.messages.at(-1).content)) return reply({ reasoning: "Five sums were run." });
    return reply({ tool_calls: Array.from({ length: 4 }, () => ({ interface: "calculate", arguments: { expression: "1+" + serial++ } })) });
  });
  const result = await runtime.chat({ message: "Inspect evidence.", model_config: config(), limits: { max_calls_total: 5 } });
  const turns = result.transcript.turns;
  assert.deepEqual(plain(turns.map((turn) => turn.results?.length)), [4, 1, null]);
  assert.equal(turns[0].clipped, undefined);
  assert.equal(turns[1].clipped, "Only the first 1 of 4 tool calls were executed: the total limit of 5 tool calls was reached.");
  assert.equal(result.transcript.tool_calls_made, 5);
  const told = bodies[2].messages.at(-1).content;
  assert.match(told, /only the first 1 of your 4 tool calls was run, because the total limit of 5 tool calls was reached/);
  assert.match(told, /cannot run any more tool calls in this run: the total limit of 5 tool calls was reached/);
});

test("an explicit turn limit stops the tools after that many turns, and oversized values are bounded before each request", async () => {
  let requests = 0;
  const { runtime } = harness((url, options) => {
    requests++;
    const last = JSON.parse(options.body).messages.at(-1).content;
    if (requests > 1) {
      const result = JSON.parse(last.slice("Tool results:\n".length).split("\n\n")[0])[0];
      assert.equal(result.truncated, true);
      assert.ok(new TextEncoder().encode(JSON.stringify(result.value)).length <= 8000);
    }
    return /cannot run any more tool calls/.test(last) ? reply({ reasoning: "Six results came back, each cut short." }) : reply({ tool_calls: [{ interface: "calculate", arguments: { expression: "1+" + requests } }] });
  }, { changeTools: (tools) => ({ ...tools, execute: async (call) => ({ tool: call.interface, arguments: call.arguments, rationale: "", ok: true, value: "文".repeat(10000), truncated: false, elapsed_ms: 0 }) }) });
  const result = await runtime.chat({ message: "Inspect evidence.", model_config: config(), limits: { max_turns: 6 } });
  assert.equal(requests, 7, "six turns, then the request for the answer");
  assert.equal(result.transcript.tool_calls_made, 6);
  assert.equal(result.transcript.wrapped_up, "the turn limit of 6 was reached");
});

test("cancellation aborts the direct fetch and keeps preceding real tool results", async () => {
  const controller = new AbortController();
  let requests = 0;
  let observedSignal;
  const { runtime } = harness((url, options) => {
    if (++requests === 1) return reply({ tool_calls: [{ interface: "reference_summary", arguments: {} }] });
    observedSignal = options.signal;
    queueMicrotask(() => controller.abort());
    return new Promise((resolve, reject) => options.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true }));
  });
  await assert.rejects(runtime.chat({ message: "Inspect evidence.", model_config: config(), signal: controller.signal }), (error) => {
    assert.match(error.message, /Request cancelled/);
    assert.equal(observedSignal.aborted, true);
    assert.equal(error.data.transcript.tool_calls_made, 1);
    assert.equal(error.data.transcript.turns[0].results[0].ok, true);
    assert.equal(error.data.completion_verified, false);
    return true;
  });
  assert.equal(requests, 2);
});

test("cancellation stops waiting for local asynchronous work before another model request", async () => {
  const controller = new AbortController();
  let requests = 0;
  const { runtime } = harness(() => { requests++; return reply({ tool_calls: [{ interface: "calculate", arguments: { expression: "2 + 3" } }] }); }, {
    changeTools: (tools) => ({ ...tools, execute: () => { queueMicrotask(() => controller.abort()); return new Promise(() => {}); } }),
  });
  await assert.rejects(runtime.chat({ message: "Compute using the local tool.", model_config: config(), signal: controller.signal }), /Request cancelled/);
  assert.equal(requests, 1);
});

test("a silent provider and the total wall clock both abort, without retries", async (parent) => {
  for (const total of [false, true]) {
    await parent.test(total ? "total wall clock, and the time allowed for an answer after it" : "provider silence", async () => {
      let requests = 0;
      // The run's time, then the time allowed for an answer after it, then the
      // provider's silence: in that order when the whole run is what is tested.
      const { runtime, scheduled } = harness((url, options) => {
        requests++;
        return new Promise((resolve, reject) => options.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true }));
      }, { timers: (delay) => (delay === 900000 ? (total ? 10 : 400) : delay === 300000 ? (total ? 40 : 400) : total ? 200 : 10) });
      await assert.rejects(runtime.chat({ message: "Inspect evidence.", model_config: config() }),
        total ? /900 s wall-clock limit was reached, and the 300 s allowed after it for an answer ran out/ : /stopped sending data for 120 s/);
      assert.equal(requests, 1);
      assert.ok(scheduled.includes(120000), "the silence ceiling is armed");
      assert.ok(scheduled.includes(900000), "and so is the whole-run ceiling");
      assert.equal(scheduled.includes(300000), total, "the time for an answer is armed only once the run's own time has passed");
    });
  }
});

// ---------------------------------------------------------------------------
// Streaming. The reply arrives as it is written, which is what lets the page
// ask for an answer of any length: a long answer is a long stream of bytes
// rather than a long silence. These pin that the stream is asked for, that the
// answer is reassembled exactly, that thinking never reaches the answer, and
// that every check the non-streaming reply had still applies.
const sse = (events, { type = "text/event-stream" } = {}) => new Response(
  events.map((event) => "data: " + (typeof event === "string" ? event : JSON.stringify(event)) + "\n\n").join("") + "data: [DONE]\n\n",
  { headers: { "Content-Type": type } });
// The same events, delivered one chunk at a time as a real stream is.
const sseStream = (events) => new Response(new ReadableStream({
  async start(controller) {
    const encoder = new TextEncoder();
    for (const event of events) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      controller.enqueue(encoder.encode("data: " + (typeof event === "string" ? event : JSON.stringify(event)) + "\n\n"));
    }
    controller.enqueue(encoder.encode("data: [DONE]\n\n"));
    controller.close();
  },
}), { headers: { "Content-Type": "text/event-stream" } });
const chatChunks = (text, { finish = "stop", thinking = "" } = {}) => [
  ...(thinking ? [{ choices: [{ delta: { reasoning_content: thinking } }] }] : []),
  ...[...text].map((character) => ({ choices: [{ delta: { content: character } }] })),
  { choices: [{ delta: {}, finish_reason: finish }] },
];
const messageChunks = (text, { stop = "end_turn", thinking = "" } = {}) => [
  { type: "message_start", message: { id: "msg_test" } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  ...(thinking ? [{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking } }] : []),
  ...[...text].map((character) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: character } })),
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: stop } },
  { type: "message_stop" },
];

test("every request asks to be streamed, in both wire formats", async (parent) => {
  for (const [provider, protocol] of [["minimax", "openai_chat"], ["minimax_cn", "openai_chat"], ["openai", "openai_chat"], ["anthropic", "anthropic_messages"]]) {
    await parent.test(provider, async () => {
      const answer = JSON.stringify({ reasoning: "Ready to inspect the reference evidence." });
      const { runtime, calls } = harness(() => sse(protocol === "anthropic_messages" ? messageChunks(answer) : chatChunks(answer)));
      const result = await runtime.chat({ message: "Can you inspect enzyme evidence?", model_config: config({ provider, protocol, ...(protocol === "anthropic_messages" ? { api_url: "https://api.anthropic.com/v1/messages" } : {}) }) });
      assert.equal(result.completion_verified, true);
      assert.equal(result.answer, "Ready to inspect the reference evidence.", "the stream was reassembled exactly");
      assert.equal(sent(calls)[0].stream, true);
    });
  }
});

test("thinking that streams beside the answer never becomes the answer", async (parent) => {
  const answer = JSON.stringify({ reasoning: "Ready to inspect the reference evidence." });
  const leak = "PRIVATE CHAIN OF THOUGHT";
  for (const [provider, protocol, events] of [
    ["minimax", "openai_chat", chatChunks(answer, { thinking: leak })],
    ["anthropic", "anthropic_messages", messageChunks(answer, { thinking: leak })],
  ]) {
    await parent.test(provider, async () => {
      const { runtime } = harness(() => sse(events));
      const result = await runtime.chat({ message: "Can you inspect enzyme evidence?", model_config: config({ provider, protocol, ...(protocol === "anthropic_messages" ? { api_url: "https://api.anthropic.com/v1/messages" } : {}) }) });
      assert.equal(result.answer, "Ready to inspect the reference evidence.");
      assert.ok(!JSON.stringify(result).includes(leak), "the thinking channel stayed out of the answer and the transcript");
    });
  }
});

test("a truncated stream is reported as truncated, never shown as a whole answer", async (parent) => {
  for (const [provider, protocol, events] of [
    ["minimax", "openai_chat", chatChunks('{"reasoning": "Half an ans', { finish: "length" })],
    ["anthropic", "anthropic_messages", messageChunks('{"reasoning": "Half an ans', { stop: "max_tokens" })],
  ]) {
    await parent.test(provider, async () => {
      const { runtime } = harness(() => sse(events));
      await assert.rejects(runtime.chat({ message: "Can you inspect enzyme evidence?", model_config: config({ provider, protocol, ...(protocol === "anthropic_messages" ? { api_url: "https://api.anthropic.com/v1/messages" } : {}) }) }),
        /output token limit/);
    });
  }
});

test("an error the provider sends inside a 200 stream is surfaced, not parsed as an answer", async (parent) => {
  for (const [name, events] of [
    ["an error event", [{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }]],
    ["a legacy base_resp", [{ base_resp: { status_code: 1008, status_msg: "insufficient balance" } }]],
  ]) {
    await parent.test(name, async () => {
      const { runtime } = harness(() => sse(events));
      await assert.rejects(runtime.chat({ message: "Can you inspect enzyme evidence?", model_config: config({ provider: "minimax" }) }),
        /provider returned an error/);
    });
  }
});

test("a gateway that will not stream is obeyed: the field is dropped and the reply read whole", async () => {
  let seen = 0;
  const { runtime, calls } = harness((url, options) => {
    seen += 1;
    const body = JSON.parse(options.body);
    if (body.stream) return refusal("Unrecognized request argument supplied: stream");
    return reply({ reasoning: "Ready to inspect the reference evidence." });
  });
  const result = await runtime.chat({ message: "Can you inspect enzyme evidence?", model_config: config({ provider: "minimax" }) });
  assert.equal(result.completion_verified, true, "the question is answered without streaming");
  const bodies = sent(calls);
  assert.equal(bodies[0].stream, true);
  assert.equal(bodies[1].stream, undefined, "the field it refused is gone");
  assert.match(result.transcript.caveat, /dropped stream/);
});

test("a reply that ignores the streaming request and answers whole is still read", async () => {
  // Asking to stream is not the same as being streamed. A service may accept
  // the field and send one JSON object anyway; that is a valid reply.
  const { runtime } = harness(() => reply({ reasoning: "Ready to inspect the reference evidence." }));
  const result = await runtime.chat({ message: "Can you inspect enzyme evidence?", model_config: config({ provider: "minimax" }) });
  assert.equal(result.completion_verified, true);
  assert.equal(result.answer, "Ready to inspect the reference evidence.");
});

test("a stream that ends with nothing in it is a failure, not an empty answer", async () => {
  const { runtime } = harness(() => sse([]));
  await assert.rejects(runtime.chat({ message: "Can you inspect enzyme evidence?", model_config: config({ provider: "minimax" }) }),
    /unreadable JSON|no final message content|has no choices/);
});

test("the page says what is arriving while it arrives", async () => {
  const answer = JSON.stringify({ reasoning: "Ready to inspect the reference evidence." });
  const notes = [];
  // Delivered chunk by chunk, so the page is seen reporting the think before
  // any answer text exists -- which is the moment that used to look like a hang.
  const { runtime } = harness(() => sseStream(chatChunks(answer, { thinking: "deliberating" })));
  await runtime.chat({ message: "Can you inspect enzyme evidence?", model_config: config({ provider: "minimax" }), onProgress: (text) => notes.push(text) });
  assert.ok(notes.some((note) => /The model is thinking…/.test(note)), "a long think reads as work, not as a hang: " + JSON.stringify(notes));
  assert.ok(notes.some((note) => /Receiving the answer from minimax…/.test(note)), "and the answer is reported as it lands");
});

test("a provider that keeps sending is never ended for being slow", async () => {
  // The bug this replaces: a fixed ceiling on the whole request ended a
  // reasoning model that was still answering. The ceiling is on silence now,
  // so a stream that keeps arriving outlives it however long the answer takes.
  let armed = [];
  const { runtime } = harness((url, options) => {
    if (url === "./reference-data.json") return undefined;
    const body = new ReadableStream({
      async start(controller) {
        const encoder = new TextEncoder();
        // Twelve chunks, each landing after the silence ceiling would have
        // fired had it not been restarted by the one before it.
        for (let i = 0; i < 12; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 1));
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"word "}}]}\n\n'));
        }
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"' + JSON.stringify({ reasoning: "Ready to inspect the reference evidence." }).replace(/"/g, '\\"') + '"}}]}\n\n'));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  }, { timers: (delay) => { armed.push(delay); return delay === 120000 ? 3 : delay; } });
  // Each chunk restarts the ceiling, so the run reaches the provider's own end
  // rather than being cut off part way.
  const result = await runtime.chat({ message: "Can you inspect enzyme evidence?", model_config: config() }).catch((error) => error);
  assert.ok(armed.filter((delay) => delay === 120000).length > 1, "the ceiling was restarted, not set once");
  assert.ok(!(result instanceof Error) || !/stopped sending data/.test(result.message),
    "a provider that kept sending was not ended for silence: " + (result.message || ""));
});

test("CORS, redirects and oversized API responses produce actionable failures, never proxies or retries", async (parent) => {
  for (const [name, provider, expected] of [
    ["CORS", () => { throw new TypeError("Network fetch failed"); }, /CORS.*CORS-enabled API URL.*Backend mode/],
    ["redirect", () => new Response(null, { status: 302 }), /redirected/],
    // Every request is streamed, and a streamed reply is many small events
    // around a long stretch of thinking, so it has the room the Python backend
    // gives one (16 MiB). One byte past that is refused, declared or not.
    ["size cap", () => new Response("unused", { headers: { "Content-Length": "16777217" } }), /size limit/],
    ["stream size cap", () => new Response("x".repeat(16777217)), /size limit/],
  ]) {
    await parent.test(name, async () => {
      const { runtime, calls } = harness(provider);
      await assert.rejects(runtime.chat({ message: "Inspect evidence.", model_config: config() }), expected);
      assert.equal(calls.filter((entry) => entry.url !== "./reference-data.json").length, 1);
      assert.ok(calls.every((entry) => entry.options.mode !== "no-cors"));
    });
  }
});

test("a long run stays inside the provider's request size limit by leaving older results out of what is sent, and the record keeps them all", async () => {
  const bodies = [];
  const { runtime } = harness((url, options) => {
    bodies.push({ size: new TextEncoder().encode(options.body).length, messages: JSON.parse(options.body).messages });
    return bodies.length <= 12
      ? reply({ reasoning: "Reading more.", tool_calls: Array.from({ length: 4 }, (_, at) => ({ interface: "calculate", arguments: { expression: "1+" + bodies.length + at } })) })
      : reply({ reasoning: "Nothing in the results gives a kcat." });
  }, { changeTools: (tools) => ({ ...tools, execute: async (call) => ({ tool: call.interface, arguments: call.arguments, rationale: "", ok: true, value: "x".repeat(7900), truncated: false, elapsed_ms: 0 }) }) });
  const result = await runtime.chat({ message: "x".repeat(8000), history: [{ role: "user", content: "x".repeat(8000) }], model_config: config() });
  assert.equal(result.completion_verified, true);
  assert.equal(bodies.length, 13);
  assert.ok(Math.max(...bodies.map((body) => body.size)) <= 262144, "no request went over the limit");
  assert.ok(bodies.slice(0, 4).every((body) => !body.messages.some((message) => message.content.includes("left out of the conversation"))), "nothing is left out while it all fits");
  const last = bodies[12].messages.filter((message) => message.content.startsWith("Tool results:\n"));
  assert.equal(last.length, 12);
  const stubbed = last.filter((message) => message.content.includes("left out of the conversation"));
  assert.ok(stubbed.length > 0 && stubbed.length < 12, "some results were left out, not all");
  assert.ok(last.slice(0, stubbed.length).every((message) => message.content.includes("left out of the conversation")), "the oldest go first");
  assert.ok(last.at(-1).content.includes("x".repeat(7900)), "the newest results are sent in full");
  const stub = JSON.parse(last[0].content.slice("Tool results:\n".length))[0];
  assert.deepEqual(plain(Object.keys(stub).sort()), ["arguments", "elapsed_ms", "ok", "rationale", "tool", "truncated", "value"]);
  assert.equal(stub.tool, "calculate");
  assert.equal(stub.value.bytes, 7902);
  assert.match(stub.value.left_out, /Call the tool again, with narrower arguments/);
  const transcript = result.transcript;
  assert.ok(transcript.context_compacted.results >= stubbed.length * 4);
  assert.equal(transcript.context_compacted.request_limit_bytes, 262144);
  assert.deepEqual(plain(transcript.turns[0].left_out), ["results"]);
  assert.ok(transcript.turns.slice(0, 12).every((turn) => turn.results.every((one) => one.value === "x".repeat(7900))), "the record keeps every value in full");
  assert.match(transcript.caveat, /To keep each request inside the provider’s size limit \(256 KiB\), the values of \d+ older tool results were left out of what the model was sent on later turns, and it was told so\. The trace keeps every value in full\./);
});

test("when leaving results out is not enough, the model's own older turns go next and the newest turn last, and the record keeps its words", async () => {
  const bodies = [];
  const thinking = "thinking ".repeat(1400);
  const { runtime } = harness((url, options) => {
    bodies.push({ size: new TextEncoder().encode(options.body).length, messages: JSON.parse(options.body).messages });
    return bodies.length <= 24
      ? reply({ reasoning: thinking + bodies.length, tool_calls: [{ interface: "calculate", arguments: { expression: "1+" + bodies.length } }] })
      : reply({ reasoning: "Nothing in the results gives a kcat." });
  }, { changeTools: (tools) => ({ ...tools, execute: async (call) => ({ tool: call.interface, arguments: call.arguments, rationale: "", ok: true, value: "x".repeat(7900), truncated: false, elapsed_ms: 0 }) }) });
  const result = await runtime.chat({ message: "Inspect evidence.", model_config: config() });
  assert.equal(result.completion_verified, true);
  assert.equal(result.answer, "Nothing in the results gives a kcat.");
  assert.ok(Math.max(...bodies.map((body) => body.size)) <= 262144, "no request went over the limit");
  const turns = bodies.at(-1).messages.filter((message) => message.role === "assistant");
  assert.equal(turns.length, 24);
  const stubs = turns.filter((message) => message.content.includes("left out of the conversation"));
  assert.ok(stubs.length > 0 && stubs.length < 24, "some turns were left out, not all");
  assert.ok(turns.slice(0, stubs.length).every((message) => message.content.includes("left out of the conversation")), "the oldest go first");
  const stub = JSON.parse(turns[0].content);
  assert.deepEqual(plain(Object.keys(stub).sort()), ["asked_for", "left_out"]);
  assert.deepEqual(plain(stub.asked_for), ["calculate"], "what it asked for is kept");
  assert.match(stub.left_out, /Call the tool again, with narrower arguments/);
  assert.ok(turns.at(-1).content.includes(thinking), "the newest turn is sent in full");
  const transcript = result.transcript;
  assert.equal(transcript.context_compacted.turns, stubs.length);
  assert.deepEqual(plain(transcript.turns[0].left_out), ["results", "turn"], "results go before turns");
  assert.ok(transcript.turns[0].reasoning.startsWith(thinking), "the record keeps the model's words in full");
  assert.ok(!transcript.turns.at(-2).left_out, "a turn that was sent in full is not marked");
  assert.match(transcript.caveat, /older turns of the model’s own were left out of what the model was sent on later turns, and it was told so/);
});

test("parallel browser chats keep model credentials and calculation state isolated", async () => {
  const pairs = [];
  const { runtime } = harness((url, options) => {
    const model = JSON.parse(options.body).model;
    const credential = options.headers.Authorization.slice("Bearer ".length);
    pairs.push([model, credential]);
    return reply({ reasoning: "Credential echo: " + credential });
  });
  const selected = [config({ model: "model-alpha", api_key: "fake-secret-alpha" }), config({ model: "model-beta", api_key: "fake-secret-beta" })];
  const results = await Promise.all(selected.map((model_config) => runtime.chat({ message: "Inspect evidence.", model_config })));
  assert.deepEqual(pairs.sort(), selected.map((value) => [value.model, value.api_key]).sort());
  results.forEach((result, index) => {
    assert.equal(result.model_config.model, selected[index].model);
    assert.ok(!JSON.stringify(result).includes(selected[index].api_key));
    assert.match(result.answer, /credential redacted/);
  });
});

test("invalid model settings, secret-bearing URLs and oversized history are refused before any network request", async (parent) => {
  for (const changes of [{ api_url: "http://provider.example/v1/messages" }, { api_url: "https://user:password@provider.example/v1/messages" }, { api_url: "https://provider.example/" }, { api_url: "https://provider.example/v1/messages?key=secret" }, { api_url: "https://provider.example/v1/messages#fragment" }, { api_url: "https://provider.example/" + key }, { protocol: "unsupported" }, { provider: "anthropic", protocol: "openai_chat" }, { api_key: "key\nHeader: injection" }, { model: "" }]) {
    await parent.test(JSON.stringify(changes), async () => {
      const { runtime, calls } = harness(() => reply({ reasoning: "unused" }));
      await assert.rejects(runtime.chat({ message: "Inspect evidence.", model_config: config(changes) }));
      assert.equal(calls.length, 0);
    });
  }
  const { runtime, calls } = harness(() => reply({ reasoning: "unused" }));
  await assert.rejects(runtime.chat({ message: "Inspect evidence.", history: Array.from({ length: 4 }, () => ({ role: "user", content: "x".repeat(8000) })), model_config: config() }), /input limits/);
  assert.equal(calls.length, 0);
  const percentKey = 'fake-quote"slash\\browser-key';
  const encoded = encodeURIComponent(percentKey).replace(/%[A-F0-9]{2}/g, (match) => match.toLowerCase());
  await assert.rejects(runtime.chat({ message: "Inspect evidence.", model_config: config({ api_key: percentKey, api_url: "https://provider.example/" + encoded }) }), /never in the API URL/);
  assert.equal(calls.length, 0);
});

// A 401 is what a deliberately invalid key is meant to earn. The notice has to
// say so, because the provider's own words for it read like a missing header.
test("connection test: a rejected placeholder key is reported as the test passing, not as a failure", async () => {
  for (const status of [401, 403]) {
    const { runtime } = harness(() => json({ base_resp: { status_code: 1004,
      status_msg: "login fail: Please carry the API secret key in the 'Authorization' field of the request header" } }, status));
    const result = await runtime.testConnection({ api_url: "https://api.minimax.io/v1/chat/completions", protocol: "openai_chat" });
    assert.equal(result.verdict, "reachable", "still the green verdict");
    assert.match(result.summary, /^Connection test passed\./, "the first words say it passed");
    assert.match(result.summary, new RegExp("HTTP " + status), "and still name the status");
    assert.match(result.summary, /expected answer to the deliberately invalid key/);
    assert.match(result.advice, /Nothing is missing from the request/);
    assert.match(result.advice, /said of that placeholder key/, "the provider's words are attributed to the placeholder");
    assert.match(result.advice, /login fail/, "and are still quoted in full");
    // The old wording read as a failure; it must not be what a 401 shows.
    assert.doesNotMatch(result.advice, /was not expected to work/);
  }
  // Any other answered status keeps the general wording.
  const { runtime } = harness(() => json({}, 200));
  const ok = await runtime.testConnection({ api_url: "https://provider.example/v1/chat/completions", protocol: "openai_chat" });
  assert.match(ok.advice, /The placeholder key was not expected to work/);
  assert.doesNotMatch(ok.summary, /Connection test passed/);
});

// ---- doing what the provider's refusal asks for ---------------------------
// Every provider here refuses a first request that another provider requires,
// and each says in its own words what to change. These pin that the change is
// made, that it is made once, that it is reported, and that nothing else moves.
const refusal = (message, { anthropic = false } = {}) => new Response(JSON.stringify(
  anthropic ? { type: "error", error: { type: "invalid_request_error", message } } : { error: { message, type: "invalid_request_error", code: "unsupported_parameter" } }),
  { status: 400, headers: { "Content-Type": "application/json" } });
const sent = (calls) => calls.filter((entry) => entry.url !== "./reference-data.json").map((entry) => JSON.parse(entry.options.body));

test("a service that requires the limit its own format calls optional is given one", async () => {
  let seen = 0;
  const { runtime, calls } = harness(() => {
    seen += 1;
    return seen === 1
      ? refusal("Missing required parameter: 'max_tokens'.")
      : reply({ reasoning: "Ready to inspect the reference evidence." });
  });
  const result = await runtime.chat({ message: "Can you inspect enzyme evidence?", model_config: config({ provider: "openai" }) });
  assert.equal(result.completion_verified, true, "the question is answered after the service is obeyed");
  const bodies = sent(calls);
  assert.equal(bodies.length, 2, "exactly one corrected request");
  assert.equal(bodies[0].max_tokens, undefined, "nothing is sent until the service asks");
  assert.equal(bodies[0].max_completion_tokens, undefined);
  assert.equal(bodies[1].max_tokens, 8192, "and then only an opening ask");
  assert.deepEqual(bodies[0].messages, bodies[1].messages, "the question and instructions are untouched");
  assert.match(result.transcript.caveat, /refused the first request and named what to change/);
  assert.match(result.transcript.caveat, /requires/);
  assert.equal(result.transcript.provider_adaptations.length, 1);
});

test("a provider that asks for max_completion_tokens is given it, once, and the swap is reported", async () => {
  // Both halves in the order they really happen: the request carries no limit,
  // a gateway demands one, and the model then names the other field for it.
  let seen = 0;
  const { runtime, calls } = harness(() => {
    seen += 1;
    if (seen === 1) return refusal("Missing required parameter: 'max_tokens'.");
    if (seen === 2) return refusal("Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.");
    return reply({ reasoning: "Ready to inspect the reference evidence." });
  });
  const result = await runtime.chat({ message: "Can you inspect enzyme evidence?", model_config: config({ provider: "openai" }) });
  assert.equal(result.completion_verified, true, "the question is answered after the provider is obeyed");
  const bodies = sent(calls);
  assert.equal(bodies.length, 3, "one request per named change, and no more");
  assert.equal(bodies[1].max_tokens, 8192);
  assert.equal(bodies[1].max_completion_tokens, undefined);
  assert.equal(bodies[2].max_completion_tokens, 8192, "the limit moved to the field it named");
  assert.equal(bodies[2].max_tokens, undefined, "and the refused field is gone");
  assert.deepEqual(bodies[0].messages, bodies[2].messages, "the question and instructions are untouched");
  assert.match(result.transcript.caveat, /sent the output limit as max_completion_tokens/);
  assert.equal(result.transcript.provider_adaptations.length, 2);
});

test("a model that caps its output below the asked-for limit is retried at the ceiling it stated", async () => {
  let seen = 0;
  const { runtime, calls } = harness(() => {
    seen += 1;
    return seen === 1
      ? refusal("max_tokens: 8192 > 4096, which is the maximum allowed number of output tokens for claude-3-haiku-20240307", { anthropic: true })
      : reply({ reasoning: "Ready to inspect the reference evidence." }, { anthropic: true });
  });
  const result = await runtime.chat({ message: "Can you inspect enzyme evidence?", model_config: config({ provider: "anthropic", protocol: "anthropic_messages", api_url: "https://api.anthropic.com/v1/messages" }) });
  assert.equal(result.completion_verified, true);
  const bodies = sent(calls);
  assert.equal(bodies[0].max_tokens, 8192);
  assert.equal(bodies[1].max_tokens, 4096, "the ceiling the provider stated, not a guess");
  assert.equal(bodies[1].system, bodies[0].system, "the system prompt still travels as Anthropic takes it");
  assert.match(result.transcript.caveat, /lowered max_tokens from 8192 to 4096/);
});

test("a model with no system role keeps its instructions, moved into the first user message", async () => {
  let seen = 0;
  const { runtime, calls } = harness(() => {
    seen += 1;
    if (seen === 1) return refusal("Missing required parameter: 'max_tokens'.");
    if (seen === 2) return refusal("Unsupported value: 'messages[0].role' does not support 'system' with this model.");
    return reply({ reasoning: "Ready to inspect the reference evidence." });
  });
  const result = await runtime.chat({ message: "Can you inspect enzyme evidence?", model_config: config({ provider: "openai" }) });
  assert.equal(result.completion_verified, true, "two refusals in a row are both answered");
  const bodies = sent(calls);
  assert.equal(bodies.length, 3);
  assert.equal(bodies[2].messages.some((item) => item.role === "system"), false, "no system role is left");
  const folded = bodies[2].messages[0];
  assert.equal(folded.role, "user");
  assert.ok(folded.content.includes(bodies[0].messages[0].content), "the whole system prompt survives the move");
  assert.ok(folded.content.includes("Can you inspect enzyme evidence?"), "and the question is still after it");
  assert.equal(result.transcript.provider_adaptations.length, 2);
});

test("an extra a gateway does not know is dropped by name, and only ours can be", async () => {
  let seen = 0;
  const { runtime, calls } = harness(() => {
    seen += 1;
    return seen === 1
      ? refusal("Unrecognized request argument supplied: reasoning_split")
      : reply({ reasoning: "Ready to inspect the reference evidence." });
  });
  const result = await runtime.chat({ message: "Can you inspect enzyme evidence?", model_config: config({ provider: "minimax" }) });
  assert.equal(result.completion_verified, true);
  const bodies = sent(calls);
  assert.equal(bodies[0].reasoning_split, true);
  assert.equal(bodies[1].reasoning_split, undefined);
  assert.equal(bodies[1].model, bodies[0].model, "the model is never dropped");
  assert.ok(Array.isArray(bodies[1].messages) && bodies[1].messages.length, "nor the messages");
  // A gateway that wants the legacy field gets it, the other way round: it
  // demands a limit, names the modern field, then refuses that one.
  let other = 0;
  const back = harness(() => {
    other += 1;
    if (other === 1) return refusal("Missing required parameter: 'max_completion_tokens'.");
    if (other === 2) return refusal("Unsupported parameter: 'max_completion_tokens'. This endpoint accepts 'max_tokens'.");
    return reply({ reasoning: "Ready to inspect the reference evidence." });
  });
  await back.runtime.chat({ message: "Can you inspect enzyme evidence?", model_config: config({ provider: "minimax" }) });
  const swapped = sent(back.calls);
  assert.equal(swapped[1].max_completion_tokens, 8192);
  assert.equal(swapped[2].max_tokens, 8192);
  assert.equal(swapped[2].max_completion_tokens, undefined);
});

test("a refusal that names nothing to change, and any status but 400, is raised as it stands", async () => {
  for (const [status, message, body] of [
    [400, "Your credit balance is too low to access the API.", 1],
    [401, "Incorrect API key provided.", 1],
    [404, "The model `nope` does not exist.", 1],
    [500, "Internal server error.", 1],
  ]) {
    const answered = new Response(JSON.stringify({ error: { message } }), { status, headers: { "Content-Type": "application/json" } });
    const { runtime, calls } = harness(() => answered.clone());
    const error = await runtime.chat({ message: "Can you inspect enzyme evidence?", model_config: config({ provider: "openai" }) }).catch((caught) => caught);
    assert.match(error.message, new RegExp("HTTP " + status), "the provider's own status is reported");
    assert.equal(sent(calls).length, body, "the request is sent once and not rewritten");
    assert.equal(error.data.transcript.provider_adaptations.length, 0, "nothing is claimed to have been adapted");
    assert.doesNotMatch(error.data.transcript.caveat, /named what to change/);
  }
  // A provider that keeps refusing is not retried forever. This one
  // contradicts whatever it was just sent, so obeying it never ends.
  const { runtime, calls } = harness((url, options) => {
    const body = JSON.parse(options.body);
    if (body.max_tokens !== undefined) return refusal("Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.");
    if (body.max_completion_tokens !== undefined) return refusal("Unsupported parameter: 'max_completion_tokens'. This endpoint accepts 'max_tokens'.");
    return refusal("Missing required parameter: 'max_tokens'.");
  });
  const stopped = await runtime.chat({ message: "Can you inspect enzyme evidence?", model_config: config({ provider: "openai" }) }).catch((caught) => caught);
  assert.ok(sent(calls).length <= 3, "bounded attempts, however often it asks");
  assert.match(stopped.message, /after it asked for, and was given/, "and the record says what it was given");
});

test("what one model asked for is remembered, so a conversation pays the refusal once", async () => {
  let refusals = 0;
  const { runtime, calls } = harness((url, options) => {
    const body = JSON.parse(options.body);
    // This gateway insists on a limit, however often it is asked.
    if (body.max_completion_tokens === undefined) {
      refusals += 1;
      return refusal("Missing required parameter: 'max_completion_tokens'.");
    }
    // Turn 1 calls a tool, turn 2 answers, so the model is called twice.
    const turns = sent(calls).filter((entry) => entry.max_completion_tokens !== undefined).length;
    return reply(turns <= 1
      ? { reasoning: "Reading the endpoint.", tool_calls: [{ interface: "activity_endpoint", arguments: { enzyme_id: "Ssal-KRED", substrate_id: "2a" }, rationale: "named in the question" }] }
      : { reasoning: "The stored endpoint is shown above exactly as the tool returned it." });
  });
  const result = await runtime.chat({ message: "Ssal-KRED on 2a?", model_config: config({ provider: "openai", model: "o4-mini" }) });
  assert.equal(result.completion_verified, true);
  assert.equal(result.transcript.turns.length, 2, "the agent took two turns");
  assert.equal(refusals, 1, "the second turn did not have to be refused again");
  const bodies = sent(calls);
  assert.equal(bodies.filter((entry) => entry.max_completion_tokens === undefined).length, 1, "only the very first request went without the field this gateway demands");
  assert.equal(result.transcript.provider_adaptations.length, 1, "and it is reported once, not once per turn");
});

// ---------------------------------------------------------------------------
// Open mode: the model's own knowledge, labelled as that and nothing else.
// ---------------------------------------------------------------------------

test("an open answer never opens the bundle, offers no tool and makes one request", async () => {
  const { runtime, calls } = harness(() => sse(chatChunks("Start from a short-chain dehydrogenase scaffold and vary the catalytic tetrad.")));
  const result = await runtime.openChat({ message: "Design a carbonyltransferase from the gut microbiota.", model_config: config() });
  assert.equal(result.completion_verified, true, "the selected API really answered");
  assert.equal(result.evidence_backed, false, "and the answer says what it does not rest on");
  assert.match(result.answer, /short-chain dehydrogenase/);
  assert.equal(calls.filter((entry) => entry.url === "./reference-data.json").length, 0, "the evidence bundle was never fetched");
  assert.equal(calls.length, 1, "exactly one provider request, with no tool loop");
  assert.equal(result.transcript.tools_offered.length, 0, "no tool was offered");
  assert.equal(result.transcript.tool_calls_made, 0);
  assert.equal(result.transcript.execution, "browser-open");
  assert.equal(result.transcript.evidence_backed, false);
  assert.equal(result.transcript.stopped_because, "the model answered in open mode, with no tool offered and no evidence consulted");
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.tools, undefined, "no tool schema was sent");
  assert.match(body.messages[0].content, /no access to E-Agent/, "the system prompt says it cannot look anything up");
  assert.match(body.messages[0].content, /Never present anything as E-Agent evidence/);
  assert.ok(!/Available tool interfaces/.test(body.messages[0].content), "and it carries none of the evidence-mode tool protocol");
});

test("an open answer is labelled as not evidence-backed in the words a reader sees", async () => {
  const { runtime } = harness(() => sse(chatChunks("A thiamine-dependent fold is the usual starting point.")));
  const result = await runtime.openChat({ message: "Where would you start?", model_config: config() });
  assert.match(result.transcript.caveat, /not evidence-backed/);
  assert.match(result.transcript.caveat, /reference bundle was never opened/);
  assert.match(result.transcript.caveat, /no citation or numeric check was run/);
  assert.match(result.transcript.caveat, /ask again with Send question/, "and it says where a sourced answer comes from");
  assert.match(result.transcript.citation_guard, /^not applied/);
  assert.match(result.transcript.citation_guard, /nothing to check it against/);
});

test("the citation guard refuses an uncited number in evidence mode and does not run in open mode", async () => {
  const unsourced = "Its kcat is 30 s-1 and its KM is 120 uM.";
  const evidence = harness(() => reply({ reasoning: unsourced }));
  await assert.rejects(evidence.runtime.chat({ message: "What is its kcat?", model_config: config() }), /numeric guard refused/);
  // The same sentence, asked for openly: it is answered, and the answer says in
  // its own record that nothing checked it. That is the whole trade.
  const open = harness(() => sse(chatChunks(unsourced)));
  const result = await open.runtime.openChat({ message: "Roughly what kcat would you expect?", model_config: config() });
  assert.equal(result.answer, unsourced, "no guard stood between the model and the reader");
  assert.equal(result.evidence_backed, false);
  assert.match(result.transcript.citation_guard, /not applied/);
  assert.equal(result.transcript.turns.length, 0, "and there is no turn record claiming a check happened");
});

test("open mode cannot run a tool even when the model asks for one in the agent protocol", async () => {
  const asked = JSON.stringify({ reasoning: "Reading the endpoint.", tool_calls: [{ interface: "activity_endpoint", arguments: { enzyme_id: "Ssal-KRED", substrate_id: "2a" } }] });
  const { runtime, calls } = harness(() => sse(chatChunks(asked)));
  const result = await runtime.openChat({ message: "Look up Ssal-KRED on 2a.", model_config: config() });
  assert.equal(calls.length, 1, "the request was not followed by a tool call or a second turn");
  assert.equal(result.transcript.tool_calls_made, 0);
  assert.equal(result.answer, asked, "its text came back as text, not as an executed instruction");
});

test("an open answer streams in both wire formats and says what is arriving", async (parent) => {
  for (const protocol of ["openai_chat", "anthropic_messages"]) {
    await parent.test(protocol, async () => {
      const chunks = protocol === "anthropic_messages"
        ? messageChunks("Vary the oxyanion hole first.", { thinking: "weighing scaffolds" })
        : chatChunks("Vary the oxyanion hole first.", { thinking: "weighing scaffolds" });
      const progress = [];
      const { runtime, calls } = harness(() => sseStream(chunks));
      const result = await runtime.openChat({
        message: "What would you change first?",
        model_config: config({ provider: protocol === "anthropic_messages" ? "anthropic" : "minimax", protocol, ...(protocol === "anthropic_messages" ? { api_url: "https://api.anthropic.com/v1/messages" } : {}) }),
        onProgress: (text) => progress.push(text),
      });
      assert.equal(result.answer, "Vary the oxyanion hole first.", "thinking never became the answer");
      assert.equal(JSON.parse(calls[0].options.body).stream, true, "the request asked to be streamed");
      assert.ok(progress.some((text) => /without the evidence tools/.test(text)), "the page says this request carries no tools");
      assert.ok(progress.some((text) => /The model is thinking/.test(text)), "a long think reads as work");
      assert.ok(progress.some((text) => /Receiving the open answer/.test(text)), "and the answer is counted as it arrives");
    });
  }
});

test("open mode answers when the evidence bundle cannot be fetched at all", async () => {
  const { runtime } = harness((url) => url === "./reference-data.json"
    ? new Response("gone", { status: 404 })
    : sse(chatChunks("Here is how I would approach it.")));
  const result = await runtime.openChat({ message: "How would you approach it?", model_config: config() });
  assert.match(result.answer, /how I would approach it/);
  assert.equal(result.evidence_backed, false);
});

test("an open answer that fails claims neither a completion nor any evidence", async () => {
  const { runtime } = harness(() => new Response(JSON.stringify({ error: "login fail" }), { status: 401 }));
  await assert.rejects(runtime.openChat({ message: "Design it.", model_config: config() }), (error) => {
    assert.equal(error.status, 401);
    assert.equal(error.data.completion_verified, false);
    assert.equal(error.data.evidence_backed, false);
    assert.equal(error.data.transcript.answer, "");
    assert.match(error.data.transcript.caveat, /not evidence-backed/);
    return true;
  });
  const empty = harness(() => sse(chatChunks("   ")));
  await assert.rejects(empty.runtime.openChat({ message: "Design it.", model_config: config() }), /no final message content|no open answer/);
});

test("an open answer carries the supplied key nowhere, and a short key mangles no prose", async () => {
  const specialKey = 'fake-quote"slash\\browser-key';
  const progress = [];
  const { runtime } = harness(() => sse(chatChunks("Credential echo: " + specialKey)));
  const result = await runtime.openChat({ message: "Echo " + specialKey, model_config: config({ api_key: specialKey }), onProgress: (text) => progress.push(text) });
  assert.ok(!JSON.stringify(result).includes(specialKey));
  assert.match(result.answer, /credential redacted/);
  assert.ok(progress.every((text) => !text.includes(specialKey)));
  // A one-character key is not a credential, and searching for it used to turn
  // every answer into redaction markers mid-word.
  const short = harness(() => sse(chatChunks("Ketoreductases are the bundled family.")));
  const plain = await short.runtime.openChat({ message: "Which family?", model_config: config({ api_key: "k" }) });
  assert.equal(plain.answer, "Ketoreductases are the bundled family.", "ordinary words came back intact");
});

test("open mode validates its input and cancels, and its wall clock is the runtime's", async (parent) => {
  await parent.test("input", async () => {
    const { runtime, calls } = harness(() => sse(chatChunks("unused")));
    await assert.rejects(runtime.openChat({ message: "   ", model_config: config() }), /nonempty question/);
    await assert.rejects(runtime.openChat({ message: "x", model_config: config({ api_url: "https://provider.example/v1/chat/completions?key=1" }) }), /query parameters/);
    await assert.rejects(runtime.openChat({ message: "x", history: [{ role: "user", content: "a" }, { role: "nobody", content: "b" }], model_config: config() }), /bounded user or assistant/);
    assert.equal(calls.length, 0, "nothing was sent while the request was invalid");
  });
  await parent.test("cancellation", async () => {
    const controller = new AbortController();
    const { runtime } = harness(() => { controller.abort(); return new Promise(() => {}); });
    await assert.rejects(runtime.openChat({ message: "Design it.", model_config: config(), signal: controller.signal }), (error) => {
      assert.match(error.message, /Request cancelled/);
      assert.equal(error.data.completion_verified, false);
      assert.equal(error.data.evidence_backed, false);
      return true;
    });
  });
  await parent.test("wall clock", async () => {
    const scheduledDelays = [];
    const { runtime } = harness(() => new Promise(() => {}), { timers: (delay) => (delay >= 900000 ? 10 : delay) });
    const before = runtime.openChat({ message: "Design it.", model_config: config() });
    await assert.rejects(before, (error) => {
      assert.match(error.message, /900 s wall-clock/);
      assert.equal(error.data.completion_verified, false);
      return true;
    });
    void scheduledDelays;
  });
});

test("an open answer is marked inside the conversation a later evidence request sends", async () => {
  const { runtime, calls } = harness((url) => url === "./reference-data.json"
    ? new Response(JSON.stringify(bundle), { headers: { "Content-Type": "application/json" } })
    : reply({ reasoning: "The bundle holds ketoreductases." }));
  const mark = runtime.OPEN_HISTORY_MARK;
  assert.match(mark, /open answer/);
  assert.match(mark, /not E-Agent evidence/);
  await runtime.chat({
    message: "Now check that against the bundle.",
    history: [{ role: "user", content: "Design it." }, { role: "assistant", content: mark + "Its kcat is about 30 s-1." }],
    model_config: config(),
  });
  const body = JSON.parse(calls.find((entry) => entry.url !== "./reference-data.json").options.body);
  const sentQuestion = body.messages[body.messages.length - 1].content;
  assert.ok(sentQuestion.includes(mark.trim()), "the marked message went to the model still marked");
  assert.match(sentQuestion, /nothing in it may be cited or treated as established/, "and the model is told what the mark means");
});

// ---- reading a reply exactly as it was written, and saying what it held -------
// A reply with no answer text is not one failure. A model that wrote nothing, a
// model that wrote only its reasoning, a connection closed on a long answer, a
// safety filter and a tool call nobody read all arrive as "holds no final
// message content", and which one it was decides what to do next. These pin
// that each is told apart, from the shapes MiniMax documents for M4
// (platform.minimax.io/docs/api-reference/text-openai-api): reasoning on
// reasoning_content beside the answer on content, the last piece of the answer
// in the same chunk as finish_reason, and a model that "may call a tool
// directly" -- finish_reason tool_calls with an empty content.
const M4 = { id: "066a34c738d29f6687fbf54ab6c98c34", created: 1780154823, model: "MiniMax-M4", object: "chat.completion.chunk", usage: null, input_sensitive: false, output_sensitive: false, input_sensitive_type: 0, output_sensitive_type: 0, output_sensitive_int: 0 };
const m4 = (fields, finish) => ({ ...M4, choices: [{ index: 0, ...(finish ? { finish_reason: finish } : {}), delta: { ...fields, role: "assistant", name: "MiniMax AI", audio_content: "" } }] });
const m4wire = (events, { done = true, trailing = "\n\n" } = {}) => new Response(events.map((event) => "data: " + JSON.stringify(event)).join("\n\n") + trailing + (done ? "data: [DONE]\n\n" : ""), { headers: { "Content-Type": "text/event-stream" } });
const slices = (text, size) => { const out = []; for (let at = 0; at < text.length; at += size) out.push(text.slice(at, at + size)); return out; };
const READY = JSON.stringify({ reasoning: "Ready to inspect the reference evidence." });
const m4call = (name = "reference_summary", args = "{}") => [
  m4({ reasoning_content: "The user wants the summary." }),
  m4({ content: "", tool_calls: [{ index: 0, id: "call_function_a1_1", type: "function", function: { name, arguments: "" } }] }),
  m4({ tool_calls: [{ index: 0, function: { arguments: args.slice(0, args.length >> 1) } }] }),
  m4({ tool_calls: [{ index: 0, function: { arguments: args.slice(args.length >> 1) } }] }, "tool_calls"),
];
const m4config = (changes = {}) => config({ provider: "minimax_cn", model: "MiniMax-M4", ...changes });
const ask = (runtime, changes = {}) => runtime.chat({ message: "Summarise the reference set.", model_config: m4config(changes) });
const failureOf = async (provider, changes) => {
  const { runtime } = harness(provider);
  const error = await ask(runtime, changes).then(() => { throw new Error("The reply should have been refused."); }, (caught) => caught);
  return { error, turn: error.data.transcript.turns[0] };
};

test("MiniMax M4's documented stream is read as it is written", async () => {
  const parts = slices(READY, 9);
  const { runtime } = harness(() => m4wire([
    m4({ reasoning_content: "The user" }),
    // the first answer words share a delta with the last of the reasoning
    m4({ content: parts[0], reasoning_content: " is asking." }),
    ...parts.slice(1, -1).map((part) => m4({ content: part })),
    // and the last piece of the answer shares a chunk with finish_reason
    m4({ content: parts[parts.length - 1] }, "stop"),
    { ...M4, choices: [], usage: { total_tokens: 5, prompt_tokens: 3, completion_tokens: 2 } },
  ]));
  const result = await ask(runtime);
  assert.equal(result.answer, "Ready to inspect the reference evidence.");
  const reply = result.transcript.turns[0].provider_reply;
  assert.equal(reply.streamed, true);
  assert.equal(reply.finish_reason, "stop");
  assert.equal(reply.answer_chars, READY.length);
  assert.equal(reply.thinking_chars, "The user is asking.".length, "reasoning is counted and never joins the answer");
  assert.equal(reply.end_marker, true);
  assert.equal(reply.http_status, 200);
  assert.equal(reply.content_type, "text/event-stream");
});

test("the last event of a stream needs no trailing newline", async () => {
  const { runtime } = harness(() => m4wire([m4({ content: READY }, "stop")], { done: false, trailing: "" }));
  assert.equal((await ask(runtime)).answer, "Ready to inspect the reference evidence.");
});

test("a closing whole message is never added on top of the deltas it repeats, and is the reply when there are none", async () => {
  const closing = { ...M4, object: "chat.completion", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: READY } }] };
  let { runtime } = harness(() => m4wire([m4({ content: READY.slice(0, 20) }), m4({ content: READY.slice(20) }), closing]));
  assert.equal((await ask(runtime)).answer, "Ready to inspect the reference evidence.", "the deltas were the reply, not the deltas and the summary");
  ({ runtime } = harness(() => m4wire([closing])));
  assert.equal((await ask(runtime)).answer, "Ready to inspect the reference evidence.");
});

test("content that arrives as parts is read, and a part typed as thinking is not the answer", async () => {
  const { runtime } = harness(() => m4wire([m4({ content: [{ type: "thinking", thinking: "weighing" }, { type: "text", text: READY }] }, "stop")]));
  const result = await ask(runtime);
  assert.equal(result.answer, "Ready to inspect the reference evidence.");
  assert.equal(result.transcript.turns[0].provider_reply.thinking_chars, "weighing".length);
});

test("a tool the model calls through the provider's own channel is the agent's own tool call", async () => {
  // The agent's tools are described in the system prompt as name, description
  // and parameters, which is how a function definition looks. M4 may answer in
  // kind: finish_reason tool_calls, no text. That is the model's own choice of
  // tool and arguments, so it runs through the same registry as any other.
  let turn = 0;
  const { runtime, calls } = harness(() => (turn++ === 0 ? m4wire(m4call()) : m4wire([m4({ content: READY }, "stop")])));
  const result = await ask(runtime);
  assert.equal(result.completion_verified, true);
  assert.equal(result.answer, "Ready to inspect the reference evidence.");
  assert.equal(result.transcript.tool_calls_made, 1);
  const [first, second] = result.transcript.turns;
  assert.deepEqual(plain(first.requested), ["reference_summary"]);
  assert.equal(first.results[0].ok, true, "the registry ran it: " + JSON.stringify(first.results[0]).slice(0, 200));
  assert.equal(first.provider_reply.read_as_tool_calls, 1);
  assert.equal(first.provider_reply.finish_reason, "tool_calls");
  assert.equal(second.provider_reply.read_as_tool_calls, undefined);
  assert.match(result.transcript.caveat, /called a tool through the provider’s own tool-call channel/, "and the run says so");
  assert.match(result.transcript.caveat, /same read-only registry, with the same argument checks/);
  // What the model sees next is the agent's own format, not a native message.
  const second_request = JSON.parse(sent(calls)[1].messages.at(-2).content);
  assert.deepEqual(plain(second_request.tool_calls), [{ interface: "reference_summary", arguments: {}, rationale: "" }]);
});

test("MiniMax's documented non-streamed Tool Use reply is read the same way", async () => {
  const documented = { ...M4, object: "chat.completion", choices: [{ finish_reason: "tool_calls", index: 0, message: {
    content: "", reasoning_content: "The user is asking for the summary.", role: "assistant", name: "MiniMax AI", audio_content: "",
    tool_calls: [{ id: "call_function_a1nrtksph4pi_1", type: "function", function: { name: "reference_summary", arguments: "{}" }, index: 0 }] } }] };
  let turn = 0;
  const { runtime } = harness(() => (turn++ === 0 ? json(documented, 200) : m4wire([m4({ content: READY }, "stop")])));
  const result = await ask(runtime);
  assert.equal(result.transcript.turns[0].provider_reply.streamed, false);
  assert.equal(result.transcript.turns[0].provider_reply.read_as_tool_calls, 1);
  assert.equal(result.transcript.tool_calls_made, 1);
});

test("an Anthropic tool_use block with no text is read as the agent's tool call", async () => {
  const events = [
    { type: "message_start", message: { content: [] } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_01", name: "reference_summary", input: {} } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{" } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "}" } },
    { type: "message_delta", delta: { stop_reason: "tool_use" } },
    { type: "message_stop" },
  ];
  let turn = 0;
  const { runtime } = harness(() => (turn++ === 0 ? sse(events) : sse(messageChunks(READY))));
  const result = await runtime.chat({ message: "Summarise the reference set.", model_config: config({ provider: "anthropic", protocol: "anthropic_messages", api_url: "https://api.anthropic.com/v1/messages" }) });
  assert.equal(result.transcript.tool_calls_made, 1);
  assert.equal(result.transcript.turns[0].provider_reply.read_as_tool_calls, 1);
});

test("a native call to a tool that does not exist is refused by the registry, and one with unreadable arguments stops the run by name", async () => {
  let turn = 0;
  const { runtime } = harness(() => (turn++ === 0 ? m4wire(m4call("not_a_tool")) : m4wire([m4({ content: READY }, "stop")])));
  const result = await ask(runtime);
  assert.equal(result.transcript.turns[0].results[0].ok, false, "the model's own invention is not run");
  for (const bad of ['{"enzyme_id": ', "[1, 2]", '"text"']) {
    const { error, turn: failed } = await failureOf(() => m4wire(m4call("kinetic_record", bad)));
    assert.match(error.message, /called “kinetic_record” through the provider’s own channel and wrote no answer, but its arguments are not a JSON object, so nothing was run/, bad);
    assert.equal(failed.provider_reply.tool_calls, 1);
  }
  const { error } = await failureOf(() => m4wire([m4({ tool_calls: [{ index: 0, function: { arguments: "{}" } }] }, "tool_calls")]));
  assert.match(error.message, /without naming it/);
});

test("text beside a native call is the reply, and the call is not added to it", async () => {
  const { runtime } = harness(() => m4wire([m4({ content: READY }), ...m4call().slice(1)]));
  const result = await ask(runtime);
  assert.equal(result.answer, "Ready to inspect the reference evidence.");
  assert.equal(result.transcript.tool_calls_made, 0);
  assert.equal(result.transcript.turns[0].provider_reply.read_as_tool_calls, undefined);
});

// ---- native calls beside text ---------------------------------------------------
// A model that is offered tools often says what it is about to do and then
// calls them, in the one reply: a sentence of text and the model's own tool
// calls, finish_reason tool_calls. The sentence is not the agent's JSON, and it
// is not an answer either, because the model is waiting for the results. This
// is the reply that arrived as "malformed JSON in the agent protocol" for
// 帮我挖掘一下能够选择性实现单端代谢产物的3位羟基糖苷化的糖基转移酶 -- 3,668
// characters of reasoning, 94 of text, four calls through the provider's own
// channel, finish reason tool_calls and no end-of-stream marker -- because the
// text was taken for the reply and the calls were dropped.
const PREFACE = "我来帮您挖掘能够选择性实现单端代谢产物3位羟基糖苷化的糖基转移酶。先查看参考数据库的概况、动力学记录、结构条目和活性构建体，再逐项核对证据，最后列出有依据的候选酶及其局限和下一步实验建议。";
const FOUR = ["reference_summary", "list_kinetic_records", "list_structure_entries", "list_activity_constructs"];
const besideText = (text, { names = FOUR, done = false, arguments: args = "{}" } = {}) => m4wire([
  ...slices("权衡".repeat(1834), 400).map((part) => m4({ reasoning_content: part })),
  ...slices(text, 24).map((part) => m4({ content: part })),
  ...names.flatMap((name, index) => [
    m4({ tool_calls: [{ index, id: "call_function_x_" + (index + 1), type: "function", function: { name, arguments: "" } }] }),
    m4({ tool_calls: [{ index, function: { arguments: args } }] }),
  ]),
  m4({}, "tool_calls"),
], { done });

test("native calls beside a sentence of text are the model's tool calls, and the sentence is that turn's reasoning", async () => {
  assert.equal(PREFACE.length, 94, "the length the failing report gave");
  let turn = 0;
  const { runtime, calls } = harness(() => (turn++ === 0 ? besideText(PREFACE) : m4wire([m4({ content: READY }, "stop")])));
  const result = await ask(runtime);
  assert.equal(result.completion_verified, true);
  assert.equal(result.answer, "Ready to inspect the reference evidence.");
  assert.equal(sent(calls).length, 2, "one request for the calls and one for the answer: nothing was asked again");
  assert.equal(result.transcript.format_corrections, undefined);
  assert.equal(result.transcript.tool_calls_made, 4);
  const [first, second] = result.transcript.turns;
  assert.deepEqual(plain(first.requested), FOUR);
  assert.deepEqual(plain(first.results.map((entry) => entry.ok)), [true, true, true, true], JSON.stringify(first.results.map((entry) => entry.refusal)));
  assert.equal(first.reasoning, PREFACE, "the model's own sentence, word for word");
  assert.equal(first.provider_reply.read_as_tool_calls, 4);
  assert.equal(first.provider_reply.text_beside_calls, 94, "the run says text came with the calls, and how much");
  assert.equal(first.provider_reply.answer_chars, 94);
  assert.equal(first.provider_reply.thinking_chars, 3668);
  assert.equal(first.provider_reply.finish_reason, "tool_calls");
  assert.equal(first.provider_reply.end_marker, false);
  assert.equal(second.provider_reply.read_as_tool_calls, undefined);
  assert.match(result.transcript.caveat, /called 4 tools through the provider’s own tool-call channel/);
  assert.match(result.transcript.caveat, /text it wrote beside the calls is kept as that turn’s reasoning and was not taken for the answer/);
  // What the model sees next is the agent's own format: its sentence and its calls.
  const next = JSON.parse(sent(calls)[1].messages.at(-2).content);
  assert.equal(next.reasoning, PREFACE);
  assert.deepEqual(plain(next.tool_calls.map((call) => call.interface)), FOUR);
  assert.match(sent(calls)[1].messages.at(-1).content, /^Tool results:/);
});

test("the calls are the reply whichever way the provider sent them: one JSON body, and the text of any length", async () => {
  const documented = (content) => ({ ...M4, object: "chat.completion", choices: [{ finish_reason: "tool_calls", index: 0, message: {
    content, reasoning_content: "The user is asking for the summary.", role: "assistant", name: "MiniMax AI", audio_content: "",
    tool_calls: [{ id: "call_function_a1_1", type: "function", function: { name: "reference_summary", arguments: "{}" }, index: 0 }] } }] });
  for (const text of ["先看摘要。", "Let me start with the summary of the reference set.\n\nThen I will check the records.", "x".repeat(5000)]) {
    let turn = 0;
    const { runtime } = harness(() => (turn++ === 0 ? json(documented(text), 200) : m4wire([m4({ content: READY }, "stop")])));
    const result = await ask(runtime);
    assert.equal(result.transcript.tool_calls_made, 1, text.slice(0, 20));
    assert.equal(result.transcript.turns[0].reasoning, text);
    assert.equal(result.transcript.turns[0].provider_reply.streamed, false);
    assert.equal(result.transcript.turns[0].provider_reply.text_beside_calls, text.length);
  }
});

test("whitespace around the sentence beside the calls is not part of it", async () => {
  const sentence = "先查看摘要。";
  let turn = 0;
  const { runtime } = harness(() => (turn++ === 0 ? besideText("\n\n  " + sentence + "  \n", { names: ["reference_summary"] }) : m4wire([m4({ content: READY }, "stop")])));
  // MiniMax's own text is already trimmed where its thinking is cut out of it;
  // another provider's is not, so this is the one that proves the trim here.
  for (const provider of ["minimax_cn", "openai"]) {
    turn = 0;
    const result = await ask(runtime, { provider });
    assert.equal(result.transcript.turns[0].reasoning, sentence, provider);
    assert.equal(result.transcript.turns[0].provider_reply.text_beside_calls, sentence.length, provider);
  }
});

test("an Anthropic text block beside tool_use blocks is read the same way", async () => {
  const events = [
    { type: "message_start", message: { content: [] } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "I will start with the reference summary." } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_01", name: "reference_summary", input: {} } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } },
    { type: "message_delta", delta: { stop_reason: "tool_use" } },
    { type: "message_stop" },
  ];
  let turn = 0;
  const { runtime } = harness(() => (turn++ === 0 ? sse(events) : sse(messageChunks(READY))));
  const result = await runtime.chat({ message: "Summarise the reference set.", model_config: config({ provider: "anthropic", protocol: "anthropic_messages", api_url: "https://api.anthropic.com/v1/messages" }) });
  assert.equal(result.transcript.tool_calls_made, 1);
  assert.equal(result.transcript.turns[0].reasoning, "I will start with the reference summary.");
  assert.equal(result.transcript.turns[0].provider_reply.read_as_tool_calls, 1);
  assert.equal(result.transcript.turns[0].provider_reply.text_beside_calls, "I will start with the reference summary.".length);
});

test("text that is the agent's own reply still wins over a call beside it, however it is written", async () => {
  // The agent's JSON, fenced JSON, and calls written out as text are replies in
  // the agent's own formats. A native call beside one of them is not added.
  const written = 'reference_summary\n{}';
  for (const text of [READY, "```json\n" + READY + "\n```", JSON.stringify({ tool_calls: [{ interface: "reference_summary", arguments: {}, rationale: "" }] }), written]) {
    let turn = 0;
    const { runtime, calls } = harness(() => (turn++ === 0 ? besideText(text, { names: ["list_kinetic_records"] }) : m4wire([m4({ content: READY }, "stop")])));
    const result = await ask(runtime);
    const first = result.transcript.turns[0];
    assert.deepEqual(plain(first.requested), text === READY || text.startsWith("```") ? [] : ["reference_summary"], text.slice(0, 30));
    assert.equal(first.provider_reply.read_as_tool_calls, undefined, "the native call was not read: " + text.slice(0, 30));
    assert.equal(first.provider_reply.text_beside_calls, undefined);
    assert.ok(!result.transcript.turns.some((entry) => (entry.requested || []).includes("list_kinetic_records")), "and was not run");
    assert.ok(sent(calls).length <= 2);
  }
});

test("the sentence kept as reasoning meets the numeric guard like any reasoning, and its calls are not run until it passes", async () => {
  // Reading the calls must not be a way round the guard: the same words in the
  // agent's own JSON would be refused, and are refused here.
  const claim = "The measured kcat is 30 s-1 for this enzyme, so I will look it up now.";
  let turn = 0;
  const { runtime, calls } = harness(() => (turn++ === 0 ? besideText(claim, { names: ["reference_summary"] }) : m4wire([m4({ content: READY }, "stop")])));
  const result = await ask(runtime);
  assert.equal(result.transcript.guard_corrections, 1, "the guard refused it once and the model was told why");
  assert.equal(result.transcript.tool_calls_made, 0, "the refused reply's calls were not run");
  assert.equal(result.transcript.turns[0].guard.refused, true);
  assert.equal(result.transcript.turns[0].provider_reply.text_beside_calls, claim.length);
  assert.equal(result.answer, "Ready to inspect the reference evidence.");
  assert.equal(sent(calls).length, 2);
});

test("calls beside text whose arguments are not a JSON object stop the run by name, without saying the model wrote no answer", async () => {
  for (const bad of ['{"enzyme_id": ', "[1, 2]", '"text"']) {
    const { error, turn: failed } = await failureOf(() => besideText("先查询这条动力学记录。", { names: ["kinetic_record"], arguments: bad }));
    assert.match(error.message, /called “kinetic_record” through the provider’s own channel beside text that was not in the agent’s format, but its arguments are not a JSON object, so nothing was run/, bad);
    assert.doesNotMatch(error.message, /wrote no answer/);
    assert.equal(failed.provider_reply.tool_calls, 1);
  }
});

test("a sentence of text with no call is still not read as a reply, and is asked for again", async () => {
  let turn = 0;
  const { runtime, calls } = harness(() => (turn++ === 0 ? m4wire([m4({ content: PREFACE }, "stop")]) : m4wire([m4({ content: READY }, "stop")])));
  const result = await ask(runtime);
  assert.equal(result.transcript.format_corrections, 1);
  assert.equal(result.transcript.turns[0].protocol_error, "The provider returned malformed JSON in the agent protocol.");
  assert.equal(result.transcript.turns[0].provider_reply.read_as_tool_calls, undefined);
  assert.equal(result.transcript.tool_calls_made, 0);
  assert.equal(sent(calls).length, 2);
});

test("open mode keeps the text of a reply that also called a tool: it has no tool to run", async () => {
  const { runtime } = harness(() => besideText("Here is my answer, written as text."));
  const result = await runtime.openChat({ message: "Where would you start?", model_config: m4config() });
  assert.match(result.answer, /Here is my answer, written as text\./);
});

test("open mode runs no tool: a native call there is refused in words, and the reply is still described", async () => {
  const { runtime, calls } = harness(() => m4wire(m4call()));
  const error = await runtime.openChat({ message: "Where would you start?", model_config: m4config() }).then(() => { throw new Error("must fail"); }, (caught) => caught);
  assert.match(error.message, /called a tool through the provider’s own channel, and this request offered none/);
  assert.equal(error.data.transcript.tool_calls_made, 0);
  assert.equal(calls.length, 1, "no second request, and nothing was run");
  assert.equal(error.data.transcript.provider_reply.tool_calls, 1);
  assert.equal(error.data.transcript.turns.length, 0);
});

test("an empty reply says which of its kinds it was, and the transcript keeps what it carried", async (parent) => {
  const reasoning = [m4({ reasoning_content: "I am thinking about " }), m4({ reasoning_content: "the answer." })];
  for (const [name, make, expected, check] of [
    ["finished with only its reasoning", () => m4wire([reasoning[0], { ...reasoning[1], choices: [{ ...reasoning[1].choices[0], finish_reason: "stop" }] }]),
      /holds no final message content: the model finished \(finish reason stop\) without writing an answer\. It sent 31 characters of reasoning in [\d.]+ s, and reasoning is never used as the answer/,
      (reply) => { assert.equal(reply.thinking_chars, 31); assert.equal(reply.answer_chars, 0); assert.equal(reply.end_marker, true); }],
    ["closed on a long reply", () => m4wire(reasoning, { done: false }),
      /the stream ended before the model finished\. It sent 31 characters of reasoning and no answer in [\d.]+ s, with no finish reason and no end-of-stream marker, so a gateway, a proxy or the provider closed the connection/,
      (reply) => { assert.equal(reply.end_marker, false); assert.equal(reply.finish_reason, ""); }],
    ["a think block that never closes", () => m4wire([m4({ content: "<think>weighing the scaffolds, and then" }, "stop")]),
      /opened a <think> block and never closed it, so everything the model wrote is reasoning/, () => {}],
    ["stopped by the content filter", () => m4wire([m4({}, "content_filter")]), /stopped the reply with its content filter/, () => {}],
    ["a stream that carries only its terminator", () => m4wire([]), /holds no final message content: the stream carried 0 events and no text|holds no final message content\./, () => {}],
    ["an empty body", () => new Response("", { headers: { "Content-Type": "text/event-stream" } }), /The provider sent an empty reply: HTTP 200 with no body/, () => {}],
    ["a JSON body that is all reasoning", () => json({ choices: [{ finish_reason: "stop", message: { content: "", reasoning_content: "all of it was reasoning" } }] }, 200),
      /without writing an answer\. It sent 23 characters of reasoning/, (reply) => { assert.equal(reply.streamed, false); }],
  ]) {
    await parent.test(name, async () => {
      const { error, turn } = await failureOf(make);
      assert.match(error.message, expected);
      assert.equal(turn.provider_error, error.message);
      assert.ok(turn.provider_reply, "the turn records what the reply carried");
      assert.equal(turn.provider_reply.http_status, 200);
      assert.equal(error.data.transcript.stopped_because, "The provider call failed: " + error.message);
      check(turn.provider_reply);
    });
  }
});

test("a failed reply keeps a bounded stretch of what arrived at each end, and never the key", async () => {
  const events = Array.from({ length: 200 }, (_, n) => m4({ reasoning_content: "step " + n + " " + key + " " }));
  const { error, turn } = await failureOf(() => m4wire(events, { done: false }));
  const excerpt = turn.provider_reply.excerpt;
  assert.ok(excerpt.head.length <= 400 && excerpt.tail.length <= 400, "bounded");
  assert.match(excerpt.head, /"model":"MiniMax-M4"/, "it is the provider's own text");
  assert.ok(!JSON.stringify(error.data).includes(key), "the credential is redacted everywhere in the failure");
  assert.match(JSON.stringify(turn.provider_reply), /credential redacted/);
});

test("a reply that is not the agent's JSON keeps the head of what the model wrote", async () => {
  const prose = "Sure! Here is a plain-language answer instead of the JSON the protocol asks for. ".repeat(20);
  const { error, turn } = await failureOf(() => m4wire([m4({ content: prose }, "stop")]));
  assert.match(error.message, /malformed JSON in the agent protocol/);
  for (const kept of [turn, error.data.transcript.turns.at(-1)]) {
    assert.equal(kept.provider_reply.answer_head.length, 400);
    assert.ok(prose.startsWith(kept.provider_reply.answer_head));
    assert.equal(kept.provider_reply.answer_chars, prose.length);
  }
});

// ---- replies that are not the agent's JSON --------------------------------
// The reply from a report, MiniMax M4: offered no provider tools, it wrote its
// calls out as a tool's name and then its arguments, and the run ended on it.
const TEXT_CALLS = 'calculate\n{"expression":"20/22*100"}\ncalculate\n{"expression":"22/22*100"}';

// Replies are given in order, the last one repeating; `requests` holds what was sent.
function scripted(replies, options) {
  const requests = [];
  const { runtime } = harness((url, request) => {
    requests.push(JSON.parse(request.body).messages);
    const next = replies[Math.min(requests.length, replies.length) - 1];
    return m4wire([m4({ reasoning_content: "Working it out." }), m4({ content: typeof next === "string" ? next : JSON.stringify(next) }, "stop")]);
  }, options);
  return { runtime, requests };
}
const rejected = (runtime) => ask(runtime).then(() => { throw new Error("The run should have failed."); }, (caught) => caught);

test("tool calls written as text are run as the agent's own, and the run says so", async () => {
  const { runtime, requests } = scripted([TEXT_CALLS, { reasoning: "Ready." }]);
  const result = await ask(runtime);
  assert.equal(result.completion_verified, true);
  assert.equal(result.transcript.tool_calls_made, 2);
  const [first, second] = result.transcript.turns;
  assert.deepEqual(plain(first.requested), ["calculate", "calculate"]);
  assert.deepEqual(plain(first.results.map((one) => [one.tool, one.ok, one.arguments.expression])),
    [["calculate", true, "20/22*100"], ["calculate", true, "22/22*100"]]);
  assert.equal(first.provider_reply.read_as_text_calls, 2);
  assert.equal(second.provider_reply.read_as_text_calls, undefined);
  assert.equal(result.transcript.format_corrections, undefined, "reading them took no correction");
  assert.match(result.transcript.caveat, /The model wrote 2 tool calls as plain text/);
  assert.match(result.transcript.caveat, /same read-only registry, with the same argument checks/);
  // What the model sees next is the protocol's own form, not what it wrote.
  assert.deepEqual(plain(JSON.parse(requests[1].at(-2).content)), { reasoning: "", questions: [], tool_calls: [
    { interface: "calculate", arguments: { expression: "20/22*100" }, rationale: "" },
    { interface: "calculate", arguments: { expression: "22/22*100" }, rationale: "" },
  ] });
});

test("the written form is read however it is laid out, with braces inside strings", async (parent) => {
  for (const [name, written, expected] of [
    ["one line", 'calculate {"expression":"1+1"}', [["calculate", { expression: "1+1" }]]],
    ["no space", 'calculate{"expression":"1+1"}', [["calculate", { expression: "1+1" }]]],
    ["fenced", '```\ncalculate\n{"expression":"1+1"}\n```', [["calculate", { expression: "1+1" }]]],
    ["no arguments", "reference_summary\n{}", [["reference_summary", {}]]],
    ["indented, with braces and quotes in a string", 'kinetic_record\n{\n  "label_id": "a}{\\"b\\\\"\n}\nreference_summary\n{}',
      [["kinetic_record", { label_id: 'a}{"b\\' }], ["reference_summary", {}]]],
    ["a nested object", 'calculate\n{"expression":"1+1","note":{"a":{}}}', [["calculate", { expression: "1+1", note: { a: {} } }]]],
  ]) {
    await parent.test(name, async () => {
      const { runtime, requests } = scripted([written, { reasoning: "Ready." }]);
      const result = await ask(runtime);
      const [first] = result.transcript.turns;
      const read = JSON.parse(requests[1].at(-2).content).tool_calls;
      assert.deepEqual(plain(read.map((call) => [call.interface, call.arguments])), expected);
      assert.equal(first.results.length, expected.length);
      assert.equal(first.provider_reply.read_as_text_calls, expected.length);
    });
  }
});

test("a reply that is only partly calls, or names no offered tool, is not guessed at", async (parent) => {
  for (const [name, written] of [
    ["prose before", 'I will work it out.\ncalculate\n{"expression":"1+1"}'],
    ["prose after", 'calculate\n{"expression":"1+1"}\nThat is all.'],
    ["prose between", 'calculate\n{"expression":"1+1"}\nthen\ncalculate\n{"expression":"2"}'],
    ["a tool that was not offered", 'align_sequences\n{"sequence_a":"MKT","sequence_b":"MKT"}'],
    ["another spelling of a tool", 'Calculate\n{"expression":"1+1"}'],
    ["arguments that are not an object", 'calculate\n["1+1"]'],
    ["arguments that are cut off", 'calculate\n{"expression":"1+1"'],
    ["arguments that are not JSON", "calculate\n{expression: 1}"],
    ["a name with no arguments", "calculate"],
    ["arguments too large to send", 'calculate\n{"expression":"' + "1+".repeat(5000) + '1"}'],
  ]) {
    await parent.test(name, async () => {
      const { runtime } = scripted([written, { reasoning: "Ready." }]);
      const result = await ask(runtime);
      const [first] = result.transcript.turns;
      // What is said is what was wrong with the reply itself, never that it came
      // through a channel it did not use.
      assert.match(first.protocol_error, name === "arguments too large to send" ? /invalid agent tool call/ : /malformed JSON/);
      assert.equal(first.results, undefined);
      assert.equal(result.transcript.tool_calls_made, 0);
      assert.equal(result.transcript.format_corrections, 1);
    });
  }
});

test("an unreadable reply is handed back with what was wrong, and the answer that follows says so", async () => {
  const prose = "Sure, the key is " + key + ". " + "Here is prose instead of JSON. ".repeat(300);
  const progress = [];
  const { runtime, requests } = scripted([prose, { reasoning: "Ready to inspect." }]);
  const result = await runtime.chat({ message: "Summarise the reference set.", model_config: m4config(), onProgress: (line) => progress.push(line) });
  assert.equal(result.answer, "Ready to inspect.");
  assert.equal(result.transcript.format_corrections, 1);
  assert.equal(result.transcript.guard_corrections, undefined);
  const [first] = result.transcript.turns;
  assert.match(first.protocol_error, /malformed JSON/);
  assert.equal(first.correction.attempt, 1);
  assert.match(first.correction.sent, /^The agent could not read your last reply: it is not valid JSON\. It was discarded/);
  assert.match(first.correction.sent, /Write every tool call inside "tool_calls"/);
  // The model is shown its own reply, cut short and without the key, then what was wrong.
  const [echoed, notice] = requests[1].slice(-2);
  assert.equal(echoed.role, "assistant");
  assert.ok(echoed.content.length < 4100 && echoed.content.endsWith("…"), String(echoed.content.length));
  assert.ok(!echoed.content.includes(key) && echoed.content.includes("[credential redacted]"));
  assert.deepEqual(plain(notice), { role: "user", content: first.correction.sent });
  assert.match(result.transcript.caveat, /The agent could not read the model’s reply once/);
  assert.ok(progress.some((line) => /not in the agent’s format \(it is not valid JSON\); asking minimax_cn to answer again, 1 of 2/.test(line)), progress.join("\n"));
  assert.ok(progress.includes("Calling minimax_cn · agent turn 2 · correcting the unreadable reply, 1 of 2…"), progress.join("\n"));
});

test("what was wrong is said in the model's terms, one kind at a time", async (parent) => {
  for (const [written, expected] of [
    ["plain text", /it is not valid JSON\./],
    ['{"answer":"x"}', /a JSON object made only of the fields reasoning, questions and tool_calls/],
    ['{"reasoning":null}', /"reasoning" must be a string/],
    ['{"questions":"which?"}', /"questions" must be an array/],
    ['{"tool_calls":[{"interface":"calculate","arguments":[]}]}', /a tool call in it is not \{"interface"/],
  ]) {
    await parent.test(written, async () => {
      const { runtime } = scripted([written, { reasoning: "Ready." }]);
      const result = await ask(runtime);
      assert.match(result.transcript.turns[0].correction.sent, expected);
    });
  }
});

test("an unreadable reply is asked for again at most twice, then the run stops and says so", async () => {
  const { runtime, requests } = scripted(["first prose", "second prose", "third prose"]);
  const error = await rejected(runtime);
  assert.equal(requests.length, 3);
  assert.match(error.message, /malformed JSON/);
  const turns = error.data.transcript.turns;
  assert.deepEqual(plain(turns.map((one) => [Boolean(one.protocol_error), Boolean(one.provider_error), one.correction?.attempt ?? null])),
    [[true, false, 1], [true, false, 2], [false, true, null]]);
  assert.equal(turns[2].provider_reply.answer_head, "third prose");
  assert.equal(error.data.transcript.stopped_because, "The provider call failed: The provider returned malformed JSON in the agent protocol. It was still unreadable after 2 corrections.");
  assert.equal(error.data.completion_verified, false);
  assert.match(error.data.transcript.caveat, /could not read the model’s reply 2 times.*unreadable replies were discarded; nothing in them was run/);
});

test("an unreadable reply at the turn limit is handed back, with the request for the answer in the same message", async () => {
  const calls = { tool_calls: [{ interface: "reference_summary", arguments: {} }] };
  const { runtime, requests } = scripted([calls, "prose at the limit", { reasoning: "The one result gives nothing more." }]);
  const result = await runtime.chat({ message: "Summarise the reference set.", model_config: m4config(), limits: { max_turns: 1 } });
  assert.equal(requests.length, 3);
  assert.equal(result.transcript.format_corrections, 1);
  assert.equal(result.transcript.wrapped_up, "the turn limit of 1 was reached");
  const told = requests[2].at(-1).content;
  assert.match(told, /could not read your last reply/);
  assert.match(told, /cannot run any more tool calls in this run: the turn limit of 1 was reached/);
});

test("the format and the numeric guard share one budget of corrections", async (parent) => {
  const uncited = { reasoning: "The kcat is 30 s-1." };
  await parent.test("one of each, then nothing is left", async () => {
    const { runtime, requests } = scripted(["prose", uncited, uncited]);
    const error = await rejected(runtime);
    assert.equal(requests.length, 3);
    assert.deepEqual(plain(error.data.transcript.turns.map((one) => one.correction?.attempt ?? null)), [1, 2, null]);
    assert.match(error.message, /still refused after 1 correction$/);
    assert.equal(error.data.transcript.format_corrections, 1);
    assert.equal(error.data.transcript.guard_corrections, 1);
  });
  await parent.test("two unreadable replies, then a refused one", async () => {
    const { runtime, requests } = scripted(["prose", "more prose", uncited]);
    const error = await rejected(runtime);
    assert.equal(requests.length, 3);
    assert.match(error.message, /no correction was left after 2 unreadable replies$/);
  });
  await parent.test("a refused reply, then two unreadable ones", async () => {
    const { runtime, requests } = scripted([uncited, "prose", "more prose"]);
    const error = await rejected(runtime);
    assert.equal(requests.length, 3);
    assert.match(error.message, /malformed JSON.*It was still unreadable after 1 correction\.$/);
    assert.equal(error.data.transcript.stopped_because, "The provider call failed: " + error.message);
  });
});

test("a request ended for silence says what had arrived before it went quiet", async () => {
  const { runtime } = harness(() => new Response(new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder();
      controller.enqueue(encoder.encode("data: " + JSON.stringify(m4({ reasoning_content: "x".repeat(1500) })) + "\n\n"));
      controller.enqueue(encoder.encode("data: " + JSON.stringify(m4({ reasoning_content: "y".repeat(500) })) + "\n\n"));
    },
  }), { headers: { "Content-Type": "text/event-stream" } }), { timers: (delay) => (delay === 120000 ? 20 : delay) });
  const error = await ask(runtime).then(() => { throw new Error("must fail"); }, (caught) => caught);
  assert.match(error.message, /stopped sending data for 120 s/);
  assert.match(error.message, /Before that it had sent 2 events: 2,000 characters of reasoning and 0 of the answer\./);
  assert.equal(error.data.transcript.turns[0].provider_reply.thinking_chars, 2000);
  const { runtime: quiet } = harness(() => new Response(new ReadableStream({ start() {} }), { headers: { "Content-Type": "text/event-stream" } }), { timers: (delay) => (delay === 120000 ? 20 : delay) });
  const none = await ask(quiet).then(() => { throw new Error("must fail"); }, (caught) => caught);
  assert.match(none.message, /Nothing at all had arrived before that\./, "silence from the first byte is a different thing, and says so");
});

test("a streamed reply may be far larger than one JSON body, because thinking crosses the wire too", async () => {
  // Some 4 MiB of reasoning events, past the 2 MiB a single JSON reply gets,
  // then a short answer. M4 thinks at maximum effort unless told otherwise.
  const thinking = m4({ reasoning_content: "z".repeat(1000) });
  const line = "data: " + JSON.stringify(thinking) + "\n\n";
  const body = line.repeat(3200) + "data: " + JSON.stringify(m4({ content: READY }, "stop")) + "\n\ndata: [DONE]\n\n";
  assert.ok(body.length > 2097152 * 1.5);
  const { runtime } = harness(() => new Response(body, { headers: { "Content-Type": "text/event-stream" } }));
  const result = await ask(runtime);
  assert.equal(result.answer, "Ready to inspect the reference evidence.");
  assert.equal(result.transcript.turns[0].provider_reply.thinking_chars, 3200 * 1000);
});

test("a body that is not a stream keeps the old, smaller ceiling", async () => {
  // The service refuses `stream`, so the request is sent again unstreamed and
  // its single JSON reply is held to the size a JSON reply gets.
  let sentStreamed = 0;
  const { runtime } = harness((url, options) => {
    const request = JSON.parse(options.body);
    if (request.stream) { sentStreamed += 1; return json({ error: { message: "Unsupported parameter: stream" } }, 400); }
    return new Response("x".repeat(2097153));
  });
  await assert.rejects(ask(runtime), /size limit/);
  assert.equal(sentStreamed, 1);
});

// ---- a connection that goes away while the reply is arriving ----------------
// A reasoning model's reply is minutes of bytes, so something between the page
// and the provider -- a gateway, a proxy, a change of network -- ends some of
// them. The browser reports that as one bare word ("network error", "Load
// failed") whatever had been read, and a body that ends inside a multi-byte
// character as a decoder error. Both say nothing about the reply.
// One piece per read, as a network delivers them: a stream that is errored
// with pieces still queued throws those away, which is not what a lost
// connection does -- everything that had already arrived was already read.
const wireOf = (pieces, then) => {
  const encoder = new TextEncoder();
  let sent = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (sent < pieces.length) { const piece = pieces[sent++]; controller.enqueue(typeof piece === "string" ? encoder.encode(piece) : piece); return; }
      then(controller);
    },
  }), { headers: { "Content-Type": "text/event-stream" } });
};
const eventLine = (event) => "data: " + JSON.stringify(event) + "\n\n";

test("a connection lost mid-reply says so, and says what had arrived", async () => {
  const { runtime } = harness(() => wireOf([eventLine(m4({ reasoning_content: "x".repeat(1500) })), eventLine(m4({ reasoning_content: "y".repeat(500) }))],
    (controller) => controller.error(new TypeError("network error"))));
  const error = await ask(runtime).then(() => { throw new Error("a lost connection is not an answer"); }, (caught) => caught);
  assert.match(error.message, /^The connection to the model API was lost while its reply was still arriving \(the browser reported “network error”\)/);
  assert.match(error.message, /the reply is incomplete and was discarded/);
  assert.match(error.message, /Before that it had sent 2 events: 2,000 characters of reasoning and 0 of the answer\./);
  assert.equal(error.data.transcript.stopped_because, "The provider call failed: " + error.message);
  const reply = error.data.transcript.turns[0].provider_reply;
  assert.equal(reply.streamed, true);
  assert.equal(reply.thinking_chars, 2000);
  assert.equal(reply.end_marker, false);
  assert.equal(reply.finish_reason, "");
  // Safari and Firefox word it differently; whatever the browser said is quoted, bounded.
  const { runtime: safari } = harness(() => wireOf([], (controller) => controller.error(new TypeError("Load failed " + "z".repeat(500)))));
  const none = await ask(safari).then(() => { throw new Error("must fail"); }, (caught) => caught);
  assert.match(none.message, /the browser reported “Load failed z+”\)/);
  assert.ok(none.message.length < 700, "the browser's own wording is bounded");
  assert.match(none.message, /Nothing at all had arrived before that\./);
});

test("Cancel still reports as itself, leaves no timer running and no progress after it", async () => {
  // Cancel lands while the first piece of the reply is being handed over, which
  // is the order a real network produces: the piece is delivered after the
  // request has already been abandoned.
  const controller = new AbortController();
  const progress = [];
  const { runtime, armed } = harness((url, options) => wireOf([eventLine(m4({ reasoning_content: "thinking" }))], (stream) => {
    options.signal.addEventListener("abort", () => stream.error(new DOMException("Aborted", "AbortError")), { once: true });
    queueMicrotask(() => controller.abort());
  }));
  const cancelled = await runtime.chat({ message: "Summarise the reference set.", model_config: m4config(), signal: controller.signal, onProgress: (text) => progress.push(text) }).then(() => { throw new Error("must fail"); }, (caught) => caught);
  assert.match(cancelled.message, /Request cancelled/);
  assert.doesNotMatch(cancelled.message, /connection to the model API was lost/);
  const shown = progress.length;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(armed(), 0, "no silence timer is left armed by a request that was cancelled");
  assert.equal(progress.length, shown, "nothing is reported as arriving after the cancel");
});

test("the silence timer still reports as itself, not as a lost connection", async () => {
  const { runtime: quiet } = harness((url, options) => wireOf([eventLine(m4({ reasoning_content: "thinking" }))], (stream) => {
    options.signal.addEventListener("abort", () => stream.error(new DOMException("Aborted", "AbortError")), { once: true });
  }), { timers: (delay) => (delay === 120000 ? 20 : delay) });
  const silent = await ask(quiet).then(() => { throw new Error("must fail"); }, (caught) => caught);
  assert.match(silent.message, /stopped sending data for 120 s/);
  assert.doesNotMatch(silent.message, /connection to the model API was lost/);
});

test("a body that ends inside a multi-byte character is a stream that was cut", async () => {
  // MiniMax's Chinese endpoint writes Chinese reasoning, three bytes a character,
  // and a body that stops in the middle of one is not a body that can be decoded
  // strictly -- but every complete event before it was read, and it is the
  // missing end of the reply that matters.
  const whole = new TextEncoder().encode(eventLine(m4({ reasoning_content: "思考".repeat(20) })));
  const cutAt = Buffer.from(whole).lastIndexOf(Buffer.from("考")) + 1;
  const { error, turn } = await failureOf(() => wireOf([eventLine(m4({ reasoning_content: "先想一想。" })), whole.subarray(0, cutAt)], (controller) => controller.close()));
  assert.match(error.message, /^The provider reply holds no final message content: the stream ended before the model finished\./);
  assert.match(error.message, /It sent 5 characters of reasoning and no answer/);
  assert.match(error.message, /1 of its events could not be read as JSON/);
  assert.equal(turn.provider_reply.unreadable_events, 1);
  assert.equal(turn.provider_reply.thinking_chars, 5);
  assert.doesNotMatch(error.message, /TextDecoder|encoded data/);
});

test("a body that is not a stream is still read strictly as UTF-8", async () => {
  // The service refuses `stream`, and the single JSON reply it then sends holds
  // bytes that are not text: that is refused, not repaired with replacement
  // characters inside what may be an answer.
  const { runtime } = harness((url, options) => {
    if (JSON.parse(options.body).stream) return json({ error: { message: "Unsupported parameter: stream" } }, 400);
    return new Response(new Uint8Array([...Buffer.from('{"choices":[{"message":{"content":"'), 0xe6, 0x80, ...Buffer.from('"}}]}')]), { headers: { "Content-Type": "application/json" } });
  });
  await assert.rejects(ask(runtime));
});

// ---------------------------------------------------------------------------
// Reasoning effort. MiniMax's chat completions tune how long a model thinks
// through one field, and a model that thinks for longer than the silence limit
// is the case a lower level answers. These pin that the field is sent only
// when it was chosen and only to MiniMax, never in the spelling MiniMax
// refuses, that a gateway which does not know it is told so out loud, and that
// the messages name the setting only where it can help.
// ---------------------------------------------------------------------------
const LEVELS = ["low", "medium", "high", "xhigh", "max"];
const DEFAULT_NOTE = /Reasoning effort is at the provider’s default \(max for MiniMax-M4\); a lower level thinks for less time, and can be chosen under Model settings, Reasoning effort\. Send the question again\./;
const SETTING_WORDS = /Reasoning effort|lower level/;
const GENERIC_ADVICE = /choose a model or a setting that thinks for less time|a model or a setting that thinks for less time is the likelier way through/;
const quickSilence = { timers: (delay) => (delay === 120000 ? 20 : delay) };
const goesQuiet = () => new Response(new ReadableStream({
  start(controller) { controller.enqueue(new TextEncoder().encode(eventLine(m4({ reasoning_content: "still thinking" })))); },
}), { headers: { "Content-Type": "text/event-stream" } });
const silenceOf = async (changes, provider = goesQuiet) => {
  const { runtime } = harness(provider, quickSilence);
  return ask(runtime, changes).then(() => { throw new Error("The request should have been ended for silence."); }, (caught) => caught);
};

test("a chosen reasoning effort is sent as MiniMax's own field, on both hosts, and recorded beside the model", async (parent) => {
  for (const provider of ["minimax", "minimax_cn"]) {
    for (const level of LEVELS) {
      await parent.test(provider + " " + level, async () => {
        const { runtime, calls } = harness(() => sse(chatChunks(READY)));
        const result = await ask(runtime, { provider, reasoning_effort: level });
        assert.equal(result.completion_verified, true);
        const [body] = sent(calls);
        assert.equal(body.reasoning_effort, level, "top level, as MiniMax's chat completions document it");
        assert.equal(body.reasoning_split, true, "the split of thinking from the answer is as before");
        for (const other of ["thinking", "effort", "reasoning", "output_config"]) assert.equal(Object.hasOwn(body, other), false, other + " is not how this protocol names it");
        assert.equal(result.model_config.reasoning_effort, level);
        assert.equal(result.transcript.reasoning_effort, level);
        assert.ok(!JSON.stringify(result).includes(key), "the setting travels with the metadata, never with the key");
      });
    }
  }
});

test("with no effort chosen nothing is sent or recorded, so a request is exactly what it was", async (parent) => {
  for (const [name, changes] of [["left out", {}], ["empty", { reasoning_effort: "" }]]) {
    await parent.test(name, async () => {
      const { runtime, calls } = harness(() => sse(chatChunks(READY)));
      const result = await ask(runtime, changes);
      const [body] = sent(calls);
      for (const field of ["reasoning_effort", "thinking", "effort"]) assert.equal(Object.hasOwn(body, field), false, field);
      assert.equal(Object.hasOwn(result.model_config, "reasoning_effort"), false);
      assert.equal(Object.hasOwn(result.transcript, "reasoning_effort"), false);
    });
  }
});

test("the model name never decides whether a chosen level is sent: MiniMax is asked, and may refuse", async () => {
  for (const model of ["MiniMax-M4", "MiniMax-M4-Highspeed", "MiniMax-M3.1-Flash", "MiniMax-M3", "model-example"]) {
    const { runtime, calls } = harness(() => sse(chatChunks(READY)));
    await ask(runtime, { model, reasoning_effort: "high" });
    assert.equal(sent(calls)[0].reasoning_effort, "high", model);
  }
});

test("a level outside the five MiniMax documents is refused before any request, and none is not one of them", async (parent) => {
  for (const bad of ["none", "off", "disabled", "minimal", "ultra", "LOW", "Low", " low", "low ", 3, null, true, ["low"], {}]) {
    await parent.test(JSON.stringify(bad), async () => {
      const { runtime, calls } = harness(neverCalled);
      const error = await ask(runtime, { reasoning_effort: bad }).then(() => { throw new Error("must be refused"); }, (caught) => caught);
      assert.match(error.message, /^Reasoning effort must be one of low, medium, high, xhigh, max, or empty for the provider’s own default\.$/);
      assert.equal(calls.length, 0, "not even the reference bundle was fetched");
    });
  }
});

test("only MiniMax has the setting: every other provider refuses a level and takes an empty one", async (parent) => {
  for (const [provider, protocol] of [["openai", "openai_chat"], ["anthropic", "anthropic_messages"], ["custom", "openai_chat"], ["custom", "anthropic_messages"]]) {
    await parent.test(provider + " " + protocol, async () => {
      // A MiniMax model name behind another provider does not make it MiniMax.
      const asked = { provider, protocol, model: "MiniMax-M4" };
      const refused = harness(neverCalled);
      const error = await refused.runtime.chat({ message: "Summarise the reference set.", model_config: config({ ...asked, reasoning_effort: "low" }) }).then(() => { throw new Error("must be refused"); }, (caught) => caught);
      assert.match(error.message, new RegExp("^Reasoning effort is a setting for MiniMax models\\. Leave it empty for " + provider + "\\.$"));
      assert.equal(refused.calls.length, 0);
      const { runtime, calls } = harness(() => reply({ reasoning: "Ready." }, { anthropic: protocol === "anthropic_messages" }));
      const result = await runtime.chat({ message: "Summarise the reference set.", model_config: config({ ...asked, reasoning_effort: "" }) });
      assert.equal(result.completion_verified, true);
      for (const field of ["reasoning_effort", "thinking", "effort", "output_config"]) assert.equal(Object.hasOwn(sent(calls)[0], field), false, field);
      assert.equal(Object.hasOwn(result.model_config, "reasoning_effort"), false);
    });
  }
});

test("the five model settings are still the only ones: the sixth field is the effort and nothing else", async () => {
  const { runtime, calls } = harness(neverCalled);
  const error = await ask(runtime, { surprise: "yes" }).then(() => { throw new Error("must be refused"); }, (caught) => caught);
  assert.match(error.message, /^Model settings require provider, API format, API key, model name and full API URL\.$/);
  const both = await ask(runtime, { surprise: "yes", reasoning_effort: "low" }).then(() => { throw new Error("must be refused"); }, (caught) => caught);
  assert.match(both.message, /^Model settings require provider/, "an extra field is not excused by the effort beside it");
  assert.equal(calls.length, 0);
});

test("every request of a run carries the chosen effort, the turn after a tool included", async () => {
  let turns = 0;
  const { runtime, calls } = harness(() => {
    turns += 1;
    return reply(turns === 1
      ? { reasoning: "Reading the endpoint.", tool_calls: [{ interface: "activity_endpoint", arguments: { enzyme_id: "Ssal-KRED", substrate_id: "2a" }, rationale: "named in the question" }] }
      : { reasoning: "The stored endpoint is shown above exactly as the tool returned it." });
  });
  const result = await runtime.chat({ message: "Ssal-KRED on 2a?", model_config: m4config({ reasoning_effort: "medium" }) });
  assert.equal(result.completion_verified, true);
  assert.equal(result.transcript.turns.length, 2);
  assert.deepEqual(sent(calls).map((body) => body.reasoning_effort), ["medium", "medium"]);
});

test("a gateway that does not know the setting has it dropped by name, says so, and is asked again next run", async () => {
  // This gateway knows neither extra, and says so one at a time, as gateways do.
  const strict = (url, options) => {
    const body = JSON.parse(options.body);
    if (body.reasoning_split !== undefined) return refusal("Unrecognized request argument supplied: reasoning_split");
    if (body.reasoning_effort !== undefined) return refusal("Unrecognized request argument supplied: reasoning_effort");
    return sse(chatChunks(READY));
  };
  const { runtime, calls } = harness(strict);
  const first = await ask(runtime, { reasoning_effort: "low" });
  assert.equal(first.completion_verified, true);
  const bodies = sent(calls);
  assert.deepEqual(bodies.map((body) => [body.reasoning_split, body.reasoning_effort]), [[true, "low"], [undefined, "low"], [undefined, undefined]]);
  for (const body of bodies) assert.equal(body.model, "MiniMax-M4", "the model is never dropped");
  assert.deepEqual(plain(first.transcript.provider_adaptations), [
    "dropped reasoning_split, which this model does not accept",
    "dropped reasoning_effort, which this model does not accept (it thinks at its own default depth)",
  ]);
  assert.match(first.transcript.caveat, /so the agent dropped reasoning_split, which this model does not accept, then dropped reasoning_effort, which this model does not accept \(it thinks at its own default depth\); the question and the tools were not changed\./);
  // The page still says "low", so the next run asks for it again and reports
  // its own drop. What the gateway said about reasoning_split is remembered,
  // as it always was; what it said about this setting is not, because a run
  // made without the setting has to say so itself.
  const second = await ask(runtime, { reasoning_effort: "low" });
  assert.equal(second.completion_verified, true);
  assert.deepEqual(sent(calls).slice(3).map((body) => [body.reasoning_split, body.reasoning_effort]), [[undefined, "low"], [undefined, undefined]]);
  assert.deepEqual(plain(second.transcript.provider_adaptations), ["dropped reasoning_effort, which this model does not accept (it thinks at its own default depth)"]);
  assert.match(second.transcript.caveat, /dropped reasoning_effort/);
});

test("a refusal that is about the value of the setting is raised as it stands, never answered by dropping it", async (parent) => {
  for (const message of [
    "Invalid value for reasoning_effort: 'xhigh'. Supported values are: 'low', 'medium', 'high'.",
    "reasoning_effort must be one of [low, medium, high]",
    "Unsupported value: 'max' is not supported for reasoning_effort with this model.",
    "Invalid parameter: reasoning_effort expected one of low, medium, high.",
  ]) {
    await parent.test(message, async () => {
      const { runtime, calls } = harness(() => refusal(message));
      const error = await ask(runtime, { reasoning_effort: "xhigh" }).then(() => { throw new Error("must be refused"); }, (caught) => caught);
      assert.match(error.message, /HTTP 400/);
      assert.ok(error.message.includes(message.slice(0, 40)), "the provider's own words are shown");
      const bodies = sent(calls);
      assert.equal(bodies.length, 1, "the request is not rewritten and sent again");
      assert.equal(bodies[0].reasoning_effort, "xhigh", "the user's choice is not taken away");
      assert.deepEqual(plain(error.data.transcript.provider_adaptations), []);
    });
  }
});

test("a gateway that will not stream is obeyed without losing the chosen effort", async () => {
  const { runtime, calls } = harness((url, options) => (JSON.parse(options.body).stream
    ? refusal("Unsupported parameter: stream")
    : reply({ reasoning: "Ready to inspect the reference evidence." })));
  const result = await ask(runtime, { reasoning_effort: "medium" });
  assert.equal(result.completion_verified, true);
  const bodies = sent(calls);
  assert.equal(bodies[0].stream, true);
  assert.equal(bodies[1].stream, undefined);
  assert.deepEqual(bodies.map((body) => body.reasoning_effort), ["medium", "medium"]);
});

test("a request ended for silence names the setting, with the level now in force", async (parent) => {
  for (const [name, changes, expected] of [
    ["default", {}, DEFAULT_NOTE],
    ["set to max", { reasoning_effort: "max" }, /Reasoning effort is set to max; a lower level thinks for less time, and can be chosen under Model settings, Reasoning effort\. Send the question again\./],
    ["set to xhigh", { reasoning_effort: "xhigh" }, /Reasoning effort is set to xhigh; a lower level/],
    ["set to medium", { reasoning_effort: "medium" }, /Reasoning effort is set to medium; a lower level/],
    ["M4 Highspeed", { model: "MiniMax-M4-Highspeed" }, /Reasoning effort is at the provider’s default \(max for MiniMax-M4-Highspeed\)/],
    ["M3.1 Flash", { model: "MiniMax-M3.1-Flash", reasoning_effort: "high" }, /Reasoning effort is set to high/],
    ["a model name typed in other letters", { model: " minimax-m4 " }, /Reasoning effort is at the provider’s default \(max for minimax-m4\)/],
    ["the global host", { provider: "minimax" }, DEFAULT_NOTE],
  ]) {
    await parent.test(name, async () => {
      const error = await silenceOf(changes);
      assert.match(error.message, /stopped sending data for 120 s and the request was ended/);
      assert.match(error.message, /Before that it had sent 1 events: 0 characters of reasoning and 0 of the answer\.|Before that it had sent 1 events?: 14 characters of reasoning and 0 of the answer\./);
      assert.match(error.message, expected);
      assert.match(error.data.transcript.stopped_because, expected, "the transcript says the same");
    });
  }
});

test("a request ended for silence says nothing about a setting that cannot help", async (parent) => {
  for (const [name, changes] of [
    ["already at low", { reasoning_effort: "low" }],
    ["a model MiniMax does not document it for", { model: "MiniMax-M3" }],
    ["an unlisted model", { model: "model-example" }],
    ["an unlisted model with a level chosen", { model: "model-example", reasoning_effort: "high" }],
    ["another provider that names a MiniMax model", { provider: "custom", model: "MiniMax-M4" }],
  ]) {
    await parent.test(name, async () => {
      const error = await silenceOf(changes);
      assert.match(error.message, /stopped sending data for 120 s and the request was ended/);
      assert.doesNotMatch(error.message, SETTING_WORDS);
    });
  }
});

test("a request that never answered at all is told about the setting too, streamed or not", async () => {
  const hangs = (options) => new Promise((resolve, reject) => options.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true }));
  // Streamed, and not one byte arrived: the stream is described as empty.
  const never = await silenceOf({}, (url, options) => hangs(options));
  assert.match(never.message, /stopped sending data for 120 s/);
  assert.match(never.message, /Nothing at all had arrived before that\./);
  assert.match(never.message, DEFAULT_NOTE);
  // A gateway that refused `stream` and then went quiet has no stream to
  // describe, and is told about the setting all the same.
  const plain = await silenceOf({ reasoning_effort: "high" }, (url, options) => (JSON.parse(options.body).stream ? refusal("Unsupported parameter: stream") : hangs(options)));
  assert.match(plain.message, /stopped sending data for 120 s/);
  assert.doesNotMatch(plain.message, /Before that it had sent|Nothing at all had arrived/, "no stream was opened, so none is described");
  assert.match(plain.message, /Reasoning effort is set to high; a lower level thinks for less time/);
});

test("an empty reply from a model whose effort can be lowered names the setting, and never the generic advice beside it", async (parent) => {
  const thought = [m4({ reasoning_content: "I am thinking about " }), m4({ reasoning_content: "the answer." })];
  const kinds = [
    ["the stream was closed on a long reply", () => m4wire(thought, { done: false }), /the stream ended before the model finished/],
    ["it finished on its reasoning alone", () => m4wire([thought[0], { ...thought[1], choices: [{ ...thought[1].choices[0], finish_reason: "stop" }] }]), /without writing an answer/],
    ["a think block that never closes", () => m4wire([m4({ content: "<think>weighing the scaffolds, and then" }, "stop")]), /never closed it/],
  ];
  for (const [name, make, what] of kinds) {
    await parent.test(name + ": default level", async () => {
      const { error } = await failureOf(make);
      assert.match(error.message, what);
      assert.match(error.message, DEFAULT_NOTE);
      assert.doesNotMatch(error.message, GENERIC_ADVICE);
    });
    await parent.test(name + ": a level chosen", async () => {
      const { error } = await failureOf(make, { reasoning_effort: "high" });
      assert.match(error.message, /Reasoning effort is set to high; a lower level thinks for less time/);
      assert.doesNotMatch(error.message, GENERIC_ADVICE);
    });
    await parent.test(name + ": already at low, the setting cannot help, so the generic advice stands", async () => {
      const { error } = await failureOf(make, { reasoning_effort: "low" });
      assert.match(error.message, what);
      assert.doesNotMatch(error.message, SETTING_WORDS);
      assert.match(error.message, GENERIC_ADVICE);
    });
    await parent.test(name + ": a model without the setting keeps the generic advice", async () => {
      const { error } = await failureOf(make, { model: "model-example" });
      assert.doesNotMatch(error.message, SETTING_WORDS);
      assert.match(error.message, GENERIC_ADVICE);
    });
  }
});

test("an empty reply that no think length explains does not mention the setting", async (parent) => {
  for (const [name, make] of [
    ["the content filter", () => m4wire([m4({}, "content_filter")])],
    ["a stream that carries only its terminator", () => m4wire([])],
    ["an empty body", () => new Response("", { headers: { "Content-Type": "text/event-stream" } })],
  ]) {
    await parent.test(name, async () => {
      const { error } = await failureOf(make);
      assert.doesNotMatch(error.message, SETTING_WORDS);
    });
  }
});

test("an open answer sends the chosen effort and records it, and names it when it goes quiet", async () => {
  const { runtime, calls } = harness(() => sse(chatChunks("A short answer, labelled as not evidence.")));
  const result = await runtime.openChat({ message: "Design a carbonyltransferase from the gut microbiota.", model_config: m4config({ reasoning_effort: "medium" }) });
  assert.equal(result.completion_verified, true);
  assert.equal(JSON.parse(calls[0].options.body).reasoning_effort, "medium");
  assert.equal(result.transcript.reasoning_effort, "medium");
  assert.equal(result.model_config.reasoning_effort, "medium");
  const plainAsk = harness(() => sse(chatChunks("A short answer, labelled as not evidence.")));
  const without = await plainAsk.runtime.openChat({ message: "Design a carbonyltransferase from the gut microbiota.", model_config: m4config() });
  assert.equal(Object.hasOwn(JSON.parse(plainAsk.calls[0].options.body), "reasoning_effort"), false);
  assert.equal(Object.hasOwn(without.transcript, "reasoning_effort"), false);
  const { runtime: quiet } = harness(goesQuiet, quickSilence);
  const error = await quiet.openChat({ message: "Design a carbonyltransferase from the gut microbiota.", model_config: m4config() }).then(() => { throw new Error("must fail"); }, (caught) => caught);
  assert.match(error.message, /stopped sending data for 120 s/);
  assert.match(error.message, DEFAULT_NOTE);
});

test("the runtime publishes the levels, the default and the documented models once, for the page to read", () => {
  const { runtime } = harness(neverCalled);
  const { levels, defaultLevel, models, documented } = runtime.reasoningEffort;
  assert.deepEqual([...levels], LEVELS);
  assert.equal(defaultLevel, "max");
  assert.deepEqual([...models], ["MiniMax-M4", "MiniMax-M4-Highspeed", "MiniMax-M3.1-Flash"]);
  for (const name of models) assert.equal(documented(name), true, name);
  assert.equal(documented(" minimax-m4 "), true, "the name is read as the request will read it");
  for (const name of ["MiniMax-M3", "MiniMax-M4-Flash", "model-example", "", "gpt-5"]) assert.equal(documented(name), false, JSON.stringify(name));
  assert.ok(Object.isFrozen(levels) && Object.isFrozen(models) && Object.isFrozen(runtime.reasoningEffort));
  assert.throws(() => levels.push("none"), /not extensible/);
});

// ---------------------------------------------------------------------------
// No count limits, and an answer at the end of every run. The number of turns,
// of calls in a turn and of calls in all used to be 6, 4 and 20, and a question
// that needed a twenty-first call ended with no answer. Nothing counts them now
// unless a caller names a limit; what ends a run is its time, the size of what is
// sent, a model that only repeats itself and the person's Stop -- and each of
// those that ends a run first asks the model for its answer from what it gathered.
// ---------------------------------------------------------------------------
const WRAP_UP = /cannot run any more tool calls in this run/;
const sum = (expression) => ({ interface: "calculate", arguments: { expression } });

test("no count limits: thirty turns of three calls each run, and the model's own answer ends the run", async () => {
  let requests = 0;
  let serial = 0;
  const { runtime } = harness(() => (++requests <= 30
    ? reply({ reasoning: "More.", tool_calls: Array.from({ length: 3 }, () => sum("1+" + serial++)) })
    : reply({ reasoning: "Ninety sums were run; none of them concerns a kcat." })));
  const result = await runtime.chat({ message: "Inspect evidence.", model_config: config() });
  const transcript = result.transcript;
  assert.equal(requests, 31);
  assert.equal(transcript.tool_calls_made, 90);
  assert.equal(transcript.turns.length, 31);
  assert.ok(transcript.turns.slice(0, 30).every((turn) => turn.results.length === 3 && turn.clipped === undefined && turn.repeated === undefined));
  assert.equal(transcript.stopped_because, "the model answered without asking for another tool");
  assert.equal(transcript.wrapped_up, undefined);
  assert.equal(transcript.context_compacted, undefined, "nothing was left out while it all fitted");
  assert.deepEqual(plain(transcript.limits), { max_turns: null, max_calls_per_turn: null, max_calls_total: null, max_result_bytes: 8000, max_wall_seconds: 900, max_corrections: 2 });
  assert.doesNotMatch(transcript.caveat, /stopped before the model chose/);
});

test("a limit a caller names is a positive whole number or null, and anything else is refused before a request", async (parent) => {
  for (const limits of [{ max_turns: 0 }, { max_turns: -1 }, { max_calls_total: 2.5 }, { max_calls_per_turn: "4" }, { max_wall_seconds: 5 }, { max_corrections: 9 }, { turns: 3 }, "6", [], 6]) {
    await parent.test(JSON.stringify(limits), async () => {
      const { runtime, calls } = harness(() => reply({ reasoning: "unused" }));
      await assert.rejects(runtime.chat({ message: "Inspect evidence.", model_config: config(), limits }), (error) => {
        assert.match(error.message, /limit|must be/);
        assert.equal(error.data.completion_verified, false);
        return true;
      });
      assert.equal(calls.length, 0, "no request was made");
    });
  }
  for (const limits of [undefined, null, {}, { max_turns: null, max_calls_total: null }]) {
    const { runtime } = harness(() => reply({ reasoning: "Nothing was needed." }));
    const result = await runtime.chat({ message: "Inspect evidence.", model_config: config(), limits });
    assert.equal(result.transcript.limits.max_turns, null, JSON.stringify(limits));
  }
});

test("asked for its answer, a model that asks for tools is told none can run, and then asked again", async () => {
  const requests = [];
  const { runtime } = harness((url, options) => {
    requests.push(JSON.parse(options.body).messages);
    return requests.length === 1 || requests.length === 2 ? reply({ tool_calls: [sum("1+" + requests.length)] }) : reply({ reasoning: "One sum was run; it settles nothing about a kcat." });
  });
  const result = await runtime.chat({ message: "Inspect evidence.", model_config: config(), limits: { max_turns: 1 } });
  assert.equal(requests.length, 3);
  assert.equal(result.answer, "One sum was run; it settles nothing about a kcat.");
  assert.equal(result.transcript.tool_calls_made, 1, "the calls it asked for after being told were not run");
  assert.equal(result.transcript.wrap_up_refusals, 1);
  assert.deepEqual(plain(result.transcript.turns.map((turn) => turn.not_run)), [null, ["calculate"], null]);
  assert.equal(result.transcript.turns[1].correction.attempt, 1);
  const told = requests[2].at(-1).content;
  assert.match(told, /^No tool call can run in this run: the turn limit of 1 was reached\. Your last reply asked for tools and held no answer, so it was discarded: nothing in it was run\./);
  assert.match(told, WRAP_UP, "and the request for the answer is repeated beside it");
  assert.match(result.transcript.caveat, /the model asked for tools once instead of answering; the agent told it again and discarded that reply, and nothing in it was run\./);
});

test("a model that asks for tools every time it is asked to answer ends with a reason, and no call was run for it", async () => {
  const requests = [];
  const { runtime } = harness((url, options) => { requests.push(JSON.parse(options.body).messages); return reply({ tool_calls: [sum("1+" + requests.length)] }); });
  const error = await runtime.chat({ message: "Inspect evidence.", model_config: config(), limits: { max_turns: 1 } }).then(() => { throw new Error("must fail"); }, (caught) => caught);
  assert.equal(requests.length, 4, "one turn of tools, the request for the answer, and two corrections");
  assert.equal(error.message, "The model asked for tool calls instead of answering, after it was told that none could run (the turn limit of 1 was reached).");
  assert.equal(error.data.completion_verified, false);
  assert.equal(error.data.transcript.answer, "");
  assert.equal(error.data.transcript.tool_calls_made, 1);
  assert.equal(error.data.transcript.wrap_up_refusals, 2);
  assert.match(error.data.transcript.caveat, /asked for tools 2 times instead of answering/);
  assert.match(error.data.transcript.caveat, /did not produce one/);
});

test("when no correction is left, what a model wrote beside the calls it was told not to make is its answer, and the calls are not run", async () => {
  const requests = [];
  const { runtime } = harness((url, options) => {
    requests.push(JSON.parse(options.body).messages);
    return reply({ reasoning: requests.length === 1 ? "Looking." : "The one sum gives nothing more.", tool_calls: [sum("1+" + requests.length)] });
  });
  const result = await runtime.chat({ message: "Inspect evidence.", model_config: config(), limits: { max_turns: 1 } });
  assert.equal(requests.length, 4);
  assert.equal(result.completion_verified, true);
  assert.equal(result.answer, "The one sum gives nothing more.");
  assert.equal(result.transcript.tool_calls_made, 1);
  assert.equal(result.transcript.wrap_up_refusals, 2);
  assert.deepEqual(plain(result.transcript.turns.at(-1).not_run), ["calculate"]);
});

test("the numeric guard still checks the answer a wrapped-up run asks for", async () => {
  const requests = [];
  const { runtime } = harness((url, options) => {
    requests.push(JSON.parse(options.body).messages);
    return requests.length === 1 ? reply({ tool_calls: [sum("1+1")] }) : requests.length === 2 ? reply({ reasoning: "Its kcat is 30 s-1." }) : reply({ reasoning: "The sum gives no kcat." });
  });
  const result = await runtime.chat({ message: "What is its kcat?", model_config: config(), limits: { max_turns: 1 } });
  assert.equal(requests.length, 3);
  assert.equal(result.answer, "The sum gives no kcat.");
  assert.equal(result.transcript.guard_corrections, 1);
  assert.equal(result.transcript.turns[1].guard.refused, true);
  const told = requests[2].at(-1).content;
  assert.match(told, FEEDBACK);
  assert.match(told, WRAP_UP, "a correction made after the tools stopped says so again");
});

test("when the run's time passes it stops running tools and asks for its answer instead of ending", async () => {
  const bodies = [];
  const { runtime, scheduled } = harness(async (url, options) => {
    bodies.push(JSON.parse(options.body));
    if (bodies.length === 1) {
      await new Promise((resolve) => setTimeout(resolve, 80));
      return reply({ reasoning: "Looking.", tool_calls: [sum("1+1"), sum("2+2")] });
    }
    return reply({ reasoning: "No evidence was gathered before the time ran out." });
  }, { timers: (delay) => (delay === 900000 ? 30 : delay) });
  const result = await runtime.chat({ message: "Inspect evidence.", model_config: config() });
  assert.equal(bodies.length, 2);
  assert.equal(result.completion_verified, true);
  assert.equal(result.answer, "No evidence was gathered before the time ran out.");
  assert.equal(result.transcript.tool_calls_made, 0, "the calls that arrived after the time had passed were not run");
  assert.equal(result.transcript.turns[0].clipped, "None of the 2 tool calls was executed: the run reached its 900 s time limit.");
  assert.equal(result.transcript.wrapped_up, "the run reached its 900 s time limit");
  assert.ok(scheduled.includes(300000), "the time allowed for the answer was armed");
  const told = bodies[1].messages.at(-1).content;
  assert.match(told, /none of your 2 tool calls was run, because the run reached its 900 s time limit/);
  assert.match(told, /No tool has run yet, so there are no results: answer only what needs none, say plainly that no evidence was gathered/);
  assert.match(result.transcript.caveat, /written from what had been gathered up to then \(no tool result\)/);
});

// The words the agent says to the model are the Python backend's, character for character
// (tests/test_toolloop.py, TheWordsTheAgentSaysToTheModel holds the same strings).
const SAID = {
  withResults: (reason) => "The agent cannot run any more tool calls in this run: " + reason + ". Do not request tools. Answer now, from the tool results above and nothing else: say what they establish, what they do not, and what would settle the rest. Reply with one JSON object with \"reasoning\" (your answer, citing the rows it rests on) and, only if the data cannot settle something you need, \"questions\", and no \"tool_calls\".",
  noResults: "The agent cannot run any more tool calls in this run: the run reached its 900 s time limit. Do not request tools. No tool has run yet, so there are no results: answer only what needs none, say plainly that no evidence was gathered, and say what would have to be looked up. Reply with one JSON object with \"reasoning\" (your answer, citing the rows it rests on) and, only if the data cannot settle something you need, \"questions\", and no \"tool_calls\".",
  refusal: "No tool call can run in this run: the turn limit of 1 was reached. Your last reply asked for tools and held no answer, so it was discarded: nothing in it was run. Answer now from the tool results already above, in one JSON object with \"reasoning\" and no \"tool_calls\".",
  repeatThree: "Note: all 3 calls in your last turn repeated calls you had already made, with the same arguments, so they returned what they returned before. Asking again will not give more: use the results you have, make a different call, or answer.",
  repeatOne: "Note: the call in your last turn repeated a call you had already made, with the same arguments, so it returned what it returned before. Asking again will not give more: use the results you have, make a different call, or answer.",
  clipped: "Note: only the first 2 of your 3 tool calls were run, because the total limit of 2 tool calls was reached. The others were not run and are not in the results above; ask for them again if you still need them.",
  noneRun: "Note: none of your 1 tool calls was run, because the run reached its 900 s time limit.",
};

test("the words the agent says to the model are the Python backend's, character for character", async () => {
  const three = () => [sum("1+1"), sum("2+2"), sum("3+3")];
  // A repeated turn, then the turn limit.
  let bodies = [];
  let { runtime } = harness((url, options) => {
    bodies.push(JSON.parse(options.body));
    return bodies.length <= 2 ? reply({ reasoning: "Again.", tool_calls: three() }) : reply({ reasoning: "From the results." });
  });
  await runtime.chat({ message: "Inspect evidence.", model_config: config(), limits: { max_turns: 2 } });
  assert.ok(bodies[2].messages.at(-1).content.endsWith(SAID.repeatThree + "\n\n" + SAID.withResults("the turn limit of 2 was reached")));
  assert.ok(!bodies[1].messages.at(-1).content.includes("repeated"), "the first time is not a repeat");
  // A single repeated call.
  bodies = [];
  ({ runtime } = harness((url, options) => {
    bodies.push(JSON.parse(options.body));
    return bodies.length <= 2 ? reply({ reasoning: "Again.", tool_calls: [sum("1+1")] }) : reply({ reasoning: "From the results." });
  }));
  await runtime.chat({ message: "Inspect evidence.", model_config: config() });
  assert.ok(bodies[2].messages.at(-1).content.endsWith(SAID.repeatOne), "no request for the answer when nothing stopped the tools");
  // A total limit in the middle of a turn.
  bodies = [];
  ({ runtime } = harness((url, options) => {
    bodies.push(JSON.parse(options.body));
    return bodies.length === 1 ? reply({ reasoning: "Reading.", tool_calls: three() }) : reply({ reasoning: "From the results." });
  }));
  await runtime.chat({ message: "Inspect evidence.", model_config: config(), limits: { max_calls_total: 2 } });
  assert.ok(bodies[1].messages.at(-1).content.endsWith(SAID.clipped + "\n\n" + SAID.withResults("the total limit of 2 tool calls was reached")));
  // A reply that asks for tools when it was to be the answer.
  bodies = [];
  ({ runtime } = harness((url, options) => {
    bodies.push(JSON.parse(options.body));
    return bodies.length <= 2 ? reply({ reasoning: "Reading.", tool_calls: [sum("1+" + bodies.length)] }) : reply({ reasoning: "Answer." });
  }));
  await runtime.chat({ message: "Inspect evidence.", model_config: config(), limits: { max_turns: 1 } });
  assert.equal(bodies[2].messages.at(-1).content, SAID.refusal + "\n\n" + SAID.withResults("the turn limit of 1 was reached"));
  // The time limit before any call could start.
  bodies = [];
  ({ runtime } = harness(async (url, options) => {
    bodies.push(JSON.parse(options.body));
    if (bodies.length === 1) {
      await new Promise((resolve) => setTimeout(resolve, 80));
      return reply({ reasoning: "Looking.", tool_calls: [sum("1+1")] });
    }
    return reply({ reasoning: "Nothing was gathered." });
  }, { timers: (delay) => (delay === 900000 ? 30 : delay) }));
  await runtime.chat({ message: "Inspect evidence.", model_config: config() });
  assert.equal(bodies[1].messages.at(-1).content.split("\n\n").slice(-2).join("\n\n"), SAID.noneRun + "\n\n" + SAID.noResults);
});

test("the corrections are one budget, whatever they were for", async () => {
  // One reply refused by the numeric guard, then two that ask for tools after being told none can run:
  // the second of those finds the budget of two spent, so it is the last request.
  const bodies = [];
  const { runtime } = harness((url, options) => {
    bodies.push(JSON.parse(options.body));
    if (bodies.length === 1) return reply({ reasoning: "Reading.", tool_calls: [sum("1+1")] });
    if (bodies.length === 2) return reply({ reasoning: "The kcat is 30 s-1, clearly." });
    return reply({ tool_calls: [sum("2+" + bodies.length)] });
  });
  const failure = await runtime.chat({ message: "Inspect evidence.", model_config: config(), limits: { max_turns: 1 } }).catch((error) => error);
  assert.ok(failure?.data?.transcript, "the run failed, and the failure carries its record");
  assert.equal(failure.data.completion_verified, false);
  assert.equal(bodies.length, 4, "the turn, the answer that was refused, and one correction each way");
  const transcript = failure.data.transcript;
  assert.equal(transcript.guard_corrections, 1);
  assert.equal(transcript.wrap_up_refusals, 1);
  assert.deepEqual(plain(transcript.turns.map((turn) => turn.correction?.attempt ?? null)), [null, 1, 2, null]);
  assert.match(transcript.stopped_because, /no correction was left after 1 reply that asked for tools|asked for tool calls instead of answering/);
});

test("a turn with one new call among calls already made is not a repeat", async () => {
  const bodies = [];
  const { runtime } = harness((url, options) => {
    bodies.push(JSON.parse(options.body));
    if (bodies.length === 1) return reply({ reasoning: "One.", tool_calls: [sum("1+1")] });
    if (bodies.length === 2) return reply({ reasoning: "Two.", tool_calls: [sum("1+1"), sum("2+2")] });
    return reply({ reasoning: "Done." });
  });
  const result = await runtime.chat({ message: "Inspect evidence.", model_config: config() });
  assert.deepEqual(plain(result.transcript.turns.map((turn) => turn.repeated === true)), [false, false, false]);
  assert.ok(!bodies[2].messages.at(-1).content.includes("repeated"), "the model is not told that it repeated itself");
});

test("the time allowed for the answer after the run's time is itself bounded", async () => {
  let requests = 0;
  const { runtime } = harness((url, options) => {
    requests++;
    if (requests === 1) return new Promise((resolve) => setTimeout(() => resolve(reply({ tool_calls: [sum("1+1")] })), 40));
    return new Promise((resolve, reject) => options.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true }));
  }, { timers: (delay) => (delay === 900000 ? 10 : delay === 300000 ? 80 : 5000) });
  const error = await runtime.chat({ message: "Inspect evidence.", model_config: config() }).then(() => { throw new Error("must fail"); }, (caught) => caught);
  assert.equal(requests, 2, "the request for the answer was made, and then ended");
  assert.match(error.message, /900 s wall-clock limit was reached, and the 300 s allowed after it for an answer ran out/);
  assert.equal(error.data.completion_verified, false);
  assert.equal(error.data.transcript.answer, "");
  assert.equal(error.data.transcript.wrapped_up, "the run reached its 900 s time limit");
  assert.match(error.data.transcript.caveat, /did not produce one/);
});

test("a model that asks for the same calls again and again is told so, and then asked for its answer", async () => {
  const bodies = [];
  const { runtime } = harness((url, options) => {
    const body = JSON.parse(options.body);
    bodies.push(body);
    return WRAP_UP.test(body.messages.at(-1).content)
      ? reply({ reasoning: "The same sum kept coming back; it settles nothing about a kcat." })
      : reply({ reasoning: "Again.", tool_calls: [sum("1+1")] });
  });
  const result = await runtime.chat({ message: "Inspect evidence.", model_config: config() });
  assert.equal(bodies.length, 5);
  assert.deepEqual(plain(result.transcript.turns.map((turn) => turn.repeated ?? false)), [false, true, true, true, false]);
  assert.equal(result.transcript.tool_calls_made, 4, "a repeated call is still run");
  assert.equal(result.transcript.wrapped_up, "the model asked for the same tool calls again, 3 turns in a row");
  assert.doesNotMatch(bodies[1].messages.at(-1).content, /repeated/, "the first turn is not a repeat");
  assert.match(bodies[2].messages.at(-1).content, /Note: the call in your last turn repeated a call you had already made, with the same arguments, so it returned what it returned before\. Asking again will not give more/);
  assert.match(bodies[4].messages.at(-1).content, WRAP_UP);
});

test("a repeat is the same tool with the same arguments, whatever order they were written in", async () => {
  let requests = 0;
  const { runtime } = harness(() => (++requests === 1
    ? reply({ tool_calls: [{ interface: "calculate", arguments: { a: "1", b: "2" } }] })
    : requests === 2 ? reply({ tool_calls: [{ interface: "calculate", arguments: { b: "2", a: "1" } }] })
      : requests === 3 ? reply({ tool_calls: [{ interface: "calculate", arguments: { a: "1", b: "3" } }] }) : reply({ reasoning: "Done." })),
  { changeTools: (tools) => ({ ...tools, execute: async (call) => ({ tool: call.interface, arguments: call.arguments, rationale: "", ok: true, value: 1, truncated: false, elapsed_ms: 0 }) }) });
  const result = await runtime.chat({ message: "Inspect evidence.", model_config: config() });
  assert.deepEqual(plain(result.transcript.turns.map((turn) => turn.repeated ?? false)), [false, true, false, false]);
});

test("a new call ends a streak of repeats, so a run that keeps finding something new is not stopped", async () => {
  const asked = ["1+1", "1+1", "9+9", "9+9", "1+1"];
  let requests = 0;
  const { runtime } = harness(() => (requests < asked.length ? reply({ tool_calls: [sum(asked[requests++])] }) : reply({ reasoning: "Done." })));
  const result = await runtime.chat({ message: "Inspect evidence.", model_config: config() });
  // new, repeat, new, repeat, a call seen two turns before (a repeat), then the answer
  assert.deepEqual(plain(result.transcript.turns.map((turn) => turn.repeated ?? false)), [false, true, false, true, true, false]);
  assert.equal(result.transcript.wrapped_up, undefined, "two repeats in a row are not three");
  assert.equal(result.transcript.stopped_because, "the model answered without asking for another tool");
});

// ---------------------------------------------------------------------------
// A call refused for its arguments. The tools record such a call with no
// arguments and say only that "Tool arguments must be strings", so the model
// could not tell which of its calls was refused or why, and wrote the same
// numbers again. The record keeps what it sent, and the refusal names the
// argument. Nothing is converted: a number is still refused, not read as a string.
// ---------------------------------------------------------------------------
test("a call refused for its arguments keeps what the model sent, and says which argument was wrong and how to write it", async () => {
  const bodies = [];
  const { runtime } = harness((url, options) => {
    bodies.push(JSON.parse(options.body));
    return bodies.length === 1
      ? reply({ tool_calls: [
        { interface: "calculate", arguments: { expression: 5 } },
        { interface: "reference_summary", arguments: { limit: "5" } },
        { interface: "calculate", arguments: { expression: "2+2", size: true, reviewed_only: false } },
        { interface: "calculate", arguments: { expression: "2+2" } },
        { interface: "calculate", arguments: { expression: "x".repeat(900), extra: [1, 2] } },
        { interface: "activity_endpoint", arguments: { enzyme_id: 5, substrate_id: true } },
        { interface: "calculate", arguments: { expression: null } },
      ] })
      : reply({ reasoning: "Six calls were refused." });
  });
  const result = await runtime.chat({ message: "Inspect evidence.", model_config: config() });
  const [number, unknown, flags, fine, long, two, empty] = result.transcript.turns[0].results;
  assert.equal(number.ok, false);
  assert.deepEqual(plain(number.arguments), {});
  assert.deepEqual(plain(number.arguments_sent), { expression: 5 });
  assert.equal(number.refusal, "Tool arguments must be strings. “expression” was sent as a number (5). Send every argument as a JSON string, for example \"expression\": \"5\".");
  assert.deepEqual(plain(unknown.arguments_sent), { limit: "5" });
  assert.equal(unknown.refusal, "The tool received an unsupported argument. “limit” is not an argument of reference_summary, which takes no arguments.");
  assert.deepEqual(plain(flags.arguments_sent), { expression: "2+2", size: true, reviewed_only: false });
  assert.equal(flags.refusal, "The tool received an unsupported argument. “size”, “reviewed_only” are not arguments of calculate, which takes: expression.");
  assert.equal(fine.ok, true);
  assert.equal(Object.hasOwn(fine, "arguments_sent"), false, "a call that ran has its arguments recorded as they always were");
  assert.deepEqual(plain(fine.arguments), { expression: "2+2" });
  assert.equal(long.arguments_sent.expression.length, 512);
  assert.ok(long.arguments_sent.expression.endsWith("…"));
  assert.equal(long.arguments_sent.extra, "[1,2]");
  assert.equal(two.refusal, "Tool arguments must be strings. “enzyme_id” was sent as a number (5); “substrate_id” was sent as a boolean (true). Send every argument as a JSON string, for example \"enzyme_id\": \"5\".");
  assert.equal(empty.refusal, "Tool arguments must be strings. “expression” was sent as null (null). Send every argument as a JSON string, written as the tool’s description says.");
  // What the model reads on its next turn is the same record, so it can correct itself.
  const told = bodies[1].messages.at(-1).content;
  assert.match(told, /“expression” was sent as a number \(5\)/);
  assert.match(told, /"arguments_sent":\{"expression":5\}/);
  assert.equal(result.transcript.tool_calls_made, 7);
});

test("the model is told, with the tools, that every argument is a JSON string", async () => {
  const bodies = [];
  const { runtime } = harness((url, options) => { bodies.push(JSON.parse(options.body)); return reply({ reasoning: "Nothing was needed." }); });
  await runtime.chat({ message: "Inspect evidence.", model_config: config() });
  assert.match(bodies[0].messages[0].content, /Every tool argument value is a JSON string, a number or a flag included: write "size": "25" and "reviewed_only": "false", never 25 or false\./);
});

test("a refused call's arguments are kept without the credential, in the record and in what the model is sent", async () => {
  const bodies = [];
  const { runtime } = harness((url, options) => {
    bodies.push(options.body);
    return bodies.length === 1 ? reply({ tool_calls: [{ interface: "calculate", arguments: { expression: key, extra: key } }] }) : reply({ reasoning: "Refused." });
  });
  const result = await runtime.chat({ message: "Inspect evidence.", model_config: config() });
  assert.equal(result.transcript.turns[0].results[0].ok, false);
  assert.ok(result.transcript.turns[0].results[0].arguments_sent.expression.includes("credential redacted"));
  assert.ok(!JSON.stringify(result).includes(key));
  assert.ok(!bodies[1].includes(key));
});

test("a refusal that is not about arguments is left as the tool wrote it", async () => {
  let requests = 0;
  const { runtime } = harness(() => (++requests === 1
    ? reply({ tool_calls: [{ interface: "list_constructs", arguments: { tier: "core" } }, { interface: "calculate", arguments: { expression: "1/" } }, { interface: "kinetic_record", arguments: {} }] })
    : reply({ reasoning: "Refused." })));
  const result = await runtime.chat({ message: "Inspect evidence.", model_config: config() });
  const [missing, malformed, empty] = result.transcript.turns[0].results;
  assert.equal(missing.refusal, "No such browser tool is registered.");
  assert.equal(missing.arguments_sent.tier, "core", "what was sent is kept for any refusal that recorded none");
  assert.equal(malformed.ok, false);
  assert.notEqual(malformed.refusal, "");
  assert.equal(Object.hasOwn(empty, "arguments_sent"), false, "a call with no arguments sent nothing to keep");
});
