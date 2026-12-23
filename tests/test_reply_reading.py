"""Reading a provider's reply exactly as it was written, and saying what it held.

A reply with no answer text is not one failure. A model that wrote nothing, a
model that wrote only its reasoning, a connection closed on a long answer, a
safety filter and a tool call nobody read all arrive as "holds no final message
content", and which one it was decides what to do next. These tests pin that
every one of them is told apart, from the shapes MiniMax documents for M4
(``platform.minimax.io/docs/api-reference/text-openai-api``): reasoning on
``reasoning_content`` beside the answer on ``content``, the last piece of the
answer in the same chunk as ``finish_reason``, and a model that "may call a
tool directly" -- ``finish_reason: "tool_calls"`` with an empty ``content``.

The agent describes its tools in the system prompt as name, description and
parameters, which is how a function definition looks, so a model trained to call
functions can answer in kind although none were offered. The call is read as
the agent's own tool-call turn and goes through the same registry; anything the
agent cannot read is refused by name rather than guessed at.
"""

from __future__ import annotations

import http.client
import io
import json
import unittest
import urllib.error
from typing import Any
from unittest import mock

from eagent.harness.llm import (EXCERPT_CHARS, AnthropicMessagesClient, CallbackClient, LLMError,
                                NumericGuard, UnreadableReply, accumulate_stream, protocol_problem,
                                read_reply, reply_facts, text_tool_calls)
from eagent.harness.providers import OpenAIChatClient
from eagent.harness.request_client import RequestModelClient, RequestModelConfig
from eagent.harness.toolloop import (MAX_ECHOED_REPLY_CHARS, LoopLimits, ReadOnlyTool, ToolLoop,
                                     answered, format_notice, wrap_up_notice)
from eagent.web import _JSONProtocolClient

KEY = "reply-reading-secret-0123456789"
URL = "https://93.184.216.34/v1/chat/completions"
ANSWER = json.dumps({"reasoning": "Ready to inspect the reference evidence."})

# What MiniMax's chunks look like around every delta (OpenAPI example, M4).
BASE = {"id": "066a34c738d29f6687fbf54ab6c98c34", "created": 1780154823,
        "model": "MiniMax-M4", "object": "chat.completion.chunk", "usage": None,
        "input_sensitive": False, "output_sensitive": False, "input_sensitive_type": 0,
        "output_sensitive_type": 0, "output_sensitive_int": 0}


def chunk(fields: dict[str, Any] | None = None, finish: str | None = None) -> dict[str, Any]:
    delta = {**(fields or {}), "role": "assistant", "name": "MiniMax AI", "audio_content": ""}
    choice: dict[str, Any] = {"index": 0, "delta": delta}
    if finish:
        choice["finish_reason"] = finish
    return {**BASE, "choices": [choice]}


def wire(*events: Any, done: bool = True, trailing: str = "\n\n") -> bytes:
    body = "\n\n".join("data: " + json.dumps(event, ensure_ascii=False) for event in events)
    return (body + trailing + ("data: [DONE]\n\n" if done else "")).encode()


def pieces(text: str, size: int) -> list[str]:
    return [text[i:i + size] for i in range(0, len(text), size)]


class Body(io.BytesIO):
    status = 200

    def __init__(self, raw: bytes | dict[str, Any]) -> None:
        super().__init__(raw if isinstance(raw, bytes) else json.dumps(raw).encode())

    def __enter__(self) -> "Body":
        return self

    def __exit__(self, *exc: object) -> None:
        return None


class Cut(Body):
    """A body the connection ended early: http.client raises, and keeps what it read."""

    def __init__(self, partial: bytes, expected: int = 5000) -> None:
        super().__init__(b"")
        self.partial, self.expected = partial, expected

    def read(self, *args: Any) -> bytes:                  # noqa: ANN401
        raise http.client.IncompleteRead(self.partial, self.expected)


def cut_after(*events: Any, expected: int = 5000):
    return lambda request, timeout=None, **kwargs: Cut(wire(*events, done=False), expected)   # noqa: ANN001


def sequence(*replies: bytes | dict[str, Any]):
    remaining = list(replies)

    def opener(request, timeout=None, **kwargs):          # noqa: ANN001
        return Body(remaining.pop(0) if len(remaining) > 1 else remaining[0])
    return opener


def minimax(*replies: bytes | dict[str, Any]) -> OpenAIChatClient:
    return OpenAIChatClient("MiniMax-M4", provider="minimax", opener=sequence(*replies))


def request_client(*replies: bytes | dict[str, Any], **changes: str) -> RequestModelClient:
    values = {"provider": "minimax_cn", "protocol": "openai_chat", "api_key": KEY,
              "model": "MiniMax-M4", "api_url": URL, **changes}
    return RequestModelClient(RequestModelConfig.from_payload(values), opener=sequence(*replies))


def tool_call_chunks(name: str = "reference_summary", arguments: str = "{}") -> list[dict[str, Any]]:
    half = len(arguments) // 2
    return [
        chunk({"reasoning_content": "The user wants the summary."}),
        chunk({"content": "", "tool_calls": [
            {"index": 0, "id": "call_function_a1_1", "type": "function",
             "function": {"name": name, "arguments": ""}}]}),
        chunk({"tool_calls": [{"index": 0, "function": {"arguments": arguments[:half]}}]}),
        chunk({"tool_calls": [{"index": 0, "function": {"arguments": arguments[half:]}}]}, "tool_calls"),
    ]


class EnvPatched(unittest.TestCase):
    def setUp(self) -> None:
        patcher = mock.patch.dict("os.environ", {"MINIMAX_API_KEY": KEY})
        patcher.start()
        self.addCleanup(patcher.stop)


