# Model providers and the read-only analysis console

Two separate things live here, and the difference matters:

1. **The planner** (`harness/planner.py`) is where a model can influence what a
   run does. It has its own guards, its own approvals, and it is covered in
   `docs/ARCHITECTURE.md`.
2. **The analysis console** (`harness/toolloop.py`) is this document. A model
   reads the finished reference set through the project's own loaders and
   answers a question about it. It cannot change anything.

## Why a model reads through the loaders and not the CSVs

The reference set is a few thousand numbers with a rule attached to most of
them: this `Km` is a bound, that zero is a detection limit, these two entries
are one lineage, this `ND` is not a zero. The CSVs carry the numbers; the
loaders carry the rules. So the tools a model is given are
`eagent.eval.kred_reference` and `eagent.eval.kred_activity`, which refuse a
withheld quantity and say why, in the same words a person would get:

```
$ eagent model ask "What is the Km of PaHBDH H150N?" \
    --provider anthropic --model <id> --allow-network
```
```
  [refused] kinetic_record({"label_id": "PaHBDH_H150N_AAE_activity_only"})
      PaHBDH_H150N_AAE_activity_only: no km: the source gives only a bound
      (< 5400 mM); a bound is not a point estimate
```

A model given the CSV would have read `5400` and reported a Michaelis constant.

## The fence

