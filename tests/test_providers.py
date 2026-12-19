"""Several providers behind one boundary, and the credential discipline.

What is defended:

* **a key never leaves the environment.** It is read at call time, is not on
  the object, and does not appear in an exception, a URL or a transcript. The
  tests inspect the objects and the error strings for it rather than trusting
  that no code path prints it;
* **an unconfigured provider refuses** and does not fall back to a configured
  one, because a run whose answer depends on which key happened to be set is
  not reproducible;
* **no silent retries**, per the boundary's contract;
* **the two wire formats are built correctly** -- Anthropic takes the system
  prompt as a field, the chat-completions format takes it as a leading message
  -- and the MiniMax hazard of a failure arriving inside a 200 is caught;
* **the honest state is recorded**: every provider's ``shape_verified`` is
  ``False``, because no credential existed where this was written and not one
  real completion has been requested.

Nothing here touches the network; the HTTP layer is a fake opener. The live
route probes are exercised against a fake too, and the real ones are a
``eagent model providers --probe --allow-network`` away.
"""

from __future__ import annotations

import io
import json
import unittest
import urllib.error
from typing import Any
from unittest import mock

from eagent.harness.llm import (MAX_ADAPTED_ATTEMPTS, OPENING_OUTPUT_LIMIT,
                                PROVIDER_SILENCE_SECONDS,
                                AnthropicMessagesClient, LLMClient, LLMError)
from eagent.harness.providers import (
    MINIMAX_DOCUMENTED_MODELS, PROVIDERS, ROUTE_MARKERS, OpenAIChatClient,
    ProviderNotConfiguredError, build_client, configured_providers,
    probe_route, provider_report, redact,
)

KEY = "sk-test-0123456789abcdef"


class _Reply:
    """A urlopen context manager over one canned body."""

    def __init__(self, body: Any, status: int = 200) -> None:
        self._raw = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.status = status

    def __enter__(self) -> "_Reply":
        return self

    def __exit__(self, *exc: object) -> None:
        return None

    def read(self) -> bytes:
        return self._raw


def opener_for(reply: Any, sink: list[Any] | None = None):
    def opener(request, timeout=None):            # noqa: ANN001
        if sink is not None:
            sink.append(request)
        if isinstance(reply, Exception):
            raise reply
        return _Reply(reply)
    return opener


# ==========================================================================
class TheRegistryIsHonestAboutWhatIsEstablished(unittest.TestCase):
    def test_four_providers_over_two_wire_formats(self) -> None:
        self.assertEqual(sorted(PROVIDERS),
                         ["anthropic", "minimax", "minimax_cn", "openai"])
        self.assertEqual({s.wire for s in PROVIDERS.values()},
                         {"anthropic_messages", "openai_chat"})

    def test_both_minimax_hosts_are_providers_in_their_own_right(self) -> None:
        """A documented host is a choice, not an override the reader must find.

        The two hosts take the same request and answer with the same model
        names; the difference is the base URL and which key authenticates. A
        reader told to set EAGENT_MINIMAX_BASE_URL has to know that before the
        first question, so each host is named instead.
        """
        globally, china = PROVIDERS["minimax"], PROVIDERS["minimax_cn"]
        self.assertEqual(globally.base_url, "https://api.minimax.io/v1")
        self.assertEqual(china.base_url, "https://api.minimax.cn/v1")
        self.assertNotEqual(globally.base_url_env, china.base_url_env)
        self.assertEqual(globally.wire, china.wire)
        self.assertEqual(globally.api_key_env, china.api_key_env)
        self.assertEqual(globally.documented_models, china.documented_models)
        self.assertEqual(OpenAIChatClient("m", provider="minimax_cn").endpoint,
                         "https://api.minimax.cn/v1/chat/completions")

    def test_the_minimax_model_list_is_the_published_one(self) -> None:
        """MiniMax-M2.7 was in this file and is not in MiniMax's own document.

        A preset that names a retired model fails on the user's first
        question, so the list is the one their OpenAPI document carries.
        """
        for key in ("minimax", "minimax_cn"):
            self.assertEqual(PROVIDERS[key].documented_models,
                             MINIMAX_DOCUMENTED_MODELS)
            self.assertNotIn("MiniMax-M2.7", PROVIDERS[key].documented_models)

    def test_every_route_answers_and_no_request_shape_is_verified(self) -> None:
        """The honest state: the hosts are real, nothing has been authenticated."""
        for key, spec in PROVIDERS.items():
            self.assertTrue(spec.route_answers, key)
            self.assertFalse(spec.shape_verified, key)

    def test_the_report_says_what_each_flag_means(self) -> None:
        report = provider_report({})
        self.assertIn("authentication error", report["what_route_answers_means"])
        self.assertIn("no credential was available",
                      report["what_shape_verified_means"])
        self.assertEqual(report["configured"], [])

    def test_every_provider_declares_a_key_variable_and_a_url_override(self) -> None:
        for key, spec in PROVIDERS.items():
            self.assertTrue(spec.api_key_env.endswith("_API_KEY"), key)
            self.assertTrue(spec.base_url.startswith("https://"), key)
            self.assertTrue(spec.base_url_env.startswith("EAGENT_"), key)
            self.assertTrue(spec.documentation.startswith("https://"), key)

    def test_the_base_url_can_be_moved_without_a_code_change(self) -> None:
        spec = PROVIDERS["minimax"]
        self.assertEqual(
            spec.resolved_base_url({spec.base_url_env: "https://elsewhere/v1/"}),
            "https://elsewhere/v1")
        self.assertEqual(spec.resolved_base_url({}), spec.base_url)

    def test_configured_means_the_variable_is_set(self) -> None:
        self.assertEqual(configured_providers({}), [])
        self.assertEqual(configured_providers({"OPENAI_API_KEY": KEY}), ["openai"])
        self.assertEqual(configured_providers({"OPENAI_API_KEY": "   "}), [],
                         "a blank variable is not a credential")

    def test_the_report_carries_no_key_even_when_one_is_set(self) -> None:
        report = provider_report({"OPENAI_API_KEY": KEY})
        self.assertNotIn(KEY, json.dumps(report))
        self.assertTrue(report["providers"]["openai"]["key_present"])


