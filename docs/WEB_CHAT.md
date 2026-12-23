# Chat with E-Agent

Open **[E-Agent with Tao-R1](https://enzyme.impf.ai/)**. On this site,
**Browser + API** defaults to **道乃久 · Tao-R1**. Sign in at
[道乃久](https://chat.impf.ai/) in the same browser profile, return to
E-Agent and select **Model → Test connection**. This checks your session
and the service status without sending a question. Try **Ask without
evidence** with “What is 8 + 9?” to verify a real response.

Your 道乃久 quota applies. Questions, recent conversation and relevant
results go to the existing model service. The sign-in page handles your
session on the chat origin. E-Agent receives only response data and
status, and never needs a developer key for Tao-R1. If a session expires,
sign in again and retry. A quota error requires remaining account capacity.

The [GitHub Pages copy](https://psknlr.github.io/E-Agent/) and local
copies use manual provider settings. The 道乃久 integration is restricted
to the official HTTPS origin. Switching to Python mode uses separate
backend credentials.

The default **Browser + API** mode runs a bounded agent loop in your browser.
Your selected model is the **controller**: it chooses which agents to call. The
agents run on your device. The browser queries the curated enzyme reference data,
performs arithmetic, shows PDB structures in 3D (measured where they are drawn)
and, once you start the optional **compute engine**, runs the
project's own Python (compiled to WebAssembly, on your CPU) for sequence
alignment, intervals, geometry, variant checks, task gate reports and a run
of the project's own controller. The chat
displays the answer, citations, guard results and tool transcript. Follow-up
questions include a bounded conversation history. A Python backend is optional.
Two buttons sit beside Send: **Run in browser** answers from the bundle with no
model at all, and **Ask without evidence** asks the model with no bundle — a
clearly labelled open answer for questions the evidence cannot reach.
See [`ENGINE.md`](ENGINE.md) for how the compute agents work.

## Use a different API provider in your browser

1. Open the chat page and leave **Browser + API** selected. The page loads its
   local reference tools without contacting a model or requiring a backend.
2. Under **Model settings**, choose MiniMax, OpenAI / GPT, Anthropic / Claude,
   or Custom endpoint.
3. Enter your **API key**, exact **Model name**, and full **API URL**. Preset URLs
   and model names remain editable. Custom endpoints support OpenAI Chat
   Completions or Anthropic Messages.
4. Send a question, for example “Inspect Ssal-KRED activity on 2a” or “Use the
   calculator to evaluate `(2.5 + 3.5) * 4` and show the calculation.”
5. Review the research trace to see the local tools the model actually called,
   where each ran (`JS` or `WASM · CPU`) and which project function produced it.
   Chat readiness is verified only after a successful model response.
6. Optional: in **Compute engine**, press **Start on this device** (about 20 MB,
   once) to let the model call the compute agents too. Try “Align
   MKTAYIAKQRQISFVKSHFSRQ with MKTAYLAKQRQVSFVKSHFSRQ and report the identity.”

The browser sends the key and model requests directly to your chosen API URL.
Keys stay in tab memory and are excluded from saved/exported templates. The
page does not send browser-mode requests to an E-Agent server. Use your own key
and an API endpoint you trust.

The API must allow cross-origin browser requests (CORS) from
`https://psknlr.github.io`. OPTIONS and deliberately-invalid-key POST checks of
**both** MiniMax preset endpoints — `api.minimax.io` and `api.minimax.cn`,
re-run on 2026-12-18 — allowed that origin, POST, Authorization and
Content-Type. Each POST returned HTTP 401 with the CORS
headers intact; these are transport checks, not authenticated model completions. The app also
implements GPT and Claude request formats, including Claude's browser-access
header. Endpoint, account and network policies can still reject direct access.
The page reports network/CORS failures and never sends a question through a
`no-cors` request or a public proxy. (The one `no-cors` request in the page is
the bare, keyless reachability check inside **Test connection**, described
below; its reply is never read.) Select an API that allows browser access, or
use the optional backend mode below. Official
[OpenAI browser support documentation](https://developers.openai.com/api/reference/typescript)
and [Anthropic SDK documentation](https://platform.claude.com/docs/en/cli-sdks-libraries/typescript)
describe their browser clients.

Browser tools use a deterministic data bundle exported by the repository's
actual Python reference loaders. Their refused quantities, missing values,
detection limits, source citations and independence groups are preserved.
Arithmetic is performed by a bounded expression parser, not by executing model
code. Model numbers are checked against tool citations, including numbers from
compute agents, which are checked against the exact result that computed them
and in the unit that result gives (a fraction cannot be quoted as a percentage).
A reply the guard refuses is handed back to the model, with what was wrong, before
the run gives up: see [How a number is checked](#how-a-number-is-checked-and-what-happens-when-it-is-refused).
This mode supports reference queries, arithmetic, 3D structure views and the
compute agents; sequence search, structure prediction, docking, the full pipeline and
experimental approvals remain in the CLI. The page shows which of the pipeline's
ten steps can run in a browser (five, two partly, three not) from the project's
own status table.

## Compute agents on your device

The **Compute engine** card (sidebar, under Runtime) finds the engine your site
was published with and starts it only when you press **Start on this device**,
or on its own if you tick *Start automatically on this browser*. It loads
Python as WebAssembly into a worker thread, checks every file against a build
manifest, and refuses to run unless four self-test calls return exactly what the
build computed natively. When it reads **RUNNING**:

- **Send** offers the compute agents to your model alongside the evidence
  tools; untick *Offer compute agents to the model* to withhold them.
- **Run in browser** routes your question to the same agents by keyword.
- **Agents** lists every agent, where it runs and what project function it
  wraps; **This device** shows what the browser reports (CPU threads, memory,
  WebGPU, WebNN). The agents run on the CPU; the GPU and NPU are detected, not
  used, because no agent has a kernel for them.
- Answers show each citation as a chip naming its field; press a chip to see the
  whole citation.

**Start the engine before asking a question that needs it.** While it is not
running, no tool can align or compare sequences, check substitutions or run the
pipeline, and the model is told so: it should say the engine is off rather than
count or align by hand (`calculate` only does arithmetic). The example cards
under *Compute on this device* fill in such a question; they do not start the
engine for you.

If the site has no engine, the browser has no WebAssembly or workers, or the
engine does not match the page, the card says so and the page works as before.

## See a structure in 3D

Ask to see an entry (“Show 6ZZO in 3D”, “Show the pocket around B/AAE302 in
6ZZO”, “Show 6ZZP in 3D, conformer B”) and the answer carries an interactive
view of it, drawn in this browser (WebGL, or a slower 2D fallback). Beside the
view are the reaction site, the pocket, the measurements, the sequence and the
entry's notes. A model calls the view as the `structure_view` tool whenever seeing
the structure would help its answer, and the view appears while the run is still
going; **Run in browser** opens one when the question asks to see a structure and
names its PDB ID. The **Structures** panel in the sidebar opens an entry by ID,
from the list of audited entries, or from a file on your device. What you open
there is labelled *opened by you* and is not part of the conversation a model
sees.

What happens, and what is promised:

- **One download, only when a view is shown.** The page fetches
  `https://files.rcsb.org/download/<ID>.cif` (no cookies, no referrer, no
  redirects, at most 320 MB of text). The request carries the PDB ID and nothing
  else from the conversation. A structure already loaded in the tab is reused.
  The panel's *Let agents download public structures from files.rcsb.org*
  switch stops a model or the router from downloading. With it off, a refused
  view offers a button, so a download happens only when you press it.
- **Large entries are read as they arrive.** A file is hashed, decoded and read
  piece by piece as it downloads, so it is never held whole. Ribosomes and
  whole viral capsids work. In a test with the file served locally, 3J3Q, the HIV-1
  capsid (2.4 million atoms, 231 MB of text, 47 MB on the wire), was drawn in
  about ten seconds, and the tab used 0.5–0.8 GB of memory. 7Y7A (2.5 million
  atoms, 262 MB), the largest entry the page reads, took sixteen seconds and
  about 0.9 GB. So a desktop computer is the place for entries this size. While
  an entry loads, the page shows how many megabytes it has read. A slow line is
  not a failure: a download is stopped only when nothing arrives for 60
  seconds. A file over 320 MB of text is refused with that reason and is not
  read in part. In December 2026 that is nine PDB entries, 8J07 and the eight
  larger ones (above about 3.1 million atoms). Whatever else is wrong with a
  file, the refusal follows the same order: too large, then not UTF-8 text,
  then not a structure. The tab keeps the entries it has read, up to four
  million atoms in all, and drops the least recently used first.
- **A whole assembly is drawn whole.** Above 40,000 residues the cartoon takes
  one point per residue instead of six, except within 30 Å of a focus, where the
  view starts. Above 120 polymer chains, *automatic* colour shows secondary
  structure, because three hues cannot tell that many chains apart. Above 120
  protein chains, chains are not labelled one by one. The key says so, and
  pointing at a residue names its chain. The 2D fallback draws a large cartoon
  through every few residues of each continuous stretch, never across a gap.
  Measuring and pointing still use every atom.
- **Audited entries are checked.** The 19 KRED entries are checked against the
  SHA-256 pinned in the coordinate manifest (`web/structure-pins.json`, exported
  by `scripts/build_browser_bundle.py`). The card shows **PIN VERIFIED**,
  **DIFFERS FROM PIN**, **NOT AUDITED**, **NOT CHECKED** (the pins did not load)
  or **FILE ON THIS DEVICE**. The RCSB revises entries, so a file that differs
  from its pin is not the audited file, and the audited reaction site is not
  applied to it.
- **The reaction site is measured, not judged.** For a verified entry, the
  committed binding gives the C4N-to-carbonyl-carbon distance and the approach
  angle. The distance is a heavy-atom separation, not the path of the hydride.
  The angle is shown beside the Bürgi–Dunitz small-molecule expectation of
  105–107°, and is never called good or bad against it. The binding is
  rule-derived and has not been reviewed by a person, and the card says so.
- **Conformers are explicit.** A residue with alternate locations is measured
  only in a named conformer, applied to the whole model, as
  `kred_complexes.select_conformer` does. Without one, its distances are
  withheld, and clicking it measures nothing either. One measurement never mixes
  conformers: an atom label's `.B` must match the conformer the result is for.
  The conformer menu redraws and re-measures the view. A tool measurement made
  again in another conformer is marked *recomputed*, and the card says those
  numbers are not the ones in the answer. A measurement that cannot be made in
  the conformer shown is listed as *not shown*, with the reason, and comes back
  with its conformer.
- **A view without a site says so.** With no residue asked for and no ligand
  but ions (or none at all), the result says that the view shows the whole
  model, not a site, so a model cannot take it for one.
- **A result always fits.** A model reads at most 8000 bytes of a tool result.
  Lists of chains, ligands and pocket residues are capped. If a result would
  still be too long, the longest lists are shortened. The `*_not_listed` fields
  count what was left out, so the citation is never cut off.
- **Every number is citable and checked.** A model cites a value from the view
  as `[cite artifact=browser_structure sha256=… row=… field=… method=read]`. The
  numeric guard checks the number against that exact result and in its unit:
  an `_angstrom` field backs Å, a `_degrees` field backs °. The `field` is the path
  to the value in the result, written with dots and a list item by its number
  (`ligands.0.residue`), never in brackets. The reader is a port
  of `structure_io.py`, and tests compare the two atom by atom and measurement by
  measurement.

**Using the view:**

- **Moving it.** Drag to rotate; click the view, then scroll to zoom.
- **Measuring.** Click two, three or four atoms for a distance, an angle or a
  dihedral. These are marked *yours* and are never part of an answer.
- **Residues in the answer.** A residue named in an answer (`Tyr161`,
  `B/SER148`) becomes a link that turns the view to it, but only if that residue
  is in the structure.
- **Colours.** Colour by chain (three hues in a fixed order, then grey for
  *other*), by secondary structure, by B-factor (or by pLDDT when the file says
  its B-factor column holds it), or keep it neutral. The key always says which,
  and labels name what colour alone would not.
- **Keeping a picture.** **PNG** saves the view with its labels.
- **Several views.** At most three views are live at once. An older one keeps a
  still picture and resumes on a click.

What it is not: the view draws deposited coordinates. It does not predict or
dock. It does not fetch an AlphaFold model (`alphafold_model` does that, and
labels it a prediction), and it draws no hydrogens.

## Reach the public resources

The stored reference set is small and audited. Designing an enzyme needs more
than it holds, so the page also offers the model seven tools that read the
field's own frameworks live, from your browser, with no backend and no account:

| Tool | Resource | For |
| --- | --- | --- |
| `uniprot_search` | UniProtKB | finding scaffolds by EC number, activity, family or organism |
| `uniprot_entry` | UniProtKB | one entry: sequence, EC, catalytic activity, cofactors, curated sites with their evidence codes |
| `interpro_domains` | InterPro | the domain and family architecture |
| `pdbe_structures` | PDBe SIFTS | which PDB entries exist and what each one covers |
| `alphafold_model` | AlphaFold DB | the predicted model and its per-residue confidence |
| `rhea_reaction` | Rhea | the balanced equation and its participants |
| `conservation_profile` | UniProtKB + your CPU | which positions never change across homologs you name |

A model picks among them itself — “Find reviewed enzymes with EC 1.1.1.184”,
“Does P16152 have an experimental structure? Show me the best one in 3D”,
“Which parts of its AlphaFold model are too uncertain to design into?” — and
each result is drawn in the conversation as it returns: a domain track, a
coverage track, a confidence line with the published bands named, a conservation
line, a candidate table, the equation. **Run in browser** matches an accession
or an EC number in the question to the tool that reads it.

Every record carries a claim kind, and the model is told what each one licenses:
a Rhea reaction says nothing about any protein; a UniProt annotation is only as
strong as its evidence code; an AlphaFold model is a prediction at any pLDDT.
Nothing here scores or ranks a design, and a resource that cannot be reached
produces a refusal naming it, never a record. The downloads switch in the
**Structures** panel governs these requests too.

Full detail — every field, every limit, the citation format and what the charts
promise — is in [`docs/FRAMEWORK_TOOLS.md`](FRAMEWORK_TOOLS.md).

## When a provider refuses the request and says why

Services disagree, and keep changing their minds, about how a chat request is
written: OpenAI's reasoning models reject `max_tokens` and name
`max_completion_tokens` in its place, MiniMax has
[deprecated `max_tokens`](https://platform.minimax.io/docs/api-reference/text/api/openapi-chat-openai.json)
in favour of the same field, older Claude models cap the output below the 8192
asked for where a limit is required, some models have no system role, and a
gateway may not know an extra such as `reasoning_split` or refuse to stream at all. A table of model names
for that is wrong by the next release, so this page keeps none.

Instead, a **400** is read for the one thing it asks to be changed, that change
is made, and the request is sent again — at most three attempts, and only for a
400, because a 401, 403, 404 or 5xx is about the key, the path or the service
and no rewriting answers it. The changes it will make are: moving the output
limit to the field the refusal names, lowering it to a ceiling the refusal
states, supplying a limit a service requires although its own format makes the
field optional, moving the system instructions into the first user message
(losing none of them), and dropping an extra the refusal names — including
`stream` itself, after which the reply is read whole rather than as it arrives. The model and
the messages are never dropped, and a refusal that names nothing recognisable
is reported as it stands.

Nothing is adjusted silently. Every change is listed in the answer's notice —
“the provider refused the first request and named what to change, so the agent
…” — and in the transcript as `provider_adaptations`. What one model asked for
is remembered for the rest of the conversation, so a six-turn exchange pays a
refusal once rather than once per turn.

The same rule holds in Python backend mode, where `LLMClient` requires that no
implementation retry silently: a client may send a request again only when the
provider named the change, and only if it records it.

## When the page says it could not reach your API

A browser reports a CORS block, a wrong path that answers without CORS headers,
a redirect and a dead host with the same bare network error, so the page cannot
tell them apart from the failure alone. **Test connection** (in Model settings,
Browser + API mode) tells them apart by what the page can observe:

1. It sends one request shaped like a real question (same method, headers and
   content type, so the browser runs the same CORS preflight) with a
   **placeholder key, `eagent-connection-test`, never yours**, and an empty body.
2. If the API answers at all, whatever the status, the network and CORS are fine:
   a 401 or 403 is the expected rejection of the placeholder — the notice opens
   with *Connection test passed* and attributes the provider's complaint to the
   placeholder key, since a provider that asks you to “carry the API secret key
   in the Authorization field” is describing the fake key it was sent, not a
   header the page left out — a 404 or 405 means the path is not a chat
   endpoint, a 429 or 5xx means the provider has a problem.
3. If the browser withholds the reply, it sends one bare `no-cors` GET to the
   API host, with no key and no headers, and reads nothing. If that succeeds the
   host is reachable and the reply was blocked, which means CORS, a path that
   errors without CORS headers, or a redirect; the page says which are possible
   rather than pretending to know. If it fails, the host cannot be reached from
   this browser (DNS, firewall or VPN, a blocker, or a regional restriction).

The result is about the URL and API format only, so typing a key does not clear
it, and it is hidden in Python backend mode, where the server rather than the
browser calls the provider.

**Base URLs are completed.** A URL that ends in a bare version segment, such as
`https://api.minimax.cn/v1`, is a provider's base URL rather than an endpoint:
posting to it returns a 404 that carries no CORS headers, which a browser reports
exactly like an unreachable API. The page completes such a URL to
`/chat/completions` (OpenAI format) or `/messages` (Anthropic format) and says
so under the field (*Requests will be sent to …*). A URL that does not end in a
version segment is used exactly as typed, and saved or exported templates keep
the completed URL.

## How long an answer may be

**No output limit is sent where the format allows none.** In the OpenAI
chat-completions format `max_tokens` is optional, so this page leaves it out
and whichever model you selected answers up to its own maximum. That is the
only way a page that cannot know your model can avoid truncating it: any number
written here would be above what one model allows and far below what another
would give, and the field's very name is contested — `max_tokens` against
`max_completion_tokens` — which is an argument the request need not join when
it can simply send neither.

Two cases do send one, and both are asks rather than claims:

- **The Anthropic Messages API requires it.** The request opens at 8192. A
  model whose ceiling is lower says so in its 400 (*max_tokens: 8192 > 4096,
  which is the maximum …*), and the number the model itself stated is used for
  that request and the rest of the conversation.
- **A gateway may require it anyway.** If a 400 asks for `max_tokens` or
  `max_completion_tokens`, one is sent, in the field the refusal names, and
  remembered for the following turns.

Either way the change is listed in the answer's notice, like every other
adaptation. If a reply is cut off, the agent says so rather than presenting a
truncated answer: *The provider reply reached its output token limit.*

## How long a request may take

**Every provider request is streamed** (`stream: true`, in both wire formats),
and the page reads the reply as it is written. That is what makes an uncapped
answer safe to ask for, and it is also what a timeout should be measured
against: a reasoning model working on a hard question and a stalled connection
both take a long time, but only the stalled one stops sending bytes.

So the page bounds **silence, not duration**:

- **120 s without a single byte** ends the request. The timer restarts on every
  chunk that arrives, so a model that keeps writing is never ended for being
  slow. The notice says exactly that: *The model API stopped sending data for
  120 s and the request was ended; no completion was verified.* Whatever had
  arrived is discarded rather than shown as if it were a complete answer. For a
  MiniMax model whose thinking can be shortened, the notice ends with a sentence
  naming [Reasoning effort](#reasoning-effort-for-minimax-models).
- **900 s for the tools in a run.** This is a bound on a runaway loop, not on a
  model that takes its time. When it is reached the agent stops running tools
  and asks the model for its answer, which may take up to 300 s more; see
  [How many turns and tool calls a run may take](#how-many-turns-and-tool-calls-a-run-may-take).

While a request is in flight the page says what is actually arriving — *The
model is thinking… 4,210 characters so far*, then *Receiving the answer from
minimax… 151 characters* — so a long wait reads as work rather than as a frozen
spinner, and **Cancel** is available throughout.

A service that will not accept `stream` says so in a 400; the field is then
dropped and the request sent again unstreamed, and the change is reported like
any other adaptation.

A streamed reply may be far larger than a whole one: a model that reasons for
several minutes writes megabytes of thinking before it writes the answer. The
page therefore reads a stream up to **16 MiB** and an unstreamed body up to
2 MiB; a reply past either ceiling is refused by name rather than truncated.

Backend mode is bounded the same way. The Python clients stream too, and
because `urllib` applies its timeout to each socket read, streaming turns
their timeout into the same silence bound (`PROVIDER_SILENCE_SECONDS`, 120 s);
the backend tool loop asks for the answer after 900 s
([`MODELS.md`](MODELS.md#how-long-a-call-may-take)).

> Earlier versions waited 60 s for a whole, unstreamed reply and then reported
> *The model API request timed out; no completion was verified* with an empty
> answer and no tool calls. A reasoning model answering an open-ended design
> question exceeds 60 s routinely, so that ceiling ended runs that were working.

## How many turns and tool calls a run may take

**There is no number.** Earlier versions stopped a question after six model
turns, four tool calls in a turn and twenty in all. A question that needed a
twenty-first call ended with an empty answer: the tools had run, the model had
never been asked to answer from them, and the page reported *The total limit of
20 tool calls was reached*. The model now asks for as many tool calls, over as
many turns, as the question takes (a long glycosyltransferase search, a
structure and conservation survey), and the page shows each of them.

What bounds a run instead:

| Bound | Value | When it is reached |
| --- | --- | --- |
| Time | 900 s for the run, checked between requests and between tool calls, never in the middle of one | The agent stops running tools and asks for the answer. That request may take up to 300 s more; a request still open then is ended, and the message says so. |
| Request size | 256 KiB of JSON per request | The oldest tool results are left out of what is sent ([below](#when-a-conversation-is-longer-than-a-request-may-be)). |
| A model that repeats itself | three turns in a row asking only for calls already made, with the same arguments | The agent stops running tools and asks for the answer. |
| A limit that is set | none unless a caller sets one | The agent stops running tools and asks for the answer. |

The page's own timer for a whole run is 1,500 s, longer than the 900 s and the
300 s the agent allows itself, so a run that runs out of time reports the
agent's own message and not a bare timeout.

**A run that is stopped still ends with an answer.** When a bound stops the
tools, the agent does not end the run. It sends the model one more request:
the tool results already gathered, then *The agent cannot run any more tool
calls in this run: <the reason>. Do not request tools. Answer now, from the tool
results above and nothing else: say what they establish, what they do not, and
what would settle the rest.* No tool is run for that reply.

- The reply is checked by the same numeric guard as any other, and corrected
  the same way.
- A model that asks for tools anyway has the reply discarded (nothing in it is
  run), is told again, and shares the two corrections the run has. When none is
  left, what it wrote beside the calls is its answer; if it wrote nothing, the
  run ends and says *The model asked for tool calls instead of answering, after
  it was told that none could run*. The page reports that as **Reply not
  accepted**, not as a failed model request: the model did answer, so the
  connection and the settings are not what to check. A run is never ended with
  a stale draft shown as its answer.
- The answer carries the reason beside it: *Run ended: the agent stopped running
  tools (the run reached its 900 s time limit) and the model answered from the
  evidence gathered up to then*, and the caveat says the answer was written from
  the results gathered up to then, that no further call was run for it, and that
  whatever it leaves open was not settled. Before any tool has run the model is
  told so, and is asked to say plainly that no evidence was gathered.
- The trace says which calls did not run: *Only the first 3 of 5 tool calls
  were executed: the total limit of 20 tool calls was reached.* (when a limit
  was set), and the transcript has them in `turns[].clipped`, the reason in
  `wrapped_up`, the refused replies in `turns[].not_run` and
  `wrap_up_refusals`.

**A model that only repeats itself.** A turn is a repeat when every call in it
was made in an earlier turn with the same arguments (the order the arguments are
written in does not matter). The calls still run, the model is told they were
repeats and that asking again returns the same, and the trace says so
(`turns[].repeated`). After three repeats in a row the tools stop and the model
is asked to answer. A single new call ends the streak.

### When a conversation is longer than a request may be

Every request carries the whole conversation, and the tool results are most of
it. The agent keeps each request to 256 KiB of JSON, and a run that is free to
go on reaches that: it used to end with *The accumulated agent context exceeded
the provider request size limit. Ask a narrower question.* and no answer. So
when the conversation would no longer fit, the agent leaves the **values** of
the oldest tool results out of what it *sends*:

- Each is replaced by a stub that keeps what was called, with which arguments,
  whether it worked, how large the value was, its claim kind and its citation,
  and says *This was left out of the conversation to keep each request inside
  the provider's size limit… Call the tool again, with narrower arguments, if
  you need it.* Nothing is summarised or rewritten: a value is either there, or
  named as absent.
- If that is still not enough, the model's own older turns are replaced the same
  way, and the newest turn is touched last.
- **The record keeps everything.** `turns[].results` holds every value in full,
  `turns[].left_out` names the turns whose results or text were left out of what
  was sent, `context_compacted` counts them, and the caveat says that, and that
  the model was told.

### Setting a limit anyway

A page or a script that embeds the agent can ask for a limit. The browser's
`chat()` takes `limits`: `max_turns`, `max_calls_per_turn` and `max_calls_total`,
each a positive whole number or `null` for none. A name it does not know, or a
value that is not a positive whole number, is refused before any request is
made. The Python backend takes the same three in `LoopLimits`, and `eagent model
ask` takes `--max-turns` and `--max-calls`. A limit that is set ends the tools
like any other bound: the model is asked to answer from what it gathered. The
limits in force are recorded in `limits` (a count with no limit is `null`).

### When a call is refused because an argument is not a string

Every tool argument is a string. A model that wrote `"size": 25` or
`"reviewed_only": false` has the call refused, and the trace used to show a
refused call with **no arguments**, because the executor never accepted any.
Now:

- the model is told in its instructions that every argument value is a string,
  a number or a flag included (*write `"size": "25"`, never `25`*);
- a refused call keeps what the model sent (`arguments_sent`, at most twenty
  keys, long strings clipped) and the trace shows it under *Arguments the model
  sent (refused, so not run with these)*;
- the refusal names each argument and how to write it (*Tool arguments must be
  strings. “size” was sent as a number (25). Send every argument as a JSON
  string, for example "size": "25".*), and for an argument the tool does not
  take, which ones it does (*“limit” is not an argument of reference_summary,
  which takes no arguments.*).

Nothing is converted on the model's behalf: a call that is refused stays
refused, and the model fixes it in its next turn.

## Reasoning effort for MiniMax models

MiniMax's models decide for themselves how long to think before they answer, and
on their default they think the longest. **Reasoning effort** under Model
settings lets you ask for less. It appears for **MiniMax · Global** and
**MiniMax · China** and for no other provider, and has six choices:

| Choice | What is sent |
| --- | --- |
| Provider default | nothing — the model thinks at its own default, `max` for MiniMax-M4 |
| Low · Medium · High · Extra high · Max | `reasoning_effort` with `low`, `medium`, `high`, `xhigh` or `max` |

Thinking cannot be turned off on these models, so there is no *off* choice and
**Low** is the shortest. A lower level answers sooner, which is the way
through when a request goes quiet for 120 s and is ended
([above](#how-long-a-request-may-take)): the notice then ends with one sentence
that names this setting, the level now in force and where to change it, for the
models MiniMax documents it for (`MiniMax-M4`, `MiniMax-M4-Highspeed`,
`MiniMax-M3.1-Flash`) and not once the level is already **Low**. The same
sentence closes a reply that stopped on a long think (*the stream ended before
the model finished*, *finished without writing an answer*, *never closed its
`<think>` block*). Send the question again at a lower level; the setting is
yours, so nothing changes it for you.

- **A level is not a different model.** Changing it keeps the conversation, and
  asks the next reply to verify the setting again. Changing the model, the URL
  or the format still starts a new conversation.
- **The two MiniMax hosts are one API**, so a level chosen for one carries to
  the other. Switching to any other provider, or changing the run mode, starts
  again from Provider default, and a level never travels with a provider that
  has none.
- **A model MiniMax does not document it for** (say, `MiniMax-M3` or a name you
  typed) still gets what you chose — the page does not take a choice away — and
  says under the field that the setting may be ignored or refused. A refusal is
  reported in the trace like any other adaptation: a gateway that does not know
  the field has it dropped and the run says so, and a refusal about the value
  itself is shown as it stands. A dropped level is not remembered, so the next
  run asks again and says again.
- **It is recorded.** The reply's model line reads *minimax · MiniMax-M4 ·
  effort low*, and the downloaded transcript carries `reasoning_effort` beside
  `provider`; with Provider default neither appears. It is not a secret and is
  part of what answered.
- **Templates** save and export it as `reasoning_effort` only when you chose
  one, and stay version 2, so a template that sets none reads exactly as before
  and an older copy of the page can still import it. Import refuses a level the
  page does not offer, and a level for a provider that has none.
- **Python backend.** The level goes in the request's `model_config`, but only
  once the backend says it takes one: `/api/health` lists
  `reasoning_effort_levels`, and a backend that predates the setting would
  refuse a field it does not know. Until then the field is disabled, with the
  reason beside it, and nothing is sent. The backend's own default model takes
  its level from `EAGENT_REASONING_EFFORT`, and the command line from
  `model ask --reasoning-effort`.

Documented from MiniMax's model-comparison and text-generation guides, read on
2026-12-19. No request carrying the setting has been made to the real service
from this project's environment, so what is verified here is that the field is
sent as documented, only when chosen, and that each refusal is handled as
described; that a lower level resolves a particular silence is MiniMax's
documented behaviour, not something observed here.

## When a reply holds no answer

Some replies finish without a single character of answer: a reasoning model
spends its whole turn thinking, a gateway closes the connection part-way
through, or the model answers through the provider's own tool-call channel
instead of writing the agent's JSON. Earlier versions reported all of these as
the same sentence — *The provider reply holds no final message content* — which
says that something is missing and nothing about what arrived. The page now
reads what the reply carried and says so.

**What is recorded.** Every provider turn in the transcript carries a
`provider_reply` object, and a failed turn keeps it beside `provider_error`
(open answers record the same object at the top level of the transcript):

| Field | Meaning |
| --- | --- |
| `http_status`, `content_type` | what the service answered with |
| `streamed`, `elapsed_ms` | whether it was read as a stream, and for how long |
| `events`, `body_chars` | stream events read, and the characters of body |
| `answer_chars`, `thinking_chars` | characters of answer and of reasoning, counted separately |
| `finish_reason`, `end_marker` | how the model said it finished, and whether the `[DONE]` / `message_stop` marker arrived |
| `tool_calls`, `read_as_tool_calls` | native tool calls the reply carried, and how many were read as the agent's own |
| `read_as_text_calls` | calls the reply wrote out as text, read as the agent's own |
| `answer_head` | for a reply that is not the agent's JSON, its first 400 characters |
| `unreadable_events` | stream events that were not JSON, when there were any |
| `excerpt` | the first (and, for a long reply, last) 400 characters of what arrived, with the key redacted |

For a failed turn the Trace view prints the counts under the provider error —
*What the reply carried: 3,120 stream events · 41,203 characters of reasoning ·
0 of answer · no finish reason · no end-of-stream marker · 96.2 s.* — so the
next report says what the provider sent instead of leaving it to be guessed.
A request ended for silence, or for exceeding the size ceiling, says the same
about what had arrived before it was ended.

**What each case now says.**

- **The stream ended before the model finished** — no finish reason and no
  end-of-stream marker. Nobody ended that reply; the connection was closed on
  it, usually by a gateway or proxy on a long reasoning turn. The message says
  how much had arrived and how long it took, and, when the last event was cut
  in the middle, how many events could not be read as JSON. A body that stops
  inside a multi-byte character — Chinese reasoning is three bytes a character —
  is read this way too, rather than failing in the browser's text decoder.
- **The connection was lost while the reply was arriving** — the browser's
  network layer failed under the reader. Browsers report that as one bare word
  (*network error*, *Load failed*) whatever had been read; the page quotes it,
  says the reply is incomplete and was discarded, and says how many events and
  characters of reasoning and answer had arrived first. Cancel and the silence
  timer are still reported as themselves, never as a lost connection.
- **The model finished with reasoning and no answer** — a finish reason of
  `stop` and thinking characters but no answer characters. The message reports
  the reasoning it spent. **Reasoning is never promoted to an answer**: it is
  the model's working, not a reply the evidence checks ever saw.
- **An unclosed `<think>` block** — everything after it is reasoning.
- **The provider's content filter stopped the reply** (`content_filter`).
- **The stream carried a terminator and nothing else.**

The page does **not** retry an empty reply on its own: the contract for every
provider client is that nothing is sent again silently, and a second
multi-minute request is the user's decision. Send the question again, or choose
a model or a setting that thinks for less time. For MiniMax that setting is
[Reasoning effort](#reasoning-effort-for-minimax-models): MiniMax documents M4
as a model that always thinks, with a default reasoning effort of `max`, so it
is the case this matters most for.

**A model that calls a tool the provider's way.** The agent describes its tools
in the system prompt as `name`, `description` and `parameters` — which is
exactly how a function definition looks — so a model trained to call functions
may answer with a native tool call (`finish_reason: "tool_calls"`) instead of
the agent's JSON, often after a sentence saying what it is about to do. When a
reply carries such a call, the page reads the call as the agent's own tool-call
turn and runs it through the same registry with the same argument checks:

- **text in the agent's own format wins.** If the text is the agent's JSON, JSON
  in a code fence, or calls written out as text (below), it is the reply and a
  native call beside it is not added to it;
- **any other text beside a call is not an answer**, because the model is
  waiting for the call's result. The call is the reply, and the text is kept,
  word for word, as that turn's `reasoning`. It meets the numeric guard like any
  reasoning, and a refused reply's calls are not run. The turn records
  `provider_reply.text_beside_calls` (how many characters), and the run's notice
  says the text was kept and not taken for the answer. Before this, such a reply
  was read as the text alone and failed as *malformed JSON in the agent protocol*
  while its calls were thrown away — a question in Chinese about
  glycosyltransferases did exactly that, with a 94-character preface, four calls
  and 3,668 characters of reasoning;
- a request that offers no tools (the open answer) has no call to read, so its
  text is the reply as before;
- an unknown tool is refused by the registry like any other;
- arguments that are not a JSON object, or a call without a name, stop the run
  and name the tool — nothing is filled in, and an empty argument string means
  *no arguments*;
- the open answer (**Ask without evidence**) offers no tools, so it refuses to
  run one and says why;
- the run's notice says the call arrived through the provider's own channel.

Both wire formats are read: OpenAI-style `tool_calls` (streamed in pieces by
index, or whole in a JSON body) and Anthropic `tool_use` blocks.

**A tool call written out as text.** A model offered no provider tools may
also write a call out itself, a tool's name and then its arguments:

```
calculate
{"expression":"20/22*100"}
calculate
{"expression":"22/22*100"}
```

It is read as the agent's own tool-call turn, through the same registry and the
same argument checks, only when the whole reply (a code fence around it aside)
is such calls, every name is a tool that was offered and every set of arguments
is a JSON object. The run's notice says that the calls were read this way.
Anything else is not guessed at, and is a reply the agent cannot read.

**A reply the agent cannot read** is one that is not the agent's JSON, such as
prose, a truncated object or unknown fields. While a turn is left, it is
discarded (nothing in it is run or shown) and the model is told what was wrong,
shown its own reply (the first 4,000 characters) and asked to answer again.
This shares one budget of two corrections per run with the numeric guard (next
section). Each correction is one more request to the model, so it counts against
your 道乃久 or API quota. The transcript keeps the failed turn (`turns[].protocol_error`, with
`provider_reply.answer_head` and what was sent in `turns[].correction`), counts
them in `format_corrections`, and the caveat says so. A run that ends this way
is reported as *Reply not readable*, not as a problem with the settings: the
model did answer. The Python backend does the same, with the same wording.

**What the notice shows.** The failure notice quotes how that reply began — the
first 240 characters of the 400 the transcript keeps on the failed turn
(`provider_reply.answer_head`) — so a pasted notice says what the model wrote
without the transcript. A model that is asked again and writes the same thing is
quoted once, and the later turns say they began the same way.

**What else the reader does.** It reads the last line of a stream even when the
service sends no trailing newline; it does not count a closing whole-message
summary on top of the deltas it repeats; and it reads `content` given as an
array of typed parts (`thinking` parts are reasoning, not answer).

## How a number is checked, and what happens when it is refused

A number with a unit in the model's answer is accepted only when a citation
copied from the `cite` of a tool result follows it, and only when the number is
what that result holds at the citation's `field`. The guard refuses the whole
reply otherwise, and it says which citation and which number failed.

**A field is a path, and it is written one way.** The keys from the top of the
result joined by dots, and a list item by its number: `cofactor_rscc`,
`entries.2.pdb_id`, `ligand_rscc.0`. A citation ends at the first `]`, so an
item written `entries[2]` could never be carried inside one. The stored
results and every result computed in the browser are named with dots only, and
a bracket in a citation is told so in the message. Nothing goes in front of the
path: `model.ligands.0.residue` is not `ligands.0.residue`.

**A part of a result can be cited whole.** `field=ligands` points at the
list, which is right for a claim that is not a number. A number cited to a part
is accepted only when that part holds a single number; when it holds several,
the message counts them and asks for the one the number came from.

**A number written in a sentence is checked as a quotation.** A few results carry
a sentence with a number in it (why a structure was selected, what an angle
means). Citing that sentence's field backs a number only when the sentence
writes it: the same value, to no more decimal places than the sentence gives,
with the unit it was written with, and never as a zero (a zero concentration is
a detection limit, and no sentence about one is a measurement). Digits inside a name
(`Ser148`, `6ZZO`, `2a`) are not numbers, a hyphen is a minus only when it stands
alone before the digits, and a range writes its unit once (`105-107 degrees`).

**A value the reference withholds backs nothing.** A field that is null in the
reference is "withheld", and no number can be cited to it.

**A refusal says what to write instead.** Each problem names the citation it is
about (artifact, row, field) and what to do: the nearest field names the row
has (*did you mean “ligands.0.residue”?*), the digest that belongs to the row, or
the rows an artifact has. A suggestion is only ever words in a message. The
agent never rewrites an answer on a guess about what was meant.

**A refused reply is handed back, twice at most.** The agent does not stop at a
refusal while a correction is left (replies it cannot read, and replies that ask
for tools after the agent said none could run, share this budget, see above and
[below](#how-many-turns-and-tool-calls-a-run-may-take)). It discards the reply (a tool call in it is
not run, and nothing in it is shown or kept as the answer), sends the model the
guard's own findings (at most twelve, each at most 400 characters, with a count
of the rest) and asks it to answer again. The new reply is checked from
scratch. A correction is one more request to the model, and there are at most
two per run. A model still refused after that ends the run
with the guard's findings and the number of corrections made; the refused
reply is never served as the answer. Your API key is never part of what is
sent back.

What you see and what is recorded:

- The progress line says so while it happens: *… agent turn 2 · correcting the
  refused reply, 1 of 2*, on every line of that request.
- The trace shows each refused turn with the guard's findings and a notice,
  *The agent discarded that reply, sent the model these findings and asked it to
  answer again (correction 1 of 2).* A turn refused for the same findings as the
  one before says so (*The same findings as on turn 1*) instead of listing them
  again; the transcript keeps every list.
- A run that ends because the reply was never accepted is reported as *Reply
  not accepted*, not as a failed model request: the model did answer, so the
  connection and the settings are not what to check. The message lists what
  failed, and the question stays in the box to be sent again.
- The transcript keeps every refused reply (`turns[].guard.refused`) and what
  was sent back (`turns[].correction`), counts them in `guard_corrections`
  (present only when there was one), and records the limit in
  `limits.max_corrections`.
- The caveat under a corrected answer says that the guard refused an earlier
  reply, so a corrected answer never reads as if it had been right the first
  time. The answer shown passed the same guard, unchanged.
- The Python backend does the same (`LoopLimits.max_corrections`, default 2;
  0 stops at the first refusal), with the same wording.

## Ask without evidence: a labelled open answer

The evidence tools answer from the published bundle and refuse what the bundle
does not hold. Ask for a carbonyltransferase from the gut microbiota and
**Send question** will tell you, correctly, that the bundle covers
ketoreductases and holds no such enzyme. That is the right answer about the
evidence and a useless one for designing anything.

**Ask without evidence**, beside Send, puts the question to your selected model
**alone**:

- **One request, no tool loop.** The reference bundle is never opened — it is
  not even fetched — no tool is offered, and the model has nothing of this
  project's data to read. It therefore works even when the bundle cannot be
  downloaded.
- **No citation or numeric check.** The guard that refuses an uncited quantity
  in evidence mode does not run here. It is not waived: there is nothing for it
  to check the answer against, because no bundle reading went into it.
- **Said in the answer, not only in the small print.** The message is headed
  `OPEN ANSWER · NOT EVIDENCE-BACKED`, its rail and label are amber rather than
  green, and the notice under it reads *This answer is not evidence-backed … so
  every number, sequence, accession, organism and reference in it is unverified
  here and may be wrong.* The transcript records
  `execution: "browser-open"`, `evidence_backed: false`, `tools_offered: []` and
  a `citation_guard` field that says in words that no check was run.
- **It cannot contaminate a sourced answer.** An open answer enters the
  conversation prefixed `[open answer — the model's own knowledge, not E-Agent
  evidence]`, and a later evidence-mode request tells the model what that mark
  means: *nothing in it may be cited or treated as established.*
- **The model is asked to mark its own uncertainty too.** Its instructions
  require it to say, in the same sentence as any number, accession, organism or
  PDB ID, how sure it is and that the value is unverified here — but the page
  does not rely on that. The separation above holds whatever the model writes.

It is also the quickest way to prove your API key and model name work at all:
`completion_verified` is true when the selected API really answered, while
`evidence_backed` stays false.

For anything that has to be sourced, ask the same question with **Send
question**.

## Run in browser: compute without a model

**Run in browser**, beside Send, answers from the stored reference tools
**without any model or API key** (after the evidence bundle has loaded), so it
works when the API cannot be reached. It makes no network request, unless the
question asks to see a structure in 3D: that one download is described in
[See a structure in 3D](#see-a-structure-in-3d). After a failed model request
the failure notice offers the same action for the same question.

It is a lookup, not a language model. It matches ids and words in the question to
the same read-only tools a model is offered, runs them in this browser, and shows
each tool's reason for running and its stored record exactly as returned, with
its citation, withheld values and limits; nothing is interpreted or summarized.
It understands:

| Ask for | Example | Tool |
| --- | --- | --- |
| an audited structure | `inspect 6ZZO` | `structure_entry` |
| the structure list | `list the audited structures` | `list_structure_entries` |
| a kinetic record or tier | `kinetic records in the core tier`, `what is in the sensitivity tier?` | `kinetic_record`, `list_kinetic_records` |
| ortholog activity | `Ssal-KRED activity on 2a` | `activity_endpoint`, `activity_summary`, `list_activity_constructs` |
| independence of the sets | `how independent are the orthologs?` | `activity_independence_groups`, `reference_summary` |
| the verdicts | `audit verdict`, `overview`, `are the numbers verified?` | `audit_verdict`, `reference_summary`, `source_verification` |
| arithmetic | `calculate (2.5 + 3.5) * 4` | `calculate` |
| a structure in 3D | `show 6ZZO in 3D`, `show 6ZZP in 3D, conformer B` | `structure_view` |
| two sequences (one-letter code, 8 or more residues, 12 if written in lower case) | `align MKTAYIAKQR with MKTAYLAKQR` | `align_sequences` (compute) |
| a sequence distance | `hamming distance between …` | `sequence_distance` (compute) |
| substitutions on a sequence | `check K2A and Y9F on MKTAYIAKQR` | `variant_check` (compute) |
| an interval on a count | `Wilson interval for 7 of 20 poses at 99% confidence`, `95% CI for 3 successes in 12 trials` | `wilson_interval` (compute) |
| coordinates | `distance between 0,0,0 and 3,4,0` | `geometry_measure` (compute) |
| what a task still lacks | `what is unresolved for KRED_PILOT_001` | `task_gate_report` (compute) |
| what runs in a browser | `which pipeline steps can run in a browser?` | `pipeline_catalog` (compute) |
| the controller on a task | `run KRED_PILOT_001 through the pipeline` | `run_pipeline` (compute) |

The rows marked *compute* need the compute engine to be running.

### How a question is read

Each of these is a match against the exported tool data, so every id it offers
is an id this bundle actually holds.

- **An id as you write it.** Case and separators are ignored while matching, so
  `ssal-kred on 2a` and `SSAL_KRED on 2A` reach the same endpoint, and the
  longest id in the text wins: `6ZZO_PaHBDH_AAE` is that kinetic record, not the
  entry `6ZZO` inside its name. Where two real ids differ only in punctuation —
  this data holds both `Ort-RDM-11` and `Ort-RDM-1_1`, nine such pairs in all —
  nothing is guessed: it names the candidates and asks for one of them exactly.
  A *call* that writes an id loosely is refused the same way, and told the
  spelling this data uses; no id is ever substituted for you.
- **A substitution instead of an id.** `tell me about the E145S substitution`
  finds the records named for it. A code carried by more than four records says
  how many there are and asks which.
- **The words used at the bench.** Turnover, kcat/KM, catalytic efficiency, ee,
  conversion, selectivity, detection limit, substrate scope, provenance, “does
  it work on 4a”, “are these numbers trustworthy” and “which entry has the best
  resolution” each reach the tool that holds the answer. “The active site of
  1IPF” is a question about a structure, not about measured activity.
- **Sequences and counts as they are pasted.** One-letter code written in lower
  case is read as residues — 12 or more of them, so ordinary prose is not
  mistaken for a sequence — and the tool's reason says that is how it was read.
  `3 successes in 12 trials` is the same question as `3/12`.
- **Asking to see something.** `display 6ZZS`, `what does 6ZZP look like` and
  `which residues line the pocket of 6ZZO` open the 3D view of the named entry.
- **Asking what it can do.** `what can you do?` or `help` answers with what is
  stored, using real ids from this bundle, rather than nothing.
- **A question with no single tool behind it.** *Which construct is best* is
  answered with the measured endpoints and with how few independent groups the
  soluble orthologs form, together with the reason nothing here ranks
  constructs by one number: the axes carry different units, and this project
  holds no calibration that maps a weighted total onto the probability that an
  enzyme turns over a substrate. *Which entry has the best resolution* lists the
  entries with the resolution printed for each, and says that nothing here
  orders them and that a finer resolution does not by itself make an entry the
  right one for a measurement.

When it cannot place a question it says so and shows examples with real ids,
rather than guessing a tool. A run makes at most 8 lookups and says when it
clipped. A local run is **not a model completion**: it never changes the chat
status to *Chat ready* and is not added to the history a model later sees.

What this is not: these tools are small lookups, arithmetic and bounded
computations that run on the CPU. Structure prediction, docking, sequence search
and inverse folding are not in the browser; they remain the CLI's adapter seams,
which fail loudly when the external program is absent.

## Optional: connect a Python backend

GitHub Pages hosts the HTML, CSS and JavaScript. It does not run Python servers
([GitHub Pages documentation](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages)).
The repository includes a [Render Blueprint](../render.yaml) to host the Python
agent. Deployment does not require a provider API key: you can enter one in the
chat's **Model settings** for each session.

1. Open **[Deploy the E-Agent backend on Render](https://render.com/deploy?repo=https://github.com/psknlr/E-Agent)**
   and connect this repository. The Blueprint selects the free web-service plan;
   review the displayed plan when creating it.
2. Wait for deployment, then copy the service's public HTTPS URL. In Render's
   environment settings, copy the generated `EAGENT_CHAT_TOKEN`.
3. On the GitHub Pages site, select **Python backend**. Enter that **Backend URL**
   and **Backend access token** under Agent connection, then connect.
4. Under **Model settings**, select MiniMax, OpenAI / GPT, Anthropic / Claude, or
   Custom endpoint. Enter your **API key**, exact **Model name**, and full
   **API URL**. Every model name and URL is editable. Custom endpoint also lets
   you select OpenAI Chat Completions or Anthropic Messages as the API format.
5. Send a question. A connected backend has not yet verified these credentials
   or this model. The status changes after your selected model actually answers.

The built-in endpoint presets are:

| Provider | API URL | API format |
| --- | --- | --- |
| MiniMax · Global | `https://api.minimax.io/v1/chat/completions`, model `MiniMax-M4` | OpenAI Chat Completions |
| MiniMax · China | `https://api.minimax.cn/v1/chat/completions`, model `MiniMax-M4` | OpenAI Chat Completions |
| OpenAI / GPT | `https://api.openai.com/v1/chat/completions` | OpenAI Chat Completions |
| Anthropic / Claude | `https://api.anthropic.com/v1/messages` | Anthropic Messages |
| Custom endpoint | Your full endpoint URL | Either supported format |

**Both MiniMax hosts are first-class choices, and both were checked.** MiniMax
publishes one OpenAPI document per host; read on 2026-12-18 they carry the same
path (`/v1/chat/completions`), the same bearer scheme, no `GroupId` parameter
and the same model list, so the two presets send the same request
(`reasoning_split` and `<think>` removal) and differ only in the host. From
this project's environment on 2026-12-18, an unauthenticated POST to
`api.minimax.io` and to `api.minimax.cn` each returned HTTP 401 from MiniMax
itself, and a CORS preflight from the `https://psknlr.github.io` origin was
answered by both with `access-control-allow-origin: *` and permission for
`Authorization` and `Content-Type`. Neither host has been called with a real
key here, so model availability on *your* account is still yours to confirm;
**Test connection** reports what your own browser can reach.

**Which host your key belongs to.** A key is issued per platform. A Global key
does not authenticate against `api.minimax.cn`, nor a China key against
`api.minimax.io`, and either mismatch comes back as the platform's own 401,
which the page shows verbatim. If you signed up at `platform.minimax.io`,
select **MiniMax · Global**; at `platform.minimax.cn`, select
**MiniMax · China**. Customers elsewhere in Asia — Singapore, Vietnam and the
rest — are Global-platform customers: MiniMax documents these two hosts and no
other, so there is no third regional endpoint to choose. If your own account
page names a host not listed here, type it into **API URL**; a bare base URL is
completed to the chat path for you.

The preset model names come from MiniMax's documents rather than from memory,
because a preset naming a retired model fails on your first question. Every
model name stays editable.

Use a model name available to your account and endpoint. See the official
[MiniMax](https://platform.minimax.io/docs/api-reference/text-chat-openai),
[OpenAI](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create),
and [Anthropic](https://platform.claude.com/docs/en/api/messages/create) references
for the corresponding formats. Other providers work when their endpoint accepts
one of these formats. Hosted backends require public HTTPS API endpoints; a
backend running on your own computer can also call a loopback local API.

**Reusable templates** can be saved in your browser, exported as JSON, and
imported later. They contain the execution mode, provider, API format, model name
and API URL, and, for MiniMax, the reasoning effort if you chose one
([above](#reasoning-effort-for-minimax-models)). Version-one templates remain
importable in Python backend mode.
API keys and backend tokens are excluded; enter the API key again after loading
a template or reloading the page. Imported files containing secret fields are
rejected.

The access token and provider API key are retained only in page memory and must
be re-entered after reloading. The backend URL and non-secret templates may be
saved in the browser. Each chat request sends your provider key to your chosen
E-Agent backend in Python backend mode, which uses it to call your API URL for
that run. Browser mode sends it directly to the API. Use a backend
and API endpoint you trust. The backend does not save the request's key or
conversation. Your question, history and tool results are sent to your selected
model provider. Download the run's
transcript from the chat if you want to keep the tool evidence.

To prefill the backend URL for all visitors, set the repository **Actions
variable** `EAGENT_BACKEND_URL` to the HTTPS service URL, then rerun the
`Deploy E-Agent chat to GitHub Pages` workflow. Only this public URL enters the
static build. Do not put secrets in a GitHub variable or `web/config.json`.

Render's [Blueprint reference](https://render.com/docs/blueprint-spec) explains
the generated access token and secret input. Free instances may sleep when idle;
if the first connection takes time, wait for the backend to wake and retry.

## Run on your own computer

From a checkout of this repository:

```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -e .
export EAGENT_PROVIDER=minimax
export EAGENT_MODEL=MiniMax-M4
python -m eagent.web --host 127.0.0.1 --port 8787
```

Open **http://127.0.0.1:8787/** to use the same chat interface. A local loopback
server can run without an access token. Select Python backend mode and enter the
provider key, model name and API URL in Model settings. The same locally served
page also supports Browser + API mode. For hosted use, the server requires
`EAGENT_CHAT_TOKEN` and an HTTPS host or reverse proxy. The allowed browser
origin defaults to `https://psknlr.github.io`; override
`EAGENT_ALLOWED_ORIGINS` with a comma-separated list when hosting a different
frontend. Add only origins you operate.

To use the MiniMax China platform as the server default, set
`EAGENT_PROVIDER=minimax_cn` and `MINIMAX_API_KEY` to the key your account has
for that host. `minimax_cn` is a provider of its own on every path — the
browser, a request-supplied configuration, the server default and
`eagent model ask --provider minimax_cn` — so no base-URL override is needed;
`EAGENT_MINIMAX_CN_BASE_URL` can still move it if your account is served from
somewhere else.

Alternatively, select **Server default** to use credentials configured on the
backend. Set `EAGENT_PROVIDER`, `EAGENT_MODEL`, and the matching environment
variable (`MINIMAX_API_KEY`, `OPENAI_API_KEY`, or `ANTHROPIC_API_KEY`); provider
base URL overrides are described in [MODELS.md](MODELS.md). Request settings
never replace these server defaults or borrow their keys.

For a MiniMax server default, `EAGENT_REASONING_EFFORT` (`low`, `medium`,
`high`, `xhigh` or `max`) sets how long the model thinks; left out, nothing is
sent and the model thinks at its own default
([above](#reasoning-effort-for-minimax-models)). A value outside the five, or a
level for a provider that is not MiniMax, is reported by `/api/health` as the
reason the server's own model is not ready, and does not affect a chat that
brings its own model settings.

## Host it on your own domain

The `web/` directory is a self-contained static site, so it can be served from
any host and any domain, not only this project's GitHub Pages. To publish it at
a custom domain such as `enzyme.impf.ai`, build a portable copy with
`python scripts/export_site.py --out dist/site` (add `--cname <domain>` for
GitHub/Cloudflare Pages, or `--backend-url <https url>` to pin a Python
backend), upload the result, and add one DNS record. The copy includes the
compute engine (about 20 MB; build it first with `python scripts/build_engine.py`,
or pass `--without-engine`). To lead a domain to the existing site instead of
hosting a copy, `python scripts/export_site.py --redirect-to
https://psknlr.github.io/E-Agent/ --out dist/redirect` writes only the redirect.
For `enzyme.impf.ai` the repository can also deploy itself: a Cloudflare Worker
(`cloud/site`) carries the exported site and `.github/workflows/enzyme.yml`
deploys it on every push to `main`, then checks the live address against the
export (`scripts/check_live_site.py`). The exact steps for each way, including
the two repository secrets that one needs and the per-host DNS steps for the
others, are in [`DEPLOY_ENZYME_IMPF.md`](DEPLOY_ENZYME_IMPF.md). Browser + API mode
needs no backend; provider CORS still applies from the new origin.

## A tab that is older than the site

The page is one long-lived tab: its scripts are loaded once and run until the tab
is closed. A tab opened before a fix was deployed therefore keeps running the code
that had the bug, and what it reports — an error, a transcript — describes a build
that is no longer served. A report of the same failure, minutes after the fix went
live, looks exactly like the fix not working. Every script is loaded with a `?v=`
token that changes with the build, and the page uses it three ways:

- **Every transcript names the build that showed it**: `page_build`, right after
  `question` and `provider`, in the *Full transcript* view and in the download. A
  report can say which code it came from.
- **A tab that is older than the site says so.** When a tab comes to the front
  (at most once in five minutes), and a few seconds after it loads, the page asks
  the site for its own page — same origin, uncached, no credentials, no query — and
  reads the token of `app.js`. If it differs from the one this tab was loaded with,
  a banner above the message box names both builds and offers **Reload**. Nothing
  reloads on its own, so a question being typed is never lost.
- **A failed request looks at once**, not from an earlier check, and when the tab
  is older it says so under the failure message: *this tab is running build X of the
  page, and the site now serves build Y; what failed above may already be fixed in
  it: reload the page and send the question again.*

A site the page cannot read — offline, or a copy of the page with no tokens — says
nothing either way, and nothing waits on the check for more than three seconds.
The comparison is by token, so it says the builds are *different*, not which is
newer. Python-backend mode serves the same page and behaves the same.

## Status comes from the active runtime

- **Browser tools loaded:** local tools have loaded; complete your model settings
  before sending a question.
- **Not connected:** Python backend mode has no connected backend.
- **Backend unavailable:** a connection or request failed.
- **Needs configuration:** the backend responds, but the selected model settings
  or reference loaders are not ready.
- **Ready to verify:** the actual agent and tools are available and the selected
  settings are complete; send a question to verify the API credentials and model.
- **Model request failed:** the API or backend responded, but the model request failed;
  check Model settings and retry.
- **Chat ready:** the active configuration has completed a successful model request.

**Run in browser** and **Test connection** never change this status: a local
lookup is not a model completion, and a connection test never carries your key.

The **Compute engine** card has its own status: *OFF* (found, not started),
*STARTING*, *CHECKING* (up, comparing its agents with this page's catalog),
*RUNNING*, *MISMATCH* (up, but not the agents this page was published with, so
not offered), *FAILED*, *NOT PUBLISHED* (this site has no engine files),
*UNSUPPORTED* (no WebAssembly or workers) and *NO CATALOG*. It never changes the
chat status either.

For Python backend mode, `GET /api/health` reports configuration, actual registered tools and
`runtime_ready` and `completion_verified`. The default completion flag concerns
only Server default; a DIY configuration is verified by its own chat response.
Health checks do not spend tokens to check a model. A provider
failure, citation refusal or loop limit is visible in the run transcript; a
partial answer is not silently presented as a completed run.

## Verify

```sh
python -m pip install -e '.[dev]'
python -m pytest tests/test_web.py tests/test_request_client.py tests/test_providers.py tests/test_toolloop.py tests/test_browser_bundle.py tests/test_engine.py tests/test_build_engine.py tests/test_export_site.py tests/test_numeric_guard.py tests/test_robustness.py -q
for script in web/*.js; do node --check "$script"; done
python scripts/build_browser_bundle.py --check
node --test tests/browser-*.test.cjs
python scripts/build_engine.py && python scripts/build_engine.py --check
EAGENT_REQUIRE_ENGINE=1 node --test tests/engine-*.test.cjs
```

The last two lines build the compute engine from its pinned downloads and run
the real WebAssembly runtime against native Python; they need network access to
the npm registry and PyPI once (downloads are cached in `.cache/engine`).

Automated provider tests simulate HTTP completions. A live model completion
requires a valid key and reachable API endpoint; passing these tests alone does
not prove that your account can use the selected model.
