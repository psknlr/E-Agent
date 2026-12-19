"""DIY client wire contracts, URL isolation and credential-safe failures."""

from __future__ import annotations

import io
import json
import socket
import unittest
from unittest import mock
import urllib.error
import urllib.request

from eagent.harness.llm import (OPENING_OUTPUT_LIMIT,
                                PROVIDER_SILENCE_SECONDS, LLMError)
from eagent.harness.request_client import (
    RequestModelClient, RequestModelConfig, _PinnedHTTPSHandler, _RejectRedirects,
    validate_api_url,
)

KEY = "request-only-provider-key-secret"
URL = "https://93.184.216.34/v1/chat/completions"


def configuration(**changes):
    values = {"provider": "openai", "protocol": "openai_chat", "api_key": KEY,
              "model": "gpt-example", "api_url": URL}
    values.update(changes)
    return RequestModelConfig.from_payload(values)


class Response(io.BytesIO):
    status = 200

    def __init__(self, payload):
        super().__init__(json.dumps(payload).encode())


class RequestClientTests(unittest.TestCase):
    def test_each_provider_uses_the_selected_full_url_key_and_wire_format(self):
        variants = (
            ("openai", "openai_chat", {"choices": [{"message": {"content": "answer"}}]}),
            ("minimax", "openai_chat", {"choices": [{"message": {"content": "<think>private</think>answer"}}]}),
            ("minimax_cn", "openai_chat", {"choices": [{"message": {"content": "<think>private</think>answer"}}]}),
            ("custom", "openai_chat", {"choices": [{"message": {"content": [{"type": "text", "text": "answer"}]}}]}),
            ("anthropic", "anthropic_messages", {"content": [{"type": "thinking", "thinking": "private"},
                                                                       {"type": "text", "text": "answer"}]}),
            ("custom", "anthropic_messages", {"content": [{"type": "text", "text": "answer"}]}),
        )
        for provider, protocol, reply in variants:
            with self.subTest(provider=provider, protocol=protocol):
                seen = []

                def opener(request, **kwargs):
                    seen.append(request)
                    self.assertEqual(kwargs["timeout"], PROVIDER_SILENCE_SECONDS)
                    return Response(reply)

                client = RequestModelClient(configuration(provider=provider, protocol=protocol), opener=opener)
                self.assertEqual(client.complete("System instructions", [{"role": "user", "content": "Hello"}],
                                                 temperature=0.8, seed=4), "answer")
                request = seen[0]
                self.assertEqual(request.full_url, URL)
                self.assertEqual(request.method, "POST")
                body = json.loads(request.data)
                self.assertEqual(body["model"], "gpt-example")
                self.assertNotIn("api_key", body)
                self.assertNotIn("temperature", body)
                self.assertNotIn("seed", body)
                headers = dict(request.header_items())
                if protocol == "anthropic_messages":
                    self.assertEqual(headers["X-api-key"], KEY)
                    self.assertEqual(headers["Anthropic-version"], "2023-06-01")
                    self.assertNotIn("Authorization", headers)
                    self.assertEqual(body["system"], "System instructions")
                    self.assertEqual(body["messages"], [{"role": "user", "content": "Hello"}])
                    # This API requires an output limit, so one is sent as an
                    # opening ask; a lower ceiling arrives in the model's 400.
                    self.assertEqual(body["max_tokens"], OPENING_OUTPUT_LIMIT)
                else:
                    self.assertEqual(headers["Authorization"], "Bearer " + KEY)
                    self.assertEqual(body["messages"][0]["role"], "system")
                    # This format makes the limit optional, so none is sent and
                    # the selected model answers up to its own maximum.
                    self.assertNotIn("max_tokens", body)
                    self.assertNotIn("max_completion_tokens", body)
                    self.assertEqual(body.get("reasoning_split"), True if provider.startswith("minimax") else None)

    def test_configuration_requires_every_field_and_compatible_protocol(self):
        original = configuration().public_metadata() | {"api_key": KEY}
        invalid = []
        for name in original:
            invalid.append({key: value for key, value in original.items() if key != name})
            invalid.append({**original, name: ""})
            invalid.append({**original, name: []})
        invalid.extend(({**original, "provider": "unknown"},
                        {**original, "protocol": "other"},
                        {**original, "protocol": "anthropic_messages"},
                        {**original, "extra": "field"},
                        {**original, "api_key": "key\nHeader: injection"},
                        {**original, "api_url": URL + "?api_key=" + KEY}))
        for payload in invalid:
            with self.subTest(payload=payload):
                with self.assertRaises(ValueError):
                    RequestModelConfig.from_payload(payload)
        config = configuration()
        self.assertNotIn(KEY, repr(config))
        self.assertNotIn("api_key", config.public_metadata())

    def test_endpoint_policy_refuses_private_hosts_even_with_local_permission(self):
        for url in ("https://127.0.0.1/v1/chat/completions", "https://10.0.0.1/v1/chat/completions",
                    "http://169.254.169.254/latest/meta-data", "https://[::ffff:127.0.0.1]/v1/messages",
                    "http://93.184.216.34/v1/chat/completions", "https://user:password@example.com/v1/messages",
                    "https://224.0.0.1/v1/messages", "https://93.184.216.34/",
                    URL + "#fragment", URL + "?key=credential", URL + "\\alternate"):
            with self.subTest(url=url):
                with self.assertRaises(ValueError):
                    validate_api_url(url)
        for url in ("http://169.254.169.254/latest/meta-data", "https://10.0.0.1/v1/messages",
                    "http://93.184.216.34/v1/messages"):
            with self.assertRaises(ValueError):
                validate_api_url(url, allow_local=True)
        validate_api_url("http://127.0.0.1:11434/v1/chat/completions", allow_local=True)
        validate_api_url("https://[::1]/v1/messages", allow_local=True)
        validate_api_url(URL)

    def test_dns_is_checked_before_each_call_and_all_resolved_addresses_must_be_safe(self):
        def address(ip):
            return (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (ip, 443))

        hostname_url = "https://models.example/v1/chat/completions"
        with mock.patch("eagent.harness.request_client.socket.getaddrinfo",
                        side_effect=[[address("93.184.216.34")], [address("10.0.0.1")]]):
            config = configuration(api_url=hostname_url)
            opener = mock.Mock()
            with self.assertRaisesRegex(LLMError, "public HTTPS"):
                RequestModelClient(config, opener=opener).complete("", [])
            opener.assert_not_called()
        with mock.patch("eagent.harness.request_client.socket.getaddrinfo",
                        return_value=[address("93.184.216.34"), address("127.0.0.1")]):
            with self.assertRaises(ValueError):
                validate_api_url(hostname_url)

    def test_provider_and_network_errors_scrub_request_key_before_truncation(self):
        errors = (
            urllib.error.URLError("failed: " + KEY),
            urllib.error.HTTPError(URL, 401, "Unauthorized", {}, io.BytesIO(("x" * 495 + KEY).encode())),
            RuntimeError("unexpected transport debug: " + KEY),
        )
        for error in errors:
            with self.subTest(error=type(error).__name__):
                def opener(request, **kwargs):
                    raise error

                with self.assertRaises(LLMError) as raised:
                    RequestModelClient(configuration(), opener=opener).complete("", [])
                self.assertNotIn(KEY, str(raised.exception))
                self.assertNotIn(KEY[:5], str(raised.exception))
        for payload in ({"base_resp": {"status_code": 1004, "status_msg": KEY}},
                        {"error": {"message": KEY}}):
            with self.assertRaises(LLMError) as raised:
                RequestModelClient(configuration(), opener=lambda *a, **kw: Response(payload)).complete("", [])
            self.assertNotIn(KEY, str(raised.exception))

    def test_json_escaped_credentials_are_removed_from_provider_error_bodies(self):
        key = 'fake-quote"slash\\credential'
        error = urllib.error.HTTPError(URL, 401, "Unauthorized", {},
                                       io.BytesIO(json.dumps({"error": key}).encode()))
        with self.assertRaises(LLMError) as raised:
            RequestModelClient(configuration(api_key=key),
                               opener=mock.Mock(side_effect=error)).complete("", [])
        detail = str(raised.exception).split(": ", 1)[1]
        self.assertEqual(json.loads(detail)["error"], "[credential redacted]")
        key = 'fake-apostrophe\'quote"slash\\credential'
        payload = {"error": {"message": key, "details": [key]}}
        with self.assertRaises(LLMError) as raised:
            RequestModelClient(configuration(api_key=key),
                               opener=lambda *a, **kw: Response(payload)).complete("", [])
        detail = str(raised.exception).split(": ", 1)[1]
        self.assertEqual(json.loads(detail), {"message": "[credential redacted]",
                                             "details": ["[credential redacted]"]})

    def test_https_connection_pins_public_address_and_retains_original_tls_hostname(self):
        handler = _PinnedHTTPSHandler(("93.184.216.34",))
        transport_socket = mock.Mock()
        tls_context = mock.Mock()
        provider_request = urllib.request.Request(
            "https://models.example:8443/v1/chat/completions")

        def inspect_connection(factory, request, **kwargs):
            connection = factory(request.host, timeout=5.0, context=tls_context)
            self.assertEqual(connection.host, "models.example")
            connection.connect()
            return "connected"

        with mock.patch.object(handler, "do_open", side_effect=inspect_connection), \
                mock.patch("eagent.harness.request_client.socket.socket", return_value=transport_socket), \
                mock.patch("eagent.harness.request_client.socket.getaddrinfo",
                           return_value=[(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("10.0.0.1", 8443))]) as dns:
            self.assertEqual(handler.https_open(provider_request), "connected")
            dns.assert_not_called()
        transport_socket.connect.assert_called_once_with(("93.184.216.34", 8443))
        tls_context.wrap_socket.assert_called_once_with(transport_socket, server_hostname="models.example")

    def test_redirects_cannot_forward_the_key_or_masquerade_as_completion(self):
        with self.assertRaisesRegex(LLMError, "redirected"):
            _RejectRedirects().redirect_request(None, None, 302, "Found", {}, "https://other.example")
        reply = Response({"choices": [{"message": {"content": "answer"}}]})
        reply.status = 302
        with self.assertRaisesRegex(LLMError, "redirected"):
            RequestModelClient(configuration(), opener=lambda *a, **kw: reply).complete("", [])
        error = urllib.error.HTTPError(URL, 307, "Temporary Redirect", {"Location": "https://other.example"}, None)
        with self.assertRaisesRegex(LLMError, "redirected"):
            RequestModelClient(configuration(), opener=mock.Mock(side_effect=error)).complete("", [])

    def test_empty_invalid_and_truncated_responses_are_failures(self):
        for payload in ([], {"choices": []}, {"choices": [None]},
                        {"choices": [{"finish_reason": "length", "message": {"content": "partial"}}]},
                        {"choices": [{"message": {"content": ""}}]}):
            with self.subTest(payload=payload):
                with self.assertRaises(LLMError):
                    RequestModelClient(configuration(), opener=lambda *a, **kw: Response(payload)).complete("", [])
        with self.assertRaisesRegex(LLMError, "token limit"):
            RequestModelClient(configuration(provider="anthropic", protocol="anthropic_messages"),
                opener=lambda *a, **kw: Response({"stop_reason": "max_tokens", "content": []})).complete("", [])


