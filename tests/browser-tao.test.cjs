"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

function runtime(reply, allowBundle = false) {
  const calls = [];
  let frames = 0;
  const document = {
    createElement(name) {
      assert.equal(name, "iframe");
      return {
        addEventListener(type, fn) { this[type] = fn; },
        remove() { frames--; },
        contentWindow: {
          postMessage(data, target, [port]) {
            assert.equal(target, "https://chat.impf.ai");
            assert.equal(data.type, "eagent.tao.v1");
            calls.push(data);
            reply(port, data);
          },
        },
      };
    },
    body: { append(frame) {
      assert.equal(frame.src, "https://chat.impf.ai/api/eagent");
      assert.equal(frame.hidden, true);
      frames++;
      frame.load();
    } },
  };
  const context = vm.createContext({ document, URL, AbortController, TextEncoder, TextDecoder, Response, MessageChannel,
    crypto: require("node:crypto").webcrypto, ReadableStream, Uint8Array, performance, setTimeout, clearTimeout,
    location: { origin: "https://enzyme.impf.ai" }, fetch: async url => {
      assert.ok(allowBundle && url === "./reference-data.json", "unexpected direct fetch");
      return new Response(fs.readFileSync(path.join(__dirname, "../web/reference-data.json")));
    } });
  if (allowBundle) vm.runInContext(fs.readFileSync(path.join(__dirname, "../web/reference-tools.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../web/browser-agent.js"), "utf8"), context);
  const api = context.EAgentBrowserRuntime;
  const ask = (model_config = api.tao, signal) => api.openChat({ model_config, message: "Hello", signal });
  return { api, ask, calls, frames: () => frames };
}

test("Tao-R1 connection probe sends no prompt or key and distinguishes sign-in from readiness", async () => {
  for (const status of [401, 200, 429, 503]) {
    const h = runtime(p => p.postMessage({ status }));
    const result = await h.api.testConnection(h.api.tao);
    assert.equal(result.status, status);
    assert.equal(result.verdict === "reachable", status === 200);
    assert.equal(h.calls[0].op, "check");
    assert.equal(h.calls[0].body, undefined);
    assert.equal(h.frames(), 0);
  }
});

test("Tao-R1 sends the public model name and reads split UTF-8 SSE on a dedicated port", async () => {
  const h = runtime(p => {
    p.postMessage({ status: 200, stream: true });
    const raw = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"你好"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    for (const byte of raw) p.postMessage({ chunk: Uint8Array.of(byte) });
    p.postMessage({ done: true });
  });
  for (let i = 0; i < 2; i++) {
    const result = await h.ask();
    assert.equal(result.answer, "你好");
    assert.equal(result.model_config.model, "Tao-R1");
    assert.equal(result.completion_verified, true);
    assert.equal(h.frames(), 0);
    const call = h.calls[i];
    assert.equal(call.op, "chat");
    assert.equal(JSON.parse(call.body).model, "Tao-R1");
    assert.equal(JSON.parse(call.body).stream, true);
    assert.match(call.turn, /^[a-f0-9-]{36}$/);
    assert.doesNotMatch(JSON.stringify(call), /authorization|api_key|x-tao-account/i);
  }
  assert.notEqual(h.calls[0].turn, h.calls[1].turn);
});

test("Tao-R1 rejects custom credentials, addresses and model substitutions before opening a frame", async () => {
  const h = runtime(() => assert.fail("invalid config was sent"));
  for (const patch of [{ api_key: "dummy" }, { model: "other" }, { api_url: "https://example.org/test" }]) {
    await assert.rejects(h.ask({ ...h.api.tao, ...patch }), /Invalid Tao-R1/);
  }
  assert.equal(h.calls.length, 0);
});

test("Tao-R1 failures keep the right HTTP status, cancellation discards partial results", async () => {
  const h = runtime(p => p.postMessage({ status: 401 }));
  await assert.rejects(h.ask(), e => e.status === 401 && /Sign in/.test(e.message));
  assert.equal(h.frames(), 0);
  const controller = new AbortController();
  const stalled = runtime(p => { p.postMessage({ status: 200, stream: true }); setImmediate(() => controller.abort()); });
  await assert.rejects(stalled.ask(undefined, controller.signal), /cancelled/);
  assert.equal(stalled.frames(), 0);
});