class AnUnconfiguredProviderRefuses(unittest.TestCase):
    def test_building_a_client_without_the_key_refuses_by_name(self) -> None:
        with mock.patch.dict("os.environ", {}, clear=True):
            for key, spec in PROVIDERS.items():
                with self.assertRaises(ProviderNotConfiguredError) as ctx:
                    build_client(key, "some-model")
                self.assertEqual(ctx.exception.api_key_env, spec.api_key_env)
                message = str(ctx.exception)
                self.assertIn(spec.api_key_env, message)
                self.assertIn("Nothing falls back to another provider", message)
                self.assertIn("not reproducible", message)

    def test_an_unknown_provider_is_refused_rather_than_guessed(self) -> None:
        with self.assertRaises(LLMError) as ctx:
            build_client("some-new-service", "m")
        self.assertIn("does not guess a URL", str(ctx.exception))

    def test_a_configured_provider_does_not_substitute_for_another(self) -> None:
        with mock.patch.dict("os.environ", {"OPENAI_API_KEY": KEY}, clear=True):
            self.assertIsInstance(build_client("openai", "gpt-4o"), OpenAIChatClient)
            with self.assertRaises(ProviderNotConfiguredError):
                build_client("minimax", "abab6.5s-chat")

    def test_calling_without_a_key_makes_no_request(self) -> None:
        sent: list[Any] = []
        client = OpenAIChatClient("gpt-4o", opener=opener_for({}, sent))
        with mock.patch.dict("os.environ", {}, clear=True):
            with self.assertRaises(ProviderNotConfiguredError):
                client.complete("sys", [{"role": "user", "content": "hi"}])
        self.assertEqual(sent, [], "no request may be built without a credential")

    def test_a_client_requires_a_model_identifier(self) -> None:
        for build in (lambda: OpenAIChatClient(""),
                      lambda: AnthropicMessagesClient("  ")):
            with self.assertRaisesRegex(ValueError, "model identifier"):
                build()


class TheKeyStaysInTheEnvironment(unittest.TestCase):
    def test_it_is_not_stored_on_the_client(self) -> None:
        with mock.patch.dict("os.environ", {"OPENAI_API_KEY": KEY}, clear=True):
            client = build_client("openai", "gpt-4o")
            self.assertNotIn(KEY, json.dumps(client.__dict__, default=str))
            self.assertEqual(client.api_key_env, "OPENAI_API_KEY")

    def test_it_is_sent_as_a_bearer_header_and_nowhere_else(self) -> None:
        sent: list[Any] = []
        client = OpenAIChatClient(
            "gpt-4o", opener=opener_for(
                {"choices": [{"message": {"content": "ok"}}]}, sent))
        with mock.patch.dict("os.environ", {"OPENAI_API_KEY": KEY}, clear=True):
            client.complete("sys", [{"role": "user", "content": "hi"}])
        request = sent[0]
        self.assertEqual(request.get_header("Authorization"), f"Bearer {KEY}")
        self.assertNotIn(KEY, request.full_url)
        self.assertNotIn(KEY, request.data.decode("utf-8"))

    def test_a_provider_error_body_echoing_the_key_is_redacted(self) -> None:
        leaky = urllib.error.HTTPError(
            "https://api.openai.com/v1/chat/completions", 401, "Unauthorized",
            {}, io.BytesIO(f'{{"error":"bad key {KEY}"}}'.encode()))
        client = OpenAIChatClient("gpt-4o", opener=opener_for(leaky))
        with mock.patch.dict("os.environ", {"OPENAI_API_KEY": KEY}, clear=True):
            with self.assertRaises(LLMError) as ctx:
                client.complete("s", [{"role": "user", "content": "x"}])
        message = str(ctx.exception)
        self.assertNotIn(KEY, message)
        self.assertIn("redacted", message)

    def test_redact_replaces_every_configured_key(self) -> None:
        env = {"OPENAI_API_KEY": KEY, "MINIMAX_API_KEY": "mm-abcdefgh"}
        text = f"saw {KEY} and mm-abcdefgh"
        out = redact(text, env)
        self.assertNotIn(KEY, out)
        self.assertNotIn("mm-abcdefgh", out)

    def test_redact_leaves_a_too_short_value_alone(self) -> None:
        """A three-character 'key' would turn every occurrence of it into noise."""
        self.assertEqual(redact("abc def", {"OPENAI_API_KEY": "abc"}), "abc def")