# ==========================================================================
class MiniMaxM4StreamsAreReadAsDocumented(EnvPatched):
    def test_reasoning_first_then_the_answer_with_finish_in_the_last_chunk(self) -> None:
        parts = pieces(ANSWER, 9)
        stream = wire(chunk({"reasoning_content": "The user"}),
                      # the first answer words share a delta with the last reasoning
                      chunk({"content": parts[0], "reasoning_content": " is asking."}),
                      *[chunk({"content": part}) for part in parts[1:-1]],
                      chunk({"content": parts[-1]}, "stop"))
        client = minimax(stream)
        self.assertEqual(client.complete("s", []), ANSWER)
        facts = client.last_reply
        self.assertTrue(facts["streamed"])
        self.assertEqual(facts["finish_reason"], "stop")
        self.assertEqual(facts["answer_chars"], len(ANSWER))
        self.assertEqual(facts["thinking_chars"], len("The user is asking."))
        self.assertTrue(facts["end_marker"])

    def test_a_last_chunk_that_only_reports_usage_changes_nothing(self) -> None:
        stream = wire(chunk({"content": ANSWER}, "stop"),
                      {**BASE, "choices": [], "usage": {"total_tokens": 5, "prompt_tokens": 3}})
        self.assertEqual(minimax(stream).complete("s", []), ANSWER)

    def test_a_closing_whole_message_is_not_added_on_top_of_the_deltas(self) -> None:
        # MiniMax's older stream ended with the full text again, in `message`.
        closing = {**BASE, "object": "chat.completion",
                   "choices": [{"index": 0, "finish_reason": "stop",
                                "message": {"role": "assistant", "content": ANSWER}}]}
        stream = wire(chunk({"content": ANSWER[:20]}), chunk({"content": ANSWER[20:]}), closing)
        self.assertEqual(minimax(stream).complete("s", []), ANSWER)

    def test_a_stream_that_is_only_a_whole_message_is_the_reply(self) -> None:
        closing = {**BASE, "object": "chat.completion",
                   "choices": [{"index": 0, "finish_reason": "stop",
                                "message": {"role": "assistant", "content": ANSWER}}]}
        self.assertEqual(minimax(wire(closing)).complete("s", []), ANSWER)

    def test_a_line_separator_inside_the_answer_does_not_cut_an_event(self) -> None:
        # str.splitlines() breaks at these; a server-sent stream ends a line at
        # CR or LF only, and JSON permits all of them unescaped inside a string.
        for separator in ("\u2028", "\u2029", "\x85", "\x0c", "\x1c"):
            with self.subTest(separator=repr(separator)):
                text = json.dumps({"reasoning": "before" + separator + "after"}, ensure_ascii=False)
                self.assertEqual(minimax(wire(chunk({"content": text}, "stop"))).complete("s", []), text)

    def test_content_parts_are_read_and_a_typed_thinking_part_is_not_the_answer(self) -> None:
        stream = wire(chunk({"content": [{"type": "thinking", "thinking": "weighing"},
                                         {"type": "text", "text": ANSWER}]}, "stop"))
        client = minimax(stream)
        self.assertEqual(client.complete("s", []), ANSWER)
        self.assertEqual(client.last_reply["thinking_chars"], len("weighing"))

    def test_the_last_event_needs_no_trailing_newline(self) -> None:
        # `splitlines` was forgiving here; the browser reader had to be taught to be.
        stream = wire(chunk({"content": ANSWER}, "stop"), done=False, trailing="")
        self.assertEqual(minimax(stream).complete("s", []), ANSWER)

    def test_reasoning_details_count_as_reasoning_and_never_as_the_answer(self) -> None:
        stream = wire(chunk({"reasoning_details": [{"type": "reasoning.text", "text": "thinking it over"}]}),
                      chunk({"content": ANSWER}, "stop"))
        client = minimax(stream)
        self.assertEqual(client.complete("s", []), ANSWER)
        self.assertEqual(client.last_reply["thinking_chars"], len("thinking it over"))


# ==========================================================================
class ANativeToolCallIsTheModelsOwnTurn(EnvPatched):
    def read(self, client: Any) -> dict[str, Any]:
        return json.loads(client.complete("s", []))

    def test_a_call_streamed_in_pieces_becomes_the_agents_tool_call(self) -> None:
        client = minimax(wire(*tool_call_chunks("kinetic_record", '{"enzyme_id": "Ssal-KRED"}')))
        turn = self.read(client)
        self.assertEqual(turn, {"tool_calls": [{"interface": "kinetic_record",
                                                "arguments": {"enzyme_id": "Ssal-KRED"},
                                                "rationale": ""}]})
        self.assertEqual(client.last_reply["read_as_tool_calls"], 1)
        self.assertEqual(client.last_reply["finish_reason"], "tool_calls")

    def test_the_documented_tool_use_reply_is_read(self) -> None:
        # MiniMax's own "Tool Use" example: finish_reason tool_calls, content "".
        documented = {**BASE, "object": "chat.completion", "choices": [{
            "finish_reason": "tool_calls", "index": 0, "message": {
                "content": "", "reasoning_content": "The user is asking about the weather.",
                "role": "assistant", "name": "MiniMax AI", "audio_content": "",
                "tool_calls": [{"id": "call_function_a1nrtksph4pi_1", "type": "function", "index": 0,
                                "function": {"name": "get_weather",
                                             "arguments": "{\"location\": \"San Francisco, US\"}"}}]}}]}
        for build in (lambda: minimax(documented),
                      lambda: request_client(documented)):
            with self.subTest(client=type(build()).__name__):
                client = build()
                self.assertEqual(self.read(client)["tool_calls"][0]["arguments"],
                                 {"location": "San Francisco, US"})

    def test_a_tool_that_takes_no_arguments_is_called_with_none(self) -> None:
        # Nothing is filled in: no argument text means no arguments.
        turn = self.read(minimax(wire(*tool_call_chunks("reference_summary", ""))))
        self.assertEqual(turn["tool_calls"][0]["arguments"], {})

    def test_two_calls_each_sent_whole_under_one_index_are_two_calls(self) -> None:
        stream = wire(
            chunk({"tool_calls": [{"index": 0, "id": "call_1", "type": "function",
                                   "function": {"name": "first", "arguments": "{}"}}]}),
            chunk({"tool_calls": [{"index": 0, "id": "call_2", "type": "function",
                                   "function": {"name": "second", "arguments": "{\"a\": 1}"}}]}, "tool_calls"))
        calls = self.read(minimax(stream))["tool_calls"]
        self.assertEqual([c["interface"] for c in calls], ["first", "second"])
        self.assertEqual(calls[1]["arguments"], {"a": 1})

    def test_an_anthropic_tool_use_block_is_read(self) -> None:
        events = [
            {"type": "message_start", "message": {"content": []}},
            {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
            {"type": "content_block_stop", "index": 0},
            {"type": "content_block_start", "index": 1, "content_block": {
                "type": "tool_use", "id": "toolu_01", "name": "kinetic_record", "input": {}}},
            {"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": "{\"enzyme"}},
            {"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": "_id\": \"X\"}"}},
            {"type": "message_delta", "delta": {"stop_reason": "tool_use"}},
            {"type": "message_stop"},
        ]
        with mock.patch.dict("os.environ", {"ANTHROPIC_API_KEY": KEY}):
            client = AnthropicMessagesClient("claude-example", opener=sequence(wire(*events)))
            turn = self.read(client)
        self.assertEqual(turn["tool_calls"], [{"interface": "kinetic_record",
                                               "arguments": {"enzyme_id": "X"}, "rationale": ""}])

    def test_arguments_that_are_not_a_json_object_stop_the_run_naming_the_tool(self) -> None:
        for bad in ('{"enzyme_id": ', "[1, 2]", '"text"'):
            with self.subTest(arguments=bad):
                client = minimax(wire(*tool_call_chunks("kinetic_record", bad)))
                with self.assertRaisesRegex(LLMError, r"'kinetic_record'.*not a JSON object, so nothing was run"):
                    client.complete("s", [])

    def test_a_call_that_names_no_tool_is_refused(self) -> None:
        stream = wire(chunk({"tool_calls": [{"index": 0, "function": {"arguments": "{}"}}]}, "tool_calls"))
        with self.assertRaisesRegex(LLMError, "without naming it"):
            minimax(stream).complete("s", [])

    def test_text_beside_a_call_is_the_reply_and_the_call_is_not_added_to_it(self) -> None:
        stream = wire(chunk({"content": ANSWER}), *tool_call_chunks()[1:])
        client = minimax(stream)
        self.assertEqual(client.complete("s", []), ANSWER)
        self.assertNotIn("read_as_tool_calls", client.last_reply)


