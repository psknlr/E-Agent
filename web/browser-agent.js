"use strict";

// Runs the reference agent locally; credentials go only to the selected API.
(() => {
  const root = typeof window === "object" ? window : globalThis;
  const LIMITS = Object.freeze({ max_turns: 6, max_calls_per_turn: 4, max_calls_total: 20, max_result_bytes: 8000, max_wall_seconds: 180 });
  const MAX_RESPONSE_BYTES = 2097152;
  const MAX_REFERENCE_BYTES = 3145728;
  const MAX_REQUEST_BYTES = 262144;
  const encoder = new TextEncoder();
  const normalStop = "the model answered without asking for another tool";
  const protocols = { minimax: "openai_chat", minimax_cn: "openai_chat", openai: "openai_chat", anthropic: "anthropic_messages", custom: null };
  // MiniMax's global and China platforms are one API on two hosts, so they
  // share every request and reply quirk below.
  const isMiniMax = (provider) => provider === "minimax" || provider === "minimax_cn";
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

  function redactString(value, key) {
    const variants = new Set();
    if (typeof key === "string" && key) {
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

  function modelConfiguration(value) {
    const fields = ["provider", "protocol", "api_key", "model", "api_url"];
    if (!object(value) || Object.keys(value).length !== fields.length || fields.some((name) => !Object.hasOwn(value, name) || typeof value[name] !== "string" || !value[name].trim())) throw new Error("Model settings require provider, API format, API key, model name and full API URL.");
    const config = Object.fromEntries(fields.map((name) => [name, value[name].trim()]));
    if (!Object.hasOwn(protocols, config.provider) || !["openai_chat", "anthropic_messages"].includes(config.protocol) || (protocols[config.provider] && protocols[config.provider] !== config.protocol)) throw new Error("The model provider and API format do not match.");
    if (config.api_key.length > 8192 || /[^\x20-\x7e]/.test(config.api_key)) throw new Error("Enter a bounded printable API key without line breaks.");
    if (config.model.length > 256 || /[\x00-\x1f\x7f]/.test(config.model)) throw new Error("Enter a model name of up to 256 characters without control characters.");
    const url = checkedUrl(config.api_url);
    let decoded;
    try { decoded = decodeURIComponent(config.api_url); } catch (_) { throw new Error("The API URL contains invalid percent encoding."); }
    if (redactString(config.api_url, config.api_key) !== config.api_url || decoded.includes(config.api_key)) throw new Error("Put the API key in its password field, never in the API URL.");
    config.api_url = resolveEndpoint(url.href, config.protocol);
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

  function publicMetadata(config) {
    return { provider: config.provider, protocol: config.protocol, model: config.model, api_url: config.api_url };
  }

  async function boundedText(response, limit, signal) {
    const declared = Number(response.headers?.get("content-length"));
    if (Number.isFinite(declared) && declared > limit) throw new Error("The response exceeded the agent’s size limit.");
    if (!response.body?.getReader) {
      const text = await response.text();
      checkSignal(signal);
      if (bytes(text) > limit) throw new Error("The response exceeded the agent’s size limit.");
      return text;
    }
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        checkSignal(signal);
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) throw new Error("The response exceeded the agent’s size limit.");
        chunks.push(value);
      }
      const joined = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
      return new TextDecoder("utf-8", { fatal: true }).decode(joined);
    } catch (error) {
      try { await reader.cancel(); } catch (_) { /* An aborted stream may already be closed. */ }
      throw error;
    } finally { reader.releaseLock(); }
  }

  async function readRequest(url, options, { signal, timeout = 60000, limit = MAX_RESPONSE_BYTES, reference = false } = {}) {
    checkSignal(signal);
    const controller = new AbortController();
    let timedOut = false;
    let rejectAbort;
    const abortPromise = new Promise((_, reject) => { rejectAbort = reject; });
    const abort = () => { controller.abort(); rejectAbort(timedOut ? new Error("The model API request timed out; no completion was verified.") : signal?.reason instanceof Error && signal.reason.name !== "AbortError" ? signal.reason : cancelled()); };
    const timer = setTimeout(() => { timedOut = true; abort(); }, timeout);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      return await Promise.race([abortPromise, (async () => {
        let response;
        try { response = await fetch(url, { ...options, signal: controller.signal, credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer", mode: reference ? "same-origin" : "cors" }); }
        catch (error) {
          if (controller.signal.aborted) { checkSignal(signal); throw timedOut ? new Error("The model API request timed out; no completion was verified.") : cancelled(); }
          throw new Error(reference ? "Could not load the local reference bundle. Reload the page and check its published files." : "The browser could not reach this model API. Its CORS policy, a blocked redirect, network access, or browser restrictions may prevent direct requests. Use a CORS-enabled API URL or choose Backend mode.");
        }
        if (response.redirected || response.status >= 300 && response.status < 400) throw new Error("The API redirected. Enter the final API endpoint URL; credentials were not forwarded.");
        return { response, text: await boundedText(response, limit, controller.signal) };
      })()]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  // `compute` ({ engine, catalog }) adds the compute agents to the registry the
  // model is offered, and `structures` (a structure loader) the 3D structure
  // view. Without them the registry is the stored-reference tools alone.
  function referenceMetadata(bundle, compute, structures) {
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
    return { tools, metadata: { runtime_ready: true, tools: tools.toolNames(), schemas: tools.schemas(), execution: "browser" } };
  }

  // A result is reported as soon as its tool returns, so the page can show it
  // while the agent works. What the page does with it cannot stop the run.
  function report(onResult, result, turn) {
    if (typeof onResult !== "function") return;
    try { onResult(result, { turn }); } catch (_) { /* A display failure is not a tool failure. */ }
  }

  async function prepare({ signal, structures } = {}) {
    checkSignal(signal);
    if (referenceBundle) return referenceMetadata(referenceBundle, null, structures).metadata;
    const { response, text } = await readRequest("./reference-data.json", { method: "GET", headers: { Accept: "application/json" } }, { signal, limit: MAX_REFERENCE_BYTES, reference: true });
    if (!response.ok) throw new Error("The published reference bundle is unavailable (HTTP " + response.status + ").");
    let bundle;
    try { bundle = JSON.parse(text); } catch (_) { throw new Error("The published reference bundle is unreadable JSON."); }
    if (!object(bundle) || bundle.schema_version !== 1 || typeof bundle.system_prompt !== "string" || !bundle.system_prompt.trim() || typeof bundle.reference_digest !== "string" || typeof bundle.bundle_digest !== "string" || !/^[a-f0-9]{64}$/.test(bundle.reference_digest) || !/^[a-f0-9]{64}$/.test(bundle.bundle_digest) || !Array.isArray(bundle.schemas) || !object(bundle.results) || !object(bundle.citation_rows)) throw new Error("The published reference bundle has an unsupported schema.");
    const { metadata } = referenceMetadata(bundle, null, structures);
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
  const DROPPABLE = ["reasoning_split"];
  function dropUnknown(body, text) {
    const field = DROPPABLE.find((name) => Object.prototype.hasOwnProperty.call(body, name) && new RegExp("\\b" + name + "\\b", "i").test(text));
    if (!field) return "";
    delete body[field];
    return "dropped " + field + ", which this model does not accept";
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
      if (dropped) { memo.dropped.push(...before.filter((name) => !(name in body))); return dropped; }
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

  async function complete(config, system, messages, signal, onAdapt) {
    const headers = { "Content-Type": "application/json", Accept: "application/json" };
    const body = { model: config.model, messages: messages.map((item) => ({ role: item.role, content: item.content })) };
    if (config.protocol === "anthropic_messages") {
      Object.assign(headers, { "x-api-key": config.api_key, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" });
      // The Messages API requires an output limit, so one is sent. It is an
      // opening ask, not a claim about this model: a model whose ceiling is
      // lower says so in a 400 and adapt() lowers it to the number the model
      // itself stated, which is then remembered for the rest of the
      // conversation.
      Object.assign(body, { system, max_tokens: OPENING_OUTPUT_LIMIT });
    } else {
      headers.Authorization = "Bearer " + config.api_key;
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
    }
    const memo = memoFor(config);
    replay(body, memo);
    let response, text;
    const applied = [];
    for (let attempt = 1; ; attempt += 1) {
      const serialized = JSON.stringify(body);
      if (bytes(serialized) > MAX_REQUEST_BYTES) throw new Error("The accumulated agent context exceeded the provider request size limit. Ask a narrower question.");
      ({ response, text } = await readRequest(config.api_url, { method: "POST", headers, body: serialized }, { signal }));
      if (response.ok) break;
      // Only a 400 is a request this provider could accept if it were written
      // the way it asks. A 401, 403, 404 or 5xx is about the key, the path or
      // the provider, and no rewriting of the body can answer it.
      const change = response.status === 400 && attempt < MAX_ADAPTED_ATTEMPTS ? adapt(body, text, memo) : "";
      if (!change) {
        const error = new Error("HTTP " + response.status + " from " + config.provider + ": " + redactString(text, config.api_key).slice(0, 500)
          + (applied.length ? " (after it asked for, and was given: " + applied.join("; ") + ")" : ""));
        error.status = response.status;
        error.adaptations = applied.slice();
        throw error;
      }
      applied.push(change);
      if (typeof onAdapt === "function") onAdapt(change);
    }
    let payload;
    try { payload = JSON.parse(text); } catch (_) { throw new Error("The provider returned unreadable JSON."); }
    if (!object(payload)) throw new Error("The provider returned an invalid response object.");
    if (payload.error || object(payload.base_resp) && payload.base_resp.status_code) throw new Error("The provider returned an error: " + redactString(JSON.stringify(payload.error || payload.base_resp.status_msg || payload.base_resp), config.api_key).slice(0, 500));
    let content;
    if (config.protocol === "anthropic_messages") {
      if (payload.stop_reason === "max_tokens") throw new Error("The provider reply reached its output token limit.");
      if (!Array.isArray(payload.content)) throw new Error("The provider returned no text content blocks.");
      content = payload.content.filter((part) => object(part) && part.type === "text" && typeof part.text === "string").map((part) => part.text).join("");
    } else {
      if (!Array.isArray(payload.choices) || !object(payload.choices[0])) throw new Error("The provider reply has no choices.");
      if (payload.choices[0].finish_reason === "length") throw new Error("The provider reply reached its output token limit.");
      content = payload.choices[0].message?.content;
      if (Array.isArray(content)) content = content.filter((part) => object(part) && typeof part.text === "string").map((part) => part.text).join("");
      if (isMiniMax(config.provider) && typeof content === "string") {
        content = content.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
        if (content.includes("<think>")) throw new Error("The MiniMax reply holds no final message content.");
      }
    }
    if (typeof content !== "string" || !content.trim()) throw new Error("The provider reply holds no final message content.");
    return content;
  }

  function parseTurn(raw) {
    let text = raw.trim();
    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(text);
    if (fence) text = fence[1];
    let turn;
    try { turn = JSON.parse(text); } catch (_) { throw new Error("The provider returned malformed JSON in the agent protocol."); }
    if (!object(turn) || !Object.keys(turn).length || Object.keys(turn).some((name) => !["reasoning", "questions", "tool_calls"].includes(name))) throw new Error("The provider returned no supported agent JSON fields.");
    if (Object.hasOwn(turn, "reasoning") && (typeof turn.reasoning !== "string" || turn.reasoning.length > 64000)) throw new Error("The provider’s reasoning must be bounded text.");
    const questions = Object.hasOwn(turn, "questions") ? turn.questions : [];
    const calls = Object.hasOwn(turn, "tool_calls") ? turn.tool_calls : [];
    if (!Array.isArray(questions) || questions.length > 20 || questions.some((question) => typeof question !== "string" || question.length > 8000)) throw new Error("The provider’s questions must be a bounded array of strings.");
    if (!Array.isArray(calls) || calls.length > 64 || calls.some((call) => !object(call) || typeof call.interface !== "string" || !call.interface || call.interface.length > 200 || (call.arguments !== undefined && !object(call.arguments)) || bytes(JSON.stringify(call.arguments ?? {})) > 8192 || (call.rationale !== undefined && (typeof call.rationale !== "string" || call.rationale.length > 2000)))) throw new Error("The provider returned an invalid agent tool call.");
    return { reasoning: turn.reasoning ?? "", questions, tool_calls: calls.map((call) => ({ interface: call.interface, arguments: call.arguments ?? {}, rationale: call.rationale ?? "" })) };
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

  async function testConnection({ api_url, protocol, signal } = {}) {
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
  // A caveat that says compute agents ran must only be shown when one did.
  const computeRan = (turns) => turns.some((turn) => Array.isArray(turn.results) && turn.results.some((result) => result.executor === "browser-wasm"));
  // Likewise a caveat that says a structure was downloaded and drawn.
  const STRUCTURE_CAVEAT = " The structure view downloaded public coordinates from the RCSB PDB (files.rcsb.org), checked them against E-Agent’s SHA-256 pin where it has one, and read, drew and measured them in this browser; a reaction site it reports is rule-derived and not reviewed by a person.";
  // A result cut short to fit the loop has lost what the page draws from, so it was not drawn.
  const structureDrawn = (results) => results.filter((result) => result.tool === "structure_view" && result.ok === true && result.truncated !== true).length;
  const structureRan = (turns) => turns.some((turn) => Array.isArray(turn.results) && structureDrawn(turn.results) > 0);

  async function local({ message, signal, compute, structures, onResult } = {}) {
    checkSignal(signal);
    if (typeof message !== "string" || !message.trim() || message.length > 8000) throw new Error("Enter a nonempty question of up to 8000 characters.");
    await prepare({ signal });
    const tools = referenceMetadata(referenceBundle, compute, structures).tools;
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

  async function chat({ message, history = [], model_config, signal, onProgress, onResult, compute, structures } = {}) {
    let config;
    let transcript = { question: "", provider: "", runs_remotely: true, execution: "browser", limits: { ...LIMITS }, tools_offered: [], turns: [], tool_calls_made: 0, stopped_because: "The agent did not complete.", answer: "", caveat: CHAT_CAVEAT, provider_adaptations: [] };
    // A request this provider refused and then accepted is said out loud, with
    // the change it asked for, so a reply never rests on an unexplained retry.
    const adaptationCaveat = () => (transcript.provider_adaptations.length
      ? " The provider refused the first request and named what to change, so the agent " + transcript.provider_adaptations.join(", then ") + "; the question and the tools were not changed."
      : "");
    const settleCaveat = () => { transcript.caveat = CHAT_CAVEAT + (computeRan(transcript.turns) ? COMPUTE_CHAT_CAVEAT : "") + (structureRan(transcript.turns) ? STRUCTURE_CAVEAT : "") + adaptationCaveat(); };
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    let timer;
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
      message = chatInput(message, history, config);
      const question = history.length ? "Previous conversation (context only; tool results must still support factual answers):\n" + JSON.stringify(history) + "\nCurrent user message:\n" + message : message;
      transcript.question = question;
      transcript.provider = config.provider + ":" + config.model;
      checkSignal(signal);
      timer = setTimeout(() => controller.abort(new Error("The agent’s 180 s wall-clock limit was reached; no completion was verified.")), LIMITS.max_wall_seconds * 1000);
      progress("Reading the published reference bundle…");
      await prepare({ signal: controller.signal });
      const tools = referenceMetadata(referenceBundle, compute, structures).tools;
      transcript.tools_offered = tools.toolNames();
      const system = tools.systemPrompt + "\nAvailable tool interfaces:\n" + JSON.stringify(tools.schemas());
      const messages = [{ role: "user", content: question }];
      for (let index = 0; index < LIMITS.max_turns; index++) {
        checkSignal(controller.signal);
        let turn;
        try {
          progress("Calling " + config.provider + " · agent turn " + (index + 1) + "…");
          turn = parseTurn(await complete(config, system, messages, controller.signal, (change) => {
            if (!transcript.provider_adaptations.includes(change)) transcript.provider_adaptations.push(change);
            progress(config.provider + " refused that request and asked for a change; the agent " + change + " and sent it again…");
          }));
        } catch (error) {
          transcript.turns.push({ turn: index, provider_error: error.message || String(error) });
          transcript.stopped_because = "The provider call failed: " + (error.message || String(error));
          throw error;
        }
        checkSignal(controller.signal);
        const guard = tools.inspect([turn.reasoning, ...turn.questions].join("\n\n"));
        const entry = { turn: index, reasoning: turn.reasoning, questions: turn.questions, requested: turn.tool_calls.map((call) => call.interface), guard };
        transcript.turns.push(entry);
        if (guard.clean !== true) {
          entry.guard = { ...guard, refused: true };
          transcript.stopped_because = "The numeric guard refused the model’s output: " + guard.summary;
          throw new Error(transcript.stopped_because);
        }
        if (!turn.tool_calls.length) {
          const answer = [turn.reasoning.trim(), turn.questions.map((question) => question.trim()).filter(Boolean).join("\n")].filter(Boolean).join("\n\n");
          if (!answer) { transcript.stopped_because = "The provider returned no answer or clarification in the agent protocol."; throw new Error(transcript.stopped_because); }
          transcript.stopped_because = normalStop;
          transcript.answer = answer;
          settleCaveat();
          return redact({ answer, transcript, completion_verified: true, model_config: publicMetadata(config) }, config.api_key);
        }
        if (turn.tool_calls.length > LIMITS.max_calls_per_turn) entry.clipped = "Only the first " + LIMITS.max_calls_per_turn + " tool calls were executed.";
        entry.results = [];
        for (const call of turn.tool_calls.slice(0, LIMITS.max_calls_per_turn)) {
          checkSignal(controller.signal);
          progress("Running local tool: " + call.interface + "…");
          let result;
          try { result = boundedResult(await withSignal(tools.execute(call), controller.signal), call); }
          catch (error) { result = { tool: call.interface, arguments: call.arguments, rationale: call.rationale, ok: false, refusal: error.message || String(error), truncated: false, elapsed_ms: 0 }; }
          entry.results.push(result);
          transcript.tool_calls_made++;
          report(onResult, result, index);
          checkSignal(controller.signal);
          if (transcript.tool_calls_made >= LIMITS.max_calls_total) {
            transcript.stopped_because = "The total limit of " + LIMITS.max_calls_total + " tool calls was reached.";
            throw new Error(transcript.stopped_because);
          }
        }
        messages.push({ role: "assistant", content: JSON.stringify(redact(turn, config.api_key)) }, { role: "user", content: "Tool results:\n" + JSON.stringify(redact(entry.results, config.api_key)) });
      }
      transcript.stopped_because = "The turn limit of " + LIMITS.max_turns + " was reached.";
      throw new Error(transcript.stopped_because);
    } catch (error) {
      if (transcript.stopped_because === "The agent did not complete.") transcript.stopped_because = error.message || String(error);
      throw failure(error);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  root.EAgentBrowserRuntime = Object.freeze({ prepare, chat, testConnection, local });
})();
