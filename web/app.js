"use strict";

(() => {
  const byId = (id) => document.getElementById(id);
  const ui = {
    providerHelp: byId("provider-help"), tao: byId("tao-account"), badge: byId("model-badge"), fields: byId("provider-fields"), testHelp: byId("connection-test-help"),
    url: byId("backend-url"), token: byId("access-token"), settings: byId("connection-settings"),
    toggle: byId("settings-toggle"), connect: byId("connect-button"), error: byId("connection-error"),
    dot: byId("status-dot"), label: byId("status-label"), detail: byId("status-detail"), meta: byId("backend-meta"),
    tools: byId("tools-list"), toolsPanel: byId("tools-panel"), welcome: byId("welcome"), messages: byId("messages"),
    progress: byId("request-progress"), form: byId("chat-form"), message: byId("message"), send: byId("send-button"),
    cancel: byId("cancel-request"), reset: byId("reset-chat"), notice: byId("composer-notice"), scroll: byId("conversation-scroll"),
    provider: byId("model-provider"), apiKey: byId("provider-key"), model: byId("model-name"), apiUrl: byId("api-url"),
    protocol: byId("model-protocol"), manual: byId("manual-model-fields"), protocolField: byId("custom-protocol-field"),
    serverHelp: byId("server-model-help"), feedback: byId("model-feedback"), modelSettings: byId("model-settings"),
    savedTemplate: byId("saved-template"), templateName: byId("template-name"), saveTemplate: byId("save-template"),
    exportTemplate: byId("export-template"), importTemplate: byId("import-template"), templateFile: byId("template-file"),
    execution: byId("execution-mode"), executionHelp: byId("execution-help"), prepare: byId("prepare-browser"),
    keyHelp: byId("provider-key-help"), apiHelp: byId("api-url-help"), scopeHelp: byId("scope-help"), toolsTitle: byId("tools-title"),
    progressLabel: byId("progress-label"), apiResolved: byId("api-url-resolved"),
    testBox: byId("connection-test-box"), testButton: byId("test-connection"), testResult: byId("connection-test"),
    runLocal: byId("run-local"), askOpen: byId("ask-open"),
    effort: byId("reasoning-effort"), effortField: byId("reasoning-effort-field"), effortNote: byId("reasoning-effort-note"),
    structureForm: byId("structure-open"), structureId: byId("structure-id"), structureFile: byId("structure-file"),
    structureFileButton: byId("structure-file-button"), structureDownloads: byId("structure-downloads"), structureError: byId("structure-error"),
    structurePicks: byId("structure-picks"), structurePanel: byId("structures-panel"),
    update: byId("update-notice"), updateText: byId("update-text"), updateReload: byId("update-reload"),
  };
  const state = { execution: "browser", backend: "", token: "", health: null, history: [], verified: false, busy: false, connecting: false, controller: null, generation: 0, computeHint: false };
  // ---- a tab that is older than the site ----
  // The page is one long-lived tab: its scripts load once and run until the tab is
  // closed, so a tab opened before a fix was deployed keeps running the code that had
  // the bug, and what it reports describes a build that is no longer served. Every
  // script is loaded with a ?v= token that changes with the build. The page knows its
  // own, puts it in every transcript it shows, and compares it with the one the site
  // serves now.
  const BUILD = (() => {
    const own = document.currentScript?.src || document.querySelector?.('script[src*="app.js"]')?.src || "";
    return /[?&]v=([A-Za-z0-9._-]{1,48})(?:&|$)/.exec(own)?.[1] || "";
  })();
  const buildCheck = { served: "", at: 0, pending: null };
  const BUILD_CHECK_EVERY_MS = 5 * 60 * 1000;
  // The token the site serves now, read from the page itself. Null when it cannot be
  // read (offline, a copy with no tokens, a blocked request): that says nothing either
  // way, and nothing waits on it for longer than `waitMs`.
  function servedBuild({ force = false, waitMs = 3000 } = {}) {
    const href = window.location?.href;
    if (!BUILD || typeof href !== "string" || !/^https?:/.test(href)) return Promise.resolve(null);
    if (!force && buildCheck.at && Date.now() - buildCheck.at < BUILD_CHECK_EVERY_MS) return Promise.resolve(buildCheck.served || null);
    if (buildCheck.pending) return buildCheck.pending;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), waitMs);
    buildCheck.pending = (async () => {
      try {
        // The same origin and the same page, without its query or fragment.
        const page = new URL(href);
        page.search = "";
        page.hash = "";
        const response = await fetch(page.href, { cache: "no-store", credentials: "omit", signal: controller.signal });
        if (!response.ok) return null;
        buildCheck.served = /\bapp\.js\?v=([A-Za-z0-9._-]{1,48})/.exec(await response.text())?.[1] || "";
        buildCheck.at = Date.now();
        return buildCheck.served || null;
      } catch (_) { return null; } finally { clearTimeout(timer); buildCheck.pending = null; }
    })();
    return buildCheck.pending;
  }
  // The build the site serves when it is not this tab's, with the banner raised.
  async function newerBuild(options) {
    const served = await servedBuild(options);
    if (!served || served === BUILD) return "";
    ui.updateText.textContent = "This tab is running build " + BUILD + " of the page, and the site now serves build " + served + ". Reload to use the current one: a problem you hit here may already be fixed in it.";
    ui.update.hidden = false;
    return served;
  }
  // Which build produced a transcript, put near the top so a pasted one says it.
  const withBuild = (transcript) => (BUILD && !Object.hasOwn(transcript, "page_build") ? { question: transcript.question, provider: transcript.provider, page_build: BUILD, ...transcript } : transcript);
  const storageKey = "eagent.backend_url";
  const templatesKey = "eagent.model_templates.v1";
  // Only the production HTTPS origin can use the account bridge. Portable
  // copies keep their direct-provider default and never load the account page.
  const tao = window.EAgentBrowserRuntime?.tao;
  const hasTao = Boolean(tao && window.location.origin === "https://enzyme.impf.ai");
  const browserDefault = hasTao ? "tao" : "minimax";
  const directTestHelp = ui.testHelp.textContent;
  const presets = {
    ...(hasTao ? { tao } : {}),
    // Model names are MiniMax's own, read from their OpenAPI documents on
    // 2026-12-18; both hosts list the same set. A preset that names a model the
    // service has retired fails on the first question, so this field is filled
    // from the document rather than from memory, and it stays editable.
    minimax: { protocol: "openai_chat", model: "MiniMax-M4", api_url: "https://api.minimax.io/v1/chat/completions" },
    minimax_cn: { protocol: "openai_chat", model: "MiniMax-M4", api_url: "https://api.minimax.cn/v1/chat/completions" },
    openai: { protocol: "openai_chat", model: "", api_url: "https://api.openai.com/v1/chat/completions" },
    anthropic: { protocol: "anthropic_messages", model: "", api_url: "https://api.anthropic.com/v1/messages" },
    custom: { protocol: "openai_chat", model: "", api_url: "" },
    server_default: { protocol: "openai_chat", model: "", api_url: "" },
  };
  let templates = [];
  let testController = null;
  let localRunning = false;
  // Counts cleared conversations: a browser run started before a reset does not
  // answer into the conversation that follows it.
  let conversation = 0;
  // Backend mode waits on the server’s own tool loop. It runs tools for up to
  // 900 s (harness LoopLimits.max_wall_seconds), then asks the model for its
  // answer from what it gathered, which can take a request more. This only has to
  // outlast all of that, so a long run ends with the backend’s own explanation
  // rather than with this blunt abort. It was 245 s, which cut the loop short,
  // and then 960 s, which would have cut that last request short.
  const BACKEND_CHAT_TIMEOUT_MS = 1500000;
  const BROWSER_CHAT_TIMEOUT_MS = 1500000;
  const verdictKind = { reachable: "ok", wrong_path: "warn", provider_error: "warn", blocked: "bad", unreachable: "bad", timeout: "bad" };
  const localHost = (hostname) => ["localhost", "127.0.0.1", "[::1]"].includes(hostname.toLowerCase());
  const make = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  };

  // The compute engine (Python as WebAssembly, on this device) and the panels that
  // show it. Absent when those scripts did not load; the page then behaves as it
  // did before they existed.
  const engine = window.EAgentEngineClient ? window.EAgentEngineClient.create() : null;
  const safeStorage = { get: (key) => { try { return localStorage.getItem(key); } catch (_) { return null; } }, set: (key, value) => { try { localStorage.setItem(key, value); } catch (_) { /* optional */ } } };
  const compute = engine && window.EAgentComputeUI && window.EAgentAgents
    ? window.EAgentComputeUI.create({ byId, make, engine, agents: window.EAgentAgents, storage: safeStorage, onChange: () => syncComposer() })
    : null;
  const computeOption = () => (compute && state.execution === "browser" ? compute.option() : null);
  // The runtime gets a compute option only when there is one, so a page without the
  // engine passes exactly the arguments it always did.
  const computeArgument = () => { const option = computeOption(); return option ? { compute: option } : {}; };

  // Structure views: present when their scripts loaded. The pins name the files
  // E-Agent audited; until they arrive nothing is downloaded.
  const visuals = (() => {
    if (!window.EAgentVisuals || !window.EAgentStructureTools || !window.EAgentStructureViewer || !window.EAgentStructure) return null;
    const pins = fetch("./structure-pins.json", { cache: "no-cache", credentials: "omit" })
      .then((response) => { if (!response.ok) throw new Error("HTTP " + response.status); return response.json(); });
    try { return window.EAgentVisuals.create({ pins, storage: safeStorage }); } catch (_) { return null; }
  })();
  // The structure view is offered to the model only in browser mode, where it runs.
  const structureArgument = () => (visuals && state.execution === "browser" ? { structures: visuals.loader } : {});
  // The public enzymology resources (UniProtKB, InterPro, PDBe, AlphaFold DB, Rhea).
  // They read over the network, so they obey the same download consent the structure
  // views do: one switch covers everything this page fetches from a third party.
  const frameworks = window.EAgentFrameworkTools
    ? window.EAgentFrameworkTools.createClient({ allowDownloads: () => (visuals ? visuals.downloadsAllowed() : true) })
    : null;
  const frameworkArgument = () => (frameworks && state.execution === "browser" ? { frameworks } : {});
  const visualRun = (label) => (visuals ? visuals.run(ui.messages, { label }) : null);

  function validateBackend(value) {
    const text = value.trim();
    if (!text) throw new Error("Enter the URL of your running E-Agent backend.");
    let url;
    try { url = new URL(text); } catch (_) { throw new Error("Enter a complete backend URL, including https://."); }
    if (url.username || url.password || url.search || url.hash) throw new Error("Backend URLs cannot contain credentials, query parameters, or fragments.");
    if (url.protocol !== "https:" && !(url.protocol === "http:" && localHost(url.hostname))) {
      throw new Error("Use HTTPS for a remote backend. HTTP is allowed only on localhost.");
    }
    return url.href.replace(/\/+$/, "");
  }

  function status(label, detail, kind = "") {
    ui.label.textContent = label;
    ui.detail.textContent = detail;
    ui.dot.className = "status-dot" + (kind ? " " + kind : "");
    syncComposer();
  }

  function requiresToken() {
    if (state.execution === "browser") return false;
    if (state.health && typeof state.health.authentication_required === "boolean") return state.health.authentication_required;
    return state.backend ? !localHost(new URL(state.backend).hostname) : true;
  }

  // A base URL such as https://api.minimax.cn/v1 is not an endpoint: posting to
  // it returns a 404 that has no CORS headers, which the browser reports as an
  // unreachable API. Complete it to the chat path it stands for.
  function resolveEndpoint(href, protocol) {
    if (!window.EAgentEndpoint || typeof window.EAgentEndpoint.resolve !== "function") throw new Error("The browser endpoint helper did not load. Refresh this page to load the latest E-Agent scripts.");
    return window.EAgentEndpoint.resolve(href, protocol).url;
  }

  function validateApiUrl(value, protocol) {
    const input = value.trim();
    if (!input) throw new Error("Enter the full model API URL in Model settings.");
    if (input.length > 2048) throw new Error("The API URL is too long.");
    let url;
    try { url = new URL(input); } catch (_) { throw new Error("Enter a complete model API URL, including https:// and its request path."); }
    if (url.username || url.password || url.search || url.hash) throw new Error("API URLs cannot contain credentials, query parameters, or fragments.");
    if (url.protocol !== "https:" && !(url.protocol === "http:" && localHost(url.hostname))) throw new Error("Use HTTPS for a remote API. HTTP is allowed only on localhost.");
    if (url.pathname === "/") throw new Error("Include the full API request path, such as /v1/chat/completions.");
    return resolveEndpoint(url.href, protocol);
  }

  // Reasoning effort is a MiniMax setting: the other providers have none here,
  // so the field is not shown for them and its value is never sent for them.
  const isMiniMaxProvider = (provider) => provider === "minimax" || provider === "minimax_cn";
  // The levels this page offers are the options of its own select, so what can
  // be chosen, saved and imported is exactly what the select can show.
  const effortLevels = () => Array.from(ui.effort.options || [], (option) => option.value).filter(Boolean);
  // What the runtime says about the setting; absent only if its script did not load.
  const effortRuntime = () => window.EAgentBrowserRuntime?.reasoningEffort;
  // Browser mode always has the setting: the runtime is this page's own. A
  // backend has it only if it reports the levels it takes, because a backend
  // that predates the setting refuses a model_config carrying a field it does
  // not know.
  const effortSupported = () => state.execution === "browser" || Array.isArray(state.health?.reasoning_effort_levels);
  // What will be sent: nothing unless a level was chosen for a MiniMax model
  // in a place that can take it.
  const effortChoice = () => (isMiniMaxProvider(ui.provider.value) && effortSupported() ? ui.effort.value : "");

  function publicProfile() {
    const provider = ui.provider.value;
    if (!Object.hasOwn(presets, provider)) throw new Error("Choose a supported provider preset.");
    const protocol = provider === "custom" ? ui.protocol.value : presets[provider].protocol;
    if (!["openai_chat", "anthropic_messages"].includes(protocol)) throw new Error("Choose a supported API format.");
    if (provider === "tao") {
      if (!hasTao || state.execution !== "browser" || ui.apiUrl.value !== tao.api_url || ui.model.value !== tao.model) throw new Error("Choose the official Tao-R1 preset on enzyme.impf.ai.");
      return { ...tao };
    }
    if (provider === "server_default") {
      if (state.execution === "browser") throw new Error("Server default requires Python backend mode. Choose your API provider for browser mode.");
      return { provider, protocol, model: "", api_url: "" };
    }
    const model = ui.model.value.trim();
    if (!model || model.length > 200 || /[\x00-\x1f\x7f]/.test(model)) throw new Error("Enter your exact model name in Model settings (up to 200 characters).");
    const effort = effortChoice();
    if (effort && !effortLevels().includes(effort)) throw new Error("Choose a reasoning effort from the list in Model settings.");
    return { provider, protocol, model, api_url: validateApiUrl(ui.apiUrl.value, protocol), ...(effort ? { reasoning_effort: effort } : {}) };
  }

  function modelConfig() {
    const profile = publicProfile();
    if (profile.provider === "server_default") return null;
    if (profile.provider === "tao") return profile;
    const apiKey = ui.apiKey.value.trim();
    if (!apiKey || apiKey.length > 4096 || /[\x00-\x1f\x7f]/.test(apiKey)) throw new Error("Enter your provider API key in Model settings.");
    return { ...profile, api_key: apiKey };
  }

  function configurationIssue() {
    if (state.execution === "browser") {
      if (!state.health?.runtime_ready) return "Load the browser tools to begin. No Python backend is needed.";
      try { modelConfig(); } catch (error) { return error.message; }
      return "";
    }
    if (!state.health) return "Connect your backend in Agent connection to begin.";
    if (ui.provider.value === "server_default") return state.health.ready ? "" : state.health.reason || "The server default model needs configuration on your backend.";
    if (state.health.runtime_ready !== true) return state.health.runtime_ready === false ? state.health.runtime_reason || "The backend’s Python tools are not ready." : "Update your E-Agent backend to enable DIY model settings.";
    try { modelConfig(); } catch (error) { return error.message; }
    return "";
  }

  // The level in force, beside the model it applies to, so a setting that was
  // chosen is visible without opening the panel.
  const effortTag = (level) => (typeof level === "string" && level ? "effort " + level : "");

  function refreshConfigurationStatus() {
    if (!state.health || state.busy || state.connecting) { syncComposer(); return; }
    const issue = configurationIssue();
    const manual = ui.provider.value !== "server_default";
    ui.meta.hidden = false;
    ui.meta.textContent = ui.provider.value === "tao" ? "道乃久 · Tao-R1" : manual ? [ui.provider.options[ui.provider.selectedIndex].text, ui.model.value.trim(), effortTag(effortChoice())].filter(Boolean).join(" · ") : [state.health.provider, state.health.model].filter(Boolean).join(" · ");
    if (issue) status(state.execution === "browser" ? "Browser tools loaded" : "Needs configuration", issue, state.execution === "browser" ? "configured" : "error");
    else if (state.verified) status("Chat ready", "A successful response verified the selected model in this conversation.", "ready");
    else if (ui.provider.value === "tao") status("Tao-R1", "Use your 道乃久 sign-in. No API key needed.", "configured");
    else status("Ready to verify", state.execution === "browser" ? "Browser tools loaded. Send a question to verify your selected model API." : "Backend connected. Send a question to verify the selected model and its API settings.", "configured");
  }

  // The select is disabled where it cannot be honoured (a backend that does not
  // report the setting), and says why; for a model MiniMax does not document it
  // for, it says that instead. Neither blocks a choice that was made.
  function updateEffortNote() {
    const model = ui.model.value.trim();
    const settings = effortRuntime();
    const listed = typeof settings?.documented === "function" ? settings.documented(model) : true;
    let note = "";
    if (!effortSupported()) note = state.health
      ? "This backend does not report support for this setting, so nothing is sent for it. Update the backend to use it."
      : "A backend says whether it takes this setting when it is connected. Nothing is sent for it until then.";
    else if (ui.effort.value && !listed) note = "MiniMax documents this setting for " + (Array.isArray(settings?.models) ? settings.models.join(", ") : "its current models") + ". “" + model + "” is not one of them, so it may ignore the setting or refuse it; a refusal is reported in the trace.";
    ui.effortNote.textContent = note;
    ui.effortNote.hidden = !note;
  }

  function syncComposer() {
    updateEffortNote();
    const issue = configurationIssue();
    const configured = !issue;
    const hasToken = !requiresToken() || ui.token.value.trim().length > 0;
    ui.send.disabled = state.busy || state.connecting || !configured || !hasToken || !ui.message.value.trim();
    const localReady = state.execution === "browser" && state.health?.runtime_ready === true;
    ui.runLocal.hidden = state.execution !== "browser";
    ui.runLocal.disabled = state.busy || state.connecting || localRunning || !localReady || !ui.message.value.trim();
    // Asking without evidence still needs the selected API and its key; it does
    // not need the reference bundle, because it never reads it.
    ui.askOpen.hidden = state.execution !== "browser";
    ui.askOpen.disabled = state.busy || state.connecting || localRunning || !configured || !ui.message.value.trim();
    ui.cancel.hidden = !state.busy;
    ui.progress.hidden = !state.busy;
    ui.message.disabled = state.busy;
    ui.connect.disabled = state.busy || state.connecting;
    ui.prepare.disabled = state.busy || state.connecting;
    ui.url.disabled = state.busy;
    ui.token.disabled = state.busy;
    ui.reset.disabled = state.busy;
    ui.testButton.disabled = state.busy || state.connecting || testController !== null;
    for (const input of [ui.provider, ui.apiKey, ui.model, ui.apiUrl, ui.protocol, ui.savedTemplate, ui.templateName, ui.saveTemplate, ui.exportTemplate, ui.importTemplate]) input.disabled = state.busy || state.connecting;
    ui.effort.disabled = state.busy || state.connecting || !effortSupported();
    if (state.busy) ui.notice.textContent = "A model request is running. Its tool trace will appear with the response. You can cancel at any time.";
    else if (!configured) ui.notice.textContent = issue + (localReady ? " Run in browser needs no API key." : "");
    else if (!hasToken) ui.notice.textContent = "Enter your backend access token in Agent connection to send a question.";
    else if (!state.verified && ui.provider.value === "tao") ui.notice.textContent = "Tao-R1 · Send a question using your 道乃久 account. Sign in at chat.impf.ai if needed.";
    else if (!state.verified) ui.notice.textContent = "Model settings complete. The first successful response will verify chat readiness.";
    else ui.notice.textContent = state.execution === "browser" ? "Chat ready · The selected model API can call the tools running in this browser." : "Chat ready · Questions run through the connected backend and its registered Python tools.";
    if (!state.busy && configured && hasToken && computeOption()) ui.notice.textContent += " Compute agents are on: Python runs on this device’s CPU.";
    if (state.computeHint && !state.busy && !computeOption() && state.execution === "browser") ui.notice.textContent += " This example uses compute agents: start the compute engine in the sidebar to let them run.";
  }

  function hideSettings(hidden) {
    ui.settings.hidden = state.execution === "browser" || hidden;
    ui.toggle.setAttribute("aria-expanded", String(!hidden));
    ui.toggle.setAttribute("aria-label", hidden ? "Open connection settings" : "Close connection settings");
  }

  function clearConversation() {
    conversation += 1;
    state.history = [];
    state.verified = false;
    visuals?.reset();
    ui.messages.replaceChildren();
    ui.welcome.hidden = false;
    ui.message.value = "";
    resizeInput();
    syncComposer();
  }

  function showHealth(data) {
    state.health = data;
    ui.tools.replaceChildren();
    for (const tool of Array.isArray(data.tools) ? data.tools : []) ui.tools.append(make("li", "", tool));
    ui.toolsPanel.hidden = ui.tools.childElementCount === 0 || (state.execution === "browser" && Boolean(compute));
    if (compute && state.execution === "browser") compute.setReference(data.schemas, Array.isArray(data.tools) ? data.tools : []);
    refreshConfigurationStatus();
  }

  function updateExecutionFields() {
    const browserMode = state.execution === "browser";
    ui.execution.value = state.execution;
    ui.settings.hidden = browserMode;
    ui.toggle.hidden = browserMode;
    ui.testBox.hidden = !browserMode;
    ui.prepare.hidden = !browserMode || state.health?.runtime_ready === true;
    for (const option of ui.provider.options) if (option.value === "server_default") { option.disabled = browserMode; option.hidden = browserMode; }
    for (const option of ui.provider.options) if (option.value === "tao") option.disabled = option.hidden = !browserMode || !hasTao;
    ui.executionHelp.textContent = browserMode ? "Computations run in this browser. Your model API decides which tools to use." : "Run the Python reference agent through your own connected E-Agent backend.";
    ui.keyHelp.textContent = browserMode ? "Kept only in this tab and sent directly to your selected API URL. Save and export exclude keys." : "Kept only in this tab. Each request sends it to your E-Agent backend, which calls the API URL below. Trust both endpoints. Remote connections use HTTPS; local connections may use HTTP.";
    ui.apiHelp.textContent = browserMode ? "Use the full endpoint and selected API format. Browser mode requires the endpoint to allow cross-origin requests (CORS)." : "Include the full request path. Use HTTPS and the selected API format. HTTP is allowed for a local endpoint.";
    ui.scopeHelp.textContent = browserMode ? "Calculate in your browser and inspect curated enzyme evidence. Research conclusions require review." : "Use E-Agent’s Python reference tools through your backend. Research conclusions require review.";
    ui.toolsTitle.textContent = browserMode ? "BROWSER TOOLS" : "CONNECTED PYTHON TOOLS";
    if (compute) compute.setActive(browserMode);
  }

  async function prepareBrowser() {
    if (state.execution !== "browser" || state.busy || state.connecting) return;
    const generation = ++state.generation;
    const controller = new AbortController();
    state.controller = controller;
    state.connecting = true;
    state.health = null;
    state.verified = false;
    ui.prepare.hidden = false;
    status("Loading browser tools", "Preparing local calculations and enzyme evidence. No backend connection is required.", "checking");
    try {
      if (!window.EAgentBrowserRuntime?.prepare) throw new Error("Browser runtime did not load. Refresh this page to load the latest E-Agent scripts.");
      const data = await window.EAgentBrowserRuntime.prepare({ signal: controller.signal, ...structureArgument(), ...frameworkArgument() });
      if (generation !== state.generation) return;
      if (data?.runtime_ready !== true || !Array.isArray(data.tools)) throw new Error("The browser tools could not be prepared. Reload them and try again.");
      showHealth({ ...data, ready: false, authentication_required: false });
      ui.prepare.hidden = true;
    } catch (error) {
      if (generation !== state.generation) return;
      state.health = null;
      status("Browser tools unavailable", error.message, "error");
      ui.prepare.hidden = false;
    } finally {
      if (generation === state.generation) {
        state.connecting = false;
        if (state.controller === controller) state.controller = null;
        refreshConfigurationStatus();
      }
    }
  }

  async function switchExecution(mode) {
    if (!["browser", "backend"].includes(mode) || mode === state.execution) return;
    ++state.generation;
    state.controller?.abort();
    state.controller = null;
    testController?.abort();
    testController = null;
    clearTestResult();
    state.busy = false;
    state.connecting = false;
    state.health = null;
    state.backend = "";
    state.token = "";
    ui.token.value = "";
    ui.apiKey.value = "";
    ui.error.hidden = true;
    ui.meta.hidden = true;
    ui.toolsPanel.hidden = true;
    ui.tools.replaceChildren();
    state.execution = mode;
    // Whether a level can be sent depends on where the request runs, so a change
    // of run mode starts again from the provider's default like the rest.
    ui.effort.value = "";
    if ((mode === "browser" && ui.provider.value === "server_default") || (mode === "backend" && ui.provider.value === "tao")) {
      const target = mode === "browser" ? browserDefault : "server_default";
      ui.provider.value = target;
      ui.protocol.value = presets[target].protocol;
      ui.model.value = presets[target].model;
      ui.apiUrl.value = presets[target].api_url;
    }
    updateExecutionFields();
    updateModelFields();
    clearConversation();
    templateFeedback("Run mode changed. Conversation and credentials were cleared.");
    if (mode === "browser") await prepareBrowser();
    else status("Not connected", "Enter your Python backend URL and access token, then connect.");
  }

  function updateModelFields() {
    const manual = ui.provider.value !== "server_default";
    const account = ui.provider.value === "tao";
    ui.providerHelp.textContent = account ? "Tao-R1 uses the official endpoint. Choose another provider to customize your connection." : "Presets fill the API URL. You can edit the model and URL.";
    ui.fields.hidden = account;
    ui.tao.hidden = !account;
    ui.badge.textContent = account ? "Tao-R1" : manual ? "DIY CONFIG" : "Server";
    ui.testHelp.textContent = account ? "Checks sign-in and Tao-R1 availability without spending a question." : directTestHelp;
    ui.manual.hidden = !manual;
    ui.serverHelp.hidden = manual;
    ui.protocolField.hidden = ui.provider.value !== "custom";
    ui.effortField.hidden = !isMiniMaxProvider(ui.provider.value);
    ui.model.placeholder = ui.provider.value === "anthropic" ? "Your Claude model name" : ui.provider.value === "openai" ? "Your GPT model name" : "Your exact model name";
  }

  // Say so whenever the URL that will be called differs from the one typed.
  function showResolvedEndpoint() {
    let text = "";
    try {
      const raw = ui.apiUrl.value.trim();
      if (raw && ui.provider.value !== "server_default") {
        const protocol = ui.provider.value === "custom" ? ui.protocol.value : presets[ui.provider.value].protocol;
        const resolved = validateApiUrl(raw, protocol);
        if (resolved !== new URL(raw).href) text = "Requests will be sent to " + resolved;
      }
    } catch (_) { /* An invalid URL is reported where the settings are validated. */ }
    ui.apiResolved.textContent = text;
    ui.apiResolved.hidden = !text;
  }

  function modelChanged(clearHistory) {
    state.verified = false;
    showResolvedEndpoint();
    // The verdict is about the URL and format, not the key, so typing a key keeps it.
    if (clearHistory) { testController?.abort(); clearTestResult(); }
    if (clearHistory) {
      const draft = ui.message.value;
      clearConversation();
      ui.message.value = draft;
      resizeInput();
    }
    templateFeedback("Settings changed. Send a question to verify this model.");
    refreshConfigurationStatus();
  }

  function applyProfile(profile) {
    const preparation = profile.execution_mode && profile.execution_mode !== state.execution ? switchExecution(profile.execution_mode) : null;
    ui.provider.value = profile.provider;
    ui.protocol.value = profile.protocol;
    ui.model.value = profile.model;
    ui.apiUrl.value = profile.api_url;
    ui.apiKey.value = "";
    // A level belongs to a MiniMax model: any other profile starts at the default.
    ui.effort.value = isMiniMaxProvider(profile.provider) && profile.reasoning_effort ? profile.reasoning_effort : "";
    ui.templateName.value = profile.name || "";
    updateModelFields();
    modelChanged(true);
    return preparation;
  }

  function currentTemplate() {
    const name = ui.templateName.value.trim() || "My " + ui.provider.options[ui.provider.selectedIndex].text + " settings";
    if (name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) throw new Error("Use a template name of up to 80 characters.");
    const template = { schema: "eagent-model-template", version: 2, name, execution_mode: state.execution, ...publicProfile() };
    const serialized = JSON.stringify(template);
    for (const secret of [ui.apiKey.value.trim(), ui.token.value.trim()].filter(Boolean)) {
      const variants = [secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)];
      if (variants.some((variant) => serialized.includes(variant))) throw new Error("Remove your API key or backend token from the template name, model name and API URL before saving or exporting.");
    }
    return template;
  }

  function validateTemplate(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Choose an exported E-Agent model template JSON file.");
    const required = ["schema", "version", "name", "provider", "protocol", "model", "api_url", ...(value.version === 2 ? ["execution_mode"] : [])];
    // The one field a template may leave out. It is saved only when a level was
    // chosen, so a template that sets none reads exactly as it always did and
    // an older copy of this page can still import it.
    const allowed = [...required, ...(value.version === 2 ? ["reasoning_effort"] : [])];
    if (Object.keys(value).some((key) => /key|token|secret|password/i.test(key))) throw new Error("This file contains a key or token field. Remove secrets before importing; enter your API key in the password field instead.");
    if (Object.keys(value).some((key) => !allowed.includes(key)) || required.some((key) => !Object.hasOwn(value, key))) throw new Error("The template has unrecognized or missing fields. Import an exported E-Agent model template.");
    if (value.schema !== "eagent-model-template" || ![1, 2].includes(value.version) || typeof value.provider !== "string" || !Object.hasOwn(presets, value.provider)) throw new Error("This E-Agent template format or provider is not supported.");
    const executionMode = value.version === 1 ? "backend" : value.execution_mode;
    if (!["browser", "backend"].includes(executionMode)) throw new Error("The template has an unsupported run mode.");
    if (executionMode === "browser" && value.provider === "server_default") throw new Error("Server default is available only in Python backend mode. Browser templates need an API provider.");
    if (typeof value.name !== "string" || !value.name.trim() || value.name.length > 80 || /[\x00-\x1f\x7f]/.test(value.name)) throw new Error("The template needs a valid name of up to 80 characters.");
    if (!["openai_chat", "anthropic_messages"].includes(value.protocol)) throw new Error("This API format is not supported.");
    if (value.provider !== "custom" && value.protocol !== presets[value.provider].protocol) throw new Error("The template’s API format does not match its provider preset. Use Custom endpoint for another format.");
    if (typeof value.model !== "string" || typeof value.api_url !== "string") throw new Error("Model name and API URL must be text.");
    if (value.provider === "tao" && (executionMode !== "browser" || value.model !== tao.model || value.api_url !== tao.api_url)) {
      throw new Error("A Tao-R1 template must use the official browser endpoint and model.");
    }
    if (value.provider === "server_default") {
      if (value.model !== "" || value.api_url !== "") throw new Error("Server default templates must leave model and API URL empty.");
    } else {
      if (!value.model.trim() || value.model.length > 200 || /[\x00-\x1f\x7f]/.test(value.model)) throw new Error("The template needs a valid model name of up to 200 characters.");
      validateApiUrl(value.api_url, value.protocol);
    }
    let effort = "";
    if (Object.hasOwn(value, "reasoning_effort")) {
      effort = value.reasoning_effort;
      if (typeof effort !== "string" || (effort !== "" && !effortLevels().includes(effort))) throw new Error("The template’s reasoning effort is not one of the levels this page offers.");
      if (effort && !isMiniMaxProvider(value.provider)) throw new Error("The template sets a reasoning effort for a provider that has none. Reasoning effort is a MiniMax setting.");
    }
    // Copy only allowed public fields, even for files loaded from local storage.
    return { schema: value.schema, version: 2, name: value.name.trim(), execution_mode: executionMode, provider: value.provider, protocol: value.protocol, model: value.model.trim(), api_url: value.provider === "server_default" ? "" : validateApiUrl(value.api_url, value.protocol), ...(effort ? { reasoning_effort: effort } : {}) };
  }

  function refreshTemplates(selected = "") {
    ui.savedTemplate.replaceChildren(make("option", "", "Choose a template…"));
    ui.savedTemplate.firstElementChild.value = "";
    templates.forEach((template, index) => {
      const option = make("option", "", template.name);
      option.value = String(index);
      ui.savedTemplate.append(option);
    });
    ui.savedTemplate.value = selected;
  }

  function clearTestResult() {
    ui.testResult.replaceChildren();
    ui.testResult.hidden = true;
  }

  function showTestResult(kind, summary, advice) {
    ui.testResult.className = "test-result " + kind;
    ui.testResult.replaceChildren(make("strong", "", summary));
    if (advice) ui.testResult.append(make("span", "", advice));
    ui.testResult.hidden = false;
  }

  // Probes the endpoint from this browser with a placeholder key. In Python
  // backend mode the server, not the browser, calls the provider, so a browser
  // probe would say nothing true; the control is hidden there.
  async function testConnection() {
    if (state.execution !== "browser" || state.busy || state.connecting || testController) return;
    let profile;
    try { profile = publicProfile(); } catch (error) { showTestResult("bad", "Complete the settings first", error.message); return; }
    if (typeof window.EAgentBrowserRuntime?.testConnection !== "function") { showTestResult("bad", "The connection test is not available", "Refresh this page to load the latest E-Agent scripts."); return; }
    const controller = new AbortController();
    const generation = state.generation;
    testController = controller;
    ui.testButton.textContent = "Testing…";
    clearTestResult();
    syncComposer();
    try {
      const result = await window.EAgentBrowserRuntime.testConnection({ ...(profile.provider === "tao" ? { provider: "tao" } : {}), api_url: profile.api_url, protocol: profile.protocol, signal: controller.signal });
      if (controller.signal.aborted || generation !== state.generation) return;
      showTestResult(verdictKind[result.verdict] || "warn", result.summary, result.advice);
    } catch (error) {
      if (controller.signal.aborted || generation !== state.generation) return;
      showTestResult("bad", "The connection test could not run", error.message);
    } finally {
      if (testController === controller) testController = null;
      ui.testButton.textContent = "Test connection";
      syncComposer();
    }
  }

  function templateFeedback(message, error = false) {
    ui.feedback.textContent = message;
    ui.feedback.className = error ? "field-error" : "field-help";
  }

  function loadTemplates() {
    try {
      const stored = JSON.parse(localStorage.getItem(templatesKey) || "[]");
      if (!Array.isArray(stored) || stored.length > 50) throw new Error("Invalid stored templates.");
      templates = stored.map(validateTemplate);
    } catch (_) { templates = []; }
    refreshTemplates();
  }

  function saveTemplate() {
    try {
      const template = currentTemplate();
      const index = templates.findIndex((entry) => entry.name === template.name);
      if (index < 0 && templates.length >= 50) throw new Error("You can save up to 50 templates. Use an existing name to replace one.");
      const updated = templates.slice();
      if (index < 0) updated.push(template); else updated[index] = template;
      localStorage.setItem(templatesKey, JSON.stringify(updated));
      templates = updated;
      refreshTemplates(String(index < 0 ? templates.length - 1 : index));
      templateFeedback("Template saved on this browser. API key and backend token were excluded.");
    } catch (error) { templateFeedback(error.message || "This browser could not save the template.", true); }
  }

  function exportTemplate() {
    try {
      const template = currentTemplate();
      const blobUrl = URL.createObjectURL(new Blob([safeJson(template) + "\n"], { type: "application/json" }));
      const link = make("a");
      link.href = blobUrl;
      link.download = "eagent-" + template.name.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(0, 60) + ".json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
      templateFeedback("Template exported. API key and backend token were excluded.");
    } catch (error) { templateFeedback(error.message, true); }
  }

  async function importTemplate() {
    const file = ui.templateFile.files[0];
    ui.templateFile.value = "";
    if (!file || state.busy || state.connecting) return;
    try {
      if (file.size > 16384) throw new Error("Choose a model template JSON file smaller than 16 KB.");
      const profile = validateTemplate(JSON.parse(await file.text()));
      if (state.busy || state.connecting) return;
      await applyProfile(profile);
      ui.savedTemplate.value = "";
      templateFeedback(profile.provider === "tao" ? "Tao-R1 template loaded." : "Template loaded. Enter your API key again; Save keeps a copy on this browser.");
    } catch (error) { templateFeedback(error instanceof SyntaxError ? "This file is not valid JSON." : error.message, true); }
  }

  async function jsonRequest(url, options, timeout) {
    const controller = new AbortController();
    state.controller = controller;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
    try {
      const response = await fetch(url, { ...options, signal: controller.signal, cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" });
      let data;
      try { data = await response.json(); } catch (_) { throw new Error("The backend returned an unreadable response. Check the backend URL and server logs."); }
      if (!response.ok) {
        const error = new Error(typeof data.error === "string" ? data.error : "The backend rejected this request (HTTP " + response.status + ").");
        error.status = response.status;
        error.data = data;
        throw error;
      }
      return data;
    } catch (error) {
      if (error.name === "AbortError") throw new Error(timedOut ? "The backend request timed out. Check the server and reconnect before trying again." : "Request cancelled. The backend may still finish work already started.");
      if (error instanceof TypeError) throw new Error("Could not reach the backend. Check its URL, HTTPS connection, and allowed browser origin.");
      throw error;
    } finally {
      clearTimeout(timer);
      if (state.controller === controller) state.controller = null;
    }
  }

  async function connect(event) {
    if (event) event.preventDefault();
    if (state.execution === "browser") return prepareBrowser();
    if (state.busy || state.connecting) return;
    ui.error.hidden = true;
    let backend;
    try { backend = validateBackend(ui.url.value); } catch (error) { ui.error.textContent = error.message; ui.error.hidden = false; return; }
    if (backend !== state.backend) clearConversation();
    state.backend = backend;
    state.token = ui.token.value.trim();
    state.health = null;
    state.verified = false;
    ui.meta.hidden = true;
    ui.toolsPanel.hidden = true;
    state.connecting = true;
    ui.connect.textContent = "Checking backend…";
    status("Checking backend", "Checking the backend health endpoint. This does not verify a model response.", "checking");
    const generation = ++state.generation;
    try {
      const data = await jsonRequest(backend + "/api/health", { method: "GET", headers: { Accept: "application/json" } }, 30000);
      if (generation !== state.generation) return;
      if (!data || data.service !== "eagent" || typeof data.ready !== "boolean") throw new Error("This URL did not return an E-Agent health response.");
      try { localStorage.setItem(storageKey, backend); } catch (_) { /* URL storage is optional. */ }
      showHealth(data);
      if (!configurationIssue() && (!requiresToken() || state.token)) hideSettings(true);
    } catch (error) {
      if (generation !== state.generation) return;
      state.health = null;
      status(error.status === 401 || error.status === 403 ? "Needs configuration" : "Backend unavailable", error.message, "error");
      ui.error.textContent = error.message;
      ui.error.hidden = false;
    } finally {
      if (generation === state.generation) {
        state.connecting = false;
        ui.connect.replaceChildren(document.createTextNode("Connect backend "), make("span", "", "↗"));
        refreshConfigurationStatus();
      }
    }
  }

  function scrollToLatest() {
    requestAnimationFrame(() => {
      if (window.matchMedia("(max-width: 650px)").matches) ui.progress.hidden ? ui.messages.lastElementChild?.scrollIntoView({ behavior: "smooth", block: "start" }) : ui.progress.scrollIntoView({ behavior: "smooth", block: "nearest" });
      else ui.scroll.scrollTop = ui.scroll.scrollHeight;
    });
  }

  // A citation reads [cite artifact=… sha256=… row=… field=… method=read]. In an
  // answer it is shown as a chip naming the field it points at; activating the
  // chip shows the whole citation, and the transcript keeps the raw text. A
  // bracket that is not a well-formed citation is left exactly as written.
  const citationPattern = /\[cite(?:\s+([^\]]*))?\]/gi;
  function citationFields(text) {
    const fields = Object.create(null);
    for (const pair of (text || "").matchAll(/(\w+)\s*=\s*(?:"([^"]*)"|(\S+?))(?=\s+\w+\s*=|\s*$)/g)) fields[pair[1].toLowerCase()] = pair[2] ?? pair[3];
    return fields;
  }

  function answerBody(content) {
    const parts = [];
    let last = 0;
    for (const match of content.matchAll(citationPattern)) {
      const fields = citationFields(match[1]);
      if (!fields.artifact || !fields.field || !fields.row || !fields.sha256) continue;
      parts.push(document.createTextNode(content.slice(last, match.index)));
      const chip = make("button", "cite", fields.field);
      chip.type = "button";
      chip.title = match[0];
      chip.setAttribute("aria-label", "Citation to " + fields.field + " in " + fields.artifact + ". Activate to show the whole citation.");
      let open = false;
      chip.addEventListener("click", () => {
        open = !open;
        chip.textContent = open ? match[0] : fields.field;
        chip.className = open ? "cite open" : "cite";
      });
      parts.push(chip);
      last = match.index + match[0].length;
    }
    if (!parts.length) return make("div", "message-body", content);
    parts.push(document.createTextNode(content.slice(last)));
    const body = make("div", "message-body");
    body.append(...parts);
    return body;
  }

  function appendMessage(role, content, error = false, label = "") {
    ui.welcome.hidden = true;
    const article = make("article", "message " + role + (error ? " error" : ""));
    const heading = make("div", "message-heading");
    heading.append(make("span", "message-avatar", role === "user" ? "Y" : "E·"), make("span", "", role === "user" ? "YOU" : error ? "REQUEST NOTICE" : label || "E-AGENT"));
    const time = make("time", "", new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
    time.dateTime = new Date().toISOString();
    heading.append(time);
    article.append(heading, role === "assistant" && !error ? answerBody(content) : make("div", "message-body", content));
    ui.messages.append(article);
    return article;
  }

  function safeJson(value) {
    try { return JSON.stringify(value, null, 2); } catch (_) { return "Transcript could not be serialized."; }
  }

  // What a provider's reply carried, in the counts the runtime recorded. It sits
  // beside a provider error because "no answer" means one thing after forty
  // thousand characters of reasoning and a closed connection, and another
  // after a finished reply that said nothing.
  function replyFacts(reply) {
    if (!reply || typeof reply !== "object") return "";
    const count = (value) => Number.isFinite(value) ? Number(value).toLocaleString("en-US") : "?";
    const facts = [reply.streamed ? count(reply.events) + " stream events" : "one JSON body"];
    if (Number.isFinite(reply.thinking_chars)) facts.push(count(reply.thinking_chars) + " characters of reasoning");
    if (Number.isFinite(reply.answer_chars)) facts.push(count(reply.answer_chars) + " of answer");
    facts.push(reply.finish_reason ? "finish reason " + reply.finish_reason : "no finish reason");
    if (reply.streamed) facts.push(reply.end_marker ? "end-of-stream marker received" : "no end-of-stream marker");
    if (reply.tool_calls) facts.push(count(reply.tool_calls) + " tool call" + (reply.tool_calls === 1 ? "" : "s") + " through the provider’s own channel");
    if (Number.isFinite(reply.elapsed_ms)) facts.push((reply.elapsed_ms / 1000).toFixed(1) + " s");
    return "What the reply carried: " + facts.join(" · ") + ".";
  }

  // The start of what the model wrote when the agent could not read it: the one thing
  // a report needs in order to say what the model did. The transcript keeps it on the
  // failed turn; this puts it where a pasted notice carries it.
  // A model that is asked again and writes the same thing is quoted once: the later
  // turns say they began the same way, as the guard's findings do.
  function replyHead(reply, turn, quoted) {
    if (typeof reply?.answer_head !== "string") return "";
    const flat = reply.answer_head.replace(/\s+/g, " ").trim();
    if (!flat) return "";
    if (quoted.flat === flat) return "\nThe reply began the same way as on turn " + quoted.turn + ".";
    quoted.flat = flat;
    quoted.turn = turn;
    const more = flat.length > 240 || (Number.isFinite(reply.answer_chars) && reply.answer_chars > reply.answer_head.length);
    return "\nThe reply began: “" + flat.slice(0, 240) + (more ? "…" : "") + "”";
  }

  function addDetail(container, title, value, open = false) {
    if (value === undefined || value === null || value === "") return;
    const details = make("details");
    details.open = open;
    details.append(make("summary", "", title), make("pre", "", typeof value === "string" ? value : safeJson(value)));
    container.append(details);
  }

  // `expanded` opens the trace and each returned record: for a local run the
  // records are the answer, so they should not sit behind a click.
  function addTrace(article, transcript, response, expanded = false) {
    if (!transcript || typeof transcript !== "object") {
      article.append(make("div", "run-notice", "The agent did not return a tool transcript. This response’s evidence trace is unavailable."));
      return;
    }
    const turns = Array.isArray(transcript.turns) ? transcript.turns : [];
    const results = turns.flatMap((turn) => Array.isArray(turn.results) ? turn.results : []);
    const failed = results.filter((result) => result.ok === false).length;
    const notices = [];
    // A model that is refused and writes the same thing again is refused for the same
    // findings: the list is shown once and the later turns say they repeat it, so a
    // long list of broken citations is not three long lists. The transcript keeps each.
    let previous = null;
    const quoted = { flat: "", turn: -1 };
    for (const turn of turns) {
      if (turn.provider_error) notices.push("Provider error on turn " + turn.turn + ": " + (typeof turn.provider_error === "string" ? turn.provider_error : safeJson(turn.provider_error)) + (turn.provider_reply ? "\n" + replyFacts(turn.provider_reply) + replyHead(turn.provider_reply, turn.turn, quoted) : ""));
      // A reply that was not in the agent's format and was asked for again is shown,
      // so the answer after it is not read as a first try.
      if (turn.protocol_error) notices.push("Unreadable reply on turn " + turn.turn + ": " + String(turn.protocol_error) + (turn.provider_reply ? "\n" + replyFacts(turn.provider_reply) + replyHead(turn.provider_reply, turn.turn, quoted) : "")
        + (turn.correction ? "\nThe agent discarded that reply and asked the model to answer again in the agent’s format (correction " + turn.correction.attempt + (transcript.limits?.max_corrections ? " of " + transcript.limits.max_corrections : "") + ")." : ""));
      // Calls the agent did not run, and why. The model was told the same.
      if (typeof turn.clipped === "string" && turn.clipped) notices.push("Turn " + turn.turn + ": " + turn.clipped);
      if (turn.repeated) notices.push("Turn " + turn.turn + " asked only for calls the model had already made, with the same arguments. They were run again and the model was told they were repeats.");
      if (Array.isArray(turn.not_run) && turn.not_run.length) notices.push("On turn " + turn.turn + " the model asked for tools (" + turn.not_run.join(", ") + ") after the agent told it that no more tool calls could run. None was run"
        + (turn.correction ? "; the agent discarded that reply and asked again (correction " + turn.correction.attempt + (transcript.limits?.max_corrections ? " of " + transcript.limits.max_corrections : "") + ")." : "; what it wrote beside them is its answer."));
      const guard = turn.guard;
      if (guard && (guard.clean === false || guard.refused)) {
        const findings = JSON.stringify([guard.uncited_quantities || [], guard.broken_citations || []]);
        const repeated = previous !== null && previous.findings === findings && findings !== "[[],[]]";
        notices.push("Citation guard on turn " + turn.turn + ": " + (guard.summary || "The answer contained quantities or citations that could not be verified.") + (repeated ? ". The same findings as on turn " + previous.turn + "." : ""));
        if (!repeated) {
          if (guard.uncited_quantities?.length) notices.push("Uncited quantities: " + safeJson(guard.uncited_quantities));
          if (guard.broken_citations?.length) notices.push("Broken citations: " + safeJson(guard.broken_citations));
        }
        previous = { turn: turn.turn, findings };
        // A refused reply that was handed back is said to have been, with how many
        // times the agent may do so, so the answer after it is not read as a first try.
        if (turn.correction) notices.push("The agent discarded that reply, sent the model these findings and asked it to answer again (correction " + turn.correction.attempt + (transcript.limits?.max_corrections ? " of " + transcript.limits.max_corrections : "") + ").");
      } else if (guard?.declared_quantities?.length) {
        // Cited, but to a calculation of the number itself: nothing was derived or looked up.
        notices.push("Not independently verified on turn " + turn.turn + ": " + guard.declared_quantities.map(String).join(", ") + ". Each is cited to a calculation of that very number, which restates it and does not check it.");
      }
    }
    // An open answer is not checked at all, and the transcript says that in
    // words rather than leaving it to be inferred from a missing guard record.
    if (typeof transcript.citation_guard === "string" && transcript.citation_guard) notices.push("Citation guard: " + transcript.citation_guard);
    if (failed) notices.push(failed + " tool call" + (failed === 1 ? "" : "s") + " failed or refused. Review the trace below.");
    if (response.warnings) notices.push(typeof response.warnings === "string" ? response.warnings : safeJson(response.warnings));
    if (notices.length) article.append(make("div", "run-notice", notices.join("\n\n")));
    // An evidence-backed run’s caveat is background. An open answer’s caveat is
    // the most important line in the message, so it is not dressed as background.
    if (transcript.caveat) article.append(make("div", "run-notice" + (transcript.evidence_backed === false ? "" : " neutral"), transcript.caveat));
    // "Run ended" adds nothing when it only repeats the provider error shown above.
    const repeatsProviderError = turns.some((turn) => typeof turn.provider_error === "string" && turn.provider_error && String(transcript.stopped_because || "").endsWith(turn.provider_error));
    if (transcript.stopped_because && !repeatsProviderError) {
      const normal = transcript.stopped_because === "the model answered without asking for another tool";
      article.append(make("div", "run-notice" + (normal ? " neutral" : ""), "Run ended: " + transcript.stopped_because));
    }
    const trace = make("details", "trace");
    trace.open = expanded;
    const count = Number.isInteger(transcript.tool_calls_made) ? transcript.tool_calls_made : results.length;
    trace.append(make("summary", "", "View research trace · " + count + " tool call" + (count === 1 ? "" : "s") + (failed ? " · " + failed + " failed" : "")));
    const body = make("div", "trace-body");
    if (!results.length) body.append(make("p", "tool-reason", "The model did not call an E-Agent tool in this request. Consult the full transcript for its reasoning and citation checks."));
    for (const turn of turns) {
      for (const result of Array.isArray(turn.results) ? turn.results : []) {
        const item = make("section", "tool-result");
        const heading = make("div", "tool-heading");
        const label = result.ok === false ? "Failed / refused" : result.ok === true ? "Completed" : "Status not reported";
        const elapsed = typeof result.elapsed_ms === "number" ? " · " + (result.elapsed_ms / 1000).toFixed(2) + "s" : "";
        heading.append(make("span", "", result.tool || "Unnamed tool"), make("span", "tool-state" + (result.ok === false ? " failed" : ""), label + elapsed));
        const where = window.EAgentComputeUI?.CHIP?.[result.executor];
        if (where) {
          const chip = make("span", "executor " + (result.executor === "browser-wasm" ? "wasm" : "js"), where.label);
          chip.title = where.title;
          heading.append(chip);
        }
        item.append(heading);
        if (result.rationale) item.append(make("p", "tool-reason", result.rationale));
        if (result.wraps) item.append(make("p", "tool-reason", "Runs " + result.wraps + (typeof result.compute_ms === "number" ? " · computed in " + result.compute_ms.toFixed(2) + " ms on this device" : "")));
        if (result.refusal) item.append(make("p", "field-error", typeof result.refusal === "string" ? result.refusal : safeJson(result.refusal)));
        if (result.truncated) item.append(make("p", "field-error", "The tool result was truncated. The visible output is incomplete."));
        addDetail(item, "Arguments", result.arguments);
        // A call refused for its arguments is recorded with none; what the model
        // sent is kept apart, so the refusal above can be read against it.
        addDetail(item, "Arguments the model sent (refused, so not run with these)", result.arguments_sent);
        addDetail(item, "Returned evidence", result.value, expanded);
        body.append(item);
      }
    }
    const footer = make("div", "trace-footer");
    const shown = withBuild(transcript);
    addDetail(footer, "Full transcript", shown);
    const download = make("button", "", "Download transcript ↓");
    download.type = "button";
    download.addEventListener("click", () => {
      const blobUrl = URL.createObjectURL(new Blob([safeJson(shown)], { type: "application/json" }));
      const link = make("a");
      link.href = blobUrl;
      link.download = "eagent-transcript-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
    });
    footer.append(download);
    body.append(footer);
    trace.append(body);
    article.append(trace);
  }

  function requestPayload(message, history, configuration) {
    return configuration ? { message, history, model_config: configuration } : { message, history };
  }

  function recentHistory(message, configuration) {
    // Keep complete exchanges and the displayed conversation. The transport has
    // separate message-count, character-count, and UTF-8 request-size limits.
    const history = [];
    let characters = 0;
    for (let index = state.history.length - 2; index >= 0; index -= 2) {
      const exchange = state.history.slice(index, index + 2);
      if (history.length + exchange.length > 20) break;
      if (exchange.some((entry) => entry.content.length > 8000)) break;
      const additional = exchange.reduce((sum, entry) => sum + entry.content.length, 0);
      if (characters + additional > 24000) break;
      const candidate = [...exchange, ...history];
      if (new TextEncoder().encode(JSON.stringify(requestPayload(message, candidate, configuration))).length > 64000) break;
      history.unshift(...exchange);
      characters += additional;
    }
    return history;
  }

  async function browserChat(message, history, configuration, generation, onResult) {
    const controller = new AbortController();
    state.controller = controller;
    let timedOut = false;
    // A last resort, deliberately longer than the runtime's own wall clock
    // (LIMITS.max_wall_seconds, then the WRAP_UP_GRACE_MS it allows for an answer
    // after it) so that a run which overruns is ended by the runtime, with a
    // transcript and a sentence saying what happened, rather than by this blunt
    // abort. Before streaming this was 245 s and cut off reasoning models that
    // were still working.
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, BROWSER_CHAT_TIMEOUT_MS);
    try {
      return await window.EAgentBrowserRuntime.chat({
        message, history, model_config: configuration, signal: controller.signal, ...computeArgument(), ...structureArgument(), ...frameworkArgument(), ...(onResult ? { onResult } : {}),
        onProgress: (detail) => {
          if (generation === state.generation && typeof detail === "string") ui.progressLabel.textContent = detail;
        },
      });
    } catch (error) {
      if (controller.signal.aborted || error.name === "AbortError") {
        const reported = new Error(timedOut ? "The model request timed out. Check your API settings and retry." : "Request cancelled. The API may still finish work already started.");
        // The runtime sanitizes its failure payload and may already have
        // completed local tools. Keep that evidence visible after cancellation.
        if (error.data) reported.data = error.data;
        if (error.status !== undefined) reported.status = error.status;
        throw reported;
      }
      if (error instanceof TypeError) throw new Error("The browser could not reach the model API. Check the API URL and that it allows cross-origin requests (CORS). Use a browser-compatible endpoint or Python backend mode.");
      throw error;
    } finally {
      clearTimeout(timer);
      if (state.controller === controller) state.controller = null;
    }
  }

  async function send(event) {
    event.preventDefault();
    const message = ui.message.value.trim();
    if (state.busy || state.connecting || !message || configurationIssue() || (requiresToken() && !ui.token.value.trim())) return;
    let configuration;
    try { configuration = modelConfig(); } catch (error) { templateFeedback(error.message, true); refreshConfigurationStatus(); return; }
    state.token = ui.token.value.trim();
    const generation = state.generation;
    const history = recentHistory(message, configuration);
    const payload = JSON.stringify(requestPayload(message, history, configuration));
    if (new TextEncoder().encode(payload).length > 64000) {
      templateFeedback("The request exceeds the 64 KB input limit. Shorten your question or model settings.", true);
      return;
    }
    const question = appendMessage("user", message);
    if (history.length < state.history.length) question.append(make("div", "run-notice neutral", "Older conversation context was omitted to fit the input limits. This request includes the most recent " + (history.length / 2) + " complete exchange" + (history.length === 2 ? "" : "s") + ". The full conversation remains visible here."));
    ui.message.value = "";
    resizeInput();
    state.busy = true;
    ui.progressLabel.textContent = state.execution === "browser" ? (computeOption() ? "Calling your model API and running agents on this device…" : "Calling your model API and running browser tools…") : "Working with the connected Python tools…";
    status("Request running", "Waiting for the model and E-Agent tool loop to finish.", "checking");
    scrollToLatest();
    // Visual results (a 3D structure, an alignment) appear as each tool returns.
    const visual = state.execution === "browser" ? visualRun("STRUCTURE · SHOWN BY THE AGENT") : null;
    const onResult = visual ? (result) => { if (generation === state.generation) { visual.add(result); scrollToLatest(); } } : null;
    try {
      const headers = { "Content-Type": "application/json", Accept: "application/json" };
      if (state.token) headers.Authorization = "Bearer " + state.token;
      const data = state.execution === "browser" ? await browserChat(message, history, configuration, generation, onResult) : await jsonRequest(state.backend + "/api/chat", { method: "POST", headers, body: payload }, BACKEND_CHAT_TIMEOUT_MS);
      if (generation !== state.generation) return;
      if (typeof data.answer !== "string" || !data.answer.trim()) throw new Error("The agent returned no answer. Check the tool trace before retrying.");
      const article = appendMessage("assistant", data.answer);
      visual?.attach(article);
      addTrace(article, data.transcript, data);
      state.history.push({ role: "user", content: message }, { role: "assistant", content: data.answer });
      state.verified = data.completion_verified === true;
      if (data.model_config && typeof data.model_config === "object") ui.meta.textContent = data.model_config.provider === "tao" ? "道乃久 · Tao-R1" : [data.model_config.provider, data.model_config.model, effortTag(data.model_config.reasoning_effort)].filter((value) => typeof value === "string" && value).join(" · ");
      if (state.verified) status("Chat ready", state.execution === "browser" ? "A real response completed through your selected API and E-Agent’s browser tool loop." : "A real model response completed through the connected E-Agent backend.", "ready");
      else status("Ready to verify", "A response was returned, but model completion was not verified. Review the trace.", "configured");
    } catch (error) {
      if (generation !== state.generation) return;
      const article = appendMessage("assistant", error.message + "\n\nYour question was not added to the model’s conversation history. You can edit it and retry after resolving the issue.", true);
      visual?.attach(article);
      // A bare network error cannot say whether the host is down or CORS blocked the reply; the test can.
      if (state.execution === "browser" && /could not reach|CORS/i.test(error.message)) article.append(make("div", "run-notice neutral", "Not sure which? Press Test connection in Model settings. It tells an unreachable host from a CORS block or a wrong URL."));
      if (error.data?.transcript) addTrace(article, error.data.transcript, error.data);
      // A failure report from a tab older than the site describes a build that is no
      // longer served, so the person is told that first, under the message it is about.
      newerBuild({ force: true }).then((served) => {
        if (!served) return;
        const note = make("div", "run-notice", "This tab is running build " + BUILD + " of the page, and the site now serves build " + served + ". What failed above may already be fixed in it: reload the page and send the question again.");
        const body = article.querySelector?.(".message-body");
        if (body?.after) body.after(note); else article.append(note);
      });
      if (state.execution === "browser" && state.health?.runtime_ready === true && typeof window.EAgentBrowserRuntime?.local === "function") {
        const action = make("button", "notice-action", "Run this question in the browser instead");
        action.type = "button";
        action.addEventListener("click", () => { action.disabled = true; return runLocal(message, { echo: false }); });
        article.append(action);
      }
      state.verified = false;
      // The model answered and the guard would not accept the answer: the connection
      // and the settings are not the trouble, so the page does not send anyone to them.
      const refusedByGuard = error.data?.transcript?.turns?.some?.((turn) => turn?.guard?.refused === true) === true;
      // Likewise a reply that arrived and was not in the agent's format: the head of
      // it is kept on the failed turn, and only there.
      const notReadable = error.data?.transcript?.turns?.some?.((turn) => turn?.provider_error && typeof turn?.provider_reply?.answer_head === "string") === true;
      // And a model that kept asking for tools after the agent told it none could run:
      // it answered, with something the agent could not use, so the connection and the
      // settings are not the trouble either.
      const askedForTools = /^The model asked for tool calls instead of answering/.test(error.data?.transcript?.stopped_because || "");
      if (notReadable) {
        status("Reply not readable", error.message + " The model answered, so the connection and settings work. The question can be sent again.", "error");
      } else if (askedForTools) {
        status("Reply not accepted", error.message + " The model answered, so the connection and settings work. The agent had stopped running tools and asked for an answer from what was gathered; the notices above list the replies that asked for tools again, and the question can be sent again.", "error");
      } else if (refusedByGuard) {
        status("Reply not accepted", error.message + " The model answered, so the connection and settings work. The message above lists the numbers or citations that could not be checked, and the question can be sent again.", "error");
      } else if (state.execution === "browser") {
        status(error.message.startsWith("Request cancelled") ? "Request cancelled" : "Model request failed", error.message + " Browser tools remain loaded. Check Model settings and retry.", "error");
      } else if (error.status === 401 || error.status === 403) {
        state.health = null;
        status("Needs configuration", "The backend rejected the access token. Update the token and reconnect.", "error");
        hideSettings(false);
      } else if (error.status === 400 || error.status === 413 || error.status === 429) {
        status("Model request failed", error.message + " Check your settings and retry; model completion was not verified.", "error");
      } else if (error.status === 503) {
        state.health = null;
        status("Needs configuration", error.message, "error");
        hideSettings(false);
      } else if (error.message.startsWith("Request cancelled")) {
        status("Backend configured", "The request was cancelled. Chat readiness will be verified by the next successful model response.", "configured");
      } else if (error.status) {
        status("Model request failed", error.message + " Check Model settings and retry. The backend is still connected.", "error");
      } else {
        state.health = null;
        status("Backend unavailable", error.message, "error");
        hideSettings(false);
      }
      ui.message.value = message;
      resizeInput();
    } finally {
      if (generation === state.generation) {
        state.busy = false;
        syncComposer();
        scrollToLatest();
        ui.message.focus({ preventScroll: true });
      }
    }
  }

  // Compute here, with no model and no key: the question is matched to the
  // stored reference tools and each one runs in this browser. It is not a model
  // completion, so it does not verify chat readiness, and it is not added to
  // the history a model later sees.
  async function runLocal(text, { echo = true } = {}) {
    const explicit = typeof text === "string";
    const message = (explicit ? text : ui.message.value).trim();
    if (state.execution !== "browser" || state.busy || state.connecting || localRunning || !message) return;
    if (state.health?.runtime_ready !== true || typeof window.EAgentBrowserRuntime?.local !== "function") return;
    const generation = state.generation, thread = conversation;
    const current = () => generation === state.generation && thread === conversation;
    localRunning = true;
    syncComposer();
    if (echo) appendMessage("user", message);
    if (!explicit) { ui.message.value = ""; resizeInput(); }
    scrollToLatest();
    // A page without the structure view passes exactly the arguments it always did.
    const visual = visualRun("STRUCTURE · RUN IN THE BROWSER");
    const visualArgument = visual ? { onResult: (result) => { if (current()) { visual.add(result); scrollToLatest(); } } } : {};
    try {
      const data = await window.EAgentBrowserRuntime.local({ message, ...computeArgument(), ...structureArgument(), ...frameworkArgument(), ...visualArgument });
      if (!current()) return;
      const article = appendMessage("assistant", data.answer, false, computeOption() ? "BROWSER AGENTS · NO MODEL" : "BROWSER TOOLS · NO MODEL");
      visual?.attach(article);
      if (data.transcript?.tool_calls_made) addTrace(article, data.transcript, data, true);
    } catch (error) {
      if (!current()) return;
      const article = appendMessage("assistant", error.message, true);
      visual?.attach(article);
    } finally {
      localRunning = false;
      syncComposer();
      if (current()) scrollToLatest();
    }
  }

  // Ask the selected model with no evidence tools and no reference bundle. The
  // same key, the same API and the same streaming as Send question, but one
  // request and no tool loop, so the answer is the model’s own knowledge. It is
  // labelled as that in the heading, in the rail colour, in the caveat under it
  // and in the conversation a later request sends -- an evidence-backed answer
  // and an open one are never allowed to look alike.
  async function runOpen() {
    const message = ui.message.value.trim();
    if (state.execution !== "browser" || state.busy || state.connecting || localRunning || !message) return;
    if (configurationIssue() || typeof window.EAgentBrowserRuntime?.openChat !== "function") return;
    let configuration;
    try { configuration = modelConfig(); } catch (error) { templateFeedback(error.message, true); refreshConfigurationStatus(); return; }
    if (!configuration) return;
    const generation = state.generation;
    const history = recentHistory(message, configuration);
    appendMessage("user", message);
    ui.message.value = "";
    resizeInput();
    state.busy = true;
    syncComposer();
    ui.progressLabel.textContent = "Asking your model API without the evidence tools…";
    status("Request running", "Waiting for an open answer. No E-Agent tool will run and nothing will be read from the evidence bundle.", "checking");
    scrollToLatest();
    const controller = new AbortController();
    state.controller = controller;
    try {
      const data = await window.EAgentBrowserRuntime.openChat({
        message, history, model_config: configuration, signal: controller.signal,
        onProgress: (detail) => { if (generation === state.generation && typeof detail === "string") ui.progressLabel.textContent = detail; },
      });
      if (generation !== state.generation) return;
      if (typeof data.answer !== "string" || !data.answer.trim()) throw new Error("The model returned no open answer.");
      const article = appendMessage("assistant", data.answer, false, "OPEN ANSWER · NOT EVIDENCE-BACKED");
      article.classList.add("open-answer");
      addTrace(article, data.transcript, data);
      const mark = window.EAgentBrowserRuntime.OPEN_HISTORY_MARK || "";
      state.history.push({ role: "user", content: message }, { role: "assistant", content: mark + data.answer });
      state.verified = data.completion_verified === true;
      if (data.model_config && typeof data.model_config === "object") ui.meta.textContent = data.model_config.provider === "tao" ? "道乃久 · Tao-R1" : [data.model_config.provider, data.model_config.model, effortTag(data.model_config.reasoning_effort)].filter((value) => typeof value === "string" && value).join(" · ");
      if (state.verified) status("Chat ready", "Your selected model API answered. This answer used no E-Agent tool and cites no evidence; send the same question with Send question for an answer built from the bundle.", "ready");
      else status("Ready to verify", "A response was returned, but model completion was not verified. Review the trace.", "configured");
    } catch (error) {
      if (generation !== state.generation) return;
      const article = appendMessage("assistant", error.message + "\n\nYour question was not added to the model’s conversation history. You can edit it and retry after resolving the issue.", true);
      if (error instanceof TypeError) article.append(make("div", "run-notice neutral", "The browser could not reach the model API. Check the API URL and that it allows cross-origin requests (CORS)."));
      if (error.data?.transcript) addTrace(article, error.data.transcript, error.data);
      state.verified = false;
      status(error.message.startsWith("Request cancelled") ? "Request cancelled" : "Model request failed", error.message + " Browser tools remain loaded. Check Model settings and retry.", "error");
      ui.message.value = message;
      resizeInput();
    } finally {
      if (state.controller === controller) state.controller = null;
      if (generation === state.generation) {
        state.busy = false;
        syncComposer();
        scrollToLatest();
        ui.message.focus({ preventScroll: true });
      }
    }
  }

  // ---- the Structures panel: open a PDB entry or a file, and the download switch ----
  function structureProblem(message) {
    ui.structureError.textContent = message || "";
    ui.structureError.hidden = !message;
  }

  async function openStructure(what) {
    structureProblem("");
    const id = typeof what === "string" ? what.trim().toUpperCase() : "";
    if (typeof what === "string" && !/^[0-9][A-Z0-9]{3}$/.test(id)) { structureProblem("Enter a four-character PDB ID such as 6ZZO."); return; }
    const local = typeof what !== "string";
    const article = appendMessage("assistant", local
      ? "Opened " + what.name + " from this device. It was read in this browser and sent nowhere; it is not part of the conversation a model sees."
      : "Opened " + id + " at your request: downloaded from files.rcsb.org and read in this browser. It is not part of the conversation a model sees.", false, "3D VIEW · OPENED BY YOU");
    scrollToLatest();
    try {
      const card = await visuals.open(local ? what : id, article);
      card.element.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "nearest" });
    } catch (error) {
      article.classList.add("error");
      article.append(make("p", "field-error", error.message));
      structureProblem(error.message);
    }
  }

  function setupStructures() {
    if (!ui.structurePanel) return;
    if (!visuals) { ui.structurePanel.hidden = true; return; }
    ui.structurePanel.hidden = false;
    ui.structureDownloads.checked = visuals.downloadsAllowed();
    ui.structureDownloads.addEventListener("change", () => visuals.setDownloads(ui.structureDownloads.checked));
    ui.structureForm.addEventListener("submit", (event) => { event.preventDefault(); openStructure(ui.structureId.value); });
    ui.structureFileButton.addEventListener("click", () => ui.structureFile.click());
    ui.structureFile.addEventListener("change", () => {
      const file = ui.structureFile.files && ui.structureFile.files[0];
      ui.structureFile.value = "";
      if (file) openStructure(file);
    });
    visuals.loader.ready.then(() => {
      const pins = visuals.loader.pins;
      ui.structurePicks.replaceChildren(...Object.keys(pins).sort().map((id) => {
        const entry = pins[id];
        const pick = make("button", "sv-entry-pick", id);
        pick.type = "button";
        pick.title = [entry.enzyme, entry.variant, entry.resolution_A ? entry.resolution_A + " Å" : "", entry.role ? "workbook role: " + entry.role.replace(/_/g, " ") : ""].filter(Boolean).join(" · ");
        pick.addEventListener("click", () => openStructure(id));
        return pick;
      }));
    });
  }

  function resizeInput() {
    ui.message.style.height = "auto";
    ui.message.style.height = Math.min(ui.message.scrollHeight, 150) + "px";
  }

  ui.settings.addEventListener("submit", connect);
  ui.toggle.addEventListener("click", () => hideSettings(!ui.settings.hidden));
  ui.execution.addEventListener("change", () => { ui.savedTemplate.value = ""; switchExecution(ui.execution.value); });
  ui.prepare.addEventListener("click", prepareBrowser);
  ui.form.addEventListener("submit", send);
  ui.message.addEventListener("input", () => { state.computeHint = false; resizeInput(); syncComposer(); });
  ui.message.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); if (!ui.send.disabled) ui.form.requestSubmit(); }
  });
  ui.token.addEventListener("input", () => { state.token = ui.token.value.trim(); state.verified = false; refreshConfigurationStatus(); });
  ui.provider.addEventListener("change", () => {
    const provider = ui.provider.value;
    // MiniMax's two hosts are one API, so a level chosen for one carries to the other.
    applyProfile({ provider, ...presets[provider], ...(isMiniMaxProvider(provider) && ui.effort.value ? { reasoning_effort: ui.effort.value } : {}) });
    ui.savedTemplate.value = "";
  });
  for (const input of [ui.model, ui.apiUrl]) input.addEventListener("input", () => { ui.savedTemplate.value = ""; modelChanged(true); });
  // A level is not a different model, so changing it keeps the conversation and
  // only asks for the next reply to verify the setting again.
  ui.effort.addEventListener("change", () => { ui.savedTemplate.value = ""; modelChanged(false); });
  ui.protocol.addEventListener("change", () => { ui.savedTemplate.value = ""; modelChanged(true); });
  ui.apiKey.addEventListener("input", () => modelChanged(false));
  ui.savedTemplate.addEventListener("change", async () => {
    const template = templates[Number(ui.savedTemplate.value)];
    if (ui.savedTemplate.value !== "" && template) {
      await applyProfile(template);
      templateFeedback(template.provider === "tao" ? "Tao-R1 template loaded." : "Template loaded. Enter your API key again.");
    }
  });
  ui.testButton.addEventListener("click", testConnection);
  ui.runLocal.addEventListener("click", () => runLocal());
  ui.askOpen.addEventListener("click", () => runOpen());
  ui.saveTemplate.addEventListener("click", saveTemplate);
  ui.exportTemplate.addEventListener("click", exportTemplate);
  ui.importTemplate.addEventListener("click", () => ui.templateFile.click());
  ui.templateFile.addEventListener("change", importTemplate);
  ui.url.addEventListener("input", () => {
    ui.apiKey.value = "";
    ui.token.value = "";
    state.token = "";
    state.verified = false;
    let edited;
    try { edited = validateBackend(ui.url.value); } catch (_) { edited = ""; }
    if (edited !== state.backend) {
      ++state.generation;
      state.controller?.abort();
      state.connecting = false;
      state.health = null;
      state.backend = "";
      state.token = "";
      ui.token.value = "";
      ui.meta.hidden = true;
      ui.toolsPanel.hidden = true;
      clearConversation();
      ui.connect.replaceChildren(document.createTextNode("Connect backend "), make("span", "", "↗"));
      status("Not connected", "Backend changed. The conversation, API key and access token were cleared. Connect to check this backend.");
    }
    refreshConfigurationStatus();
  });
  ui.cancel.addEventListener("click", () => state.controller?.abort());
  ui.reset.addEventListener("click", () => {
    if (state.busy) return;
    clearConversation();
    if (state.health) showHealth(state.health);
    ui.message.focus({ preventScroll: true });
    ui.scroll.scrollTop = 0;
  });
  document.querySelectorAll(".starter-card").forEach((button) => button.addEventListener("click", () => {
    ui.message.value = button.dataset.prompt;
    state.computeHint = String(button.className).split(" ").includes("compute");
    resizeInput();
    syncComposer();
    ui.message.focus();
  }));

  async function initialize() {
    setupStructures();
    applyProfile({ provider: browserDefault, ...presets[browserDefault] });
    updateExecutionFields();
    ui.feedback.textContent = "";
    loadTemplates();
    if (window.matchMedia("(max-width: 650px)").matches) {
      hideSettings(true);
      ui.modelSettings.open = false;
    }
    const preparation = prepareBrowser();
    const engineReady = startComputeEngine();
    let saved = "";
    try { saved = localStorage.getItem(storageKey) || ""; } catch (_) { /* URL storage is optional. */ }
    let configured = "";
    try {
      const response = await fetch("./config.json", { cache: "no-store", credentials: "omit" });
      if (response.ok) {
        const data = await response.json();
        if (typeof data.backend_url === "string") configured = data.backend_url;
      }
    } catch (_) { /* A backend URL is optional in browser mode. */ }
    const current = localHost(window.location.hostname) && ["http:", "https:"].includes(window.location.protocol) ? window.location.origin : "";
    const candidate = configured || saved || current;
    if (candidate) {
      try {
        ui.url.value = validateBackend(candidate);
        if (state.execution === "backend") await connect();
      } catch (_) { if (state.execution === "backend") { status("Not connected", "The saved backend URL is invalid. Open connection settings to update it."); hideSettings(false); } }
    }
    await preparation;
    await engineReady;
    syncComposer();
    resizeInput();
  }

  // Find the engine this site was published with and the catalog that describes
  // its agents. Neither starts anything: loading the engine is the visitor's choice
  // (or their saved choice to start it automatically).
  async function startComputeEngine() {
    if (!compute) return;
    try {
      const response = await fetch("./agent-catalog.json", { cache: "no-cache", credentials: "omit" });
      if (response.ok) compute.setCatalog(await response.json());
    } catch (_) { /* the engine card says the catalog is missing */ }
    try { await engine.probe(); } catch (_) { /* probe reports through the engine state */ }
    compute.renderAll();
    if (compute.autoStart() && engine.state.status === "idle" && state.execution === "browser") compute.start();
  }
  ui.updateReload.addEventListener("click", () => window.location.reload());
  // A tab that comes back to the front is the one most likely to be old.
  document.addEventListener?.("visibilitychange", () => { if (document.visibilityState === "visible") newerBuild(); });
  // And once soon after loading: a tab restored from the browser's cache can be old from the start.
  setTimeout(() => { newerBuild(); }, 4000);
  initialize();
})();