| rule | how it is enforced |
|---|---|
| read-only | `ToolLoop.register` refuses any tool declaring `writes` or `reaches_network`. The shipped tools are closures over data loaded before the loop starts. |
| bounded | by time (`max_wall_seconds`, 900 s), by request size (`max_request_bytes`, 256 KiB: the oldest tool results are left out of what is sent, and the record keeps them), by bytes per result, and by a model that only repeats itself. The counts of turns and tool calls are `None` (no limit) unless a caller sets them. A bound that stops the tools does not end the run: the model is asked to answer from what it gathered and no tool runs for that reply. Each is a field of `LoopLimits` and each has a test. See [`WEB_CHAT.md`](WEB_CHAT.md#how-many-turns-and-tool-calls-a-run-may-take). |
| the model decides nothing | nothing in the module writes to the repository. The output is a transcript. |
| quantities stay sourced | the same `NumericGuard` the planner uses. With `--strict-citations` a reply containing an uncited or unbacked number is not served: the model is first told what the guard found and asked to answer again (`LoopLimits.max_corrections`, 2 by default, `--max-corrections` on the command; 0 stops at the first refusal), and a model still refused after that ends the run with the findings. Every refusal and correction is in the transcript. Every tool result carries the artifact key, data digest and row, so a model *can* cite properly. |
| the question leaves the machine | `--allow-network` is required, and the refusal says what is sent. |

## Providers

| provider | wire format | key variable | base URL (override) |
|---|---|---|---|
| `anthropic` | Messages API (system prompt is its own field) | `ANTHROPIC_API_KEY` | `https://api.anthropic.com` (`EAGENT_ANTHROPIC_BASE_URL`) |
| `openai` | chat completions (system prompt is the first message) | `OPENAI_API_KEY` | `https://api.openai.com/v1` (`EAGENT_OPENAI_BASE_URL`) |
| `minimax` | chat completions, at `chat/completions` | `MINIMAX_API_KEY` | `https://api.minimax.io/v1` (`EAGENT_MINIMAX_BASE_URL`) |
| `minimax_cn` | chat completions, at `chat/completions` | `MINIMAX_API_KEY` | `https://api.minimax.cn/v1` (`EAGENT_MINIMAX_CN_BASE_URL`) |

MiniMax's two platforms are two providers here rather than one provider with an
override to find, because a reader has to know which host their key belongs to
*before* the first question, and a note in a document is not a choice in a menu.
They are otherwise the same API: MiniMax publishes one OpenAPI document per
host, and read on 2026-12-18 both carry the same path, the same bearer scheme,
no `GroupId` parameter and the same model list —
`MiniMax-M4`, `MiniMax-M4-Highspeed`, `MiniMax-M3.1-Flash`, `MiniMax-M3` — so
the two specs differ only in `base_url` and `base_url_env`. A key is issued per
platform: a Global key does not authenticate against `api.minimax.cn`, and the
refusal says so rather than being retried elsewhere. Customers in Singapore,
Vietnam and elsewhere in Asia use the Global platform; MiniMax documents no
third regional host.

`OpenAIChatClient` is one client with a configurable base URL, so any service
speaking the chat-completions format — a different vendor, a self-hosted model
— is a configuration change and not a new class:

```
export EAGENT_OPENAI_BASE_URL=http://127.0.0.1:8000/v1
export OPENAI_API_KEY=whatever-the-local-server-wants
eagent model ask "..." --provider openai --model local-model --allow-network
```

### Keys

Read from the environment at call time. Never stored on the object, never in an
exception, a URL, a transcript or an audit file; `redact()` is applied to
anything derived from a provider's own error body, and a test asserts the key
does not appear in any of those. There is no configuration file for keys and
nothing in this repository writes one.

A provider with no key **refuses**. It does not fall back to another provider,
because a run whose answer depends on which key happened to be set is not
reproducible.

### What has actually been established

`eagent model providers` prints this, and the distinction is the same one the
connector layer makes between a verified route and a verified request shape:

* **The route answers.** Each provider was sent one unauthenticated request —
  `anthropic`, `openai` and `minimax` on 2026-10-09, `minimax_cn` on
  2026-12-18 — and replied with **its own** structured authentication error:
  Anthropic's `authentication_error`, OpenAI's Bearer instruction, and on both
  MiniMax hosts an `authorized_error` naming the Authorization header on the
  current endpoint. A CDN page or a login wall produces none of
  those, so the host, the path and the request parsing are the real API.
  `eagent model providers --probe --allow-network` re-runs that check.
* **No request shape is verified.** No provider credential existed in the
  environment this was written in, so **not one real completion has been
  requested from any provider.** Every request body is written from the
  published reference and exercised against a fake opener.
  `shape_verified` is `False` for all four and is a field, not a footnote, so
  a run can record it.

Older MiniMax responses reported failures inside HTTP 200 using
`base_resp.status_code`; the client still checks that field. Both MiniMax
providers send `reasoning_split` so thinking text is separate from the harness
JSON answer, and strip any `<think>` block a regional endpoint embeds anyway,
following
[MiniMax's API reference](https://platform.minimax.io/docs/api-reference/text-chat-openai).

### The output limit

`OpenAIChatClient` sends **no** output limit unless one is passed to it. In the
chat-completions format the field is optional, so leaving it out lets the
selected model answer up to its own maximum; a number written in this
repository cannot know which model a run selected, and would truncate any model
that can say more. A cap that *is* passed is sent in the field the host
documents (`max_completion_tokens` for MiniMax, which deprecated `max_tokens`).

`AnthropicMessagesClient` must send one, so it opens at
`OPENING_OUTPUT_LIMIT` (8192) — an ask, not a claim. A model with a lower
ceiling states its number in a 400, and `adapt_request` lowers the field to
that number for this request and the ones after it. The same function supplies
a limit when a service requires the field its own format calls optional. Every
such change is recorded in `LLMClient.adaptations` and reaches the caller's
transcript: the contract is still that implementations must not retry
silently.

### How long a call may take

**Every provider request is streamed** (`stream: true` in both wire formats),
and the reason is the timeout rather than the display. `urllib` applies its
timeout to each socket read, not to the whole call: an unstreamed reply that
takes four minutes to generate is four minutes of silence on the socket and
raises, while the identical reply streamed keeps the socket busy throughout.
Streaming therefore turns the existing timeout into the bound it should always
have been — **silence, not duration** — and `PROVIDER_SILENCE_SECONDS` (120 s)
is what every client now uses.

`accumulate_stream` rebuilds the events as the single response object the
parsers already read, so nothing downstream had to learn about streaming:
MiniMax's `base_resp` check, a `length` finish, an Anthropic `max_tokens`
stop and the `<think>` strip all see the shape they always saw. Thinking is
read and discarded — MiniMax's `reasoning_content` and Anthropic's
`thinking_delta` are not the answer, and letting either through is the exact
mistake that separating them prevents. A body that carried no events at all is
a service that ignored `stream` and answered with one JSON object, and is
parsed as before. A service that refuses `stream` says so in a 400, and
`adapt_request` drops the field like any other extra and says what it cost.

The tool loop's own whole-run budget (`LoopLimits.max_wall_seconds`) is 900 s,
a bound on a runaway loop rather than on a model that takes its time. Past it
the loop stops running tools and asks the model for its answer. The browser port
uses the same two numbers for the same reasons
([`WEB_CHAT.md`](WEB_CHAT.md#how-long-a-request-may-take)).

### How long a model thinks

MiniMax's chat completions take one setting for how long a model reasons before
it answers: `reasoning_effort`, one of `low`, `medium`, `high`, `xhigh` and
`max`. MiniMax documents it for `MiniMax-M4`, `MiniMax-M4-Highspeed` and
`MiniMax-M3.1-Flash`; `MiniMax-M3` has no depth tuning. Left out, the model
thinks at `max`, the slowest level, and a model that thinks for longer than
`PROVIDER_SILENCE_SECONDS` without sending a byte is ended with no answer, so
the default is the level most likely to meet that limit. The levels, the default
and the three model names were read from MiniMax's model-comparison and
text-generation guides on 2026-12-19 and are kept in one place per language
(`REASONING_EFFORTS`, `EFFORT_DEFAULT`, `EFFORT_MODELS` in `harness/llm.py`;
the same three constants in `web/browser-agent.js`).

- **Where it is set.** The *Reasoning effort* field under Model settings
  ([`WEB_CHAT.md`](WEB_CHAT.md#reasoning-effort-for-minimax-models)); for the
  server's own default model, `EAGENT_REASONING_EFFORT`; for `model ask`,
  `--reasoning-effort`; in a chat request, the `reasoning_effort` key of
  `model_config`, the one field a payload may carry beyond the five it requires.
  Empty or absent is the provider's own default, and nothing is sent.
- **What is never sent.** `none` is not a level, and `thinking: {"type":
  "disabled"}` is never sent: MiniMax answers both with a 400 (*model
  "MiniMax-M4" requires adaptive thinking*), because thinking cannot be turned
  off on these models. The shortest think is `low`.
- **Who may have one.** Only a MiniMax provider. Any other provider is refused
  *before* a request (`LLMError` from `build_client`, `ValueError` from
  `RequestModelConfig.from_payload` and the client constructors), as is a level
  outside the five, and the usage error is said before a missing key is. The
  provider decides, not the model name: a MiniMax model behind another provider
  does not get a field that provider was never documented to take, and a model
  MiniMax does not list still gets the setting if one was asked for.
- **A gateway that does not know the field.** A 400 that names
  `reasoning_effort` has it dropped, and the change is reported in
  `adaptations` and the caveat like any other (*dropped reasoning_effort, which
  this model does not accept (it thinks at its own default depth)*). Unlike
  every other drop, **it is not remembered**: the setting still says what it
  said, so each run made without it has to say so itself. A 400 that is about
  the *value* — *must be one of …*, *invalid value*, *supported values are …* —
  is the model saying which levels it takes, not that it takes none, so it is
  raised as it stands; taking away a choice the user made, to get an answer
  they did not ask for, is the silent adjustment this project does not make.
- **What is said when it was too long.** A request ended for silence, and an
  empty reply with the shape of a long think (a stream closed on it, a finish
  on reasoning alone, a `<think>` block never closed), end with one sentence
  naming the setting, the level now in force and where to change it — for the
  three documented models, and not once the level is already `low`. For any
  other model or provider the generic advice stands. The sentence names the
  setting; it does not promise that a lower level will answer.
- **What is recorded.** `reasoning_effort` in the run's transcript, right after
  `provider`, and in a reply's `model_config` — only when one was chosen, so a
  run at the provider's default reads as it always did. A backend says it takes
  the setting before a page sends it (`reasoning_effort_levels` in
  `/api/health`), because a backend that predates it refuses a `model_config`
  with a field it does not know.

*Not observed.* This project's environment holds no MiniMax key, so no request
carrying the setting has been made to the real service. That a lower level
shortens a particular think is MiniMax's documented behaviour; what was
verified here is that the field is sent exactly as documented, only when
chosen, and that every refusal path above behaves as described against a
faithful mock.

### When a reply holds no answer

A reply can finish without a character of answer: the model spent its turn on
reasoning, the connection was closed part-way through a long stream, or the
model called a tool through the provider's own channel instead of writing the
agent's JSON. All three used to surface as the same sentence, *the reply holds
no final message content*. The clients now read what arrived and say which it
was; the browser port does the same
([`WEB_CHAT.md`](WEB_CHAT.md#when-a-reply-holds-no-answer)).

- **What is counted.** `accumulate_stream` returns the rebuilt response with an
  `eagent_reply` entry: events read, characters of answer and of reasoning
  (counted apart), the finish reason, whether an end marker (`[DONE]`,
  `message_stop`) arrived, native tool calls, and events that were not JSON.
  Every client keeps the latest as `last_reply`; `LLMError.reply` carries it on
  a failure together with a bounded, key-redacted excerpt of what arrived; the
  tool loop writes it into the transcript as `provider_reply` on each turn,
  failed or not.
- **What it says.** A stream with no finish reason and no end marker was closed
  on the model (*the stream ended before the model finished*, with how much had
  arrived and for how long); a finish with reasoning and no answer reports the
  reasoning it spent; an unclosed `<think>` block, a `content_filter` finish and
  a stream holding only its terminator each have their own sentence. The
  historic phrases (*the provider reply holds no message content*, *… no final
  message content*) still begin every one of them.
- **Reasoning is never the answer**, and an empty reply is **not retried
  silently**: the contract is unchanged, and a second long request is the
  caller's decision.
- **A native tool call is the agent's own call.** The system prompt lists the
  tools as `name`, `description` and `parameters`, which is how a function
  definition looks, so a model trained to call functions may answer with
  `tool_calls` (OpenAI wire format, streamed by index or whole) or a `tool_use`
  block (Anthropic), often after a sentence saying what it is about to do. That
  call becomes the agent's `{"tool_calls": [...]}` turn and runs through the
  same registry and argument checks, and the transcript says it arrived that
  way. Text in the agent's own format — its JSON, JSON in a fence, or calls
  written out as text — is the reply, and a native call beside it is not added.
  Any other text beside a call is not an answer (the model is waiting for the
  result), so it is kept, word for word, as that turn's `reasoning`, meets the
  numeric guard like any reasoning, and is recorded as
  `provider_reply.text_beside_calls`. This applies whenever the request offered
  tools (`llm.text_or_calls`); a request that offered none has no call to read,
  so its text is the reply. An unknown tool is refused by the registry,
  arguments that are not a JSON object or a call with no name stop the run and
  name the tool, and an empty argument string is *no arguments* — nothing is
  filled in. `llm.protocol_problem` is the one definition of a reply in the
  agent's JSON protocol, shared by the web wrapper that refuses a reply that is
  not one and the clients that tell it from text beside a call.
- **Other fixes in the same reader.** Content given as an array of typed parts
  is joined (thinking parts are reasoning); a closing whole-message event that
  repeats the deltas is not counted twice; and the stream is split at CRLF, CR
  and LF only — `str.splitlines()` also broke a line at U+2028, U+2029, NEL, FF
  and FS, which may appear inside a JSON string and turned a valid event into
  two unreadable halves.
- **A body that fails part-way is an `LLMError`, not a raw exception.**
  `http.client` raises `IncompleteRead` — which is not an `OSError` — when a
  chunked or sized body ends early, and it used to escape all three clients. It
  is now reported as *the connection closed while the reply was still arriving*,
  with the events and characters that had arrived (the exception keeps the bytes
  it read) and an excerpt on `LLMError.reply`; any other malformed HTTP exchange
  is named. A stream cut inside a multi-byte character is read as the stream
  that was cut rather than failing UTF-8 decoding, while a body that is not a
  stream is still read strictly.

## Web chat

[The GitHub Pages interface](https://psknlr.github.io/E-Agent/) connects to
`python -m eagent.web`, which executes this same console over the reference set.
The backend includes tool schemas in the system prompt so the model can
discover the actual readers. Read-only catalogs enumerate structure and activity
identifiers before individual records are requested. The web backend uses strict
citation checks and exposes the full tool transcript, including refusals. A reply
the guard refuses is handed back to the model, with what was wrong, up to twice
before the run gives up; the refused replies stay in the transcript and the
caveat says that the answer shown was corrected.

[WEB_CHAT.md](WEB_CHAT.md) describes backend hosting and connection settings.
The web settings also support request-scoped model configuration: select
MiniMax, OpenAI/GPT, Anthropic/Claude or a custom compatible endpoint, then enter
an API key, model name and complete API URL. OpenAI-compatible Chat Completions
and Anthropic-compatible Messages are the supported custom formats. API keys
remain in tab memory. In the default Browser + API mode, model requests go
directly to the selected API URL, and evidence tools and arithmetic execute in
the browser. The API must permit cross-origin browser requests. In Python
backend mode, the key is sent to the selected E-Agent backend only when a
question is submitted. That backend uses a separate client and loop for each
configuration and does not change its environment or retain the supplied key.
Saved/imported/exported templates contain only nonsecret model settings.

The public repository contains no model key. Runtime health reports configured status
separately from a successful provider completion; it supersedes static prose
as evidence of whether your backend is available.

## 中文摘要

这里有两个不同的东西。**planner** 是模型能影响运行流程的接缝，有自己的守卫与审批；本文讲的是
**只读分析控制台**：模型通过本项目自己的加载器读已经定稿的参考集，回答问题，改不了任何东西。

为什么让模型走加载器而不是直接给 CSV：参考集里几千个数字，大多数都附着一条规则——这个 `Km` 只是界限、
那个 0 是检出限、这两个条目是同一谱系、`ND` 不是 0。CSV 只有数字，加载器才有规则。所以模型拿到的工具会
**拒绝**被扣留的量并说明原因（例如 H150N 的 `Km`：原文只给 `<5400 mM`，界限不是点估计）。给它 CSV 的话，
它会读到 `5400` 然后当成米氏常数报出来。

围栏：注册时拒绝任何声明会写入或联网的工具；轮数、每轮调用数、总调用数、单条结果字节数、挂钟时间都有上限；
模块不向仓库写任何东西，输出只是一份完整记录；沿用 planner 的数值守卫，`--strict-citations` 下未标注来源的
数字会让答案被扣留——但在放弃之前，会先把守卫发现的问题告诉模型并请它重答（`--max-corrections`，默认 2 次，
0 表示第一次被拒就停止），被拒的回复保留在记录里；发送需要 `--allow-network`，拒绝信息会说明什么会离开本机。

支持四个提供方：`anthropic`（Messages API），以及 `openai`、`minimax`（国际站 `api.minimax.io`）与
`minimax_cn`（中国站 `api.minimax.cn`）——后三者都是 chat-completions 格式。MiniMax 的两个站点是各自独立的
提供方，而不是一个提供方加一个要自己去找的 base URL 覆盖项：密钥按站点发放，用户在提第一个问题之前就得选对。
2026-12-18 读取 MiniMax 各站点自己的 OpenAPI 文档，两边的请求路径、鉴权方式与模型列表
（`MiniMax-M4`、`MiniMax-M4-Highspeed`、`MiniMax-M3.1-Flash`、`MiniMax-M3`）完全相同，没有 `GroupId` 参数，
因此两份配置只差 base URL。新加坡、越南等亚洲其他地区的用户使用国际站；MiniMax 没有第三个地区端点。
`OpenAIChatClient` 用可配置的 base URL，所以任何兼容该格式的服务（含自建本地模型）只是改配置。
**输出长度上限**：chat-completions 格式里该字段是可选的，所以默认**不发送**，让所选模型按它自己的上限作答——
写死在本仓库里的数字并不知道这次选的是哪个模型，只会把能说更多的模型截断。Messages API 要求必须发送，
于是以 8192 起步；模型若有更低的上限，会在 400 里说出自己的数字，`adapt_request` 就改用那个数字，
并在本次会话后续请求中沿用。每一次这样的改动都会记录在 `adaptations` 里并出现在回答的说明中。
密钥只在调用时从环境变量读取，不存在对象上、不进异常、不进记录文件，仓库里没有也不会写任何密钥配置文件；
没有密钥的提供方**直接拒绝**，不会回退到别的提供方。
**请求一律用流式**（两种协议都发 `stream: true`）。这是为了超时语义，不是为了显示效果：`urllib` 的 timeout
作用在每一次 socket 读取上，所以不用流式时，一个要生成四分钟的回复就是四分钟的静默，必然超时；改成流式之后
socket 一直有数据，超时限制的才是**真正的卡死**，而不是正在认真思考的模型。统一用
`PROVIDER_SILENCE_SECONDS`（120 秒）。`accumulate_stream` 把事件流重新拼回解析器原本就认识的那个响应对象，
所以下游的检查（MiniMax 的 `base_resp`、`length` 截断、Anthropic 的 `max_tokens`、`<think>` 剥离）一行都不用改；
思考内容（`reasoning_content` / `thinking_delta`）读取后丢弃，绝不混进答案。工具循环整轮上限
`LoopLimits.max_wall_seconds` 为 900 秒，限制的是失控的循环，而不是慢的模型。浏览器端用的是同样的两个数字。

**回复里没有答案时**：一次回复可能一个字的答案都没有——模型把整轮都用在推理上，长流式回复被网关或代理中途切断，
或者模型没有写智能体要的 JSON，而是走提供方自带的工具调用通道。这三种情况过去都只显示同一句
“回复里没有最终消息内容”。现在客户端会读出实际收到了什么，并说明是哪一种：`accumulate_stream` 返回的响应里带
`eagent_reply`（读到的事件数、答案与推理各自的字符数、结束原因、是否收到 `[DONE]` / `message_stop`、原生工具调用数、
无法解析的事件数），各客户端保留最近一次为 `last_reply`，失败时 `LLMError.reply` 还附带一小段已脱敏的原文摘录，
工具循环把它写进记录的 `provider_reply`。没有结束原因也没有结束标记的流，是连接被掐断，不是模型说完了；
只有推理没有答案的回复会报告它花了多少推理字符；**推理内容从不当作答案，空回复也不会被静默重试**
（再发一次长请求是调用方的决定）。没有答案文本、却带着原生工具调用的回复，会被读作智能体自己的工具调用，
走同一个注册表、同样的参数检查，并在记录里注明；答案文本和调用并存时以文本为准，未知工具由注册表拒绝，
参数不是 JSON 对象或没有工具名则停止并点名，空的参数串表示“没有参数”，不会替模型补任何值。
同一处还修了一个潜在缺陷：流只在 CRLF、CR、LF 处分行，`str.splitlines()` 会在 JSON 字符串内部的
U+2028、U+2029、NEL、FF、FS 处断行，把一个合法事件切成两半。
连接在回复途中被掐断时，`http.client` 抛出的 `IncompleteRead` 不是 `OSError`，过去会从三个客户端里原样漏出去；
现在统一变成 `LLMError`：“连接在回复仍在到达时关闭”，并给出此前已收到的事件数与字符数（异常本身保留了已读字节）和原文摘录。
流在多字节字符中间被截断时按“被截断的流”处理，不再因 UTF-8 解码失败而报错；不是流的响应体仍按严格 UTF-8 读取。

**思考时长（推理强度）**：MiniMax 的 chat completions 用一个参数 `reasoning_effort` 控制模型回答前思考多久，
取值 `low`、`medium`、`high`、`xhigh`、`max`；文档列出的适用模型是 `MiniMax-M4`、`MiniMax-M4-Highspeed`、
`MiniMax-M3.1-Flash`（`MiniMax-M3` 不支持深度调节）。不传时默认 `max`，也就是最慢的一档；而静默超过
`PROVIDER_SILENCE_SECONDS`（120 秒）的请求会被结束，所以默认档位正是最容易撞上这个上限的档位。
设置位置：网页 Model settings 里的 Reasoning effort（仅 MiniMax 国际站 / 中国站显示）、服务端环境变量
`EAGENT_REASONING_EFFORT`、命令行 `model ask --reasoning-effort`、聊天请求 `model_config` 里的
`reasoning_effort`；留空就是“提供方默认”，什么都不发送。**不提供 `none`，也从不发送 `thinking: disabled`**：
MiniMax 对两者都返回 400（这些模型的思考无法关闭），所以最短的一档是 `low`。只有 MiniMax 有这个设置：其他提供方
带了等级，会在发请求之前被拒绝，与模型名无关。网关若不认识该字段，会在 400 点名时把它去掉，并记录为
“dropped reasoning_effort……”；它**不会被记住**——页面上的设置没变，所以每次运行都得自己说明这次没带上。
如果 400 说的是**取值**（“must be one of…”、“invalid value”），那是模型在告诉你它接受哪些等级，于是原样报错，
不会替用户把选择悄悄拿掉。请求因静默被结束、或回复呈现“想得太久”的形态（流被切断、只有推理、`<think>` 未闭合）时，
错误信息末尾会点名这个设置、当前档位和修改位置——只对文档列出的三个模型、且当前不是 `low` 时才说，其他情况沿用通用建议，
并且只是点名，不承诺降档就一定有答案。选择的等级写入记录的 `reasoning_effort`（紧跟 `provider`）和回复的
`model_config`；没选就一概不出现。后端先在 `/api/health` 的 `reasoning_effort_levels` 里声明自己接受该设置，页面才会发送。
**未验证**：本环境没有 MiniMax 密钥，没有向真实服务发过带这个设置的请求；“降低等级能缩短某次思考”是 MiniMax 文档所述的行为，
不是这里观察到的。这里验证的是：字段按文档发送、只在选择后发送，以及上面每条拒绝路径对忠实的模拟服务表现一致。

**已确认与未确认**：三个提供方的路由都真实存在——各自返回了自己的结构化认证错误（2026-10-09 实测），
所以主机、路径和请求解析是真的 API。但**没有任何一个请求体被验证过**：本环境里没有任何提供方密钥，
所以没有向任何提供方发出过一次真实补全，`shape_verified` 三个都是 `false`。实测唯一改变了代码的一点：
旧版 MiniMax 把认证失败放在 HTTP 200 里的 `base_resp.status_code`，客户端仍检查它。当前端点为
`https://api.minimax.io/v1/chat/completions`，实测返回 `authorized_error`；2026-12-18 对
`api.minimax.cn` 做同样的未鉴权探测，同样由 MiniMax 自己返回 401。
网页聊天通过 Python 后端运行同一控制台；实时连接状态与实际补全验证分开显示，部署方法见 `WEB_CHAT.md`。