class TheTwoWireFormatsAreBuiltCorrectly(unittest.TestCase):
    def body_of(self, client: LLMClient, env: dict[str, str]) -> dict[str, Any]:
        sent: list[Any] = []
        client._opener = opener_for(
            {"choices": [{"message": {"content": "ok"}}],
             "content": [{"type": "text", "text": "ok"}]}, sent)
        with mock.patch.dict("os.environ", env, clear=True):
            client.complete("SYSTEM", [{"role": "user", "content": "hello"}],
                            temperature=0.3, seed=7)
        return json.loads(sent[0].data.decode("utf-8"))

    def test_chat_completions_puts_the_system_prompt_in_a_leading_message(self) -> None:
        body = self.body_of(OpenAIChatClient("gpt-4o"), {"OPENAI_API_KEY": KEY})
        self.assertEqual(body["messages"][0], {"role": "system", "content": "SYSTEM"})
        self.assertEqual(body["messages"][1], {"role": "user", "content": "hello"})
        self.assertNotIn("system", body)
        self.assertEqual(body["temperature"], 0.3)
        self.assertEqual(body["seed"], 7)

    def test_the_messages_api_puts_it_in_its_own_field(self) -> None:
        body = self.body_of(AnthropicMessagesClient("claude-x"),
                            {"ANTHROPIC_API_KEY": KEY})
        self.assertEqual(body["system"], "SYSTEM")
        self.assertEqual(body["messages"], [{"role": "user", "content": "hello"}])
        self.assertNotIn("seed", body, "the Messages API has no seed parameter")

    def test_an_empty_system_prompt_adds_no_message(self) -> None:
        sent: list[Any] = []
        client = OpenAIChatClient("gpt-4o", opener=opener_for(
            {"choices": [{"message": {"content": "ok"}}]}, sent))
        with mock.patch.dict("os.environ", {"OPENAI_API_KEY": KEY}, clear=True):
            client.complete("", [{"role": "user", "content": "hi"}])
        body = json.loads(sent[0].data.decode("utf-8"))
        self.assertEqual([m["role"] for m in body["messages"]], ["user"])

    def test_each_provider_builds_its_documented_endpoint(self) -> None:
        self.assertEqual(OpenAIChatClient("m", provider="openai").endpoint,
                         "https://api.openai.com/v1/chat/completions")
        self.assertEqual(OpenAIChatClient("m", provider="minimax").endpoint,
                         "https://api.minimax.io/v1/chat/completions")

    def test_minimax_separates_thinking_on_both_hosts(self) -> None:
        for provider in ("minimax", "minimax_cn"):
            body = self.body_of(OpenAIChatClient("MiniMax-M4", provider=provider),
                                {"MINIMAX_API_KEY": KEY})
            self.assertTrue(body["reasoning_split"], provider)

    def test_no_output_limit_is_sent_where_the_format_makes_it_optional(self) -> None:
        """The selected model's own maximum, not a number written in this file.

        A fixed limit truncates whichever model can say more than it, and the
        field's name is itself contested. The format allows its absence, so it
        is absent, and a service that insists on one says so in a 400.
        """
        for provider in ("openai", "minimax", "minimax_cn"):
            body = self.body_of(OpenAIChatClient("m", provider=provider),
                                {"OPENAI_API_KEY": KEY, "MINIMAX_API_KEY": KEY})
            self.assertNotIn("max_tokens", body, provider)
            self.assertNotIn("max_completion_tokens", body, provider)

    def test_a_cap_that_was_asked_for_is_sent_in_the_field_the_host_documents(self) -> None:
        body = self.body_of(OpenAIChatClient("m", provider="openai", max_tokens=256),
                            {"OPENAI_API_KEY": KEY})
        self.assertEqual(body["max_tokens"], 256)
        body = self.body_of(OpenAIChatClient("MiniMax-M4", provider="minimax_cn",
                                             max_tokens=256),
                            {"MINIMAX_API_KEY": KEY})
        self.assertEqual(body["max_completion_tokens"], 256)
        self.assertNotIn("max_tokens", body)

    def test_minimax_legacy_thinking_is_not_returned_as_final_content(self) -> None:
        client = OpenAIChatClient("MiniMax-M2.7", provider="minimax", opener=opener_for(
            {"choices": [{"message": {"content": '<think>private</think>{"reasoning":"ok"}'}}]}))
        with mock.patch.dict("os.environ", {"MINIMAX_API_KEY": KEY}, clear=True):
            self.assertEqual(client.complete("s", [{"role": "user", "content": "x"}]),
                             '{"reasoning":"ok"}')

    def test_a_provider_with_no_entry_and_no_url_is_refused(self) -> None:
        with self.assertRaisesRegex(ValueError, "does not guess a URL"):
            OpenAIChatClient("m", provider="unknown-service")

    def test_a_self_hosted_base_url_is_accepted(self) -> None:
        client = OpenAIChatClient("local-model", provider="openai",
                                  base_url="http://127.0.0.1:8000/v1")
        self.assertEqual(client.endpoint, "http://127.0.0.1:8000/v1/chat/completions")

    def test_the_reply_is_read_from_the_message_content(self) -> None:
        client = OpenAIChatClient("gpt-4o", opener=opener_for(
            {"choices": [{"message": {"content": "the answer"}}]}))
        with mock.patch.dict("os.environ", {"OPENAI_API_KEY": KEY}, clear=True):
            self.assertEqual(
                client.complete("s", [{"role": "user", "content": "x"}]),
                "the answer")

    def test_content_delivered_as_parts_is_joined(self) -> None:
        client = OpenAIChatClient("gpt-4o", opener=opener_for(
            {"choices": [{"message": {"content": [{"text": "two "},
                                                  {"text": "parts"}]}}]}))
        with mock.patch.dict("os.environ", {"OPENAI_API_KEY": KEY}, clear=True):
            self.assertEqual(
                client.complete("s", [{"role": "user", "content": "x"}]),
                "two parts")