const wrapped = ']<]minimax[>[<tool_call>\n{"name":"calculate","arguments":{"expression":"85 * 3"}}\n</tool_call>';
function streamAnswer(port, content) {
  const event = JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }] });
  port.postMessage({ status: 200, stream: true });
  port.postMessage({ chunk: new TextEncoder().encode("data: " + event + "\n\n") });
  port.postMessage({ done: true });
}

test("Tao-R1 translates a complete native call, executes arithmetic once and keeps the same turn", async () => {
  const h = runtime((p) => streamAnswer(p, h.calls.length === 1 ? wrapped : '{"reasoning":"Calculation complete."}'), true);
  const result = await h.api.chat({ model_config: h.api.tao, message: "Calculate 85 * 3" });
  assert.equal(result.completion_verified, true);
  assert.equal(result.transcript.tool_calls_made, 1);
  assert.equal(result.transcript.turns[0].results[0].value.value, 255);
  assert.equal(result.transcript.turns[0].provider_reply.read_as_tool_calls, 1);
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[0].turn, h.calls[1].turn);
  assert.match(JSON.parse(h.calls[1].body).messages.at(-1).content, /255/);
  assert.equal(h.frames(), 0);
});

test("Tao-R1 never executes tool examples, partial packets, multiple packets or calls in open answers", async () => {
  for (const text of ["Example: " + wrapped, wrapped + "!", wrapped.slice(0, -1), wrapped + wrapped, wrapped.replace('"name":', '"extra":true,"name":')]) {
    const h = runtime(p => streamAnswer(p, text), true);
    await assert.rejects(h.api.chat({ model_config: h.api.tao, message: "Hello" }),
      e => /malformed JSON/.test(e.message) && e.data.transcript.tool_calls_made === 0);
    // The model is asked to answer again twice, under the same turn, and nothing
    // in any of those replies is run.
    assert.equal(h.calls.length, 3);
    assert.equal(new Set(h.calls.map(call => call.turn)).size, 1);
  }
  const h = runtime(p => streamAnswer(p, wrapped));
  assert.equal((await h.ask()).transcript.tool_calls_made, 0);
});

test("Tao-R1 runs calls it writes as text, the reply from the alignment report", async () => {
  const written = 'calculate\n{"expression":"20/22*100"}\ncalculate\n{"expression":"22/22*100"}';
  const h = runtime((p) => streamAnswer(p, h.calls.length === 1 ? written : '{"reasoning":"The compute engine is not running here."}'), true);
  const result = await h.api.chat({ model_config: h.api.tao, message: "Align MKTAYIAKQR with MKTAYLAKQR" });
  assert.equal(result.completion_verified, true);
  assert.equal(result.transcript.tool_calls_made, 2);
  assert.equal(result.transcript.turns[0].provider_reply.read_as_text_calls, 2);
  assert.match(result.transcript.caveat, /wrote 2 tool calls as plain text/);
  assert.equal(h.calls.length, 2);
  assert.match(JSON.parse(h.calls[0].body).messages[0].content, /compute engine is not running[\s\S]*Return just one JSON object/);
});

test("Tao-R1 is asked again for a reply that cannot be read, with no key and under the same turn", async () => {
  const progress = [];
  const h = runtime((p) => streamAnswer(p, h.calls.length === 1 ? "I will work it out by hand." : '{"reasoning":"Ready."}'), true);
  const result = await h.api.chat({ model_config: h.api.tao, message: "Hello", onProgress: line => progress.push(line) });
  assert.equal(result.answer, "Ready.");
  assert.equal(result.transcript.format_corrections, 1);
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[0].turn, h.calls[1].turn);
  const sent = JSON.parse(h.calls[1].body).messages.slice(-2);
  assert.deepEqual([sent[0].role, sent[0].content, sent[1].role], ["assistant", "I will work it out by hand.", "user"]);
  assert.match(sent[1].content, /^The agent could not read your last reply: it is not valid JSON/);
  assert.doesNotMatch(JSON.stringify(h.calls), /authorization|api_key/i);
  assert.ok(progress.some(line => /asking Tao-R1 to answer again, 1 of 2/.test(line)), progress.join("\n"));
});