# ==========================================================================
#: A model that is offered tools often says what it is about to do and then
#: calls them, in the one reply: a sentence of text and the model's own tool
#: calls, finish_reason tool_calls. The sentence is not the agent's JSON, and it
#: is not an answer either, because the model is waiting for the results. This
#: is the reply that arrived as "malformed JSON in the agent protocol" for
#: 帮我挖掘一下能够选择性实现单端代谢产物的3位羟基糖苷化的糖基转移酶 -- 3,668
#: characters of reasoning, 94 of text, four calls through the provider's own
#: channel, finish reason tool_calls and no end-of-stream marker -- because the
#: text was taken for the reply and the calls were dropped.
PREFACE = ("我来帮您挖掘能够选择性实现单端代谢产物3位羟基糖苷化的糖基转移酶。先查看参考数据库的概况、"
           "动力学记录、结构条目和活性构建体，再逐项核对证据，最后列出有依据的候选酶及其局限和下一步实验建议。")
FOUR = ["reference_summary", "list_kinetic_records", "list_structure_entries", "list_activity_constructs"]


def offered(names: list[str]) -> list[dict[str, Any]]:
    return [{"name": name, "description": "", "parameters": {}} for name in names]


def beside_text(text: str, names: list[str] | None = None, *, arguments: str = "{}",
                done: bool = False) -> bytes:
    names = FOUR if names is None else names
    events = [chunk({"reasoning_content": part}) for part in pieces("权衡" * 1834, 400)]
    events += [chunk({"content": part}) for part in pieces(text, 24)]
    for index, name in enumerate(names):
        events.append(chunk({"tool_calls": [{"index": index, "id": f"call_function_x_{index + 1}",
                                             "type": "function",
                                             "function": {"name": name, "arguments": ""}}]}))
        events.append(chunk({"tool_calls": [{"index": index, "function": {"arguments": arguments}}]}))
    events.append(chunk({}, "tool_calls"))
    return wire(*events, done=done)