class AFailureIsRaisedNotRetriedAndNotParsedAsAnAnswer(unittest.TestCase):
    def call(self, reply: Any, provider: str = "openai",
             env: dict[str, str] | None = None) -> str:
        sent: list[Any] = []
        client = OpenAIChatClient("m", provider=provider,
                                  opener=opener_for(reply, sent))
        self.sent = sent
        with mock.patch.dict("os.environ",
                             env or {PROVIDERS[provider].api_key_env: KEY},
                             clear=True):
            return client.complete("s", [{"role": "user", "content": "x"}])

    def test_a_minimax_failure_inside_a_200_is_raised(self) -> None:
        """The hazard a live probe showed: MiniMax answers 200 with an error."""
        with self.assertRaises(LLMError) as ctx:
            self.call({"base_resp": {"status_code": 1004,
                                     "status_msg": "login fail"}},
                      provider="minimax")
        self.assertIn("1004", str(ctx.exception))
        self.assertIn("login fail", str(ctx.exception))

    def test_a_minimax_success_carries_status_code_zero(self) -> None:
        self.assertEqual(
            self.call({"base_resp": {"status_code": 0, "status_msg": ""},
                       "choices": [{"message": {"content": "fine"}}]},
                      provider="minimax"), "fine")

    def test_a_reply_with_no_choices_is_an_error_not_an_empty_answer(self) -> None:
        with self.assertRaisesRegex(LLMError, "no choices"):
            self.call({"id": "x"})

    def test_a_reply_with_empty_content_is_an_error(self) -> None:
        with self.assertRaisesRegex(LLMError, "no message content"):
            self.call({"choices": [{"message": {"content": "   "}}]})

    def test_a_truncated_reply_is_not_presented_as_a_complete_answer(self) -> None:
        with self.assertRaisesRegex(LLMError, "token limit"):
            self.call({"choices": [{"finish_reason": "length",
                                    "message": {"content": "partial answer"}}]},
                      provider="minimax")

    def test_a_transport_failure_is_raised_once_with_no_retry(self) -> None:
        attempts: list[Any] = []

        def opener(request, timeout=None):        # noqa: ANN001
            attempts.append(request)
            raise urllib.error.URLError("connection reset")

        client = OpenAIChatClient("m", opener=opener)
        with mock.patch.dict("os.environ", {"OPENAI_API_KEY": KEY}, clear=True):
            with self.assertRaisesRegex(LLMError, "call failed"):
                client.complete("s", [{"role": "user", "content": "x"}])
        self.assertEqual(len(attempts), 1, "implementations must not retry silently")

    def test_a_non_json_body_is_an_error(self) -> None:
        with self.assertRaises(LLMError):
            self.call(b"<html>gateway timeout</html>")


