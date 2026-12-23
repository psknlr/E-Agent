"use strict";

// Runs the reference agent locally; credentials go only to the selected API.
(() => {
  const root = typeof window === "object" ? window : globalThis;
  // The number of model turns, of tool calls in one turn and of tool calls in
  // all is not limited: null is "no limit". They were 6, 4 and 20, and a
  // question that needed a twenty-first call ended with no answer at all. What
  // bounds a run now is its time, the size of what is sent to the model, the
  // check for a model that only repeats itself, and the person's Stop -- and
  // each of those that ends a run first asks the model for its answer from the
  // evidence gathered so far (see wrapUpNotice), so no run ends empty-handed
  // because it was long. A caller that wants a count limit can still name one
  // (chat's `limits`), and it is then handled the same way.
  //
  // max_wall_seconds is the time after which the agent stops running tools and
  // asks for the answer; a reasoning model can think for minutes on one hard
  // question, so 180 s here used to end runs that were working. The request is
  // streamed, so a long wait is visible and cancellable rather than a frozen
  // spinner. WRAP_UP_GRACE_MS is the extra time that request is given.
  //
  // max_corrections is how many times a reply the agent could not use -- not in
  // its format, or refused by the numeric guard -- may be handed back to the
  // model with what was wrong. Each one is a turn of the run, so it never
  // lengthens it; the Python backend holds the same number
  // (toolloop.LoopLimits.max_corrections).
  const LIMITS = Object.freeze({ max_turns: null, max_calls_per_turn: null, max_calls_total: null, max_result_bytes: 8000, max_wall_seconds: 900, max_corrections: 2 });
  // How long one provider request may stay SILENT, not how long it may take.
  // A stalled connection and a thinking model both take a long time; only the
  // stalled one stops sending bytes, so silence is what is bounded, and the
  // timer restarts on every byte that arrives.
  const SILENCE_MS = 120000;
  const MAX_RESPONSE_BYTES = 2097152;
  // A streamed reply is many small events, and a model that thinks at length
  // writes a great deal of thinking before its first word of answer: MiniMax's
  // own framing is some 350 bytes around every few characters. The ceiling a
  // single JSON reply gets is therefore far too small for one; the Python
  // backend reads streams at the same 16 MiB (request_client.MAX_STREAM_BYTES).
  const MAX_STREAM_BYTES = 16777216;
  const MAX_REFERENCE_BYTES = 3145728;
  const MAX_REQUEST_BYTES = 262144;
  const encoder = new TextEncoder();
  const normalStop = "the model answered without asking for another tool";
  const protocols = { minimax: "openai_chat", minimax_cn: "openai_chat", openai: "openai_chat", anthropic: "anthropic_messages", custom: null };
  // MiniMax's global and China platforms are one API on two hosts, so they
  // share every request and reply quirk below.
  const isMiniMax = (provider) => provider === "minimax" || provider === "minimax_cn";
  // How long a MiniMax model may think before it answers. Its chat completions
  // take that as `reasoning_effort` and document five levels for the models
  // that tune it -- MiniMax-M4, MiniMax-M4-Highspeed and MiniMax-M3.1-Flash --
  // read from its model-comparison and text-generation guides on 2026-12-19.
  // Left out, the model thinks at `max`, the slowest. `none` is not offered:
  // thinking cannot be turned off on these models, asking for it is a 400, and
  // a shorter think means a lower level. MiniMax-M3 has no depth tuning. The
  // names below only decide when this page says so; a model they do not list
  // still gets the setting if it was asked for, and a refusal is handled and
  // reported like any other (see DROPPABLE).
  const REASONING_EFFORTS = Object.freeze(["low", "medium", "high", "xhigh", "max"]);
  const EFFORT_DEFAULT = "max";
  const EFFORT_MODELS = Object.freeze(["MiniMax-M4", "MiniMax-M4-Highspeed", "MiniMax-M3.1-Flash"]);
  const tunable = (model) => EFFORT_MODELS.some((name) => name.toLowerCase() === String(model).trim().toLowerCase());
  let referenceBundle = null;

  const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  const bytes = (text) => encoder.encode(text).length;
  const cancelled = () => new Error("Request cancelled. The provider may still finish work already started.");
  const checkSignal = (signal) => { if (signal?.aborted) throw signal.reason instanceof Error && signal.reason.name !== "AbortError" ? signal.reason : cancelled(); };

  async function withSignal(promise, signal) {
    checkSignal(signal);
    return new Promise((resolve, reject) => {
      const abort = () => { try { checkSignal(signal); } catch (error) { reject(error); } };
      signal?.addEventListener("abort", abort, { once: true });
      Promise.resolve(promise).then(resolve, reject).finally(() => signal?.removeEventListener("abort", abort));
    });
  }

  // A credential is only redacted once it is long enough to be one. Without the
  // length floor a short string typed into the key field -- "a", "test" -- is
  // searched for in every answer and transcript, and ordinary words come back
  // mangled ("ketoreductases" -> "[credential redacted]etoreductases"), which
  // reads as corrupted evidence. The Python side applies the same floor
  // (harness/providers.py redact()).
  const REDACTABLE_KEY_LENGTH = 8;
  function redactString(value, key) {
    const variants = new Set();
    if (typeof key === "string" && key.length >= REDACTABLE_KEY_LENGTH) {
      variants.add(key);
      variants.add(encodeURIComponent(key));
      variants.add(encodeURIComponent(key).replace(/%20/g, "+"));
      let escaped = key;
      for (let index = 0; index < 4; index++) { escaped = JSON.stringify(escaped).slice(1, -1); variants.add(escaped); }
    }
    for (const variant of [...variants].sort((a, b) => b.length - a.length)) value = value.split(variant).join("[credential redacted]");
    return value;
  }

  function redact(value, key) {
    if (typeof value === "string") return redactString(value, key);
    if (Array.isArray(value)) return value.map((item) => redact(item, key));
    if (object(value)) return Object.fromEntries(Object.entries(value).map(([name, item]) => [redactString(name, key), redact(item, key)]));
    return value;
  }

  // The one setting that may accompany the five required fields. "" is the
  // provider's own default and sends nothing; anything else must be a level
  // MiniMax documents, and only MiniMax's models have one.
  function reasoningEffort(value, provider) {
    if (!Object.hasOwn(value, "reasoning_effort")) return "";
    const asked = value.reasoning_effort;
    if (typeof asked !== "string" || (asked !== "" && !REASONING_EFFORTS.includes(asked))) throw new Error("Reasoning effort must be one of " + REASONING_EFFORTS.join(", ") + ", or empty for the provider’s own default.");
    if (asked && !isMiniMax(provider)) throw new Error("Reasoning effort is a setting for MiniMax models. Leave it empty for " + provider + ".");
    return asked;
  }

  // Each call owns its hidden frame and a one-use message port. The frame handles
  // sign-in on the chat origin. It only returns status codes and response bytes.
  // No capability, cookie, credential or proxy URL ever comes from a template.
  const TAO = Object.freeze({ provider: "tao", protocol: "openai_chat", model: "Tao-R1", api_url: "https://chat-api.impf.ai/v1/chat/completions" });
  const providerLabel = config => config.provider === TAO.provider ? TAO.model : config.provider;
  function taoError(status) {
    if (status === 401) return "Sign in to 道乃久 at chat.impf.ai, then return here and retry.";
    if (status === 403) return "Access denied. Check your 道乃久 sign-in and browser settings.";
    if (status === 429) return "Tao-R1 rate or account limit reached. Check your quota on chat.impf.ai.";
    return "Tao-R1 could not complete this request. Check your connection and retry.";
  }
  function taoRequest(op, { body, turn, signal } = {}) {
    if (root.location?.origin !== "https://enzyme.impf.ai") throw new Error("Use Tao-R1 on https://enzyme.impf.ai.");
    checkSignal(signal);
    return new Promise((resolve) => {
      const origin = "https://chat.impf.ai";
      const frame = document.createElement("iframe");
      frame.title = "道乃久 · Tao-R1";
      frame.hidden = true;
      const { port1, port2 } = new MessageChannel();
      let stream, closed = false;
      const timer = setTimeout(() => finish(504), op === "chat" ? SILENCE_MS : 25000);
      function abort() { finish(499); }
      function finish(status) {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (status !== 200) port1.postMessage("cancel");
        port1.close();
        frame.remove();
        if (stream) {
          if (status === 200) stream.close();
          else stream.error(new Error(taoError(status)));
        } else resolve(new Response(status === 200 ? "" : taoError(status), { status }));
      }
      signal?.addEventListener("abort", abort, { once: true });
      port1.onmessageerror = () => finish(502);
      port1.onmessage = ({ data }) => {
        if (closed) return;
        if (data?.stream === true && data.status === 200 && op === "chat" && !stream) {
          clearTimeout(timer);
          resolve(new Response(new ReadableStream({
            start(controller) { stream = controller; },
            cancel() { stream = null; finish(499); },
          }), { headers: { "Content-Type": "text/event-stream" } }));
        } else if (stream && data?.chunk instanceof Uint8Array) stream.enqueue(data.chunk);
        else if (stream && data?.done) finish(200);
        else if (op === "check" && data?.status === 200) finish(200);
        else finish(Number.isInteger(data?.status) && data.status >= 400 && data.status < 600 ? data.status : 502);
      };
      frame.addEventListener("load", () => {
        if (!closed) frame.contentWindow.postMessage({ type: "eagent.tao.v1", op, body, turn }, origin, [port2]);
      }, { once: true });
      frame.addEventListener("error", () => finish(503), { once: true });
      frame.src = origin + "/api/eagent";
      document.body.append(frame);
    });
  }

  function modelConfiguration(value) {
    if (value?.provider === TAO.provider) {
      if (root.location?.origin !== "https://enzyme.impf.ai" || Object.keys(value).length !== 4 ||
          !Object.entries(TAO).every(([k, v]) => value[k] === v)) throw new Error("Invalid Tao-R1 account configuration.");
      // One user message can require more than one model request.
      return { ...TAO, turn: crypto.randomUUID() };
    }
    const fields = ["provider", "protocol", "api_key", "model", "api_url"];
    const extra = object(value) ? Object.keys(value).filter((name) => !fields.includes(name)) : [];
    if (!object(value) || extra.some((name) => name !== "reasoning_effort") || fields.some((name) => !Object.hasOwn(value, name) || typeof value[name] !== "string" || !value[name].trim())) throw new Error("Model settings require provider, API format, API key, model name and full API URL.");
    const config = Object.fromEntries(fields.map((name) => [name, value[name].trim()]));
    if (!Object.hasOwn(protocols, config.provider) || !["openai_chat", "anthropic_messages"].includes(config.protocol) || (protocols[config.provider] && protocols[config.provider] !== config.protocol)) throw new Error("The model provider and API format do not match.");
    if (config.api_key.length > 8192 || /[^\x20-\x7e]/.test(config.api_key)) throw new Error("Enter a bounded printable API key without line breaks.");
    if (config.model.length > 256 || /[\x00-\x1f\x7f]/.test(config.model)) throw new Error("Enter a model name of up to 256 characters without control characters.");
    const url = checkedUrl(config.api_url);
    let decoded;
    try { decoded = decodeURIComponent(config.api_url); } catch (_) { throw new Error("The API URL contains invalid percent encoding."); }
    if (redactString(config.api_url, config.api_key) !== config.api_url || decoded.includes(config.api_key)) throw new Error("Put the API key in its password field, never in the API URL.");
    config.api_url = resolveEndpoint(url.href, config.protocol);
    config.reasoning_effort = reasoningEffort(value, config.provider);
    return config;
  }

  // Shape checks that need no credential, shared by chat and the connection test.
  function checkedUrl(value) {
    if (typeof value !== "string" || value.length > 2048 || /[\s\\\x00-\x1f]/.test(value)) throw new Error("Enter a complete API URL without whitespace or backslashes.");
    let url;
    try { url = new URL(value); } catch (_) { throw new Error("Enter a complete model API URL with its request path."); }
    const local = ["localhost", "[::1]"].includes(url.hostname) || /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
    if (url.username || url.password || url.search || url.hash || url.pathname === "/" || (url.protocol !== "https:" && !(url.protocol === "http:" && local))) throw new Error("Use a full HTTPS API endpoint without URL credentials, query parameters or fragments. HTTP is allowed only on loopback.");
    return url;
  }

  // A provider's base URL (https://host/v1) is not an endpoint: POSTing to it
  // gets a 404 that carries no CORS headers, which a browser reports exactly
  // like an unreachable API. Complete it to the path it stands for.
  function resolveEndpoint(href, protocol) {
    if (!root.EAgentEndpoint || typeof root.EAgentEndpoint.resolve !== "function") throw new Error("The browser endpoint helper did not load. Reload the page.");
    return root.EAgentEndpoint.resolve(href, protocol).url;
  }

  function chatInput(message, history, config) {
    if (typeof message !== "string" || !message.trim() || message.length > 8000) throw new Error("Enter a nonempty question of up to 8000 characters.");
    if (!Array.isArray(history) || history.length > 20) throw new Error("Conversation context must contain at most 20 messages.");
    let total = 0;
    for (const entry of history) {
      if (!object(entry) || Object.keys(entry).length !== 2 || !["user", "assistant"].includes(entry.role) || typeof entry.content !== "string" || entry.content.length > 8000) throw new Error("Conversation context needs bounded user or assistant text messages.");
      total += entry.content.length;
    }
    if (total > 24000 || bytes(JSON.stringify({ message, history, model_config: config })) > 65536) throw new Error("The question and recent conversation exceed the agent’s input limits.");
    return message.trim();
  }

  // The setting is named only when one was chosen, so a run at the provider's
  // own default reads exactly as it always did.
  function publicMetadata(config) {
    return { provider: config.provider, protocol: config.protocol, model: config.model, api_url: config.api_url, ...(config.reasoning_effort ? { reasoning_effort: config.reasoning_effort } : {}) };
  }

  // `kind` lets a caller that knows what had arrived say so; see complete().
  function tooLarge() {
    const error = new Error("The response exceeded the agent’s size limit.");
    error.kind = "size";
    return error;
  }

  // The body failed under the reader: the connection was closed or reset after
  // the headers had arrived. Cancel and the silence timer abort the request
  // themselves and are reported as exactly that, so this is only ever the
  // connection. The browser's own wording ("network error", "Load failed")
  // says nothing about what the reply was or how far it had got, so the
  // caller adds what had arrived (see arrived()).
  function lost(cause, signal) {
    checkSignal(signal);
    const reported = String(cause && cause.message ? cause.message : cause).replace(/\s+/g, " ").slice(0, 120);
    const error = new Error("The connection to the model API was lost while its reply was still arriving (the browser reported “" + reported
      + "”), so the reply is incomplete and was discarded. A proxy, a gateway or a change of network can end a connection that has been open for minutes.");
    error.kind = "lost";
    return error;
  }

  // onChunk, when given, is called with every chunk as it arrives: the caller
  // uses it both to restart the silence timer and to parse a stream as it is
  // still being written. `lenient` decodes the whole body without failing on a
  // byte sequence that is not UTF-8: a stream that ends inside a multi-byte
  // character is a stream that was cut, which is said as such, and every event
  // was already read through a decoder that tolerates it.
  async function boundedText(response, limit, signal, onChunk, lenient = false) {
    const declared = Number(response.headers?.get("content-length"));
    if (Number.isFinite(declared) && declared > limit) throw tooLarge();
    if (!response.body?.getReader) {
      const text = await response.text();
      checkSignal(signal);
      if (bytes(text) > limit) throw tooLarge();
      return text;
    }
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        checkSignal(signal);
        let step;
        try { step = await reader.read(); } catch (error) { throw lost(error, signal); }
        const { value, done } = step;
        if (done) break;
        size += value.byteLength;
        if (size > limit) throw tooLarge();
        chunks.push(value);
        if (typeof onChunk === "function") onChunk(value);
      }
      const joined = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
      return new TextDecoder("utf-8", { fatal: !lenient }).decode(joined);
    } catch (error) {
      try { await reader.cancel(); } catch (_) { /* An aborted stream may already be closed. */ }
      throw error;
    } finally { reader.releaseLock(); }
  }

  // `timeout` is a ceiling on SILENCE: it is restarted by every chunk that
  // arrives, so a provider that is still sending keeps its request alive
  // however long the whole answer takes. `onStream`, when given, receives each
  // decoded piece of a streamed body.
  async function readRequest(url, options, { signal, taoTurn, timeout = SILENCE_MS, limit = MAX_RESPONSE_BYTES, reference = false, onStream } = {}) {
    checkSignal(signal);
    const controller = new AbortController();
    let timedOut = false;
    let rejectAbort;
    let timer;
    const silent = () => {
      const error = new Error("The model API stopped sending data for " + Math.round(timeout / 1000)
        + " s and the request was ended; no completion was verified. The answer so far was discarded, so nothing partial is shown as if it were complete.");
      error.kind = "silence";
      return error;
    };
    // Once the request has settled -- answered, failed, cancelled or timed out --
    // nothing may arm the timer again or report progress: a chunk that lands
    // just after Cancel is still delivered to this function, and would
    // otherwise start a silence timer nobody clears and say the model is still
    // thinking on a page that has just said it was cancelled.
    let finished = false;
    const abortPromise = new Promise((_, reject) => { rejectAbort = reject; });
    const abort = () => { controller.abort(); rejectAbort(timedOut ? silent() : signal?.reason instanceof Error && signal.reason.name !== "AbortError" ? signal.reason : cancelled()); };
    const restart = () => { if (finished) return; clearTimeout(timer); timer = setTimeout(() => { timedOut = true; abort(); }, timeout); };
    restart();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      return await Promise.race([abortPromise, (async () => {
        let response;
        try {
          response = taoTurn
            ? await taoRequest("chat", { body: options.body, turn: taoTurn, signal: controller.signal })
            : await fetch(url, { ...options, signal: controller.signal, credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer", mode: reference ? "same-origin" : "cors" });
        }
        catch (error) {
          if (controller.signal.aborted) { checkSignal(signal); throw timedOut ? silent() : cancelled(); }
          throw new Error(reference ? "Could not load the local reference bundle. Reload the page and check its published files." : "The browser could not reach this model API. Its CORS policy, a blocked redirect, network access, or browser restrictions may prevent direct requests. Use a CORS-enabled API URL or choose Backend mode.");
        }
        if (response.redirected || response.status >= 300 && response.status < 400) throw new Error("The API redirected. Enter the final API endpoint URL; credentials were not forwarded.");
        restart();
        const decoder = typeof onStream === "function" ? new TextDecoder("utf-8") : null;
        const text = await boundedText(response, limit, controller.signal, (chunk) => {
          if (finished) return;
          restart();
          if (decoder) onStream(decoder.decode(chunk, { stream: true }));
        }, Boolean(decoder));
        return { response, text };
      })()]);
    } finally {
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  // A reply's `content` is a string, or an array of parts that some gateways
  // use instead. A part typed as thinking or reasoning is not the answer.
  function splitContent(content) {
    if (typeof content === "string") return { text: content, thinking: "" };
    if (!Array.isArray(content)) return { text: "", thinking: "" };
    let text = "";
    let thinking = "";
    for (const part of content) {
      if (typeof part === "string") text += part;
      else if (object(part) && /^(?:thinking|reasoning)/i.test(String(part.type || ""))) thinking += typeof part.thinking === "string" ? part.thinking : typeof part.text === "string" ? part.text : "";
      else if (object(part) && typeof part.text === "string") text += part.text;
    }
    return { text, thinking };
  }

  // A tool the model called through the provider's own channel, whichever wire
  // format carried it: { id, name, arguments }, with the arguments still text.
  // OpenAI-format replies carry `{ function: { name, arguments } }`, Anthropic
  // `{ type: "tool_use", name, input }`.
  function nativeCalls(list) {
    if (!Array.isArray(list)) return [];
    return list.filter(object).map((entry) => {
      const fn = object(entry.function) ? entry.function : entry;
      const given = Object.hasOwn(fn, "arguments") ? fn.arguments : entry.input;
      return {
        id: typeof entry.id === "string" ? entry.id : "",
        name: typeof fn.name === "string" ? fn.name : "",
        arguments: typeof given === "string" ? given : given === undefined || given === null ? "" : JSON.stringify(given),
      };
    });
  }

  // ---- Server-sent events -------------------------------------------------
  // Both wire formats stream the same way -- `data:` lines carrying one JSON
  // object each -- and differ only in what those objects say. Reading them has
  // four jobs: keep the answer, keep the thinking apart from the answer, notice
  // an error the provider reports in the middle of a 200, and notice a tool the
  // model called through the provider's own channel. A reader that does only
  // the first leaves a reply that carries nothing else looking empty.
  function eventStream(protocol, onText) {
    let pending = "";
    let answer = "";
    let whole = "";
    let thinking = "";
    let finish = "";
    let failure = "";
    let events = 0;
    let unreadable = 0;
    let characters = 0;
    let ended = false;
    let sawData = false;
    let wholeCalls = [];
    const calls = new Map();
    const note = () => { if (typeof onText === "function") onText({ answer: answer || whole, thinking }); };

    // OpenAI-format tool calls arrive in pieces: the first names the tool, the
    // rest carry the arguments, and `index` says which call a piece belongs to.
    // A gateway that sends each call whole may reuse index 0 for all of them,
    // which is told apart by the id.
    function addCalls(list) {
      if (!Array.isArray(list)) return;
      list.forEach((entry, position) => {
        if (!object(entry)) return;
        const fn = object(entry.function) ? entry.function : {};
        let index = Number.isInteger(entry.index) ? entry.index : position;
        let slot = calls.get(index);
        if (slot && typeof entry.id === "string" && entry.id && slot.id && entry.id !== slot.id) { index = Math.max(...calls.keys()) + 1; slot = undefined; }
        if (!slot) { slot = { id: "", name: "", arguments: "" }; calls.set(index, slot); }
        if (typeof entry.id === "string" && entry.id && !slot.id) slot.id = entry.id;
        if (typeof fn.name === "string" && fn.name && !slot.name) slot.name = fn.name;
        if (typeof fn.arguments === "string") slot.arguments += fn.arguments;
        else if (object(fn.arguments)) slot.arguments = JSON.stringify(fn.arguments);
      });
    }

    function read(event) {
      events += 1;
      if (object(event.error) || typeof event.error === "string") {
        failure = typeof event.error === "string" ? event.error : JSON.stringify(event.error);
        return;
      }
      if (object(event.base_resp) && event.base_resp.status_code) { failure = JSON.stringify(event.base_resp); return; }
      if (protocol === "anthropic_messages") {
        if (event.type === "content_block_start" && object(event.content_block) && event.content_block.type === "tool_use") {
          const given = object(event.content_block.input) && Object.keys(event.content_block.input).length ? JSON.stringify(event.content_block.input) : "";
          calls.set(event.index, { id: String(event.content_block.id || ""), name: String(event.content_block.name || ""), arguments: given });
        } else if (event.type === "content_block_delta" && object(event.delta)) {
          if (event.delta.type === "text_delta" && typeof event.delta.text === "string") answer += event.delta.text;
          else if (event.delta.type === "thinking_delta" && typeof event.delta.thinking === "string") thinking += event.delta.thinking;
          else if (event.delta.type === "input_json_delta" && typeof event.delta.partial_json === "string" && calls.has(event.index)) calls.get(event.index).arguments += event.delta.partial_json;
        } else if (event.type === "message_delta" && object(event.delta) && typeof event.delta.stop_reason === "string") {
          finish = event.delta.stop_reason;
        } else if (event.type === "message_stop") {
          ended = true;
        }
        return;
      }
      const choice = Array.isArray(event.choices) ? event.choices[0] : null;
      if (!object(choice)) return;
      if (object(choice.delta)) {
        const text = splitContent(choice.delta.content);
        answer += text.text;
        thinking += text.thinking;
        // MiniMax documents the thinking channel as reasoning_content; other
        // gateways spell it reasoning, and MiniMax's older split form is a list
        // of reasoning_details. None of them belongs in the answer.
        if (typeof choice.delta.reasoning_content === "string") thinking += choice.delta.reasoning_content;
        else if (typeof choice.delta.reasoning === "string") thinking += choice.delta.reasoning;
        else if (Array.isArray(choice.delta.reasoning_details)) thinking += choice.delta.reasoning_details.map((part) => (object(part) && typeof part.text === "string" ? part.text : "")).join("");
        addCalls(choice.delta.tool_calls);
      } else if (object(choice.message)) {
        // A whole message rather than a delta: either a gateway that streams
        // nothing else, or the closing summary MiniMax's older stream sent after
        // the deltas, which repeats everything they said. It is the reply only
        // if no delta carried any text, never added on top of one that did.
        whole = splitContent(choice.message.content).text;
        wholeCalls = nativeCalls(choice.message.tool_calls);
      }
      if (typeof choice.finish_reason === "string" && choice.finish_reason) finish = choice.finish_reason;
    }

    // Only data lines carry payload. `event:`, `id:`, `retry:`, comments and the
    // blank line between events are the envelope.
    function handle(raw) {
      const line = raw.replace(/\r$/, "");
      if (!line.startsWith("data:")) return;
      const data = line.slice(5).trim();
      if (!data) return;
      // One data line is enough to know this was a stream, even if all it held
      // was the terminator: that is an empty reply, not a body to parse as JSON.
      sawData = true;
      if (data === "[DONE]") { ended = true; return; }
      let event;
      try { event = JSON.parse(data); } catch (_) { unreadable += 1; return; }
      if (object(event)) read(event);
    }

    // The last line, if the provider never ended it with a newline. A stream
    // that stops right after its final event is still a complete stream.
    function flush() {
      if (!pending) return;
      const line = pending;
      pending = "";
      handle(line);
    }

    const sorted = () => [...calls.entries()].sort((a, b) => a[0] - b[0]).map((entry) => entry[1]).filter((call) => call.name || call.arguments);

    return {
      push(piece) {
        characters += piece.length;
        pending += piece;
        let cut;
        while ((cut = pending.indexOf("\n")) >= 0) {
          const line = pending.slice(0, cut);
          pending = pending.slice(cut + 1);
          handle(line);
        }
        note();
      },
      end() { flush(); note(); },
      // The accumulated stream, rewritten as the single response body the
      // non-streaming parser already knows how to check. Streaming changes
      // when the bytes arrive, not what counts as a valid reply, so the
      // truncation, error and thinking checks below stay exactly as they were.
      payload() {
        flush();
        if (failure) return { error: failure };
        if (!events && !sawData) return null;
        const used = sorted();
        if (protocol === "anthropic_messages") {
          const uses = used.map((call) => {
            let input = call.arguments.trim() ? call.arguments : {};
            if (typeof input === "string") { try { input = JSON.parse(input); } catch (_) { /* Kept as text: the caller refuses it by name. */ } }
            return { type: "tool_use", id: call.id, name: call.name, input };
          });
          return { content: [{ type: "text", text: answer || whole }, ...uses], stop_reason: finish };
        }
        const given = used.length ? used : wholeCalls;
        return { choices: [{ finish_reason: finish, message: { content: answer || whole, ...(given.length ? { tool_calls: given.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } })) } : {}) } }] };
      },
      received() { return { answer: (answer || whole).length, thinking: thinking.length }; },
      // What this stream carried, in counts: enough to tell a model that wrote
      // nothing from a connection that was closed on it, without keeping what
      // the model wrote.
      summary() {
        return { events, body_chars: characters, answer_chars: (answer || whole).length, thinking_chars: thinking.length,
          finish_reason: finish, end_marker: ended, tool_calls: calls.size ? sorted().length : wholeCalls.length, ...(unreadable ? { unreadable_events: unreadable } : {}) };
      },
    };
  }

  // `compute` ({ engine, catalog }) adds the compute agents to the registry the
  // model is offered, `structures` (a structure loader) the 3D structure view,
  // and `frameworks` (a resource client) the public enzymology resources.
  // Without them the registry is the stored-reference tools alone.
  function referenceMetadata(bundle, compute, structures, frameworks) {
    if (!root.EAgentBrowserTools || typeof root.EAgentBrowserTools.create !== "function") throw new Error("The browser reference tools did not load. Reload the page.");
    let tools = root.EAgentBrowserTools.create(bundle);
    if (!tools || typeof tools.schemas !== "function" || typeof tools.toolNames !== "function" || typeof tools.execute !== "function" || typeof tools.inspect !== "function" || typeof tools.systemPrompt !== "string") throw new Error("The browser reference tool runtime is incompatible with this page.");
    if (compute) {
      if (!root.EAgentAgents || typeof root.EAgentAgents.compose !== "function") throw new Error("The agent registry did not load. Reload the page.");
      tools = root.EAgentAgents.compose({ tools, engine: compute.engine, catalog: compute.catalog });
    }
    if (structures) {
      if (!root.EAgentStructureTools || typeof root.EAgentStructureTools.compose !== "function") throw new Error("The structure view did not load. Reload the page.");
      tools = root.EAgentStructureTools.compose({ tools, loader: structures });
    }
    // Last, so a framework tool may call a compute agent registered before it.
    if (frameworks) {
      if (!root.EAgentFrameworkTools || typeof root.EAgentFrameworkTools.compose !== "function") throw new Error("The framework tools did not load. Reload the page.");
      tools = root.EAgentFrameworkTools.compose({ tools, client: frameworks });
    }
    return { tools, metadata: { runtime_ready: true, tools: tools.toolNames(), schemas: tools.schemas(), execution: "browser" } };
  }

  // A result is reported as soon as its tool returns, so the page can show it
  // while the agent works. What the page does with it cannot stop the run.
  function report(onResult, result, turn) {
    if (typeof onResult !== "function") return;
    try { onResult(result, { turn }); } catch (_) { /* A display failure is not a tool failure. */ }
  }

  async function prepare({ signal, structures, frameworks } = {}) {
    checkSignal(signal);
    if (referenceBundle) return referenceMetadata(referenceBundle, null, structures, frameworks).metadata;
    const { response, text } = await readRequest("./reference-data.json", { method: "GET", headers: { Accept: "application/json" } }, { signal, limit: MAX_REFERENCE_BYTES, reference: true });
    if (!response.ok) throw new Error("The published reference bundle is unavailable (HTTP " + response.status + ").");
    let bundle;
    try { bundle = JSON.parse(text); } catch (_) { throw new Error("The published reference bundle is unreadable JSON."); }
    if (!object(bundle) || bundle.schema_version !== 1 || typeof bundle.system_prompt !== "string" || !bundle.system_prompt.trim() || typeof bundle.reference_digest !== "string" || typeof bundle.bundle_digest !== "string" || !/^[a-f0-9]{64}$/.test(bundle.reference_digest) || !/^[a-f0-9]{64}$/.test(bundle.bundle_digest) || !Array.isArray(bundle.schemas) || !object(bundle.results) || !object(bundle.citation_rows)) throw new Error("The published reference bundle has an unsupported schema.");
    const { metadata } = referenceMetadata(bundle, null, structures, frameworks);
    checkSignal(signal);
    referenceBundle = bundle;
    return metadata;
  }

  // ---- doing what the provider's refusal asks for -------------------------
  // Providers disagree, and keep changing their minds, about which field
  // carries the output limit, how large it may be, whether a system role
  // exists, and which extras they tolerate: OpenAI's reasoning models reject
  // max_tokens and name max_completion_tokens in its place, MiniMax has
  // deprecated max_tokens the other way, older Claude models cap the limit far
  // below 8192, and some models take no system message at all. A table of
  // model names for that is wrong by the next release, so this keeps none.
  // Instead, when a request is refused with HTTP 400, the provider's own
  // message is read for the one thing it asks to be changed, and exactly that
  // is changed. Each correction is made at most once, the whole request is
  // retried at most MAX_ADAPTED_ATTEMPTS times, and every correction is
  // reported in the transcript: nothing is adjusted silently, and a refusal
  // that names nothing recognisable is raised as it stands.
  const MAX_ADAPTED_ATTEMPTS = 3;
  const LIMIT_FIELDS = ["max_tokens", "max_completion_tokens"];
  // Only ever an opening ask where a limit is required, never a statement
  // about what a model can do. Large enough for an agent turn in this
  // protocol, and lowered to whatever ceiling a model names for itself.
  const OPENING_OUTPUT_LIMIT = 8192;

  function limitField(body) {
    return LIMIT_FIELDS.find((field) => typeof body[field] === "number");
  }

  function renameLimit(body, to) {
    const from = limitField(body);
    if (!from || from === to) return "";
    body[to] = body[from];
    delete body[from];
    return "sent the output limit as " + to + ", the field this model asked for in place of " + from;
  }

  // The provider states the ceiling it will accept, either as "8192 > 4096" or
  // in words. Only a number below what was sent is believed.
  function lowerLimit(body, text) {
    const field = limitField(body);
    if (!field) return "";
    const pair = /max(?:_completion)?_tokens[^0-9]{0,24}(\d{1,7})[^0-9]{0,8}>[^0-9]{0,8}(\d{1,7})/i.exec(text);
    const stated = /maximum[^.]{0,40}?(?:output |completion )tokens[^.]{0,40}?\b(\d{2,7})\b/i.exec(text);
    const ceiling = Number(pair ? pair[2] : stated ? stated[1] : NaN);
    if (!Number.isInteger(ceiling) || ceiling < 1 || ceiling >= body[field]) return "";
    const asked = body[field];
    body[field] = ceiling;
    return "lowered " + field + " from " + asked + " to " + ceiling + ", the ceiling this model stated";
  }

  // No system role: fold that text into the first user message, which every
  // chat model accepts. The instructions are not dropped, only moved.
  function foldSystem(body) {
    if (!Array.isArray(body.messages)) return "";
    const index = body.messages.findIndex((item) => object(item) && item.role === "system");
    if (index < 0) return "";
    const instructions = body.messages[index].content;
    const user = body.messages.findIndex((item, at) => at !== index && object(item) && item.role === "user");
    if (typeof instructions !== "string" || user < 0 || typeof body.messages[user].content !== "string") return "";
    body.messages[user] = { ...body.messages[user], content: instructions + "\n\n" + body.messages[user].content };
    body.messages.splice(index, 1);
    return "moved the system instructions into the first user message, which this model takes in place of a system role";
  }

  // An extra this model does not know, named in its own refusal. Only fields
  // this code adds are ever dropped; model and messages are never touched.
  // Only fields this page adds may be dropped, never model or messages.
  // `stream` is among them: a gateway that cannot stream says so in a 400, and
  // the request is then sent unstreamed rather than failing.
  // A level the user chose is dropped only when the model refuses the field
  // itself. A complaint about the value -- "must be one of ...", "invalid
  // value" -- is the model saying which levels it takes, not that it takes
  // none, so it is raised as it stands rather than answered by silently
  // thinking at the default. The drop is also never remembered (see adapt()):
  // the setting on the page still says what it said, so every run that is
  // made without it has to say so itself, and a run that remembered the
  // refusal could not.
  const DROPPABLE = ["reasoning_split", "reasoning_effort", "stream"];
  const EFFORT_DROPPED = "dropped reasoning_effort, which this model does not accept (it thinks at its own default depth)";
  const ABOUT_A_VALUE = /\b(?:values?|one of|expected|allowed|enum|choices?)\b/i;
  function dropUnknown(body, text) {
    const field = DROPPABLE.find((name) => Object.prototype.hasOwnProperty.call(body, name) && new RegExp("\\b" + name + "\\b", "i").test(text) && (name !== "reasoning_effort" || !ABOUT_A_VALUE.test(text)));
    if (!field) return "";
    delete body[field];
    return field === "reasoning_effort" ? EFFORT_DROPPED : "dropped " + field + ", which this model does not accept";
  }

  // What this model has already asked for, so a six-turn conversation pays the
  // refusal once rather than on every turn. Keyed by the exact provider, model
  // and URL, because the answer differs between them, and bounded.
  const MAX_REMEMBERED_MODELS = 8;
  const learned = new Map();
  const freshMemo = () => ({ limit: "", ceiling: 0, fold: false, dropped: [], require: "" });
  function memoFor(config) {
    const key = config.provider + "|" + config.model + "|" + config.api_url;
    if (!learned.has(key)) {
      if (learned.size >= MAX_REMEMBERED_MODELS) learned.delete(learned.keys().next().value);
      learned.set(key, freshMemo());
    }
    return learned.get(key);
  }

  function replay(body, memo) {
    if (memo.require && !limitField(body)) body[memo.require] = OPENING_OUTPUT_LIMIT;
    if (memo.limit) renameLimit(body, memo.limit);
    const field = limitField(body);
    if (memo.ceiling && field && body[field] > memo.ceiling) body[field] = memo.ceiling;
    if (memo.fold) foldSystem(body);
    for (const name of memo.dropped) delete body[name];
  }

  function adapt(body, text, memo) {
    const says = (pattern) => pattern.test(text);
    const unsupported = says(/unsupported|unrecognized|unrecognised|unknown|not supported|invalid[_ ]?(?:request|parameter|argument)|extra inputs|additional properties/i);
    // Ordered: the ceiling first, because that refusal names max_tokens too.
    const lowered = lowerLimit(body, text);
    if (lowered) { memo.ceiling = body[limitField(body)]; return lowered; }
    // Whichever limit field was sent, a refusal that names the other one is
    // asking for the other one. Neither name is guessed from the model.
    const current = limitField(body);
    if (unsupported && current) {
      const other = current === "max_tokens" ? "max_completion_tokens" : "max_tokens";
      if (new RegExp("\\b" + other + "\\b", "i").test(text)) {
        const renamed = renameLimit(body, other);
        if (renamed) { memo.limit = other; return renamed; }
      }
    }
    if (says(/\brole\b/i) && says(/\bsystem\b/i) && unsupported) {
      const folded = foldSystem(body);
      if (folded) { memo.fold = true; return folded; }
    }
    if (unsupported) {
      const before = Object.keys(body);
      const dropped = dropUnknown(body, text);
      if (dropped) { memo.dropped.push(...before.filter((name) => !(name in body) && name !== "reasoning_effort")); return dropped; }
    }
    // Some gateways require the limit the chat-completions format makes
    // optional. Supply one, in whichever field the complaint names.
    if (!current && /max(?:_completion)?_tokens/i.test(text) && /required|missing|must be|cannot be (?:null|empty)|provide/i.test(text)) {
      const field = /max_completion_tokens/i.test(text) ? "max_completion_tokens" : "max_tokens";
      body[field] = OPENING_OUTPUT_LIMIT;
      memo.require = field;
      return "sent " + field + " of " + OPENING_OUTPUT_LIMIT + ", which this service requires although the format makes it optional";
    }
    return "";
  }

  // ---- what a reply carried -------------------------------------------------
  // An empty reply is not one failure. A model that wrote nothing, a model that
  // wrote only its reasoning, a connection closed on a long answer, a safety
  // filter and a tool call the page did not read all arrive as "no content",
  // and which one it was decides what to do next. So every reply is described
  // by counts -- never by keeping what the model wrote -- and the description
  // goes into the message, and into the transcript beside it.
  const EXCERPT_CHARS = 400;
  const count = (value) => Number(value).toLocaleString("en-US");

  // What to change when a long think is the likely reason a reply never came:
  // the model went quiet while it reasoned, or the connection was closed on it.
  // Said only for a model MiniMax documents the setting for, and not once the
  // level is already as low as it goes. It names the setting and the level now
  // in force rather than promising a result.
  function effortNote(config) {
    if (!isMiniMax(config.provider) || !tunable(config.model) || config.reasoning_effort === "low") return "";
    const now = config.reasoning_effort ? "is set to " + config.reasoning_effort : "is at the provider’s default (" + EFFORT_DEFAULT + " for " + config.model + ")";
    return " Reasoning effort " + now + "; a lower level thinks for less time, and can be chosen under Model settings, Reasoning effort. Send the question again.";
  }

  // The same counts for a reply that arrived as one JSON body.
  function bodyFacts(protocol, payload) {
    const none = { events: 0, answer_chars: 0, thinking_chars: 0, finish_reason: "", tool_calls: 0 };
    if (!object(payload)) return none;
    if (protocol === "anthropic_messages") {
      const blocks = Array.isArray(payload.content) ? payload.content.filter(object) : [];
      return { ...none,
        answer_chars: blocks.filter((part) => part.type === "text" && typeof part.text === "string").reduce((sum, part) => sum + part.text.length, 0),
        thinking_chars: blocks.filter((part) => part.type === "thinking" && typeof part.thinking === "string").reduce((sum, part) => sum + part.thinking.length, 0),
        finish_reason: typeof payload.stop_reason === "string" ? payload.stop_reason : "",
        tool_calls: blocks.filter((part) => part.type === "tool_use").length };
    }
    const choice = Array.isArray(payload.choices) && object(payload.choices[0]) ? payload.choices[0] : {};
    const message = object(choice.message) ? choice.message : {};
    const split = splitContent(message.content);
    const reasoning = typeof message.reasoning_content === "string" ? message.reasoning_content : typeof message.reasoning === "string" ? message.reasoning : "";
    return { ...none, answer_chars: split.text.length, thinking_chars: split.thinking.length + reasoning.length,
      finish_reason: typeof choice.finish_reason === "string" ? choice.finish_reason : "", tool_calls: Array.isArray(message.tool_calls) ? message.tool_calls.length : 0 };
  }

  function emptyReply(config, facts, unclosed, tools) {
    const head = "The provider reply holds no final message content";
    const reasoned = facts.thinking_chars > 0;
    const spent = count(facts.thinking_chars) + " characters of reasoning";
    const took = typeof facts.elapsed_ms === "number" ? " in " + (facts.elapsed_ms / 1000).toFixed(1) + " s" : "";
    // The generic advice, unless the model has a setting that says it better.
    const note = effortNote(config);
    if (unclosed) return head + ": the reply opened a <think> block and never closed it, so everything the model wrote is reasoning, which is never used as the answer." + (note || " Send the question again; if it repeats, choose a model or a setting that thinks for less time.");
    if (facts.tool_calls > 0 && !tools) return head + ": the model called a tool through the provider’s own channel, and this request offered none.";
    // No finish reason and no end-of-stream marker: nobody ended this reply on
    // purpose. The connection was closed on it.
    if (facts.streamed && !facts.finish_reason && !facts.end_marker) {
      const sent = reasoned ? spent + " and no answer" : "no text (" + count(facts.events) + " events)";
      const garbled = facts.unreadable_events ? " " + count(facts.unreadable_events) + " of its events could not be read as JSON, which is what a connection cut in the middle of an event leaves." : "";
      return head + ": the stream ended before the model finished. It sent " + sent + took + ", with no finish reason and no end-of-stream marker, so a gateway, a proxy or the provider closed the connection on a long reply." + garbled + (note || " Send the question again; if it repeats, a model or a setting that thinks for less time is the likelier way through.");
    }
    if (facts.finish_reason === "content_filter") return head + ": the provider stopped the reply with its content filter (finish reason content_filter).";
    if (reasoned) return head + ": the model finished (finish reason " + (facts.finish_reason || "not given") + ") without writing an answer. It sent " + spent + took + ", and reasoning is never used as the answer." + (note || " Send the question again; if it repeats, choose a model or a setting that thinks for less time.");
    return head + (facts.finish_reason ? " (finish reason " + facts.finish_reason + ")" : "") + (facts.streamed ? ": the stream carried " + count(facts.events) + " events and no text" : "") + ".";
  }

  // A model that was offered no provider-native tools may still call one: the
  // agent describes its tools in the system prompt as name, description and
  // parameters, which is exactly how a function definition looks, and a model
  // trained to call functions answers in kind. The call is the model's own
  // choice of tool and arguments, so it is read as the agent's own tool-call
  // turn and goes through the same registry and the same argument checks as
  // any other. Nothing is filled in: an empty argument string is no arguments,
  // and arguments that are not a JSON object stop the run, naming the tool.
  //
  // A model that is offered tools often says what it is about to do and then
  // calls them, in the one reply. That sentence is not an answer, because the
  // model is waiting for the results; it is the turn's own reasoning, word for
  // word, and is checked by the numeric guard like any other reasoning.
  function toolTurn(calls, reasoning = "") {
    return JSON.stringify({ ...(reasoning ? { reasoning } : {}), tool_calls: calls.map((call) => {
      if (!call.name) throw new Error("The model called a tool through the provider’s own channel without naming it" + (reasoning ? "" : ", and wrote no answer") + ", so nothing was run.");
      let args = {};
      if (call.arguments.trim()) { try { args = JSON.parse(call.arguments); } catch (_) { args = null; } }
      if (!object(args)) throw new Error("The model called “" + call.name + "” through the provider’s own channel" + (reasoning ? " beside text that was not in the agent’s format" : " and wrote no answer") + ", but its arguments are not a JSON object, so nothing was run.");
      return { interface: call.name, arguments: args, rationale: "" };
    }) });
  }

  // The relay sometimes puts one native call in the final text. Accept only an
  // entire provider envelope, never an example embedded in ordinary prose.
  // toolTurn, parseTurn and the tool registry still validate the call.
  function taoCall(text) {
    const head = "]<]minimax[>[<tool_call>", tail = "</tool_call>";
    if (!text.startsWith(head) || !text.endsWith(tail)) return null;
    let parsed;
    try { parsed = JSON.parse(text.slice(head.length, -tail.length)); } catch { return null; }
    if (!object(parsed) || Object.keys(parsed).length !== 2 || typeof parsed.name !== "string" ||
        !parsed.name || !object(parsed.arguments)) return null;
    return { name: parsed.name, arguments: JSON.stringify(parsed.arguments) };
  }

  // The reply as the text the agent protocol reads, or the reason it is not one.
  function replyText(config, payload, facts, tools) {
    if (!object(payload)) throw new Error("The provider returned an invalid response object.");
    if (payload.error || object(payload.base_resp) && payload.base_resp.status_code) throw new Error("The provider returned an error: " + redactString(JSON.stringify(payload.error || payload.base_resp.status_msg || payload.base_resp), config.api_key).slice(0, 500));
    let content;
    let calls = [];
    let unclosed = false;
    if (config.protocol === "anthropic_messages") {
      if (payload.stop_reason === "max_tokens") throw new Error("The provider reply reached its output token limit.");
      if (!Array.isArray(payload.content)) throw new Error("The provider returned no text content blocks.");
      content = payload.content.filter((part) => object(part) && part.type === "text" && typeof part.text === "string").map((part) => part.text).join("");
      calls = nativeCalls(payload.content.filter((part) => object(part) && part.type === "tool_use"));
    } else {
      if (!Array.isArray(payload.choices) || !object(payload.choices[0])) throw new Error("The provider reply has no choices.");
      if (payload.choices[0].finish_reason === "length") throw new Error("The provider reply reached its output token limit.");
      const message = object(payload.choices[0].message) ? payload.choices[0].message : {};
      content = message.content;
      if (Array.isArray(content)) content = splitContent(content).text;
      calls = nativeCalls(message.tool_calls);
      if ((isMiniMax(config.provider) || config.provider === TAO.provider) && typeof content === "string") {
        content = content.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
        if (content.includes("<think>")) { unclosed = true; content = ""; }
        if (tools && config.provider === TAO.provider && !calls.length && facts.finish_reason === "stop") {
          const call = taoCall(content);
          if (call) { calls = [call]; content = ""; facts.tool_calls = 1; }
        }
      }
    }
    const written = typeof content === "string" ? content.trim() : "";
    // Text in the agent's own format is the reply, whatever else came with it: a
    // call beside it is not added to it. Any other text beside the model's own
    // calls is not an answer, so the calls are the reply and the text is kept.
    if (written && !(calls.length && tools && !agentFormat(written, tools))) return content;
    if (calls.length && tools) {
      const turn = toolTurn(calls, written);
      facts.read_as_tool_calls = calls.length;
      if (written) facts.text_beside_calls = written.length;
      return turn;
    }
    throw new Error(emptyReply(config, facts, unclosed, tools));
  }

  // A failed reply keeps a short stretch of what arrived at each end, so the
  // next report says what the provider actually sent. It is the provider's
  // own text, bounded, and passes through the same credential redaction as
  // everything else in the transcript.
  function failed(error, facts, text, key) {
    const excerpt = typeof text === "string" && text ? { head: redactString(text.slice(0, EXCERPT_CHARS), key), ...(text.length > 2 * EXCERPT_CHARS ? { tail: redactString(text.slice(-EXCERPT_CHARS), key) } : {}) } : null;
    error.reply = { ...facts, ...(excerpt ? { excerpt } : {}) };
    return error;
  }

  // A request that was ended after it had begun to answer is told what had
  // arrived: "stopped sending" means one thing after forty thousand characters
  // of reasoning and another after none.
  function arrived(error, stream, started, config) {
    if (!(error instanceof Error)) return error;
    if (stream && ["silence", "size", "lost"].includes(error.kind)) {
      const seen = stream.summary();
      error.reply = { streamed: true, elapsed_ms: Date.now() - started, ...seen };
      error.message += seen.events
        ? " Before that it had sent " + count(seen.events) + " events: " + count(seen.thinking_chars) + " characters of reasoning and " + count(seen.answer_chars) + " of the answer."
        : " Nothing at all had arrived before that.";
    }
    // Silence is the one ending that a long think explains, so it is the one
    // that names the setting that shortens it -- whether or not it was streamed.
    if (error.kind === "silence") error.message += effortNote(config);
    return error;
  }

  // `hooks.tools` is the names of the tools this request offers, or false for
  // the open answer, which has none to run. A tool call the model makes
  // through the provider's own channel may be read as the agent's own only when
  // tools were offered, and `names` tell a reply in the agent's own format from
  // text that is not one.
  async function complete(config, system, messages, signal, hooks = {}) {
    const { onAdapt, onStream, onReply, tools = false } = hooks;
    const started = Date.now();
    const headers = { "Content-Type": "application/json", Accept: "application/json" };
    const body = { model: config.model, messages: messages.map((item) => ({ role: item.role, content: item.content })) };
    if (config.protocol === "anthropic_messages") {
      Object.assign(headers, { "x-api-key": config.api_key, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" });
      // The Messages API requires an output limit, so one is sent. It is an
      // opening ask, not a claim about this model: a model whose ceiling is
      // lower says so in a 400 and adapt() lowers it to the number the model
      // itself stated, which is then remembered for the rest of the
      // conversation.
      Object.assign(body, { system, max_tokens: OPENING_OUTPUT_LIMIT, stream: true });
    } else {
      if (config.provider !== TAO.provider) headers.Authorization = "Bearer " + config.api_key;
      body.messages.unshift({ role: "system", content: system });
      // No output limit is sent here, and that is the point: in the
      // chat-completions format the field is optional, so leaving it out lets
      // every model answer up to its own maximum, whatever that is. A fixed
      // number cannot do that -- 8192 is above what Claude 3 Haiku allows and
      // far below what a current model would give -- and the field's very
      // name is contested, max_tokens against max_completion_tokens, which is
      // an argument this page need not join. A service that insists on a
      // limit says so, and adapt() then supplies one.
      if (isMiniMax(config.provider)) body.reasoning_split = true;
      // Only a level that was chosen is sent. The provider's own default sends
      // nothing, and neither `thinking` nor `none` is ever sent: MiniMax answers
      // both with a 400 on these models.
      if (config.reasoning_effort) body.reasoning_effort = config.reasoning_effort;
      body.stream = true;
    }
    // Streaming is what makes an uncapped answer safe to ask for: the reply
    // arrives as it is written, so a long answer is a long stream of bytes
    // rather than a long silence, and the request is no longer ended for being
    // slow. A service that will not stream says so, and adapt() drops the
    // field and sends the request again unstreamed.
    const memo = memoFor(config);
    replay(body, memo);
    let response, text, stream;
    const applied = [];
    for (let attempt = 1; ; attempt += 1) {
      const serialized = JSON.stringify(body);
      if (bytes(serialized) > MAX_REQUEST_BYTES) throw new Error("The accumulated agent context exceeded the provider request size limit. Ask a narrower question.");
      // The error body of a refusal is ordinary JSON, not an event stream, and
      // the adaptation path below needs it whole; only a reply that is being
      // streamed is read as one.
      stream = body.stream ? eventStream(config.protocol, (seen) => {
        if (typeof onStream === "function") onStream(seen);
      }) : null;
      try {
        ({ response, text } = await readRequest(config.api_url, { method: "POST", headers, body: serialized },
          { signal, taoTurn: config.turn, limit: body.stream ? MAX_STREAM_BYTES : MAX_RESPONSE_BYTES, onStream: stream ? (piece) => stream.push(piece) : undefined }));
      } catch (error) { throw arrived(error, stream, started, config); }
      if (response.ok) break;
      stream = null;
      // Only a 400 is a request this provider could accept if it were written
      // the way it asks. A 401, 403, 404 or 5xx is about the key, the path or
      // the provider, and no rewriting of the body can answer it.
      const change = response.status === 400 && attempt < MAX_ADAPTED_ATTEMPTS ? adapt(body, text, memo) : "";
      if (!change) {
        const error = new Error("HTTP " + response.status + " from " + providerLabel(config) + ": " + redactString(text, config.api_key).slice(0, 500)
          + (applied.length ? " (after it asked for, and was given: " + applied.join("; ") + ")" : ""));
        error.status = response.status;
        error.adaptations = applied.slice();
        throw error;
      }
      applied.push(change);
      if (typeof onAdapt === "function") onAdapt(change);
    }
    // A service may accept `stream` and answer with one JSON object anyway; in
    // that case there are no events to have read, and the whole body is the
    // reply exactly as before.
    let payload = stream ? stream.payload() : null;
    const streamed = payload !== null;
    const describe = (shape) => ({ http_status: response.status, content_type: String(response.headers?.get("content-type") || "").slice(0, 80), streamed, elapsed_ms: Date.now() - started, ...shape });
    if (!payload) {
      if (!text.trim()) throw failed(new Error("The provider sent an empty reply: HTTP " + response.status + " with no body."), describe(bodyFacts(config.protocol, null)), "", config.api_key);
      try { payload = JSON.parse(text); } catch (_) { throw failed(new Error("The provider returned unreadable JSON."), describe(bodyFacts(config.protocol, null)), text, config.api_key); }
    }
    const facts = describe(streamed ? stream.summary() : bodyFacts(config.protocol, payload));
    let content;
    try { content = replyText(config, payload, facts, tools); }
    catch (error) { throw failed(error, facts, text, config.api_key); }
    if (typeof onReply === "function") onReply(facts);
    return content;
  }

  // A reply the protocol cannot read: what the person is told, and in `problem`
  // what the model is told when it is asked to answer again.
  const unreadableReply = (message, problem) => Object.assign(new Error(message), { problem });
  const FENCE = /^```(?:json)?\s*([\s\S]*?)\s*```$/;

  function parseTurn(raw) {
    let text = raw.trim();
    const fence = FENCE.exec(text);
    if (fence) text = fence[1];
    let turn;
    try { turn = JSON.parse(text); } catch (_) { throw unreadableReply("The provider returned malformed JSON in the agent protocol.", "it is not valid JSON"); }
    if (!object(turn) || !Object.keys(turn).length || Object.keys(turn).some((name) => !["reasoning", "questions", "tool_calls"].includes(name))) throw unreadableReply("The provider returned no supported agent JSON fields.", "it is not a JSON object made only of the fields reasoning, questions and tool_calls");
    if (Object.hasOwn(turn, "reasoning") && (typeof turn.reasoning !== "string" || turn.reasoning.length > 64000)) throw unreadableReply("The provider’s reasoning must be bounded text.", "\"reasoning\" must be a string of at most 64000 characters");
    const questions = Object.hasOwn(turn, "questions") ? turn.questions : [];
    const calls = Object.hasOwn(turn, "tool_calls") ? turn.tool_calls : [];
    if (!Array.isArray(questions) || questions.length > 20 || questions.some((question) => typeof question !== "string" || question.length > 8000)) throw unreadableReply("The provider’s questions must be a bounded array of strings.", "\"questions\" must be an array of at most 20 strings");
    if (!Array.isArray(calls) || calls.length > 64 || calls.some((call) => !object(call) || typeof call.interface !== "string" || !call.interface || call.interface.length > 200 || (call.arguments !== undefined && !object(call.arguments)) || bytes(JSON.stringify(call.arguments ?? {})) > 8192 || (call.rationale !== undefined && (typeof call.rationale !== "string" || call.rationale.length > 2000)))) throw unreadableReply("The provider returned an invalid agent tool call.", "a tool call in it is not {\"interface\": <tool name>, \"arguments\": {…}, \"rationale\": <text>} with arguments of at most 8192 bytes");
    return { reasoning: turn.reasoning ?? "", questions, tool_calls: calls.map((call) => ({ interface: call.interface, arguments: call.arguments ?? {}, rationale: call.rationale ?? "" })) };
  }

  // ---- a tool call written as text ----------------------------------------
  // A model that is offered no provider-native tools may still write a call out
  // itself, the tool's name and then its arguments:
  //     calculate
  //     {"expression":"20/22*100"}
  // once or several times, with nothing else. That is the model's own choice of
  // tool and arguments, so it is read as the agent's own tool-call turn, like a
  // call through the provider's own channel. It is read only when the whole
  // reply is such calls, every name is a tool this run offered and every set of
  // arguments is a JSON object. Anything else is not read as a call and is not
  // guessed at: the model is asked to answer again. The Python backend reads the
  // same form (llm.text_tool_calls).

  // The index just past the JSON object that opens at `from`, or -1. A brace
  // inside a string does not count; JSON.parse checks what is between them.
  function objectEnd(text, from) {
    let depth = 0, quoted = false;
    for (let index = from; index < text.length; index++) {
      const char = text[index];
      if (quoted) { if (char === "\\") index++; else if (char === "\"") quoted = false; }
      else if (char === "\"") quoted = true;
      else if (char === "{") depth++;
      else if (char === "}" && --depth === 0) return index + 1;
    }
    return -1;
  }

  function textCalls(raw, names) {
    let text = raw.trim();
    const fence = FENCE.exec(text);
    if (fence) text = fence[1];
    const offered = new Set(names);
    const head = /\s*([A-Za-z_]\w*)\s*(?=\{)/y;
    const calls = [];
    for (let at = 0; at < text.length;) {
      head.lastIndex = at;
      const match = head.exec(text);
      if (!match || !offered.has(match[1])) return null;
      const start = head.lastIndex;
      const end = objectEnd(text, start);
      if (end < 0) return null;
      const given = text.slice(start, end);
      try { JSON.parse(given); } catch (_) { return null; }
      calls.push({ name: match[1], arguments: given });
      at = end;
    }
    return calls.length ? calls : null;
  }

  // Whether `text` is already a reply in one of the agent's own formats: its
  // JSON, or calls written out as text. `names` are the tools this run offers.
  function agentFormat(text, names) {
    try { parseTurn(text); return true; } catch (_) { return textCalls(text, names) !== null; }
  }

  function boundedResult(result, call) {
    if (!object(result) || typeof result.ok !== "boolean") return { tool: call.interface, arguments: call.arguments, rationale: call.rationale, ok: false, refusal: "The local tool returned an invalid result.", elapsed_ms: 0, truncated: false };
    const value = JSON.stringify(result.value ?? null);
    if (bytes(value) > LIMITS.max_result_bytes) {
      // Measure the serialized wrapper, including escaped and multi-byte text.
      const truncated = { truncated: true, note: "This result exceeded 8000 bytes. Ask a narrower question.", head: "" };
      let low = 0, high = value.length;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        truncated.head = value.slice(0, middle);
        if (bytes(JSON.stringify(truncated)) <= LIMITS.max_result_bytes) low = middle;
        else high = middle - 1;
      }
      truncated.head = value.slice(0, low);
      return { ...result, truncated: true, value: truncated };
    }
    return result;
  }

  // ---- connection test ---------------------------------------------------
  // The browser reports a CORS block, a wrong path that answers without CORS
  // headers, a redirect and an unreachable host with the same bare TypeError.
  // This tells them apart by what the page can actually observe. It sends a
  // placeholder in place of a credential, so it can never carry the user's key.
  const PLACEHOLDER_KEY = "eagent-connection-test";
  const TEST_TIMEOUT_MS = 15000;

  async function attempt(url, options, { signal, timeout = TEST_TIMEOUT_MS } = {}) {
    checkSignal(signal);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const response = await fetch(url, { ...options, signal: controller.signal, credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer" });
      let text = "";
      if (options.mode !== "no-cors") {
        try { text = await boundedText(response, 4096, controller.signal); } catch (_) { /* The status alone decides the verdict. */ }
      }
      return { reached: true, status: response.status, text };
    } catch (error) {
      checkSignal(signal);
      return { reached: false, timedOut };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  function providerMessage(text) {
    if (!text) return "";
    let parsed;
    try { parsed = JSON.parse(text); } catch (_) { return ""; }
    const found = [parsed?.error?.message, parsed?.message, parsed?.base_resp?.status_msg, parsed?.msg, typeof parsed?.error === "string" ? parsed.error : ""].find((item) => typeof item === "string" && item.trim());
    return found ? found.trim().slice(0, 200) : "";
  }

  async function testConnection({ api_url, protocol, signal, provider } = {}) {
    if (provider === TAO.provider) {
      const { status } = await taoRequest("check", { signal });
      return { status, verdict: status === 200 ? "reachable" : "blocked",
        summary: status === 200 ? "Signed in · Tao-R1 is available." : taoError(status),
        advice: "Only the session and model availability were checked. No question was sent." };
    }
    checkSignal(signal);
    if (!["openai_chat", "anthropic_messages"].includes(protocol)) throw new Error("Choose a supported API format.");
    const endpoint = resolveEndpoint(checkedUrl(api_url).href, protocol);
    const host = new URL(endpoint).host;
    const origin = root.location?.origin || "this page’s origin";
    const headers = { "Content-Type": "application/json", Accept: "application/json" };
    if (protocol === "anthropic_messages") Object.assign(headers, { "x-api-key": PLACEHOLDER_KEY, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" });
    else headers.Authorization = "Bearer " + PLACEHOLDER_KEY;
    // The same method, headers and content type as a real question, so the
    // browser runs the same CORS preflight a real question would.
    const first = await attempt(endpoint, { method: "POST", headers, body: "{}", mode: "cors", redirect: "error" }, { signal });
    const base = { endpoint, host };
    if (first.reached) {
      const status = first.status, reply = providerMessage(first.text);
      const heard = reply ? " It said: “" + reply + "”" : "";
      if (status === 404 || status === 405) return { ...base, verdict: "wrong_path", status, summary: "The host answered HTTP " + status + ", so this browser can reach it, but this path is not a chat endpoint.", advice: "Check the API URL. OpenAI-format endpoints usually end in /chat/completions and Anthropic’s in /messages." + heard };
      if (status === 429 || status >= 500) return { ...base, verdict: "provider_error", status, summary: "The API is reachable but answered HTTP " + status + ".", advice: "The provider reported a rate limit or a fault. Retry shortly." + heard };
      // 401 and 403 are what a deliberately invalid key is supposed to earn, so
      // this is the test passing. Said plainly, because the provider's own
      // words for it — "carry the API secret key in the Authorization field" —
      // read like the page forgot a header it in fact sent on purpose.
      if (status === 401 || status === 403) {
        const said = reply ? " The provider said of that placeholder key: \u201C" + reply + "\u201D" : "";
        return { ...base, verdict: "reachable", status,
          summary: "Connection test passed. The API answered this browser with HTTP " + status + ", the expected answer to the deliberately invalid key this test sends. Network, CORS and the endpoint path are fine.",
          advice: "Nothing is missing from the request: it carried a placeholder key on purpose, and the provider refused it at the login step. Enter your real key and model name, then send a question \u2014 those are checked then." + said };
      }
      return { ...base, verdict: "reachable", status, summary: "The API answered this browser with HTTP " + status + ". Network and CORS are fine.", advice: "The placeholder key was not expected to work. Your real key and model name are checked when you send your first question." + heard };
    }
    if (first.timedOut) return { ...base, verdict: "timeout", summary: "No answer from " + host + " within " + TEST_TIMEOUT_MS / 1000 + " seconds.", advice: "The network may be blocking or throttling it. Try again, or open https://" + host + " in a new tab." };
    // The browser withheld the reply. Ask whether the host is there at all; a
    // no-cors request carries no key and exposes nothing, it only succeeds if
    // the host answered.
    const reachable = await attempt(new URL(endpoint).origin + "/", { method: "GET", mode: "no-cors", redirect: "follow" }, { signal });
    if (reachable.reached) return { ...base, verdict: "blocked", summary: "The host is reachable, but the browser blocked its reply.", advice: "Either the provider does not allow browser requests from " + origin + " (CORS), or this path answers with an error that has no CORS headers, or it redirects. Check the URL first. If it is right, use an endpoint that allows browser access, or Python backend mode. Run in browser still works without any API." };
    return { ...base, verdict: "unreachable", summary: "This browser cannot reach " + host + ".", advice: "Usual causes: a DNS or hostname typo, a firewall or VPN, a privacy or ad blocker, or a regional restriction. Open https://" + host + " in a new tab; if it does not load there either, the network is blocking it. Run in browser still works without any API." };
  }

  // ---- run the stored tools without a model -------------------------------
  // The browser computes on its own: the question is matched to the same
  // read-only tools a model would be offered, and each runs here. No model, no
  // key and no network request is involved, so this works when the API cannot
  // be reached. It is not a model completion and never counts as one.
  const LOCAL_SUMMARY = "No model or API was used and nothing was interpreted. Each result below is exactly as its tool returned it, with its citation, any withheld values and its limits.";
  const LOCAL_CAVEAT = "A local run uses the browser port of E-Agent’s read-only reference tools and the published evidence bundle. No model was called, no experiment was run and no reference data was changed.";
  const COMPUTE_LOCAL_CAVEAT = " Compute agents ran the project’s own Python code on this device (WebAssembly), for exactly the arguments shown, and approved nothing.";
  const COMPUTE_CHAT_CAVEAT = " Compute agents ran the project’s own Python code on the user’s device (WebAssembly); they approved nothing and ran no external program.";
  const CHAT_CAVEAT = "The model used a browser port of E-Agent’s read-only reference tools and the published evidence bundle. No experiment was run and no reference data was changed. Review the evidence and tool trace.";
  // Open mode: the model answers from its own training, with no tool, no
  // bundle and no citation check. It exists because a question about an enzyme
  // the bundle does not hold has only two honest answers -- a refusal, or an
  // answer that says plainly it is not evidence -- and a refusal is not useful
  // for designing anything. What keeps it safe is not a promise but the shape
  // of the run: the bundle is never opened and no tool is offered, so there is
  // no bundle reading in the answer that could be mistaken for one. The label,
  // the caveat and the transcript all say so, in those words.
  const OPEN_CAVEAT = "This answer is not evidence-backed. The model wrote it from its own training: E-Agent’s reference bundle was never opened, no tool was called and no citation or numeric check was run, so every number, sequence, accession, organism and reference in it is unverified here and may be wrong. Nothing in it is a result from E-Agent’s evidence. For anything that has to be sourced, ask again with Send question, which answers only from the bundle and says so when the bundle does not hold the answer.";
  const GUARD_NOT_APPLIED = "not applied — an open answer quotes no E-Agent evidence, so there is nothing to check it against. The citation and numeric checks run on answers built from the bundle, which this is not.";
  const openStop = "the model answered in open mode, with no tool offered and no evidence consulted";
  // Marks an open answer inside the conversation a later request sends, so a
  // model reading the history cannot take its own unsourced number for an
  // established one. The page shows the same thing as a label on the message.
  const OPEN_HISTORY_MARK = "[open answer — the model’s own knowledge, not E-Agent evidence]\n";
  const OPEN_SYSTEM = [
    "You are answering in E-Agent’s open mode, outside its evidence tools.",
    "",
    "You have no access to E-Agent’s reference bundle, no tool to call and no way to look anything up. Everything you write comes from your own training. Therefore:",
    "",
    "- Answer the question directly and in full, as an experienced enzyme engineer would: mechanism, scaffold choice, the residues and the reasoning behind them, what to measure, and what would falsify the design.",
    "- Never present anything as E-Agent evidence, a bundle record, a workbook result, an assay reading or a citation to this project’s data. You have read none of it.",
    "- Where you give a number, a sequence, an accession, an organism, a PDB ID or a paper, say in the same sentence how sure you are of it and that it is unverified here. A plausible-looking accession or residue number you are not sure of is worse than naming none at all.",
    "- Say plainly where you do not know, and say which of your claims would have to be checked against real data before anyone acts on them.",
    "- Reply in prose. Do not emit JSON, a tool call or the agent protocol.",
  ].join("\n");
  // Said the same way in both modes, so a reply never rests on an unexplained retry.
  const adaptationNote = (changes, tail) => (changes.length
    ? " The provider refused the first request and named what to change, so the agent " + changes.join(", then ") + "; " + tail
    : "");
  // What the model is told when the numeric guard refuses its reply. The reply is
  // discarded, not repaired: nothing in it was run or shown, the model answers again
  // and the new answer is checked from scratch. The problems are the guard's own
  // words, so what the model reads is what the transcript records, and none of them
  // is a guess at what the model meant. The wording is the same in the Python
  // backend (toolloop.correction_notice).
  const MAX_NOTICE_PROBLEMS = 12;
  const MAX_NOTICE_PROBLEM_CHARS = 400;
  function correctionNotice(guard) {
    const problems = [
      ...guard.broken_citations,
      ...[...new Set(guard.uncited_quantities)].map((token) => token + ": a number with no citation after it; cite the tool result it came from, or leave it out"),
    ];
    const lines = problems.slice(0, MAX_NOTICE_PROBLEMS).map((problem) => "- " + (problem.length > MAX_NOTICE_PROBLEM_CHARS ? problem.slice(0, MAX_NOTICE_PROBLEM_CHARS - 1) + "…" : problem));
    if (problems.length > lines.length) lines.push("- …and " + (problems.length - lines.length) + " more like these.");
    return [
      "The numeric guard did not accept your last reply (" + guard.summary + "). It was discarded: nothing in it was run, shown or kept as an answer.",
      "Answer again in the same JSON format and fix every problem below. A number with a unit is accepted only when a citation copied from the \"cite\" of a tool result follows it. The citation's field is the path to that value in the result: its keys from the top joined by dots, a list item by its number (ligand_rscc.0), and nothing added in front of it. A number that no tool result holds must not be written.",
      "",
      ...lines,
    ].join("\n");
  }
  // What the model is told when its reply was not in the agent's format. The same
  // wording is in the Python backend (toolloop.format_notice).
  function formatNotice(problem) {
    return [
      "The agent could not read your last reply: " + problem + ". It was discarded: nothing in it was run, shown or kept as an answer.",
      "Answer again with one JSON object and nothing around it, containing any of \"reasoning\", \"questions\" and \"tool_calls\". Write every tool call inside \"tool_calls\", as {\"interface\": <tool name>, \"arguments\": {…}, \"rationale\": <why>}. Call tools until you can answer, then reply with \"reasoning\" and no tool_calls.",
    ].join("\n");
  }
  // How much of an unreadable reply the model is shown back.
  const MAX_ECHOED_REPLY_CHARS = 4000;
  // Said whenever a reply could not be read and was asked for again.
  const unreadableNote = (count) => (count > 0
    ? " The agent could not read the model’s reply " + (count === 1 ? "once" : count + " times") + ": it told the model why and asked it to answer again, and the unreadable " + (count === 1 ? "reply was" : "replies were") + " discarded; nothing in " + (count === 1 ? "it" : "them") + " was run."
    : "");
  // Said when compute agents are not running, so that a question that needs them is
  // answered honestly rather than worked out by the model.
  const NO_COMPUTE_NOTE = "The compute engine is not running in this browser, so no tool here can align or compare sequences, check substitutions against a parent sequence or run the pipeline, and conservation_profile cannot run either. calculate only does arithmetic on numbers you give it; it aligns nothing. If the question needs one of those, say that the compute engine is not running, that it can be started from the Compute engine card where the device supports it, and then the question asked again. Do not count, align or estimate the result yourself.";
  // Said whenever a reply was refused and handed back, so a corrected answer never
  // reads as if it had been right the first time.
  const correctionNote = (count) => (count > 0
    ? " The numeric guard refused the model’s reply " + (count === 1 ? "once" : count + " times") + ": the agent told the model which citations or numbers failed and asked it to answer again, and the refused " + (count === 1 ? "reply was" : "replies were") + " discarded. The answer shown is the last reply, and it passed the same numeric guard unchanged; the refused " + (count === 1 ? "reply is" : "replies are") + " in the transcript."
    : "");
  // Said whenever the model chose a tool through the provider's own channel
  // rather than the agent's JSON reply, because the run then rests on a reading
  // of the reply that the model did not write in so many words.
  function nativeCallNote(turns) {
    const read = turns.reduce((sum, turn) => sum + (Number.isInteger(turn.provider_reply?.read_as_tool_calls) ? turn.provider_reply.read_as_tool_calls : 0), 0);
    const text = turns.some((turn) => Number.isInteger(turn.provider_reply?.text_beside_calls) && turn.provider_reply.text_beside_calls > 0);
    return read ? " The model called " + (read === 1 ? "a tool" : read + " tools") + " through the provider’s own tool-call channel instead of writing the agent’s JSON reply; the agent read " + (read === 1 ? "that call" : "those calls") + " as ordinary tool calls and ran " + (read === 1 ? "it" : "them") + " through the same read-only registry, with the same argument checks."
      + (text ? " The text it wrote beside the calls is kept as that turn’s reasoning and was not taken for the answer." : "") : "";
  }
  // Likewise a tool call the model wrote out as text.
  function textCallNote(turns) {
    const read = turns.reduce((sum, turn) => sum + (Number.isInteger(turn.provider_reply?.read_as_text_calls) ? turn.provider_reply.read_as_text_calls : 0), 0);
    return read ? " The model wrote " + (read === 1 ? "a tool call" : read + " tool calls") + " as plain text (a tool’s name, then its arguments) instead of the agent’s JSON reply; the agent read " + (read === 1 ? "it as an ordinary tool call" : "them as ordinary tool calls") + " and ran " + (read === 1 ? "it" : "them") + " through the same read-only registry, with the same argument checks." : "";
  }
  // A caveat that says compute agents ran must only be shown when one did.
  const computeRan = (turns) => turns.some((turn) => Array.isArray(turn.results) && turn.results.some((result) => result.executor === "browser-wasm"));
  // Likewise a caveat that says a structure was downloaded and drawn.
  const STRUCTURE_CAVEAT = " The structure view downloaded public coordinates from the RCSB PDB (files.rcsb.org), checked them against E-Agent’s SHA-256 pin where it has one, and read, drew and measured them in this browser; a reaction site it reports is rule-derived and not reviewed by a person.";
  // A result cut short to fit the loop has lost what the page draws from, so it was not drawn.
  const structureDrawn = (results) => results.filter((result) => result.tool === "structure_view" && result.ok === true && result.truncated !== true).length;
  const structureRan = (turns) => turns.some((turn) => Array.isArray(turn.results) && structureDrawn(turn.results) > 0);

  async function local({ message, signal, compute, structures, frameworks, onResult } = {}) {
    checkSignal(signal);
    if (typeof message !== "string" || !message.trim() || message.length > 8000) throw new Error("Enter a nonempty question of up to 8000 characters.");
    await prepare({ signal });
    const tools = referenceMetadata(referenceBundle, compute, structures, frameworks).tools;
    if (typeof tools.plan !== "function") throw new Error("The browser reference tools cannot route questions. Reload the page.");
    const question = message.trim();
    const planned = tools.plan(question);
    const entry = { turn: 0, reasoning: planned.notes.join("\n"), requested: planned.calls.map((call) => call.interface), results: [] };
    const transcript = { question, provider: "none", runs_remotely: false, execution: "browser-local", limits: { ...LIMITS }, tools_offered: tools.toolNames(), turns: [entry], tool_calls_made: 0, answer: "", caveat: LOCAL_CAVEAT };
    for (const call of planned.calls) {
      checkSignal(signal);
      let result;
      try { result = boundedResult(await withSignal(tools.execute(call), signal), call); }
      catch (error) { result = { tool: call.interface, arguments: call.arguments, rationale: call.rationale, ok: false, refusal: error.message || String(error), truncated: false, elapsed_ms: 0 }; }
      checkSignal(signal);
      entry.results.push(result);
      transcript.tool_calls_made++;
      report(onResult, result, 0);
    }
    const ran = transcript.tool_calls_made;
    const computed = entry.results.filter((result) => result.executor === "browser-wasm").length;
    const drawn = structureDrawn(entry.results);
    if (computed) transcript.caveat += COMPUTE_LOCAL_CAVEAT;
    if (drawn) transcript.caveat += STRUCTURE_CAVEAT;
    const details = [computed ? computed + " computed on this device by the project’s own Python code" : "", drawn ? drawn + " drew a structure downloaded from the RCSB PDB" : ""].filter(Boolean);
    const where = " in this browser" + (details.length ? " (" + details.join("; ") + ")" : "");
    const answer = ran ? ["Ran " + ran + (computed || drawn ? " tool" : " stored-reference tool") + (ran === 1 ? "" : "s") + where + ". " + LOCAL_SUMMARY, ...planned.notes].join("\n\n") : planned.notes.join("\n");
    transcript.answer = answer;
    return { answer, notes: planned.notes, transcript, completion_verified: false, execution: "browser-local" };
  }

  // ---- limits, and what a run does when it reaches one ----
  // A caller may still name a count limit (chat's `limits`): a positive whole
  // number, or null for none. Nothing else can be set, so a typo is an error and
  // not a limit that silently does not apply.
  const COUNT_LIMITS = ["max_turns", "max_calls_per_turn", "max_calls_total"];
  const cap = (value) => (Number.isInteger(value) && value > 0 ? value : Infinity);
  function chosenLimits(given) {
    const chosen = { ...LIMITS };
    if (given === undefined || given === null) return chosen;
    if (!object(given)) throw new Error("limits must be an object.");
    for (const [name, value] of Object.entries(given)) {
      if (!COUNT_LIMITS.includes(name)) throw new Error("“" + name + "” is not a limit that can be set. These can: " + COUNT_LIMITS.join(", ") + ".");
      if (value !== null && !(Number.isInteger(value) && value > 0)) throw new Error(name + " must be a positive whole number, or null for no limit.");
      chosen[name] = value;
    }
    return chosen;
  }
  // How long past max_wall_seconds a run has to get its answer: the turn that is
  // in flight may finish and one request is made for the answer. Only when that
  // too runs out is the request ended.
  const WRAP_UP_GRACE_MS = 300000;
  // Turns in a row that only repeat calls already made, after which the model is
  // asked for its answer instead of being handed the same results again.
  const STALL_TURNS = 3;
  // What the model is told when the agent stops running tools. The same words are
  // in the Python backend (toolloop.wrap_up_notice).
  const wrapUpNotice = (reason, ran) => "The agent cannot run any more tool calls in this run: " + reason + ". Do not request tools. "
    + (ran
      ? "Answer now, from the tool results above and nothing else: say what they establish, what they do not, and what would settle the rest. "
      : "No tool has run yet, so there are no results: answer only what needs none, say plainly that no evidence was gathered, and say what would have to be looked up. ")
    + "Reply with one JSON object with \"reasoning\" (your answer, citing the rows it rests on) and, only if the data cannot settle something you need, \"questions\", and no \"tool_calls\".";
  // And when it asked for tools anyway, in the reply that was to be its answer.
  const wrapUpRefusal = (reason) => "No tool call can run in this run: " + reason + ". Your last reply asked for tools and held no answer, so it was discarded: nothing in it was run. Answer now from the tool results already above, in one JSON object with \"reasoning\" and no \"tool_calls\".";
  // Said when a run was stopped and the model was asked to answer from what it had.
  function wrapNote(transcript) {
    if (!transcript.wrapped_up) return "";
    const ran = transcript.tool_calls_made;
    const gathered = ran ? "the " + ran + " tool result" + (ran === 1 ? "" : "s") + " gathered up to then" : "what had been gathered up to then (no tool result)";
    return transcript.answer
      ? " The run was stopped before the model chose to answer (" + transcript.wrapped_up + "), so the answer was written from " + gathered + ", and no further tool call was run for it. Whatever it leaves open was not settled."
      : " The run was stopped before the model chose to answer (" + transcript.wrapped_up + "), and the request for its answer from " + gathered + " did not produce one.";
  }
  // Said when the model answered a request for its answer by asking for tools.
  const unansweredNote = (count) => (count > 0
    ? " After the agent told the model that no more tool calls could run, the model asked for tools " + (count === 1 ? "once" : count + " times") + " instead of answering; the agent told it again and discarded " + (count === 1 ? "that reply" : "those replies") + ", and nothing in " + (count === 1 ? "it" : "them") + " was run."
    : "");
  // Calls are the same when the tool and its arguments are, whatever order the keys were written in.
  function stableJson(value) {
    if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
    if (object(value)) return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + stableJson(value[key])).join(",") + "}";
    return JSON.stringify(value) ?? "null";
  }
  const callKey = (call) => call.interface + "\n" + stableJson(call.arguments ?? {});
  const repeatNote = (count) => "Note: " + (count === 1 ? "the call" : "all " + count + " calls") + " in your last turn repeated " + (count === 1 ? "a call" : "calls") + " you had already made, with the same arguments, so " + (count === 1 ? "it returned" : "they returned") + " what " + (count === 1 ? "it" : "they") + " returned before. Asking again will not give more: use the results you have, make a different call, or answer.";
  const clipNote = (done, asked, why) => "Note: only the first " + done + " of your " + asked + " tool calls " + (done === 1 ? "was" : "were") + " run, because " + why + ". The others were not run and are not in the results above; ask for them again if you still need them.";

  // ---- what is sent, kept inside the provider's size limit ----
  // Tool results are what grows in a long run, and a request over MAX_REQUEST_BYTES
  // is refused before it is sent. Once the conversation would no longer fit, older
  // results are replaced, in what is SENT, by a stub that keeps what the call was
  // and whether it worked and says that the value was left out and why; then, if
  // that is still not enough, older turns of the model's own are replaced by a line
  // naming what it asked for. The newest turn is touched last. The run's record
  // keeps every result and turn in full and says which were left out, and the
  // caveat says how many. Nothing is summarised or rewritten: a value is either
  // there, or named as absent.
  const REQUEST_HEADROOM_BYTES = 8192;
  const STUB_KEEP = ["tool", "arguments", "arguments_sent", "rationale", "ok", "refusal", "refusal_kind", "truncated", "elapsed_ms", "executor"];
  const LEFT_OUT = "This was left out of the conversation to keep each request inside the provider’s size limit. It is in the run’s record. Call the tool again, with narrower arguments, if you need it.";
  function leftOut(result) {
    const value = result.value;
    const stub = Object.fromEntries(STUB_KEEP.filter((name) => Object.hasOwn(result, name)).map((name) => [name, result[name]]));
    stub.value = {
      left_out: LEFT_OUT,
      bytes: bytes(JSON.stringify(value ?? null)),
      ...(object(value) && typeof value.claim_kind === "string" ? { claim_kind: value.claim_kind } : {}),
      ...(object(value) && object(value.cite) ? { cite: value.cite } : {}),
    };
    return stub;
  }
  // One message of the conversation. A tool turn and its results carry the shorter
  // form they take when left out (`shorter`), and `notes` are said after them.
  const slot = (role, content, extra = {}) => ({ role, content, notes: [], ...extra });
  const rendered = (entry) => (entry.compact ? entry.shorter() : entry.content) + entry.notes.map((note) => "\n\n" + note).join("");
  function sendable(items, system, transcript) {
    const size = (entry) => bytes(JSON.stringify(rendered(entry))) + 40;
    const budget = MAX_REQUEST_BYTES - bytes(JSON.stringify(system)) - REQUEST_HEADROOM_BYTES;
    let total = items.reduce((sum, entry) => sum + size(entry), 0);
    if (total > budget) {
      const newest = Math.max(-1, ...items.filter((entry) => entry.tier).map((entry) => entry.turn));
      for (const [tier, newestToo] of [["results", false], ["turn", false], ["results", true], ["turn", true]]) {
        for (const entry of items) {
          if (total <= budget) break;
          if (entry.tier !== tier || entry.compact || (entry.turn === newest) !== newestToo) continue;
          total -= size(entry);
          entry.compact = true;
          total += size(entry);
          const marked = entry.record.left_out || (entry.record.left_out = []);
          if (!marked.includes(tier)) marked.push(tier);
        }
      }
    }
    const left = items.filter((entry) => entry.compact);
    if (left.length) transcript.context_compacted = { results: left.filter((entry) => entry.tier === "results").reduce((sum, entry) => sum + entry.count, 0), turns: left.filter((entry) => entry.tier === "turn").length, request_limit_bytes: MAX_REQUEST_BYTES };
    return items.map((entry) => ({ role: entry.role, content: rendered(entry) }));
  }
  const compactNote = (transcript) => {
    const left = transcript.context_compacted;
    if (!left) return "";
    const parts = [
      left.results ? "the value" + (left.results === 1 ? "" : "s") + " of " + left.results + " older tool result" + (left.results === 1 ? "" : "s") : "",
      left.turns ? left.turns + " older turn" + (left.turns === 1 ? "" : "s") + " of the model’s own" : "",
    ].filter(Boolean);
    return " To keep each request inside the provider’s size limit (" + MAX_REQUEST_BYTES / 1024 + " KiB), " + parts.join(" and ") + (left.results + left.turns === 1 ? " was" : " were")
      + " left out of what the model was sent on later turns, and it was told so. The trace keeps every value in full.";
  };

  // ---- a call refused for its arguments ----
  // The executors record a refused call with no arguments, and say only that
  // "Tool arguments must be strings". The model then cannot tell which of its calls
  // was refused or why, and writes the same numbers again. This keeps what it sent
  // and names what was wrong. Nothing is converted: a value of the wrong type is
  // still refused, and the model is told how to write it.
  const MAX_SENT_KEYS = 20;
  const MAX_SENT_CHARS = 512;
  const STRINGS_ONLY = "Tool arguments must be strings.";
  const UNSUPPORTED = "The tool received an unsupported argument.";
  const kindOf = (value) => (value === null ? "null" : Array.isArray(value) ? "an array" : object(value) ? "an object" : typeof value === "number" ? "a number" : typeof value === "boolean" ? "a boolean" : "a " + typeof value);
  const clipped = (text, limit) => (text.length > limit ? text.slice(0, limit - 1) + "…" : text);
  const shown = (value) => clipped(JSON.stringify(value) ?? String(value), 40);
  const sentValue = (value) => (typeof value === "string" ? clipped(value, MAX_SENT_CHARS) : value === null || typeof value === "number" || typeof value === "boolean" ? value : clipped(JSON.stringify(value) ?? String(value), MAX_SENT_CHARS));
  // `schemas` are the tool descriptions the model was given, which name every
  // argument a tool takes.
  function describeRefusal(call, result, schemas) {
    if (!object(result) || result.ok !== false || !object(call.arguments)) return result;
    const sent = Object.entries(call.arguments);
    if (!sent.length) return result;
    if (!object(result.arguments) || !Object.keys(result.arguments).length) {
      result.arguments_sent = Object.fromEntries(sent.slice(0, MAX_SENT_KEYS).map(([name, value]) => [clipped(name, 80), sentValue(value)]));
      if (sent.length > MAX_SENT_KEYS) result.arguments_sent_not_listed = sent.length - MAX_SENT_KEYS;
    }
    if (result.refusal === STRINGS_ONLY) {
      const wrong = sent.filter(([, value]) => typeof value !== "string");
      if (wrong.length) {
        const named = wrong.slice(0, 5).map(([name, value]) => "“" + clipped(name, 40) + "” was sent as " + kindOf(value) + " (" + shown(value) + ")");
        const [first, value] = wrong[0];
        const example = typeof value === "number" || typeof value === "boolean" ? " for example \"" + clipped(first, 40) + "\": \"" + String(value) + "\"" : " written as the tool’s description says";
        result.refusal = STRINGS_ONLY + " " + named.join("; ") + (wrong.length > 5 ? "; and " + (wrong.length - 5) + " more" : "") + ". Send every argument as a JSON string," + example + ".";
      }
    } else if (result.refusal === UNSUPPORTED) {
      const parameters = schemas.find((schema) => schema.name === call.interface)?.parameters;
      const unknown = object(parameters) ? sent.filter(([name]) => !Object.hasOwn(parameters, name)) : [];
      if (unknown.length) {
        const takes = Object.keys(parameters);
        result.refusal = UNSUPPORTED + " " + unknown.slice(0, 5).map(([name]) => "“" + clipped(name, 40) + "”").join(", ") + (unknown.length > 5 ? " and " + (unknown.length - 5) + " more" : "")
          + (unknown.length === 1 ? " is not an argument" : " are not arguments") + " of " + clipped(call.interface, 60) + ", which " + (takes.length ? "takes: " + takes.join(", ") + "." : "takes no arguments.");
      }
    }
    return result;
  }
  // Said to the model with the tool list, because a schema that calls a field "a
  // number" or "true or false" reads as asking for one.
  const ARGUMENT_NOTE = "\nEvery tool argument value is a JSON string, a number or a flag included: write \"size\": \"25\" and \"reviewed_only\": \"false\", never 25 or false. A call with an argument of any other type is refused and not run.";

  async function chat({ message, history = [], model_config, signal, onProgress, onResult, compute, structures, frameworks, limits: named } = {}) {
    let config;
    let limits = { ...LIMITS };
    let transcript = { question: "", provider: "", runs_remotely: true, execution: "browser", limits: { ...LIMITS }, tools_offered: [], turns: [], tool_calls_made: 0, stopped_because: "The agent did not complete.", answer: "", caveat: CHAT_CAVEAT, provider_adaptations: [] };
    // A request this provider refused and then accepted is said out loud, with
    // the change it asked for, so a reply never rests on an unexplained retry.
    const adaptationCaveat = () => adaptationNote(transcript.provider_adaptations, "the question and the tools were not changed.");
    const settleCaveat = () => { transcript.caveat = CHAT_CAVEAT + (computeRan(transcript.turns) ? COMPUTE_CHAT_CAVEAT : "") + (structureRan(transcript.turns) ? STRUCTURE_CAVEAT : "") + adaptationCaveat() + nativeCallNote(transcript.turns) + textCallNote(transcript.turns) + unreadableNote(transcript.format_corrections || 0) + correctionNote(transcript.guard_corrections || 0) + unansweredNote(transcript.wrap_up_refusals || 0) + wrapNote(transcript) + compactNote(transcript); };
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    let timer;
    let hard;
    // Set when max_wall_seconds has passed. It does not end the run: it ends the
    // running of tools, and the model is asked for its answer.
    let overtime = false;
    const progress = (text) => { if (typeof onProgress === "function") onProgress(redactString(text, config?.api_key)); };
    const failure = (error) => {
      transcript.answer = "";
      settleCaveat();
      const clean = redact({ error: error.message || String(error), transcript, completion_verified: false, ...(config ? { model_config: publicMetadata(config) } : {}) }, config?.api_key);
      const reported = new Error(clean.error);
      reported.data = clean;
      if (error.status) reported.status = error.status;
      return reported;
    };
    try {
      config = modelConfiguration(model_config);
      limits = chosenLimits(named);
      transcript.limits = { ...limits };
      message = chatInput(message, history, config);
      const question = history.length ? "Previous conversation (context only; tool results must still support factual answers, and a message marked " + OPEN_HISTORY_MARK.trim() + " was written with no tool and no evidence, so nothing in it may be cited or treated as established):\n" + JSON.stringify(history) + "\nCurrent user message:\n" + message : message;
      transcript.question = question;
      transcript.provider = config.provider + ":" + config.model;
      // The depth the model was asked to think at is part of what answered, as
      // the model is. Named only when one was chosen.
      if (config.reasoning_effort) transcript.reasoning_effort = config.reasoning_effort;
      checkSignal(signal);
      timer = setTimeout(() => {
        overtime = true;
        hard = setTimeout(() => controller.abort(new Error("The agent’s " + LIMITS.max_wall_seconds + " s wall-clock limit was reached, and the " + WRAP_UP_GRACE_MS / 1000 + " s allowed after it for an answer ran out; no completion was verified.")), WRAP_UP_GRACE_MS);
      }, LIMITS.max_wall_seconds * 1000);
      progress("Reading the published reference bundle…");
      await prepare({ signal: controller.signal });
      const tools = referenceMetadata(referenceBundle, compute, structures, frameworks).tools;
      transcript.tools_offered = tools.toolNames();
      const schemas = tools.schemas();
      const system = tools.systemPrompt + (compute ? "" : "\n" + NO_COMPUTE_NOTE) + "\nAvailable tool interfaces:\n" + JSON.stringify(schemas) + ARGUMENT_NOTE
        + (config.provider === TAO.provider ? '\nReturn just one JSON object per reply. Use "tool_calls" for requests and "reasoning" for the final user-facing answer. No XML tags, function markers, Markdown fences or text outside the JSON.' : "");
      const messages = [slot("user", question)];
      // Replies handed back to the model: refused by the numeric guard, not in
      // the agent's format, or asking for tools after it was told none could run.
      // They share one budget (LIMITS.max_corrections).
      let corrections = 0;
      let unreadable = 0;
      let unanswered = 0;
      const used = () => corrections + unreadable + unanswered;
      // What the page says while a reply is being corrected, so that the next
      // request is not mistaken for the first one over again. The line that names the
      // problem is replaced by that request's own line in the same instant, so every
      // line of the request carries this.
      let correcting = "";
      const retried = () => (correcting ? " · correcting the " + correcting + " reply, " + used() + " of " + LIMITS.max_corrections : "");
      // Why the agent stopped running tools, once it has. From then on every request
      // asks the model for its answer, and none runs a tool.
      let wrap = "";
      // Turns in a row that asked for nothing new.
      let stalled = 0;
      const asked = new Set();
      const stopReason = (index) => {
        if (index >= cap(limits.max_turns)) return "the turn limit of " + limits.max_turns + " was reached";
        if (transcript.tool_calls_made >= cap(limits.max_calls_total)) return "the total limit of " + limits.max_calls_total + " tool calls was reached";
        if (overtime) return "the run reached its " + LIMITS.max_wall_seconds + " s time limit";
        if (stalled >= STALL_TURNS) return "the model asked for the same tool calls again, " + stalled + " turns in a row";
        return "";
      };
      const notice = () => wrapUpNotice(wrap, transcript.tool_calls_made);
      const add = (...entries) => { messages.push(...entries); if (wrap) entries.at(-1).notes.push(notice()); };
      for (let index = 0; ; index++) {
        checkSignal(controller.signal);
        if (!wrap) {
          wrap = stopReason(index);
          if (wrap) { transcript.wrapped_up = wrap; messages.at(-1).notes.push(notice()); }
        }
        let turn;
        let reply;
        let raw;
        try {
          progress(wrap
            ? "Asking " + providerLabel(config) + " to answer from the evidence gathered so far (" + wrap + ")" + retried() + "…"
            : "Calling " + providerLabel(config) + " · agent turn " + (index + 1) + retried() + "…");
          raw = await complete(config, system, sendable(messages, system, transcript), controller.signal, {
            tools: tools.toolNames(),
            onAdapt: (change) => {
              if (!transcript.provider_adaptations.includes(change)) transcript.provider_adaptations.push(change);
              progress(providerLabel(config) + " refused that request and asked for a change; the agent " + change + " and sent it again…");
            },
            // Said in characters, because that is what has actually arrived;
            // a token count here would be this page's guess at the provider's
            // arithmetic. Thinking is reported separately from the answer so a
            // long pause before any answer text reads as work, not as a hang.
            onStream: ({ answer, thinking }) => {
              if (!answer.length && !thinking.length) return;
              progress(answer.length
                ? "Receiving the answer from " + providerLabel(config) + "… " + answer.length.toLocaleString() + " characters" + retried()
                : "The model is thinking… " + thinking.length.toLocaleString() + " characters so far" + retried());
            },
            onReply: (facts) => { reply = facts; },
          });
        } catch (error) {
          const seen = error.reply || reply;
          transcript.turns.push({ turn: index, provider_error: error.message || String(error), ...(seen ? { provider_reply: seen } : {}) });
          transcript.stopped_because = "The provider call failed: " + (error.message || String(error));
          throw error;
        }
        let problem = null;
        try { turn = parseTurn(raw); }
        catch (error) {
          problem = error;
          const written = textCalls(raw, tools.toolNames());
          if (written) {
            try { turn = parseTurn(toolTurn(written)); reply = { ...reply, read_as_text_calls: written.length }; problem = null; }
            catch (inner) { problem = inner; }
          }
        }
        if (problem) {
          // What the model wrote, when it was not the agent's JSON: the one
          // thing a "malformed JSON" report cannot say for itself.
          const facts = { ...reply, answer_head: raw.slice(0, EXCERPT_CHARS) };
          if (used() < LIMITS.max_corrections) {
            unreadable++;
            correcting = "unreadable";
            transcript.format_corrections = unreadable;
            const feedback = redactString(formatNotice(problem.problem || "it is not in the agent’s format"), config.api_key);
            transcript.turns.push({ turn: index, protocol_error: problem.message, provider_reply: facts, correction: { attempt: used(), sent: feedback } });
            const echoed = raw.length > MAX_ECHOED_REPLY_CHARS ? raw.slice(0, MAX_ECHOED_REPLY_CHARS) + "…" : raw;
            add(slot("assistant", redactString(echoed.trim(), config.api_key)), slot("user", feedback));
            progress("That reply was not in the agent’s format (" + (problem.problem || "unreadable") + "); asking " + providerLabel(config) + " to answer again, " + used() + " of " + LIMITS.max_corrections + "…");
            continue;
          }
          transcript.turns.push({ turn: index, provider_error: problem.message, provider_reply: facts });
          // The person is told it was already asked again, not only the transcript.
          if (unreadable) problem.message += " It was still unreadable after " + unreadable + (unreadable === 1 ? " correction." : " corrections.");
          transcript.stopped_because = "The provider call failed: " + problem.message;
          throw problem;
        }
        checkSignal(controller.signal);
        const guard = tools.inspect([turn.reasoning, ...turn.questions].join("\n\n"));
        const entry = { turn: index, reasoning: turn.reasoning, questions: turn.questions, requested: turn.tool_calls.map((call) => call.interface), guard, ...(reply ? { provider_reply: reply } : {}) };
        transcript.turns.push(entry);
        if (guard.clean !== true) {
          entry.guard = { ...guard, refused: true };
          // A refusal is not the end while the model can still be told what was
          // wrong. The refused reply is discarded (its tool calls are not run) but
          // stays in the transcript, the model is sent the guard's own findings,
          // and whatever it answers is checked from scratch. Every correction is
          // counted and the caveat says so.
          if (used() < LIMITS.max_corrections) {
            corrections++;
            correcting = "refused";
            transcript.guard_corrections = corrections;
            const feedback = redactString(correctionNotice(guard), config.api_key);
            entry.correction = { attempt: used(), sent: feedback };
            add(slot("assistant", JSON.stringify(redact(turn, config.api_key))), slot("user", feedback));
            progress("The numeric guard refused that reply (" + guard.summary + "); asking " + providerLabel(config) + " to correct it, " + used() + " of " + LIMITS.max_corrections + "…");
            continue;
          }
          transcript.stopped_because = "The numeric guard refused the model’s output: " + guard.summary
            + (corrections ? "; it was still refused after " + corrections + (corrections === 1 ? " correction" : " corrections")
              : unreadable ? "; no correction was left after " + unreadable + (unreadable === 1 ? " unreadable reply" : " unreadable replies")
                : unanswered ? "; no correction was left after " + unanswered + (unanswered === 1 ? " reply that asked for tools" : " replies that asked for tools") : "");
          throw new Error(transcript.stopped_because);
        }
        // Asked for its answer, the model asked for tools. None can run. It is told
        // so and asked again while a correction is left; when none is, what it wrote
        // beside the calls is its answer, if it wrote any.
        if (wrap && turn.tool_calls.length) {
          entry.not_run = turn.tool_calls.map((call) => call.interface);
          if (used() < LIMITS.max_corrections) {
            unanswered++;
            correcting = "tool-calling";
            transcript.wrap_up_refusals = unanswered;
            const feedback = redactString(wrapUpRefusal(wrap), config.api_key);
            entry.correction = { attempt: used(), sent: feedback };
            add(slot("assistant", JSON.stringify(redact(turn, config.api_key))), slot("user", feedback));
            progress(providerLabel(config) + " asked for tools after being told none could run; asking it to answer, " + used() + " of " + LIMITS.max_corrections + "…");
            continue;
          }
        }
        if (!turn.tool_calls.length || wrap) {
          const answer = [turn.reasoning.trim(), turn.questions.map((question) => question.trim()).filter(Boolean).join("\n")].filter(Boolean).join("\n\n");
          if (!answer) {
            transcript.stopped_because = wrap && turn.tool_calls.length
              ? "The model asked for tool calls instead of answering, after it was told that none could run (" + wrap + ")."
              : "The provider returned no answer or clarification in the agent protocol.";
            throw new Error(transcript.stopped_because);
          }
          transcript.stopped_because = wrap ? "the agent stopped running tools (" + wrap + ") and the model answered from the evidence gathered up to then" : normalStop;
          transcript.answer = answer;
          settleCaveat();
          return redact({ answer, transcript, completion_verified: true, model_config: publicMetadata(config) }, config.api_key);
        }
        // The calls this turn runs. Each is checked just before it starts, so a
        // limit that is reached in the middle of a turn stops the rest of it.
        entry.results = [];
        let why = "";
        for (const call of turn.tool_calls) {
          checkSignal(controller.signal);
          if (entry.results.length >= cap(limits.max_calls_per_turn)) why = "the per-turn limit of " + limits.max_calls_per_turn + " tool calls was reached";
          else if (transcript.tool_calls_made >= cap(limits.max_calls_total)) why = "the total limit of " + limits.max_calls_total + " tool calls was reached";
          else if (overtime) why = "the run reached its " + LIMITS.max_wall_seconds + " s time limit";
          if (why) break;
          progress("Running local tool: " + call.interface + "…");
          let result;
          try { result = describeRefusal(call, boundedResult(await withSignal(tools.execute(call), controller.signal), call), schemas); }
          catch (error) { result = { tool: call.interface, arguments: call.arguments, rationale: call.rationale, ok: false, refusal: error.message || String(error), truncated: false, elapsed_ms: 0 }; }
          entry.results.push(result);
          transcript.tool_calls_made++;
          report(onResult, result, index);
          checkSignal(controller.signal);
        }
        const notes = [];
        const done = entry.results.length;
        if (why) {
          const requested = turn.tool_calls.length;
          entry.clipped = (done ? "Only the first " + done + " of " + requested + " tool calls were executed" : "None of the " + requested + " tool calls was executed") + ": " + why + ".";
          notes.push(done ? clipNote(done, requested, why) : "Note: none of your " + requested + " tool calls was run, because " + why + ".");
        }
        // A turn whose every call has been made before, with the same arguments,
        // adds nothing. It still ran, and the model is told it was a repeat.
        const keys = turn.tool_calls.slice(0, done).map(callKey);
        const repeated = keys.length > 0 && keys.every((key) => asked.has(key));
        for (const key of keys) asked.add(key);
        stalled = repeated ? stalled + 1 : 0;
        if (repeated) { entry.repeated = true; notes.push(repeatNote(done)); }
        const said = redact(turn, config.api_key);
        const results = redact(entry.results, config.api_key);
        add(
          slot("assistant", JSON.stringify(said), { tier: "turn", turn: index, record: entry, shorter: () => JSON.stringify({ left_out: LEFT_OUT, asked_for: said.tool_calls.map((call) => call.interface) }) }),
          slot("user", "Tool results:\n" + JSON.stringify(results), { tier: "results", turn: index, record: entry, count: results.length, shorter: () => "Tool results:\n" + JSON.stringify(results.map((result) => leftOut(result))) }),
        );
        messages.at(-1).notes.push(...notes);
      }
    } catch (error) {
      if (transcript.stopped_because === "The agent did not complete.") transcript.stopped_because = error.message || String(error);
      throw failure(error);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (hard !== undefined) clearTimeout(hard);
      signal?.removeEventListener("abort", abort);
    }
  }

  // One request, no tools, no bundle, no loop. prepare() is deliberately not
  // called: open mode needs nothing downloaded, so it still answers when the
  // evidence bundle cannot be fetched -- and, more to the point, it cannot read
  // the bundle even when it is there. completion_verified says the selected API
  // really answered, which is true and is the whole point of the mode for
  // debugging; evidence_backed says what the answer rests on, and is false.
  async function openChat({ message, history = [], model_config, signal, onProgress } = {}) {
    let config;
    const transcript = { question: "", provider: "", runs_remotely: true, execution: "browser-open", evidence_backed: false,
      limits: { max_turns: 1, max_wall_seconds: LIMITS.max_wall_seconds }, tools_offered: [], citation_guard: GUARD_NOT_APPLIED,
      turns: [], tool_calls_made: 0, stopped_because: "The open answer did not complete.", answer: "", caveat: OPEN_CAVEAT, provider_adaptations: [] };
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    let timer;
    const progress = (text) => { if (typeof onProgress === "function") onProgress(redactString(text, config?.api_key)); };
    const settle = () => { transcript.caveat = OPEN_CAVEAT + adaptationNote(transcript.provider_adaptations, "the question was not changed."); };
    const failure = (error) => {
      transcript.answer = "";
      settle();
      const clean = redact({ error: error.message || String(error), transcript, completion_verified: false, evidence_backed: false, ...(config ? { model_config: publicMetadata(config) } : {}) }, config?.api_key);
      const reported = new Error(clean.error);
      reported.data = clean;
      if (error.status) reported.status = error.status;
      return reported;
    };
    try {
      config = modelConfiguration(model_config);
      message = chatInput(message, history, config);
      transcript.question = message;
      transcript.provider = config.provider + ":" + config.model;
      if (config.reasoning_effort) transcript.reasoning_effort = config.reasoning_effort;
      checkSignal(signal);
      timer = setTimeout(() => controller.abort(new Error("The open answer’s " + LIMITS.max_wall_seconds + " s wall-clock limit was reached; no completion was verified.")), LIMITS.max_wall_seconds * 1000);
      const messages = [...history.map((entry) => ({ role: entry.role, content: entry.content })), { role: "user", content: message }];
      progress("Asking " + providerLabel(config) + " without the evidence tools…");
      const answer = (await complete(config, OPEN_SYSTEM, messages, controller.signal, {
        tools: false,
        onAdapt: (change) => {
          if (!transcript.provider_adaptations.includes(change)) transcript.provider_adaptations.push(change);
          progress(providerLabel(config) + " refused that request and asked for a change; the agent " + change + " and sent it again…");
        },
        onStream: ({ answer: seen, thinking }) => {
          if (!seen.length && !thinking.length) return;
          progress(seen.length
            ? "Receiving the open answer from " + providerLabel(config) + "… " + seen.length.toLocaleString() + " characters"
            : "The model is thinking… " + thinking.length.toLocaleString() + " characters so far");
        },
        // One request and no turn records, so the reply is described at the top.
        onReply: (facts) => { transcript.provider_reply = facts; },
      })).trim();
      checkSignal(controller.signal);
      if (!answer) { transcript.stopped_because = "The provider returned no open answer."; throw new Error(transcript.stopped_because); }
      transcript.stopped_because = openStop;
      transcript.answer = answer;
      settle();
      return redact({ answer, transcript, completion_verified: true, evidence_backed: false, model_config: publicMetadata(config) }, config.api_key);
    } catch (error) {
      if (error.reply) transcript.provider_reply = error.reply;
      if (transcript.stopped_because === "The open answer did not complete.") transcript.stopped_because = error.message || String(error);
      throw failure(error);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  // What the page needs to offer the setting: the levels MiniMax documents, the
  // level a model thinks at when none is sent, and whether MiniMax documents the
  // setting for a model name. One list, so the page cannot offer a level this
  // runtime would refuse.
  const effortSettings = Object.freeze({
    levels: REASONING_EFFORTS,
    defaultLevel: EFFORT_DEFAULT,
    models: EFFORT_MODELS,
    documented: tunable,
  });

  root.EAgentBrowserRuntime = Object.freeze({ tao: TAO, prepare, chat, openChat, testConnection, local, OPEN_HISTORY_MARK, reasoningEffort: effortSettings });
})();