class NativeCallsBesideText(EnvPatched):
    def clients(self, *replies: bytes | dict[str, Any]):
        return (("providers", minimax(*replies)), ("request_client", request_client(*replies)))

    def test_calls_beside_a_sentence_are_the_turn_and_the_sentence_is_its_reasoning(self) -> None:
        self.assertEqual(len(PREFACE), 94, "the length the failing report gave")
        for name, client in self.clients(beside_text(PREFACE)):
            with self.subTest(client=name):
                turn = json.loads(client.complete("s", [], tools=offered(FOUR)))
                self.assertEqual(turn["reasoning"], PREFACE, "the model's own sentence, word for word")
                self.assertEqual(turn["tool_calls"],
                                 [{"interface": tool, "arguments": {}, "rationale": ""} for tool in FOUR])
                facts = client.last_reply
                self.assertEqual(facts["read_as_tool_calls"], 4)
                self.assertEqual(facts["text_beside_calls"], 94, "the run says text came with the calls")
                self.assertEqual(facts["answer_chars"], 94)
                self.assertEqual(facts["thinking_chars"], 3668)
                self.assertEqual(facts["finish_reason"], "tool_calls")
                self.assertFalse(facts["end_marker"])

    def test_a_request_that_offered_no_tools_has_no_call_to_read_beside_text(self) -> None:
        for name, client in self.clients(beside_text(PREFACE)):
            with self.subTest(client=name):
                self.assertEqual(client.complete("s", []), PREFACE)
                self.assertNotIn("read_as_tool_calls", client.last_reply)

    def test_text_in_the_agents_own_format_is_the_reply_whatever_comes_beside_it(self) -> None:
        in_the_agents_format = [
            ANSWER,
            "```json\n" + ANSWER + "\n```",
            json.dumps({"tool_calls": [{"interface": "reference_summary", "arguments": {}, "rationale": ""}]}),
            'reference_summary\n{}',
        ]
        for text in in_the_agents_format:
            for name, client in self.clients(beside_text(text, ["list_kinetic_records"])):
                with self.subTest(client=name, text=text[:30]):
                    self.assertEqual(client.complete("s", [], tools=offered(FOUR)), text)
                    self.assertNotIn("read_as_tool_calls", client.last_reply)
                    self.assertNotIn("text_beside_calls", client.last_reply)

    def test_one_json_body_is_read_the_same_way_for_any_length_of_text(self) -> None:
        def documented(content: str) -> dict[str, Any]:
            return {**BASE, "object": "chat.completion", "choices": [{
                "finish_reason": "tool_calls", "index": 0, "message": {
                    "content": content, "reasoning_content": "The user is asking for the summary.",
                    "role": "assistant", "name": "MiniMax AI", "audio_content": "",
                    "tool_calls": [{"id": "call_function_a1_1", "type": "function", "index": 0,
                                    "function": {"name": "reference_summary", "arguments": "{}"}}]}}]}
        for text in ("先看摘要。", "Let me start with the summary.\n\nThen I will check the records.", "x" * 5000):
            for name, client in self.clients(documented(text)):
                with self.subTest(client=name, length=len(text)):
                    turn = json.loads(client.complete("s", [], tools=offered(FOUR)))
                    self.assertEqual(turn["reasoning"], text)
                    self.assertEqual([c["interface"] for c in turn["tool_calls"]], ["reference_summary"])
                    self.assertFalse(client.last_reply["streamed"])
                    self.assertEqual(client.last_reply["text_beside_calls"], len(text))

    def test_whitespace_around_the_sentence_beside_the_calls_is_not_part_of_it(self) -> None:
        sentence = "先查看摘要。"
        for name, client in self.clients(beside_text("\n\n  " + sentence + "  \n", ["reference_summary"])):
            with self.subTest(client=name):
                turn = json.loads(client.complete("s", [], tools=offered(FOUR)))
                self.assertEqual(turn["reasoning"], sentence)
                self.assertEqual(client.last_reply["text_beside_calls"], len(sentence))

    def test_an_anthropic_text_block_beside_tool_use_blocks_is_read_the_same_way(self) -> None:
        sentence = "I will start with the reference summary."
        events = [
            {"type": "message_start", "message": {"content": []}},
            {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
            {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": sentence}},
            {"type": "content_block_stop", "index": 0},
            {"type": "content_block_start", "index": 1, "content_block": {
                "type": "tool_use", "id": "toolu_01", "name": "reference_summary", "input": {}}},
            {"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": "{}"}},
            {"type": "message_delta", "delta": {"stop_reason": "tool_use"}},
            {"type": "message_stop"},
        ]
        with mock.patch.dict("os.environ", {"ANTHROPIC_API_KEY": KEY}):
            clients = (("llm", AnthropicMessagesClient("claude-example", opener=sequence(wire(*events)))),
                       ("request_client", request_client(wire(*events), provider="anthropic",
                                                         protocol="anthropic_messages",
                                                         api_url="https://93.184.216.34/v1/messages")))
            for name, client in clients:
                with self.subTest(client=name):
                    turn = json.loads(client.complete("s", [], tools=offered(FOUR)))
                    self.assertEqual(turn["reasoning"], sentence)
                    self.assertEqual([c["interface"] for c in turn["tool_calls"]], ["reference_summary"])
                    self.assertEqual(client.last_reply["read_as_tool_calls"], 1)
                    self.assertEqual(client.last_reply["text_beside_calls"], len(sentence))
                    # and with no tools offered, the text is the reply, as before
                    self.assertEqual(client.complete("s", []), sentence)

    def test_arguments_that_are_not_a_json_object_beside_text_stop_the_run_naming_the_tool(self) -> None:
        for bad in ('{"enzyme_id": ', "[1, 2]", '"text"'):
            for name, client in self.clients(beside_text("先查询这条动力学记录。", ["kinetic_record"], arguments=bad)):
                with self.subTest(client=name, arguments=bad):
                    with self.assertRaises(LLMError) as caught:
                        client.complete("s", [], tools=offered(["kinetic_record"]))
                    self.assertIn("'kinetic_record' through the provider's own channel beside text that "
                                  "was not in the agent's format, but its arguments are not a JSON "
                                  "object, so nothing was run", str(caught.exception))
                    self.assertNotIn("wrote no answer", str(caught.exception))

    def test_a_sentence_with_no_call_is_still_not_a_reply(self) -> None:
        client = _JSONProtocolClient(minimax(wire(chunk({"content": PREFACE}, "stop"))))
        with self.assertRaises(UnreadableReply) as caught:
            client.complete("s", [], tools=offered(FOUR))
        self.assertEqual(str(caught.exception), "The provider returned malformed JSON in the agent protocol.")
        self.assertNotIn("read_as_tool_calls", client.last_reply)


class TheLoopRunsCallsBesideText(EnvPatched):
    def loop(self, client: Any, *, strict: bool = False) -> ToolLoop:
        loop = ToolLoop(_JSONProtocolClient(client), limits=LoopLimits(), guard=NumericGuard(strict=strict))
        for name in FOUR:
            loop.register(ReadOnlyTool(name, "A read-only reference tool.", {}, lambda: {"records": 3}))
        return loop

    def recording(self, *replies: bytes):
        bodies: list[dict[str, Any]] = []
        remaining = list(replies)

        def opener(request, timeout=None, **kwargs):                           # noqa: ANN001
            bodies.append(json.loads(request.data))
            return Body(remaining.pop(0) if len(remaining) > 1 else remaining[0])
        return OpenAIChatClient("MiniMax-M4", provider="minimax", opener=opener), bodies

    def test_the_calls_run_the_sentence_is_kept_and_nothing_is_asked_again(self) -> None:
        client, bodies = self.recording(beside_text(PREFACE), wire(chunk({"content": ANSWER}, "stop")))
        transcript = self.loop(client).run("帮我挖掘一下能够选择性实现单端代谢产物的3位羟基糖苷化的糖基转移酶")
        first, second = transcript["turns"][:2]
        self.assertEqual(first["requested"], FOUR)
        self.assertEqual([result["ok"] for result in first["results"]], [True] * 4)
        self.assertEqual(first["reasoning"], PREFACE)
        self.assertEqual(first["provider_reply"]["read_as_tool_calls"], 4)
        self.assertEqual(first["provider_reply"]["text_beside_calls"], 94)
        self.assertNotIn("text_beside_calls", second["provider_reply"])
        self.assertNotIn("format_corrections", transcript)
        self.assertEqual(len(bodies), 2, "one request for the calls and one for the answer")
        self.assertEqual(transcript["tool_calls_made"], 4)
        self.assertEqual(transcript["answer"], "Ready to inspect the reference evidence.")
        self.assertIn("called 4 tools through the provider's own tool-call channel", transcript["caveat"])
        self.assertIn("the text it wrote beside the calls is kept as that turn's reasoning and was "
                      "not taken for the answer", transcript["caveat"])
        # What the model sees next is the agent's own format: its sentence and its calls.
        sent_back = json.loads(bodies[1]["messages"][-2]["content"])
        self.assertEqual(sent_back["reasoning"], PREFACE)
        self.assertEqual([call["interface"] for call in sent_back["tool_calls"]], FOUR)

    def test_the_kept_sentence_meets_the_numeric_guard_and_its_calls_wait_until_it_passes(self) -> None:
        # Reading the calls must not be a way round the guard: the same words in
        # the agent's own JSON would be refused, and are refused here.
        claim = "The measured kcat is 30 s-1 for this enzyme, so I will look it up now."
        client, bodies = self.recording(beside_text(claim, ["reference_summary"]),
                                        wire(chunk({"content": ANSWER}, "stop")))
        transcript = self.loop(client, strict=True).run("Summarise the reference set.")
        first = transcript["turns"][0]
        self.assertTrue(first["guard"]["refused"])
        self.assertEqual(transcript["guard_corrections"], 1)
        self.assertEqual(transcript["tool_calls_made"], 0, "the refused reply's calls were not run")
        self.assertEqual(first["provider_reply"]["text_beside_calls"], len(claim))
        self.assertEqual(transcript["answer"], "Ready to inspect the reference evidence.")
        self.assertEqual(len(bodies), 2)


class ProtocolProblemIsOneDefinition(unittest.TestCase):
    """What the web wrapper refuses and what the clients treat as the agent's own reply are one rule."""

    CASES = [
        (ANSWER, None),
        ("```json\n" + ANSWER + "\n```", None),
        ('{"tool_calls": [{"interface": "reference_summary"}]}', None),
        ('{"questions": ["Which family?"]}', None),
        ("reference_summary\n{}", None),
        (PREFACE, "The provider returned malformed JSON in the agent protocol."),
        ("not_a_tool\n{}", "The provider returned malformed JSON in the agent protocol."),
        ("{}", "The provider returned no recognized agent JSON fields."),
        ('{"answer": "x"}', "The provider returned no recognized agent JSON fields."),
        ('{"reasoning": "x", "extra": 1}', "The provider returned unsupported agent JSON fields."),
        ('{"reasoning": 3}', "The provider's agent reasoning must be a string."),
        ('{"questions": "which?"}', "The provider's agent questions must be an array of strings."),
        ('{"tool_calls": [{"interface": "x", "arguments": []}]}', "The provider returned an invalid agent tool call."),
        ("[1, 2]", "The provider returned no recognized agent JSON fields."),
    ]

    def test_the_shared_check_and_the_web_wrapper_agree_on_every_case(self) -> None:
        names = ["reference_summary"]
        for text, message in self.CASES:
            with self.subTest(text=text[:40]):
                problem = protocol_problem(text, names)
                self.assertEqual(problem.message if problem else None, message)
                wrapped = _JSONProtocolClient(CallbackClient(lambda **kwargs: text))
                if message is None:
                    self.assertEqual(wrapped.complete("s", [], tools=offered(names)), text)
                else:
                    with self.assertRaises(UnreadableReply) as caught:
                        wrapped.complete("s", [], tools=offered(names))
                    self.assertEqual(str(caught.exception), message)
                    self.assertEqual(caught.exception.problem, problem.problem)


# ==========================================================================
class AnEmptyReplySaysWhatItCarried(EnvPatched):
    def fails(self, client: Any) -> LLMError:
        with self.assertRaises(LLMError) as caught:
            client.complete("s", [])
        return caught.exception

    def test_a_model_that_finished_with_only_its_reasoning(self) -> None:
        stream = wire(chunk({"reasoning_content": "I am thinking about "}),
                      chunk({"reasoning_content": "the answer."}, "stop"))
        error = self.fails(minimax(stream))
        text = str(error)
        self.assertIn("holds no", text)
        self.assertIn("finish reason stop", text)
        self.assertIn("without writing an answer", text)
        self.assertIn("31 characters of reasoning", text)
        self.assertIn("reasoning is never used as the answer", text)
        self.assertEqual(error.reply["thinking_chars"], 31)
        self.assertEqual(error.reply["answer_chars"], 0)

    def test_a_stream_the_connection_was_closed_on(self) -> None:
        # No finish reason and no [DONE]: nobody ended this reply on purpose.
        stream = wire(chunk({"reasoning_content": "I am thinking about "}),
                      chunk({"reasoning_content": "the answer."}), done=False)
        error = self.fails(minimax(stream))
        self.assertIn("the stream ended before the model finished", str(error))
        self.assertIn("no finish reason and no end-of-stream marker", str(error))
        self.assertFalse(error.reply["end_marker"])
        self.assertEqual(error.reply["finish_reason"], "")

    def test_an_unclosed_think_block_is_named_as_such(self) -> None:
        stream = wire(chunk({"content": "<think>weighing the scaffolds, and then"}, "stop"))
        for client in (minimax(stream), request_client(stream)):
            with self.subTest(client=type(client).__name__):
                self.assertIn("never closed it", str(self.fails(client)))

    def test_a_stream_with_only_its_terminator_keeps_the_old_words(self) -> None:
        # The two clients' original phrases are still what a bare failure says.
        self.assertRegex(str(self.fails(minimax(wire()))), "holds no message content")
        self.assertRegex(str(self.fails(request_client(wire()))), "holds no final message content")

    def test_a_content_filter_is_named(self) -> None:
        error = self.fails(request_client(wire(chunk({}, "content_filter"))))
        self.assertIn("content filter", str(error))

    def test_a_tool_call_in_a_reply_that_offered_none_is_not_run_by_the_clients_that_offer_none(self) -> None:
        # The clients always read a call; the caller that must not run one
        # (the browser's open answer) refuses it. Here the call is simply read.
        client = request_client(wire(*tool_call_chunks()))
        self.assertEqual(json.loads(client.complete("s", []))["tool_calls"][0]["interface"], "reference_summary")

    def test_the_failed_reply_keeps_a_bounded_excerpt_and_never_the_key(self) -> None:
        events = [chunk({"reasoning_content": f"step {n} " + KEY + " "}) for n in range(200)]
        error = self.fails(request_client(wire(*events, done=False)))
        excerpt = error.reply["excerpt"]
        self.assertLessEqual(len(excerpt["head"]), EXCERPT_CHARS)
        self.assertLessEqual(len(excerpt["tail"]), EXCERPT_CHARS)
        self.assertNotIn(KEY, json.dumps(error.reply))
        self.assertIn("[credential redacted]", json.dumps(error.reply))

    def test_a_good_reply_is_described_too(self) -> None:
        client = request_client(wire(chunk({"reasoning_content": "hm"}), chunk({"content": ANSWER}, "stop")))
        self.assertEqual(client.complete("s", []), ANSWER)
        self.assertEqual(client.last_reply["answer_chars"], len(ANSWER))
        self.assertEqual(client.last_reply["thinking_chars"], 2)
        self.assertIn("elapsed_ms", client.last_reply)

    def test_a_body_that_was_never_a_stream_is_described_from_its_fields(self) -> None:
        body = {"choices": [{"finish_reason": "stop", "message": {
            "content": "", "reasoning_content": "all of it was reasoning"}}]}
        error = self.fails(minimax(body))
        self.assertFalse(error.reply["streamed"])
        self.assertEqual(error.reply["thinking_chars"], len("all of it was reasoning"))
        self.assertIn("without writing an answer", str(error))

    def test_reply_facts_reads_both_shapes_alike(self) -> None:
        stream = accumulate_stream(wire(chunk({"content": "x"}, "stop")).decode(), "openai_chat")
        self.assertEqual(reply_facts(stream, "openai_chat")["answer_chars"], 1)
        self.assertEqual(reply_facts({"choices": [{"finish_reason": "stop", "message": {"content": "x"}}]},
                                     "openai_chat")["answer_chars"], 1)


# ==========================================================================
class AConnectionThatGoesAwayMidReply(EnvPatched):
    """Something between the client and the provider ends a long reply early.

    ``http.client`` raises ``IncompleteRead`` for it, which is not an
    ``OSError``, so it used to escape every client as a raw exception.
    """

    EVENTS = (chunk({"reasoning_content": "x" * 1500}), chunk({"reasoning_content": "y" * 500}))

    def clients(self, opener: Any) -> list[tuple[str, Any]]:
        return [
            ("providers", OpenAIChatClient("MiniMax-M4", provider="minimax", opener=opener)),
            ("request_client", RequestModelClient(RequestModelConfig.from_payload(
                {"provider": "minimax_cn", "protocol": "openai_chat", "api_key": KEY,
                 "model": "MiniMax-M4", "api_url": URL}), opener=opener)),
        ]

    def test_it_is_an_llm_error_that_says_how_far_the_reply_got(self) -> None:
        for name, client in self.clients(cut_after(*self.EVENTS)):
            with self.subTest(client=name):
                with self.assertRaises(LLMError) as caught:
                    client.complete("s", [])
                error = caught.exception
                text = str(error)
                self.assertIn("call failed: the connection closed while the reply was still arriving (IncompleteRead:", text)
                self.assertIn("so the reply is incomplete and was discarded.", text)
                self.assertIn("Before that it had sent 2 events: 2,000 characters of reasoning and 0 of the answer.", text)
                self.assertIsInstance(error.__cause__, http.client.IncompleteRead)
                self.assertEqual(error.reply["thinking_chars"], 2000)
                self.assertFalse(error.reply["end_marker"])
                self.assertIn("elapsed_ms", error.reply)
                self.assertIn("head", error.reply["excerpt"])
                self.assertNotIn(KEY, json.dumps(error.reply) + text)

    def test_the_anthropic_client_says_the_same(self) -> None:
        events = [{"type": "content_block_start", "index": 0, "content_block": {"type": "thinking", "thinking": ""}},
                  {"type": "content_block_delta", "index": 0, "delta": {"type": "thinking_delta", "thinking": "z" * 700}}]
        with mock.patch.dict("os.environ", {"ANTHROPIC_API_KEY": KEY}):
            client = AnthropicMessagesClient("claude-example", opener=cut_after(*events))
            with self.assertRaises(LLMError) as caught:
                client.complete("s", [])
        self.assertIn("the Messages API call failed: the connection closed", str(caught.exception))
        self.assertEqual(caught.exception.reply["thinking_chars"], 700)

    def test_a_cut_before_anything_readable_arrived_says_so(self) -> None:
        client = OpenAIChatClient("MiniMax-M4", provider="minimax", opener=lambda *a, **k: Cut(b'data: {"id": "x", "choi'))
        with self.assertRaises(LLMError) as caught:
            client.complete("s", [])
        self.assertIn("Nothing readable had arrived before that.", str(caught.exception))
        self.assertEqual(caught.exception.reply["events"], 0)

    def test_another_malformed_exchange_is_named_and_does_not_escape(self) -> None:
        def opener(request, timeout=None, **kwargs):                       # noqa: ANN001
            raise http.client.BadStatusLine("HTTP/9 ???")
        for name, client in self.clients(opener):
            with self.subTest(client=name):
                with self.assertRaises(LLMError) as caught:
                    client.complete("s", [])
                self.assertIn("the HTTP exchange failed (BadStatusLine:", str(caught.exception))

    def test_the_tool_loop_records_it_instead_of_dying_on_it(self) -> None:
        client = OpenAIChatClient("MiniMax-M4", provider="minimax", opener=cut_after(*self.EVENTS))
        loop = ToolLoop(client, limits=LoopLimits())
        loop.register(ReadOnlyTool("reference_summary", "Counts of the reference set.", {}, lambda: {"records": 3}))
        failed = loop.run("Summarise the reference set.")["turns"][0]
        self.assertIn("the connection closed while the reply was still arriving", failed["provider_error"])
        self.assertEqual(failed["provider_reply"]["thinking_chars"], 2000)


class ABodyThatEndsInsideACharacter(EnvPatched):
    """Chinese reasoning is three bytes a character; a cut can fall inside one."""

    def cut_stream(self) -> bytes:
        whole = wire(chunk({"reasoning_content": "先想一想。"}), chunk({"reasoning_content": "思考" * 20}), done=False)
        return whole[:whole.rindex("考".encode()) + 1]

    def test_it_is_the_stream_that_was_cut_and_not_a_decoding_error(self) -> None:
        raw = self.cut_stream()
        with self.assertRaises(UnicodeDecodeError):
            raw.decode("utf-8")
        for name, client in (("providers", minimax(raw)), ("request_client", request_client(raw))):
            with self.subTest(client=name):
                with self.assertRaises(LLMError) as caught:
                    client.complete("s", [])
                text = str(caught.exception)
                self.assertIn("the stream ended before the model finished", text)
                self.assertIn("5 characters of reasoning and no answer", text)
                self.assertIn("1 of its events could not be read as JSON", text)
                self.assertEqual(caught.exception.reply["unreadable_events"], 1)

    def test_a_body_that_is_not_a_stream_is_still_read_strictly(self) -> None:
        # Half of a three-byte character inside what may be an answer: refused,
        # not repaired with a replacement character.
        raw = b'{"choices":[{"message":{"content":"' + bytes([0xE6, 0x80]) + b'"}}]}'
        with self.assertRaises(UnicodeDecodeError):
            read_reply(raw, "openai_chat")

    def test_unreadable_events_in_a_closed_stream_are_named_by_every_client(self) -> None:
        raw = wire(chunk({"reasoning_content": "thinking"}), done=False) + b'data: {"id": "x", "choi'
        for name, client in (("providers", minimax(raw)), ("request_client", request_client(raw))):
            with self.subTest(client=name):
                with self.assertRaises(LLMError) as caught:
                    client.complete("s", [])
                self.assertIn("1 of its events could not be read as JSON, which is what a "
                              "connection cut in the middle of an event leaves.", str(caught.exception))


class TheTranscriptRecordsWhatTheProviderSent(EnvPatched):
    def loop(self, client: Any) -> ToolLoop:
        loop = ToolLoop(client, limits=LoopLimits())
        loop.register(ReadOnlyTool("reference_summary", "Counts of the reference set.", {},
                                   lambda: {"records": 3}))
        return loop

    def test_a_native_call_is_run_through_the_registry_and_the_answer_follows(self) -> None:
        client = minimax(wire(*tool_call_chunks()),
                         wire(chunk({"content": ANSWER}, "stop")))
        transcript = self.loop(client).run("Summarise the reference set.")
        first, second = transcript["turns"][0], transcript["turns"][1]
        self.assertEqual(first["requested"], ["reference_summary"])
        self.assertEqual(first["results"][0]["value"], {"records": 3})
        self.assertEqual(first["provider_reply"]["read_as_tool_calls"], 1)
        self.assertNotIn("read_as_tool_calls", second["provider_reply"])
        self.assertEqual(transcript["tool_calls_made"], 1)
        self.assertEqual(transcript["answer"], "Ready to inspect the reference evidence.")

    def test_an_unknown_tool_in_a_native_call_is_refused_by_the_registry(self) -> None:
        client = minimax(wire(*tool_call_chunks("not_a_tool")),
                         wire(chunk({"content": ANSWER}, "stop")))
        transcript = self.loop(client).run("Summarise the reference set.")
        self.assertFalse(transcript["turns"][0]["results"][0]["ok"])

    def test_a_failed_reply_is_recorded_with_what_it_carried(self) -> None:
        stream = wire(chunk({"reasoning_content": "thinking"}), done=False)
        transcript = self.loop(minimax(stream)).run("Summarise the reference set.")
        failed = transcript["turns"][0]
        self.assertIn("the stream ended before the model finished", failed["provider_error"])
        self.assertEqual(failed["provider_reply"]["thinking_chars"], len("thinking"))
        self.assertIn("excerpt", failed["provider_reply"])

    def test_a_turn_that_fails_before_any_reply_is_not_recorded_with_the_previous_turns(self) -> None:
        calls: list[int] = []

        def opener(request, timeout=None, **kwargs):                       # noqa: ANN001
            calls.append(1)
            if len(calls) == 1:
                return Body(wire(*tool_call_chunks()))
            raise urllib.error.URLError("connection refused")
        for name, client in (
                ("providers", OpenAIChatClient("MiniMax-M4", provider="minimax", opener=opener)),
                ("request_client", RequestModelClient(RequestModelConfig.from_payload(
                    {"provider": "minimax_cn", "protocol": "openai_chat", "api_key": KEY,
                     "model": "MiniMax-M4", "api_url": URL}), opener=opener))):
            with self.subTest(client=name):
                calls.clear()
                first, second = self.loop(client).run("Summarise the reference set.")["turns"][:2]
                self.assertEqual(first["provider_reply"]["read_as_tool_calls"], 1)
                self.assertIn("call failed", second["provider_error"])
                self.assertNotIn("provider_reply", second)

    def test_reply_that_is_not_the_agents_json_keeps_the_head_of_what_was_written(self) -> None:
        prose = "Sure! Here is a plain-language answer instead of the JSON the protocol asks for. " * 20
        client = _JSONProtocolClient(request_client(wire(chunk({"content": prose}, "stop"))))
        with self.assertRaises(LLMError) as caught:
            client.complete("s", [])
        self.assertIn("malformed JSON", str(caught.exception))
        head = caught.exception.reply["answer_head"]
        self.assertTrue(prose.startswith(head))
        self.assertEqual(len(head), EXCERPT_CHARS)
        self.assertEqual(caught.exception.reply["answer_chars"], len(prose))


#: The reply from a report, MiniMax M4, offered no provider tools: its calls
#: written out as a tool's name and then its arguments.
TEXT_CALLS = 'reference_summary\n{}\nstructure_entry\n{"pdb_id": "6ZZO"}'
NAMES = ("calculate", "reference_summary", "structure_entry")


class CallsWrittenAsText(unittest.TestCase):
    def test_the_whole_reply_of_calls_is_read(self) -> None:
        for name, written, expected in (
                ("as reported", 'calculate\n{"expression":"20/22*100"}\ncalculate\n{"expression":"22/22*100"}',
                 [("calculate", {"expression": "20/22*100"}), ("calculate", {"expression": "22/22*100"})]),
                ("one line", 'calculate {"expression":"1+1"}', [("calculate", {"expression": "1+1"})]),
                ("no space", 'calculate{"expression":"1+1"}', [("calculate", {"expression": "1+1"})]),
                ("fenced", '```\ncalculate\n{"expression":"1+1"}\n```', [("calculate", {"expression": "1+1"})]),
                ("braces in a string", 'structure_entry\n{\n  "pdb_id": "a}{\\"b\\\\"\n}\nreference_summary\n{}',
                 [("structure_entry", {"pdb_id": 'a}{"b\\'}), ("reference_summary", {})]),
        ):
            with self.subTest(name):
                calls = text_tool_calls(written, NAMES)
                self.assertEqual([(c["interface"], c["arguments"]) for c in calls], expected)
                self.assertTrue(all(c["rationale"] == "" for c in calls))

    def test_anything_else_is_not_guessed_at(self) -> None:
        for name, written in (
                ("prose before", 'I will work it out.\ncalculate\n{"expression":"1+1"}'),
                ("prose after", 'calculate\n{"expression":"1+1"}\nThat is all.'),
                ("prose between", 'calculate\n{"expression":"1"}\nthen\ncalculate\n{"expression":"2"}'),
                ("not offered", 'align_sequences\n{"sequence_a":"MK"}'),
                ("another spelling", 'Calculate\n{"expression":"1+1"}'),
                ("not an object", 'calculate\n["1+1"]'),
                ("cut off", 'calculate\n{"expression":"1+1"'),
                ("not JSON", "calculate\n{expression: 1}"),
                ("not JSON numbers", 'calculate\n{"expression": NaN}'),
                ("a name alone", "calculate"),
                ("nothing", ""),
                ("the protocol itself", json.dumps({"tool_calls": []})),
        ):
            with self.subTest(name):
                self.assertIsNone(text_tool_calls(written, NAMES))


class TheLoopAndRepliesItCannotRead(EnvPatched):
    def run_with(self, replies, *, wrapped=True, strict=False, **limits):
        """The loop over scripted replies; the last one repeats."""
        seen: list[list[dict[str, str]]] = []

        def answer(system, messages, **kwargs):
            seen.append([dict(m) for m in messages])
            reply = replies[min(len(seen), len(replies)) - 1]
            return reply if isinstance(reply, str) else json.dumps(reply)

        client = CallbackClient(answer, name="scripted")
        loop = ToolLoop(_JSONProtocolClient(client) if wrapped else client,
                        limits=LoopLimits(**limits), guard=NumericGuard(strict=strict))
        loop.register(ReadOnlyTool("reference_summary", "Counts of the reference set.", {},
                                   lambda: {"records": 3}))
        loop.register(ReadOnlyTool("structure_entry", "One audited entry.", {"pdb_id": "id"},
                                   lambda pdb_id: {"pdb_id": pdb_id}))
        return loop.run("Summarise the reference set."), seen

    def test_written_calls_run_like_the_agents_own_and_the_run_says_so(self) -> None:
        for wrapped in (True, False):
            with self.subTest(web=wrapped):
                transcript, seen = self.run_with([TEXT_CALLS, {"reasoning": "Done."}], wrapped=wrapped)
                first = transcript["turns"][0]
                self.assertEqual(first["requested"], ["reference_summary", "structure_entry"])
                self.assertEqual([r["ok"] for r in first["results"]], [True, True])
                self.assertEqual(first["provider_reply"]["read_as_text_calls"], 2)
                self.assertEqual(transcript["answer"], "Done.")
                self.assertNotIn("format_corrections", transcript)
                self.assertIn("wrote 2 tool calls as plain text (a tool's name, then its arguments)",
                              transcript["caveat"])
                # What the model sees next is the protocol's own form.
                sent_back = json.loads(seen[1][-2]["content"])
                self.assertEqual([c["interface"] for c in sent_back["tool_calls"]],
                                 ["reference_summary", "structure_entry"])

    def test_a_native_call_is_said_in_the_caveat_too(self) -> None:
        client = minimax(wire(*tool_call_chunks()), wire(chunk({"content": ANSWER}, "stop")))
        loop = ToolLoop(_JSONProtocolClient(client))
        loop.register(ReadOnlyTool("reference_summary", "Counts.", {}, lambda: {"records": 3}))
        transcript = loop.run("Summarise the reference set.")
        self.assertIn("the model called a tool through the provider's own tool-call channel instead "
                      "of the agent's JSON reply; the agent read it as an ordinary tool call",
                      transcript["caveat"])

    def test_an_unreadable_reply_is_handed_back_and_the_answer_says_so(self) -> None:
        prose = "Sure! " + "Here is prose instead of JSON. " * 300
        transcript, seen = self.run_with([prose, {"reasoning": "Ready."}])
        first = transcript["turns"][0]
        self.assertIn("malformed JSON", first["protocol_error"])
        self.assertEqual(first["provider_reply"]["answer_head"], prose[:EXCERPT_CHARS])
        self.assertEqual(first["correction"], {"attempt": 1, "sent": format_notice("it is not valid JSON")})
        self.assertEqual(transcript["format_corrections"], 1)
        self.assertNotIn("guard_corrections", transcript)
        self.assertEqual(transcript["answer"], "Ready.")
        self.assertEqual(transcript["stopped_because"], "the model answered without asking for another tool")
        echoed, notice = seen[1][-2:]
        self.assertEqual(echoed, {"role": "assistant",
                                  "content": prose[:MAX_ECHOED_REPLY_CHARS].strip() + "…"})
        self.assertEqual(notice, {"role": "user", "content": first["correction"]["sent"]})
        self.assertIn("could not read the model's reply once", transcript["caveat"])
        self.assertIn("the unreadable reply was discarded; nothing in it was run", transcript["caveat"])

    def test_each_kind_of_unreadable_reply_says_what_was_wrong(self) -> None:
        for written, expected in (
                ("plain text", "it is not valid JSON."),
                ('{"answer": 1}', "made only of the fields reasoning, questions and tool_calls"),
                ('{"reasoning": null}', '"reasoning" must be a string'),
                ('{"questions": "which?"}', '"questions" must be an array of strings'),
                ('{"tool_calls": [{"interface": "x", "arguments": []}]}', "a tool call in it is not"),
        ):
            with self.subTest(written=written):
                transcript, _ = self.run_with([written, {"reasoning": "Ready."}])
                self.assertIn(expected, transcript["turns"][0]["correction"]["sent"])

    def test_it_is_asked_for_twice_and_then_the_run_stops(self) -> None:
        transcript, seen = self.run_with(["first prose", "second prose", "third prose"])
        self.assertEqual(len(seen), 3)
        turns = transcript["turns"]
        self.assertEqual([("protocol_error" in t, "provider_error" in t) for t in turns],
                         [(True, False), (True, False), (False, True)])
        self.assertEqual(turns[2]["provider_reply"]["answer_head"], "third prose")
        self.assertEqual(transcript["stopped_because"],
                         "the provider call failed: The provider returned malformed JSON in the agent "
                         "protocol. It was still unreadable after 2 corrections.")
        self.assertEqual(transcript["answer"], "")
        self.assertIn("could not read the model's reply 2 times", transcript["caveat"])

    def test_without_a_correction_to_give_it_stops_at_the_first(self) -> None:
        transcript, seen = self.run_with(["prose"], max_corrections=0)
        self.assertEqual(len(seen), 1)
        self.assertEqual(transcript["stopped_because"],
                         "the provider call failed: The provider returned malformed JSON in the agent protocol.")
        self.assertNotIn("format_corrections", transcript)

    def test_a_turn_limit_does_not_take_the_corrections_away(self) -> None:
        # Asking again is a request of its own; the limit only decides that it is also the request for the answer.
        transcript, seen = self.run_with(["prose", "more prose", "third prose"], max_turns=1)
        self.assertEqual(len(seen), 3)
        self.assertEqual(transcript["format_corrections"], 2)
        self.assertTrue(seen[1][-1]["content"].endswith("and no \"tool_calls\"."))
        self.assertEqual(transcript["stopped_because"],
                         "the provider call failed: The provider returned malformed JSON in the agent "
                         "protocol. It was still unreadable after 2 corrections.")

    def test_a_readable_answer_after_an_unreadable_one_at_the_limit_ends_the_run_with_it(self) -> None:
        transcript, seen = self.run_with(["prose", {"reasoning": "Readable."}], max_turns=1)
        self.assertEqual(len(seen), 2)
        self.assertEqual(transcript["format_corrections"], 1)
        self.assertEqual(transcript["answer"], "Readable.")
        self.assertEqual(transcript["wrapped_up"], "the turn limit of 1 was reached")
        self.assertTrue(seen[1][-1]["content"].endswith(
            wrap_up_notice("the turn limit of 1 was reached", 0)), "the correction is the request for the answer")
        self.assertTrue(answered(transcript["stopped_because"]))
        self.assertIn("No tool has run yet", seen[1][-1]["content"])

    def test_the_format_and_the_guard_share_one_budget(self) -> None:
        uncited = {"reasoning": "The kcat is 30 s-1."}
        transcript, seen = self.run_with(["prose", uncited, uncited], strict=True)
        self.assertEqual(len(seen), 3)
        self.assertEqual([t.get("correction", {}).get("attempt") for t in transcript["turns"]], [1, 2, None])
        self.assertTrue(transcript["stopped_because"].endswith("; it was still refused after 1 correction"),
                        transcript["stopped_because"])
        transcript, seen = self.run_with(["prose", "more prose", uncited], strict=True)
        self.assertEqual(len(seen), 3)
        self.assertTrue(transcript["stopped_because"].endswith(
            "; no correction was left after 2 unreadable replies"), transcript["stopped_because"])
        transcript, seen = self.run_with([uncited, "prose", "more prose"], strict=True)
        self.assertEqual(len(seen), 3)
        self.assertTrue(transcript["stopped_because"].endswith(
            "It was still unreadable after 1 correction."), transcript["stopped_because"])


if __name__ == "__main__":
    unittest.main()