class TheRouteProbeChecksForTheProvidersOwnError(unittest.TestCase):
    def test_a_body_carrying_the_markers_passes(self) -> None:
        body = io.BytesIO(json.dumps(
            {"type": "error",
             "error": {"type": "authentication_error",
                       "message": "x-api-key header is required"}}).encode())
        failure = urllib.error.HTTPError("u", 401, "Unauthorized", {}, body)
        result = probe_route("anthropic", opener=opener_for(failure))
        self.assertTrue(result["ok"])
        self.assertEqual(sorted(result["markers_found"]),
                         sorted(ROUTE_MARKERS["anthropic"]))
        self.assertIn("NOT that the request body", result["establishes"])

    def test_the_current_minimax_authentication_error_is_recognized(self) -> None:
        result = probe_route("minimax", opener=opener_for(
            {"error": {"type": "authorized_error",
                       "message": "carry the key in Authorization"}}))
        self.assertTrue(result["ok"])
        self.assertEqual(result["status"], 200)

    def test_a_friendly_error_page_does_not_pass(self) -> None:
        body = io.BytesIO(b"<html><body>Service Unavailable</body></html>")
        failure = urllib.error.HTTPError("u", 503, "x", {}, body)
        result = probe_route("openai", opener=opener_for(failure))
        self.assertFalse(result["ok"])
        self.assertEqual(sorted(result["markers_missing"]),
                         sorted(ROUTE_MARKERS["openai"]))
        self.assertIn("it is not this provider's API", result["failure"])

    def test_a_request_that_does_not_complete_establishes_nothing(self) -> None:
        result = probe_route("openai", opener=opener_for(
            urllib.error.URLError("no route to host")))
        self.assertFalse(result["ok"])
        self.assertEqual(result["establishes"], "nothing")
        self.assertIsNone(result["status"])

    def test_the_probe_needs_no_credential(self) -> None:
        sent: list[Any] = []
        body = io.BytesIO(b'{"error": {"type": "authorized_error", '
                          b'"message": "Authorization"}}')
        failure = urllib.error.HTTPError("u", 401, "x", {}, body)
        with mock.patch.dict("os.environ", {}, clear=True):
            probe_route("minimax", opener=opener_for(failure, sent))
        self.assertIsNone(sent[0].get_header("Authorization"))

    def test_an_unknown_provider_cannot_be_probed(self) -> None:
        with self.assertRaises(LLMError):
            probe_route("nope")


if __name__ == "__main__":
    unittest.main()