# ==========================================================================
class TheRequestScopedClientObeysARefusalThatNamesItsFix(unittest.TestCase):
    """The browser-supplied path adapts exactly as the server-default one does.

    This is the client behind "Browser + API" when the page posts through the
    Python backend, so a reader's own key and model reach it. A service refuses
    with a 400 naming one change; that change is made, recorded for the caveat,
    and remembered so a six-turn run pays the refusal once.
    """

    @staticmethod
    def _refusing(message, then, *, sink=None, code=400, times=1):
        state = {"left": times}

        def opener(request, timeout=None):
            if sink is not None:
                sink.append(json.loads(request.data))
            if state["left"] > 0:
                state["left"] -= 1
                raise urllib.error.HTTPError(
                    URL, code, "Bad Request", {},
                    io.BytesIO(json.dumps({"error": {"message": message}}).encode()))
            return Response(then)
        return opener

    ANSWER = {"choices": [{"finish_reason": "stop", "message": {"content": "answer"}}]}

    def test_a_required_output_limit_is_supplied_in_the_field_named(self):
        sent = []
        client = RequestModelClient(configuration(), opener=self._refusing(
            "Missing required parameter: 'max_completion_tokens'.", self.ANSWER, sink=sent))
        self.assertEqual(client.complete("s", [{"role": "user", "content": "x"}]), "answer")
        self.assertNotIn("max_completion_tokens", sent[0])
        self.assertEqual(sent[1]["max_completion_tokens"], OPENING_OUTPUT_LIMIT)
        self.assertEqual(len(client.adaptations), 1)
        self.assertIn("requires", client.adaptations[0])

    def test_a_stated_ceiling_lowers_the_anthropic_opening_ask(self):
        sent = []
        client = RequestModelClient(
            configuration(provider="anthropic", protocol="anthropic_messages",
                          api_url="https://93.184.216.34/v1/messages"),
            opener=self._refusing(
                "max_tokens: 8192 > 4096, which is the maximum allowed number of "
                "output tokens for claude-3-haiku-20240307",
                {"content": [{"type": "text", "text": "answer"}]}, sink=sent))
        self.assertEqual(client.complete("s", [{"role": "user", "content": "x"}]), "answer")
        self.assertEqual(sent[0]["max_tokens"], OPENING_OUTPUT_LIMIT)
        self.assertEqual(sent[1]["max_tokens"], 4096, "the model's number, not a guess")
        self.assertIn("4096", client.adaptations[0])

    def test_nothing_is_rewritten_for_a_status_that_is_not_400(self):
        for code in (401, 403, 429, 500):
            with self.subTest(code=code):
                sent = []
                client = RequestModelClient(configuration(), opener=self._refusing(
                    "Missing required parameter: 'max_tokens'.", self.ANSWER,
                    sink=sent, code=code))
                with self.assertRaisesRegex(LLMError, f"HTTP {code}"):
                    client.complete("s", [{"role": "user", "content": "x"}])
                self.assertEqual(len(sent), 1)
                self.assertEqual(list(client.adaptations), [])

    def test_a_400_that_names_no_change_is_raised_as_it_stands(self):
        sent = []
        client = RequestModelClient(configuration(), opener=self._refusing(
            "Your credit balance is too low to access the API.", self.ANSWER, sink=sent))
        with self.assertRaisesRegex(LLMError, "credit balance"):
            client.complete("s", [{"role": "user", "content": "x"}])
        self.assertEqual(len(sent), 1)
        self.assertEqual(list(client.adaptations), [])

    def test_the_key_never_reaches_an_adaptation_record_or_the_refusal(self):
        client = RequestModelClient(configuration(), opener=self._refusing(
            f"Missing required parameter: 'max_tokens'. Key {KEY} was accepted.",
            self.ANSWER))
        client.complete("s", [{"role": "user", "content": "x"}])
        self.assertNotIn(KEY, " ".join(client.adaptations))

    def test_what_the_service_asked_for_is_remembered_across_turns(self):
        sent = []

        def opener(request, timeout=None):
            body = json.loads(request.data)
            sent.append(body)
            if "max_completion_tokens" not in body:
                raise urllib.error.HTTPError(
                    URL, 400, "Bad Request", {}, io.BytesIO(json.dumps(
                        {"error": {"message": "Missing required parameter: "
                                              "'max_completion_tokens'."}}).encode()))
            return Response(self.ANSWER)

        client = RequestModelClient(configuration(), opener=opener)
        for _ in range(3):
            client.complete("s", [{"role": "user", "content": "x"}])
        self.assertEqual(len(sent), 4, "one refused, then three straight through")
        self.assertEqual(list(client.adaptations), [],
                         "the record is per call, and this call needed no change")