# ==========================================================================
class ARefusalThatNamesItsFixIsObeyedOnceAndRecorded(unittest.TestCase):
    """The one retry the contract allows, and the limits on it.

    Services disagree about which field carries the output limit, how large it
    may be, whether a system role exists and which extras they tolerate, and
    they change their minds between releases. Guessing from the model name is
    what goes stale, so nothing here does: a 400 states the change, that one
    change is made, and it is recorded on the client for a caller to show. A
    refusal that states nothing, and every status that is not 400, is raised
    as it stands -- the "no silent retries" contract is kept by making the
    retry impossible to miss, not by refusing to send it.
    """

    @staticmethod
    def _refusing(message: str, then: Any, *, sink: list[Any] | None = None,
                  code: int = 400, times: int = 1):
        state = {"left": times}

        def opener(request, timeout=None):        # noqa: ANN001
            if sink is not None:
                sink.append(json.loads(request.data.decode()))
            if state["left"] > 0:
                state["left"] -= 1
                raise urllib.error.HTTPError(
                    "u", code, "Bad Request", {},
                    io.BytesIO(json.dumps({"error": {"message": message}}).encode()))
            return _Reply(then)
        return opener

    @staticmethod
    def _answer(text: str = '{"reasoning": "ok"}') -> dict[str, Any]:
        return {"choices": [{"finish_reason": "stop", "message": {"content": text}}]}

    def test_the_output_limit_field_the_model_names_is_the_one_resent(self) -> None:
        # A cap is in the body only because this caller asked for one; the
        # default sends none at all. Which field carries it is still the
        # service's to name.
        sent: list[Any] = []
        client = OpenAIChatClient("o-series", max_tokens=OPENING_OUTPUT_LIMIT,
                                  opener=self._refusing(
            "Unsupported parameter: 'max_tokens' is not supported with this "
            "model. Use 'max_completion_tokens' instead.",
            self._answer(), sink=sent))
        with mock.patch.dict("os.environ", {"OPENAI_API_KEY": KEY}, clear=True):
            self.assertEqual(client.complete("s", [{"role": "user", "content": "x"}]),
                             '{"reasoning": "ok"}')
        self.assertEqual(len(sent), 2, "one refusal, one corrected request")
        self.assertIn("max_tokens", sent[0])
        self.assertNotIn("max_tokens", sent[1])
        self.assertEqual(sent[1]["max_completion_tokens"], sent[0]["max_tokens"])
        self.assertEqual(sent[1]["messages"], sent[0]["messages"],
                         "the prompt is not touched")
        self.assertEqual(len(client.adaptations), 1)
        self.assertIn("max_completion_tokens", client.adaptations[0])

    def test_a_stated_ceiling_is_used_and_never_a_guess(self) -> None:
        sent: list[Any] = []
        client = AnthropicMessagesClient("claude-3-haiku-20240307", max_tokens=8192,
                                         opener=self._refusing(
                                             "max_tokens: 8192 > 4096, which is the maximum "
                                             "allowed number of output tokens for "
                                             "claude-3-haiku-20240307",
                                             {"content": [{"type": "text", "text": "hi"}]},
                                             sink=sent))
        with mock.patch.dict("os.environ", {"ANTHROPIC_API_KEY": KEY}, clear=True):
            self.assertEqual(client.complete("s", [{"role": "user", "content": "x"}]), "hi")
        self.assertEqual(sent[0]["max_tokens"], 8192)
        self.assertEqual(sent[1]["max_tokens"], 4096)
        self.assertEqual(sent[1]["system"], "s", "Anthropic still takes the system field")
        self.assertIn("4096", client.adaptations[0])

    def test_instructions_survive_a_model_with_no_system_role(self) -> None:
        sent: list[Any] = []
        client = OpenAIChatClient("o1-mini", opener=self._refusing(
            "Unsupported value: 'messages[0].role' does not support 'system' with this model.",
            self._answer(), sink=sent))
        with mock.patch.dict("os.environ", {"OPENAI_API_KEY": KEY}, clear=True):
            client.complete("SYSTEM RULES", [{"role": "user", "content": "question"}])
        self.assertNotIn("system", [m["role"] for m in sent[1]["messages"]])
        self.assertIn("SYSTEM RULES", sent[1]["messages"][0]["content"])
        self.assertIn("question", sent[1]["messages"][0]["content"])

    def test_a_fixed_temperature_model_is_told_in_the_record(self) -> None:
        sent: list[Any] = []
        client = OpenAIChatClient("o-series", opener=self._refusing(
            "Unsupported value: 'temperature' does not support 0.0 with this "
            "model. Only the default (1) value is supported.",
            self._answer(), sink=sent))
        with mock.patch.dict("os.environ", {"OPENAI_API_KEY": KEY}, clear=True):
            client.complete("s", [{"role": "user", "content": "x"}])
        self.assertIn("temperature", sent[0])
        self.assertNotIn("temperature", sent[1])
        # Sampling is the one change that alters what comes back, so the record
        # says the reply was not requested at the setting the harness asks for.
        self.assertIn("not requested at the setting", client.adaptations[0])

    def test_nothing_is_rewritten_for_a_status_that_is_not_400(self) -> None:
        for code in (401, 403, 404, 429, 500):
            sent: list[Any] = []
            client = OpenAIChatClient("m", opener=self._refusing(
                "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead.",
                self._answer(), sink=sent, code=code, times=1))
            with mock.patch.dict("os.environ", {"OPENAI_API_KEY": KEY}, clear=True):
                with self.assertRaisesRegex(LLMError, f"HTTP {code}"):
                    client.complete("s", [{"role": "user", "content": "x"}])
            self.assertEqual(len(sent), 1, f"HTTP {code} is not a request to rewrite")
            self.assertEqual(list(client.adaptations), [])

    def test_a_required_output_limit_is_supplied_and_then_remembered(self) -> None:
        """The other half of sending no limit: a service may insist on one.

        Nothing here decides in advance which services those are. The request
        goes without the field, and if the answer is a 400 asking for it, it
        is sent -- in the field the refusal names, at an opening value the
        service may then lower.
        """
        sent: list[Any] = []

        def opener(request, timeout=None):        # noqa: ANN001
            body = json.loads(request.data.decode())
            sent.append(body)
            if "max_completion_tokens" not in body:
                raise urllib.error.HTTPError(
                    "u", 400, "Bad Request", {}, io.BytesIO(json.dumps(
                        {"error": {"message": "Missing required parameter: "
                                              "'max_completion_tokens'."}}).encode()))
            return _Reply(self._answer())

        client = OpenAIChatClient("gateway-model", provider="minimax", opener=opener)
        with mock.patch.dict("os.environ", {"MINIMAX_API_KEY": KEY}, clear=True):
            for _ in range(3):
                client.complete("s", [{"role": "user", "content": "x"}])
        self.assertNotIn("max_completion_tokens", sent[0], "asked for nothing first")
        self.assertEqual(sent[1]["max_completion_tokens"], OPENING_OUTPUT_LIMIT)
        self.assertEqual(len(sent), 4, "one refused, then three straight through")
        self.assertEqual([body.get("max_completion_tokens") for body in sent[1:]],
                         [OPENING_OUTPUT_LIMIT] * 3, "and it is not re-learned")

    def test_a_refusal_naming_a_field_the_body_does_not_carry_is_not_satisfied(self) -> None:
        """"Use max_completion_tokens instead" cannot be obeyed with nothing to move.

        The body carries no limit, so there is no field to rename and nothing
        here invents a value from a complaint that asked for none. The refusal
        is raised, which is the contract: no silent retries, and no guesses.
        """
        sent: list[Any] = []
        client = OpenAIChatClient("m", opener=self._refusing(
            "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead.",
            self._answer(), sink=sent))
        with mock.patch.dict("os.environ", {"OPENAI_API_KEY": KEY}, clear=True):
            with self.assertRaisesRegex(LLMError, "HTTP 400"):
                client.complete("s", [{"role": "user", "content": "x"}])
        self.assertEqual(len(sent), 1)
        self.assertEqual(list(client.adaptations), [])

    def test_a_400_that_names_no_change_is_raised_as_it_stands(self) -> None:
        sent: list[Any] = []
        client = OpenAIChatClient("m", opener=self._refusing(
            "Your credit balance is too low to access the API.",
            self._answer(), sink=sent))
        with mock.patch.dict("os.environ", {"OPENAI_API_KEY": KEY}, clear=True):
            with self.assertRaisesRegex(LLMError, "credit balance"):
                client.complete("s", [{"role": "user", "content": "x"}])
        self.assertEqual(len(sent), 1)
        self.assertEqual(list(client.adaptations), [])

    def test_a_service_that_keeps_refusing_stops(self) -> None:
        sent: list[Any] = []
        client = OpenAIChatClient("m", max_tokens=OPENING_OUTPUT_LIMIT,
                                  opener=self._refusing(
            "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead.",
            self._answer(), sink=sent, times=99))
        with mock.patch.dict("os.environ", {"OPENAI_API_KEY": KEY}, clear=True):
            with self.assertRaises(LLMError) as caught:
                client.complete("s", [{"role": "user", "content": "x"}])
        self.assertLessEqual(len(sent), MAX_ADAPTED_ATTEMPTS)
        self.assertIn("after it asked for, and was given", str(caught.exception))

    def test_the_key_is_not_in_an_adaptation_record(self) -> None:
        client = OpenAIChatClient("m", max_tokens=OPENING_OUTPUT_LIMIT,
                                  opener=self._refusing(
            f"Unsupported parameter: 'max_tokens' with key {KEY}. "
            "Use 'max_completion_tokens' instead.", self._answer()))
        with mock.patch.dict("os.environ", {"OPENAI_API_KEY": KEY}, clear=True):
            client.complete("s", [{"role": "user", "content": "x"}])
        self.assertNotIn(KEY, " ".join(client.adaptations))

    def test_what_one_model_asked_for_is_remembered_for_its_next_call(self) -> None:
        sent: list[Any] = []

        def opener(request, timeout=None):        # noqa: ANN001
            body = json.loads(request.data.decode())
            sent.append(body)
            if "max_tokens" in body:              # this model takes only the other
                raise urllib.error.HTTPError(
                    "u", 400, "Bad Request", {}, io.BytesIO(json.dumps(
                        {"error": {"message": "Unsupported parameter: 'max_tokens' is not "
                                              "supported with this model. Use "
                                              "'max_completion_tokens' instead."}}).encode()))
            return _Reply({"choices": [{"finish_reason": "stop",
                                        "message": {"content": '{"reasoning": "ok"}'}}]})

        client = OpenAIChatClient("o4-mini", max_tokens=OPENING_OUTPUT_LIMIT,
                                  opener=opener)
        with mock.patch.dict("os.environ", {"OPENAI_API_KEY": KEY}, clear=True):
            for _ in range(3):
                client.complete("s", [{"role": "user", "content": "x"}])
        refused = [body for body in sent if "max_tokens" in body]
        self.assertEqual(len(refused), 1,
                         "a run of turns pays the refusal once, not once a turn")
        self.assertEqual(len(sent), 4, "one refused, then three straight through")
        # The record is per call, so a later call that needed no change says so.
        self.assertEqual(list(client.adaptations), [])