if __name__ == "__main__":
    unittest.main()


class Stream(io.BytesIO):
    """A urlopen body that is a server-sent event stream."""

    status = 200

    def __init__(self, *events, done=True):
        body = "".join("data: " + json.dumps(event) + "\n\n" for event in events)
        super().__init__((body + ("data: [DONE]\n\n" if done else "")).encode())


def chat_events(text, *, finish="stop", thinking=""):
    events = [{"choices": [{"delta": {"reasoning_content": thinking}}]}] if thinking else []
    events += [{"choices": [{"delta": {"content": piece}}]} for piece in text]
    return events + [{"choices": [{"delta": {}, "finish_reason": finish}]}]


def message_events(text, *, stop="end_turn", thinking=""):
    events = [{"type": "message_start", "message": {"content": []}}]
    if thinking:
        events.append({"type": "content_block_delta",
                       "delta": {"type": "thinking_delta", "thinking": thinking}})
    events += [{"type": "content_block_delta",
                "delta": {"type": "text_delta", "text": piece}} for piece in text]
    return events + [{"type": "message_delta", "delta": {"stop_reason": stop}}]


class TheRequestScopedClientStreamsSoASlowModelIsNotAStalledOne(unittest.TestCase):
    """The browser's own backend path, bounded on silence rather than duration.

    ``urllib`` applies its timeout to each socket read, so an unstreamed reply
    that takes minutes to generate is minutes of silence and raises. Streamed,
    the same reply keeps the socket busy and the timeout bounds a stall.
    """

    def _client(self, body, **changes):
        seen = []

        def opener(request, **kwargs):
            seen.append((request, kwargs))
            return body() if callable(body) else body

        return RequestModelClient(configuration(**changes), opener=opener), seen

    def test_both_wire_formats_ask_to_be_streamed(self):
        for provider, protocol, events in (
            ("openai", "openai_chat", chat_events("ok")),
            ("minimax_cn", "openai_chat", chat_events("ok")),
            ("anthropic", "anthropic_messages", message_events("ok")),
        ):
            with self.subTest(provider=provider):
                client, seen = self._client(lambda e=events: Stream(*e),
                                            provider=provider, protocol=protocol)
                self.assertEqual(client.complete("s", [{"role": "user", "content": "q"}]), "ok")
                self.assertIs(json.loads(seen[0][0].data)["stream"], True)
                self.assertEqual(seen[0][1]["timeout"], PROVIDER_SILENCE_SECONDS)

    def test_thinking_never_becomes_the_answer(self):
        client, _ = self._client(Stream(*chat_events("the answer", thinking="weighing")),
                                 provider="minimax_cn")
        self.assertEqual(client.complete("s", []), "the answer")
        client, _ = self._client(Stream(*message_events("the answer", thinking="weighing")),
                                 provider="anthropic", protocol="anthropic_messages")
        self.assertEqual(client.complete("s", []), "the answer")

    def test_a_truncated_stream_is_reported_as_truncated(self):
        client, _ = self._client(Stream(*chat_events("cut", finish="length")))
        with self.assertRaisesRegex(LLMError, "output token limit"):
            client.complete("s", [])
        client, _ = self._client(Stream(*message_events("cut", stop="max_tokens")),
                                 provider="anthropic", protocol="anthropic_messages")
        with self.assertRaisesRegex(LLMError, "output token limit"):
            client.complete("s", [])

    def test_an_error_inside_a_200_stream_is_surfaced(self):
        client, _ = self._client(Stream({"base_resp": {"status_code": 1004,
                                                       "status_msg": "login fail"}}),
                                 provider="minimax_cn")
        with self.assertRaisesRegex(LLMError, "login fail"):
            client.complete("s", [])
        client, _ = self._client(Stream({"error": {"message": "overloaded"}}))
        with self.assertRaisesRegex(LLMError, "overloaded"):
            client.complete("s", [])

    def test_a_reply_that_ignores_streaming_is_still_read(self):
        client, _ = self._client(Response({"choices": [{"message": {"content": "whole"}}]}))
        self.assertEqual(client.complete("s", []), "whole")

    def test_a_stream_that_carries_nothing_is_a_failure(self):
        client, _ = self._client(Stream())
        with self.assertRaisesRegex(LLMError, "holds no final message content"):
            client.complete("s", [])

    def test_a_streamed_failure_carries_no_key(self):
        client, _ = self._client(Stream({"error": {"message": "bad key " + KEY}}))
        with self.assertRaises(LLMError) as caught:
            client.complete("s", [])
        self.assertNotIn(KEY, str(caught.exception))
        self.assertIn("[credential redacted]", str(caught.exception))