# ==========================================================================
def sse(*events: Any, done: bool = True) -> bytes:
    """A server-sent event stream exactly as these services write one."""
    body = "".join(f"data: {json.dumps(event)}\n\n" for event in events)
    return (body + ("data: [DONE]\n\n" if done else "")).encode()


def chat_stream(text: str, *, finish: str = "stop", thinking: str = "") -> bytes:
    events: list[Any] = []
    if thinking:
        events.append({"choices": [{"delta": {"reasoning_content": thinking}}]})
    events += [{"choices": [{"delta": {"content": piece}}]} for piece in text]
    events.append({"choices": [{"delta": {}, "finish_reason": finish}]})
    return sse(*events)


def message_stream(text: str, *, stop: str = "end_turn", thinking: str = "") -> bytes:
    events: list[Any] = [{"type": "message_start", "message": {"content": []}}]
    if thinking:
        events.append({"type": "content_block_delta",
                       "delta": {"type": "thinking_delta", "thinking": thinking}})
    events += [{"type": "content_block_delta",
                "delta": {"type": "text_delta", "text": piece}} for piece in text]
    events += [{"type": "message_delta", "delta": {"stop_reason": stop}},
               {"type": "message_stop"}]
    return sse(*events)


class EveryProviderRequestIsStreamed(unittest.TestCase):
    """Streaming is a timeout decision, not a presentation one.

    ``urllib`` applies its timeout to each socket read. An unstreamed reply
    that takes four minutes to generate is four minutes of silence on the
    socket and raises; the same reply streamed keeps the socket busy, so the
    timeout bounds a stalled connection and leaves a working model alone.
    """

    def setUp(self) -> None:
        self.env = mock.patch.dict("os.environ", {"OPENAI_API_KEY": KEY,
                                                  "ANTHROPIC_API_KEY": KEY,
                                                  "MINIMAX_API_KEY": KEY})
        self.env.start()
        self.addCleanup(self.env.stop)

    def test_both_wire_formats_ask_to_be_streamed(self) -> None:
        sent: list[Any] = []
        OpenAIChatClient("gpt-4o", opener=opener_for(
            chat_stream("ok"), sent)).complete("s", [{"role": "user", "content": "q"}])
        AnthropicMessagesClient("claude-example", opener=opener_for(
            message_stream("ok"), sent)).complete("s", [{"role": "user", "content": "q"}])
        for request in sent:
            self.assertIs(json.loads(request.data)["stream"], True)

    def test_the_timeout_bounds_silence_and_is_named(self) -> None:
        seen: list[Any] = []

        def opener(request, timeout=None):        # noqa: ANN001
            seen.append(timeout)
            return _Reply(chat_stream("ok"))

        OpenAIChatClient("gpt-4o", opener=opener).complete("s", [])
        self.assertEqual(seen, [PROVIDER_SILENCE_SECONDS])

    def test_thinking_that_streams_beside_the_answer_never_becomes_it(self) -> None:
        chat = OpenAIChatClient("MiniMax-M4", provider="minimax", opener=opener_for(
            chat_stream("the answer", thinking="weighing scaffolds")))
        self.assertEqual(chat.complete("s", []), "the answer")
        messages = AnthropicMessagesClient("claude-example", opener=opener_for(
            message_stream("the answer", thinking="weighing scaffolds")))
        self.assertEqual(messages.complete("s", []), "the answer")

    def test_a_truncated_stream_is_reported_as_truncated(self) -> None:
        client = OpenAIChatClient("gpt-4o", opener=opener_for(
            chat_stream("cut off here", finish="length")))
        with self.assertRaisesRegex(LLMError, "output token limit"):
            client.complete("s", [])

    def test_an_error_inside_a_200_stream_is_surfaced(self) -> None:
        minimax = OpenAIChatClient("MiniMax-M4", provider="minimax", opener=opener_for(
            sse({"base_resp": {"status_code": 1004, "status_msg": "login fail"}})))
        with self.assertRaisesRegex(LLMError, "login fail"):
            minimax.complete("s", [])

    def test_a_reply_that_ignores_streaming_is_still_read(self) -> None:
        client = OpenAIChatClient("gpt-4o", opener=opener_for(
            {"choices": [{"message": {"content": "whole object"}}]}))
        self.assertEqual(client.complete("s", []), "whole object")

    def test_a_stream_that_carries_nothing_is_a_failure_not_an_empty_answer(self) -> None:
        client = OpenAIChatClient("gpt-4o", opener=opener_for(sse()))
        with self.assertRaisesRegex(LLMError, "holds no message content"):
            client.complete("s", [])

    def test_a_service_that_will_not_stream_has_the_field_dropped(self) -> None:
        bodies: list[Any] = []
        refusal = urllib.error.HTTPError(
            "https://api.example/v1/chat/completions", 400, "Bad Request", {},
            io.BytesIO(b'{"error":{"message":"Unsupported parameter: stream"}}'))

        def opener(request, timeout=None):        # noqa: ANN001
            body = json.loads(request.data)
            bodies.append(body)
            if body.get("stream"):
                raise refusal
            return _Reply({"choices": [{"message": {"content": "unstreamed"}}]})

        client = OpenAIChatClient("gpt-4o", opener=opener)
        self.assertEqual(client.complete("s", []), "unstreamed")
        self.assertEqual(len(bodies), 2)
        self.assertNotIn("stream", bodies[1])
        self.assertEqual(len(client.adaptations), 1)
        self.assertIn("stream", client.adaptations[0])
        self.assertIn("long silence", client.adaptations[0])
