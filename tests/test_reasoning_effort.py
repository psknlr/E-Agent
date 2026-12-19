"""How long a MiniMax model thinks: the setting, where it goes, and what is said when it was too long.

MiniMax's chat completions take ``reasoning_effort`` -- five levels, documented
for MiniMax-M4, MiniMax-M4-Highspeed and MiniMax-M3.1-Flash, and ``max`` when it
is left out. A model on its default thinks the longest, and a model that thinks
for longer than the silence limit is ended without an answer. These tests pin
the whole path on the Python side, as ``tests/browser-agent.test.cjs`` pins it
in the page:

* the level is sent only when it was chosen, only to MiniMax, and never in the
  spelling MiniMax refuses (``thinking`` disabled, ``none``);
* anything that is not one of the five levels is refused before a request,
  and so is a level for a provider that has none;
* a gateway that does not know the field has it dropped by name and the drop is
  reported -- and is not remembered, because the setting still says what it
  said, so every run made without it must say so itself;
* a complaint about the *value* is raised as it stands, never answered by
  taking the user's choice away;
* a request ended for silence, and a reply that holds only reasoning, name the
  setting where lowering it could help, and say nothing where it cannot;
* the level is part of the record of what answered, and a backend says it takes
  the setting before a page sends it.
"""

from __future__ import annotations

import io
import json
import os
import unittest
import urllib.error
from typing import Any
from unittest import mock

from click.testing import CliRunner

from eagent.harness.llm import (EFFORT_DEFAULT, EFFORT_MODELS, REASONING_EFFORTS,
                                EchoClient, LLMError, adapt_request, check_reasoning_effort,
                                effort_note, new_memo, silent)
from eagent.harness.providers import (OpenAIChatClient, ProviderNotConfiguredError,
                                      build_client)
from eagent.harness.request_client import RequestModelClient, RequestModelConfig
from eagent.harness.toolloop import ToolLoop, reference_tools
from eagent.web import AgentService, WebConfig, _JSONProtocolClient

KEY = "reasoning-effort-secret-0123456789"
URL = "https://93.184.216.34/v1/chat/completions"
ANSWER = json.dumps({"reasoning": "Ready to inspect the reference evidence."})
FIELD = ("reasoning_effort must be one of low, medium, high, xhigh, max, "
         "or empty for the provider's own default.")
DEFAULT_NOTE = ("Reasoning effort is at the provider's default (max for MiniMax-M4); a lower "
                "level thinks for less time, and can be chosen {where}. Send the question again.")
GENERIC = ("choose a model or a setting that thinks for less time",
           "a model or a setting that thinks for less time is the likelier way through")
LEVELS = ("low", "medium", "high", "xhigh", "max")


# ---- canned replies -------------------------------------------------------
class Body(io.BytesIO):
    """A urlopen context manager over one canned body."""

    status = 200

    def __init__(self, raw: bytes | dict[str, Any]) -> None:
        super().__init__(raw if isinstance(raw, bytes) else json.dumps(raw).encode())

    def __enter__(self) -> "Body":
        return self

    def __exit__(self, *exc: object) -> None:
        return None


class Quiet(Body):
    """A reply that began and then went silent: the read times out."""

    def read(self, *args: Any) -> bytes:                    # noqa: ANN401
        raise TimeoutError("timed out")


def chunk(fields: dict[str, Any], finish: str | None = None) -> dict[str, Any]:
    delta = {**fields, "role": "assistant"}
    return {"model": "MiniMax-M4", "choices": [{"index": 0, "delta": delta,
                                                **({"finish_reason": finish} if finish else {})}]}


def wire(*events: Any, done: bool = True) -> bytes:
    body = "".join("data: " + json.dumps(event) + "\n\n" for event in events)
    return (body + ("data: [DONE]\n\n" if done else "")).encode()


READY = wire(chunk({"content": ANSWER}, "stop"))
# What an empty reply of each kind looks like on the wire.
CLOSED_ON_A_LONG_THINK = wire(chunk({"reasoning_content": "weighing the scaffolds, "}),
                              chunk({"reasoning_content": "and then"}), done=False)
ONLY_REASONING = wire(chunk({"reasoning_content": "weighing the scaffolds"}),
                      chunk({}, "stop"))
UNCLOSED_THINK = wire(chunk({"content": "<think>weighing the scaffolds, and then"}, "stop"))


def capturing(reply: bytes | dict[str, Any], sink: list[dict[str, Any]]):
    def opener(request, timeout=None, **kwargs):            # noqa: ANN001
        sink.append(json.loads(request.data.decode()))
        return Body(reply)
    return opener


def refused(message: str) -> urllib.error.HTTPError:
    return urllib.error.HTTPError("u", 400, "Bad Request", {}, io.BytesIO(
        json.dumps({"error": {"message": message}}).encode()))


def request_config(**changes: Any) -> RequestModelConfig:
    values = {"provider": "minimax_cn", "protocol": "openai_chat", "api_key": KEY,
              "model": "MiniMax-M4", "api_url": URL, **changes}
    return RequestModelConfig.from_payload(values)


def server_client(reply: Any, *, model: str = "MiniMax-M4", provider: str = "minimax",
                  **kwargs: Any) -> OpenAIChatClient:
    opener = reply if callable(reply) else (lambda request, timeout=None, **kw: Body(reply))
    return OpenAIChatClient(model, provider=provider, opener=opener, **kwargs)


def page_client(reply: Any, **changes: Any) -> RequestModelClient:
    opener = reply if callable(reply) else (lambda request, timeout=None, **kw: Body(reply))
    return RequestModelClient(request_config(**changes), opener=opener)


class WithKeys(unittest.TestCase):
    def setUp(self) -> None:
        patcher = mock.patch.dict(os.environ, {"MINIMAX_API_KEY": KEY, "OPENAI_API_KEY": KEY,
                                               "ANTHROPIC_API_KEY": KEY})
        patcher.start()
        self.addCleanup(patcher.stop)


# ==========================================================================
class TheLevelsAreTheFiveMiniMaxDocuments(unittest.TestCase):
    def test_the_five_levels_the_default_and_the_models_are_stated_once(self) -> None:
        self.assertEqual(REASONING_EFFORTS, LEVELS)
        self.assertEqual(EFFORT_DEFAULT, "max")
        self.assertEqual(EFFORT_MODELS, ("MiniMax-M4", "MiniMax-M4-Highspeed", "MiniMax-M3.1-Flash"))
        self.assertNotIn("none", REASONING_EFFORTS, "thinking cannot be turned off on these models")

    def test_every_level_is_accepted_for_both_minimax_hosts(self) -> None:
        for level in LEVELS:
            with self.subTest(level=level):
                self.assertEqual(check_reasoning_effort(level, minimax=True, provider="minimax"), level)

    def test_nothing_and_the_empty_string_are_the_providers_own_default(self) -> None:
        for chosen in (None, ""):
            for minimax in (True, False):
                with self.subTest(chosen=chosen, minimax=minimax):
                    self.assertEqual(check_reasoning_effort(chosen, minimax=minimax), "")

    def test_a_level_outside_the_five_is_refused_and_none_is_not_one_of_them(self) -> None:
        for bad in ("none", "off", "disabled", "minimal", "ultra", "LOW", "Low", " low", "low ",
                    3, True, ["low"], {}, b"low"):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError) as caught:
                    check_reasoning_effort(bad, minimax=True, provider="minimax")
                self.assertEqual(str(caught.exception), FIELD)

    def test_only_minimax_has_a_level_to_set(self) -> None:
        for provider in ("openai", "anthropic", "custom"):
            with self.subTest(provider=provider):
                with self.assertRaises(ValueError) as caught:
                    check_reasoning_effort("low", minimax=False, provider=provider)
                self.assertEqual(
                    str(caught.exception),
                    f"reasoning_effort is a setting for MiniMax models. Leave it empty for {provider}.")
        with self.assertRaisesRegex(ValueError, "Leave it empty for this provider"):
            check_reasoning_effort("low", minimax=False)

    def test_an_unknown_level_is_named_as_such_before_the_provider_is_considered(self) -> None:
        with self.assertRaisesRegex(ValueError, "must be one of low, medium"):
            check_reasoning_effort("ultra", minimax=False, provider="openai")


# ==========================================================================
class TheAdviceIsGivenOnlyWhereItCanHelp(unittest.TestCase):
    where = "by some setting"

    def note(self, model: str, effort: str = "", *, minimax: bool = True) -> str:
        return effort_note(model, effort, minimax=minimax, where=self.where)

    def test_on_the_default_it_names_the_default_and_the_model(self) -> None:
        self.assertEqual(self.note("MiniMax-M4"), " " + DEFAULT_NOTE.format(where=self.where))

    def test_a_level_in_force_is_named_instead(self) -> None:
        for level in ("medium", "high", "xhigh", "max"):
            with self.subTest(level=level):
                self.assertEqual(
                    self.note("MiniMax-M4", level),
                    f" Reasoning effort is set to {level}; a lower level thinks for less time, "
                    f"and can be chosen {self.where}. Send the question again.")

    def test_every_documented_model_is_advised_whatever_its_letters_or_spaces(self) -> None:
        for model in (*EFFORT_MODELS, "minimax-m4", " MiniMax-M4-Highspeed ", "MINIMAX-M3.1-FLASH"):
            with self.subTest(model=model):
                self.assertIn("a lower level thinks for less time", self.note(model))

    def test_it_is_not_given_once_the_level_is_as_low_as_it_goes(self) -> None:
        self.assertEqual(self.note("MiniMax-M4", "low"), "")

    def test_it_is_not_given_for_a_model_no_one_documented_it_for(self) -> None:
        for model in ("MiniMax-M3", "MiniMax-M4-Flash", "model-example", "", "gpt-5"):
            with self.subTest(model=model):
                self.assertEqual(self.note(model), "")
                self.assertEqual(self.note(model, "high"), "")

    def test_it_is_not_given_for_a_provider_that_has_no_such_setting(self) -> None:
        self.assertEqual(self.note("MiniMax-M4", minimax=False), "")

    def test_the_silence_error_says_what_is_known_and_adds_the_advice_after_it(self) -> None:
        plain = silent("the minimax call failed", 120.0)
        self.assertIsInstance(plain, LLMError)
        self.assertEqual(
            str(plain),
            "the minimax call failed: the model API stopped sending data for 120 s and the request "
            "was ended; no completion was verified. The answer so far was discarded, so nothing "
            "partial is shown as if it were complete.")
        self.assertTrue(str(silent("x", 120.0, " Advice.")).endswith("complete. Advice."))


# ==========================================================================
class ARequestCarriesTheLevelOnlyWhenOneWasChosen(WithKeys):
    def test_a_chosen_level_is_a_top_level_field_for_either_host(self) -> None:
        for provider in ("minimax", "minimax_cn"):
            for level in LEVELS:
                with self.subTest(provider=provider, level=level):
                    sent: list[dict[str, Any]] = []
                    client = OpenAIChatClient("MiniMax-M4", provider=provider, reasoning_effort=level,
                                              opener=capturing(READY, sent))
                    self.assertEqual(client.complete("s", [{"role": "user", "content": "q"}]), ANSWER)
                    self.assertEqual(sent[0]["reasoning_effort"], level)
                    self.assertIs(sent[0]["reasoning_split"], True, "the split of thinking is as before")
                    for other in ("thinking", "effort", "reasoning", "output_config"):
                        self.assertNotIn(other, sent[0], f"{other} is not how this protocol names it")

    def test_with_none_chosen_the_request_is_exactly_what_it_was(self) -> None:
        for chosen in (None, ""):
            with self.subTest(chosen=chosen):
                sent: list[dict[str, Any]] = []
                client = OpenAIChatClient("MiniMax-M4", provider="minimax", reasoning_effort=chosen,
                                          opener=capturing(READY, sent))
                client.complete("s", [{"role": "user", "content": "q"}])
                self.assertNotIn("reasoning_effort", sent[0])
                self.assertEqual(client.reasoning_effort, "")

    def test_the_model_name_does_not_decide_it_the_provider_does(self) -> None:
        for model in (*EFFORT_MODELS, "MiniMax-M3", "model-example"):
            with self.subTest(model=model):
                sent: list[dict[str, Any]] = []
                OpenAIChatClient(model, provider="minimax", reasoning_effort="high",
                                 opener=capturing(READY, sent)).complete("s", [])
                self.assertEqual(sent[0]["reasoning_effort"], "high")

    def test_a_provider_that_has_none_refuses_a_level_when_the_client_is_built(self) -> None:
        for provider in ("openai", "anthropic"):
            with self.subTest(provider=provider):
                with self.assertRaisesRegex(ValueError, "is a setting for MiniMax models"):
                    OpenAIChatClient("m", provider=provider, reasoning_effort="low")
        for provider in ("openai", "minimax"):
            with self.subTest(provider=provider, chosen="empty"):
                OpenAIChatClient("m", provider=provider, reasoning_effort="")

    def test_a_level_that_is_not_one_of_the_five_is_refused_when_the_client_is_built(self) -> None:
        for bad in ("none", "ultra", "LOW"):
            with self.subTest(bad=bad):
                with self.assertRaisesRegex(ValueError, "must be one of low, medium, high, xhigh, max"):
                    OpenAIChatClient("MiniMax-M4", provider="minimax", reasoning_effort=bad)

    def test_a_page_supplied_model_sends_it_the_same_way(self) -> None:
        for provider in ("minimax", "minimax_cn"):
            for level in LEVELS:
                with self.subTest(provider=provider, level=level):
                    sent: list[dict[str, Any]] = []
                    client = RequestModelClient(request_config(provider=provider, reasoning_effort=level),
                                                opener=capturing(READY, sent))
                    self.assertEqual(client.complete("s", [{"role": "user", "content": "q"}]), ANSWER)
                    self.assertEqual(sent[0]["reasoning_effort"], level)
                    for other in ("thinking", "effort", "output_config"):
                        self.assertNotIn(other, sent[0])
                    self.assertEqual(client.reasoning_effort, level)

    def test_a_page_supplied_model_with_none_chosen_sends_nothing(self) -> None:
        sent: list[dict[str, Any]] = []
        client = RequestModelClient(request_config(), opener=capturing(READY, sent))
        client.complete("s", [])
        self.assertNotIn("reasoning_effort", sent[0])
        self.assertEqual(client.reasoning_effort, "")

    def test_no_other_provider_is_sent_one_even_with_a_minimax_model_name(self) -> None:
        sent: list[dict[str, Any]] = []
        for provider in ("openai", "custom"):
            RequestModelClient(request_config(provider=provider, model="MiniMax-M4"),
                               opener=capturing({"choices": [{"message": {"content": ANSWER},
                                                              "finish_reason": "stop"}]}, sent)).complete("s", [])
        for body in sent:
            for name in ("reasoning_effort", "thinking", "effort"):
                self.assertNotIn(name, body)


class ThePayloadMayCarryTheSettingAndNothingElse(unittest.TestCase):
    base = {"provider": "minimax_cn", "protocol": "openai_chat", "api_key": KEY,
            "model": "MiniMax-M4", "api_url": URL}

    def test_it_is_optional_and_empty_means_the_providers_default(self) -> None:
        for payload in (self.base, {**self.base, "reasoning_effort": ""}):
            with self.subTest(payload=sorted(payload)):
                config = RequestModelConfig.from_payload(payload)
                self.assertEqual(config.reasoning_effort, "")
                self.assertNotIn("reasoning_effort", config.public_metadata())

    def test_a_chosen_level_is_kept_and_shown_but_the_key_never_is(self) -> None:
        for level in LEVELS:
            with self.subTest(level=level):
                config = RequestModelConfig.from_payload({**self.base, "reasoning_effort": level})
                self.assertEqual(config.reasoning_effort, level)
                self.assertEqual(config.public_metadata(), {
                    "provider": "minimax_cn", "protocol": "openai_chat", "model": "MiniMax-M4",
                    "api_url": URL, "reasoning_effort": level})
                self.assertNotIn(KEY, json.dumps(config.public_metadata()))
                self.assertNotIn(KEY, repr(config))

    def test_anything_that_is_not_text_is_refused_by_what_it_is(self) -> None:
        for bad in (3, None, True, ["low"], {"level": "low"}):
            with self.subTest(bad=bad):
                with self.assertRaisesRegex(ValueError, "reasoning_effort must be text"):
                    RequestModelConfig.from_payload({**self.base, "reasoning_effort": bad})

    def test_a_string_outside_the_five_is_refused(self) -> None:
        for bad in ("none", "ultra", "HIGH", " low"):
            with self.subTest(bad=bad):
                with self.assertRaisesRegex(ValueError, "must be one of low, medium, high, xhigh, max"):
                    RequestModelConfig.from_payload({**self.base, "reasoning_effort": bad})

    def test_a_provider_that_has_none_refuses_a_level_and_accepts_an_empty_one(self) -> None:
        for provider, protocol in (("openai", "openai_chat"), ("anthropic", "anthropic_messages"),
                                   ("custom", "openai_chat")):
            values = {**self.base, "provider": provider, "protocol": protocol}
            with self.subTest(provider=provider):
                with self.assertRaisesRegex(ValueError, "is a setting for MiniMax models"):
                    RequestModelConfig.from_payload({**values, "reasoning_effort": "low"})
                self.assertEqual(
                    RequestModelConfig.from_payload({**values, "reasoning_effort": ""}).reasoning_effort, "")

    def test_the_five_fields_are_still_required_and_a_stray_one_is_still_refused(self) -> None:
        required = "model_config requires provider, protocol, api_key, model and api_url."
        for name in self.base:
            with self.subTest(missing=name):
                payload = {key: value for key, value in self.base.items() if key != name}
                with self.assertRaisesRegex(ValueError, required):
                    RequestModelConfig.from_payload({**payload, "reasoning_effort": "low"})
        for payload in ({**self.base, "surprise": 1}, {**self.base, "surprise": 1, "reasoning_effort": "low"}):
            with self.subTest(payload=sorted(payload)):
                with self.assertRaisesRegex(ValueError, required):
                    RequestModelConfig.from_payload(payload)


# ==========================================================================
class BuildingAClientRefusesWhatCannotBeSent(WithKeys):
    def test_a_minimax_client_carries_the_level_it_was_built_with(self) -> None:
        client = build_client("minimax", "MiniMax-M4", reasoning_effort="high")
        self.assertEqual(client.reasoning_effort, "high")
        self.assertEqual(build_client("minimax_cn", "MiniMax-M4").reasoning_effort, "")

    def test_another_provider_is_refused_in_the_boundarys_own_error_type(self) -> None:
        for provider in ("openai", "anthropic"):
            with self.subTest(provider=provider):
                with self.assertRaisesRegex(LLMError, "is a setting for MiniMax models"):
                    build_client(provider, "m", reasoning_effort="low")

    def test_an_empty_level_builds_every_client_as_before(self) -> None:
        for provider in ("openai", "anthropic", "minimax"):
            with self.subTest(provider=provider):
                build_client(provider, "m", reasoning_effort="")
                build_client(provider, "m", reasoning_effort=None)

    def test_the_usage_error_is_said_before_a_missing_key(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(LLMError) as caught:
                build_client("openai", "m", reasoning_effort="low")
            self.assertNotIsInstance(caught.exception, ProviderNotConfiguredError)
            with self.assertRaises(ProviderNotConfiguredError):
                build_client("openai", "m")
            with self.assertRaisesRegex(LLMError, "must be one of"):
                build_client("minimax", "MiniMax-M4", reasoning_effort="none")


# ==========================================================================
class AGatewayThatDoesNotKnowTheSettingHasItDroppedAndSaysSo(unittest.TestCase):
    dropped = "dropped reasoning_effort, which this model does not accept (it thinks at its own default depth)"

    def test_a_refusal_of_the_field_drops_it_and_is_not_remembered(self) -> None:
        for detail in ("Unrecognized request argument supplied: reasoning_effort",
                       "Unsupported parameter: 'reasoning_effort'",
                       "Extra inputs are not permitted: reasoning_effort",
                       "unknown field `reasoning_effort`"):
            with self.subTest(detail=detail):
                body = {"model": "m", "messages": [], "reasoning_split": True, "reasoning_effort": "low"}
                memo = new_memo()
                self.assertEqual(adapt_request(body, detail, memo), self.dropped)
                self.assertNotIn("reasoning_effort", body)
                self.assertEqual(body["model"], "m")
                self.assertIn("reasoning_split", body, "only the named field goes")
                self.assertEqual(memo["dropped"], [], "the setting still says what it said, so it is asked again")

    def test_what_a_gateway_said_about_the_split_is_still_remembered(self) -> None:
        body = {"model": "m", "messages": [], "reasoning_split": True, "reasoning_effort": "low"}
        memo = new_memo()
        self.assertEqual(adapt_request(body, "Unrecognized request argument supplied: reasoning_split", memo),
                         "dropped reasoning_split, which this model does not accept")
        self.assertEqual(memo["dropped"], ["reasoning_split"])
        self.assertEqual(body["reasoning_effort"], "low")

    def test_a_complaint_about_the_value_is_raised_as_it_stands(self) -> None:
        for detail in ("Invalid value for reasoning_effort: 'xhigh'. Supported values are: 'low', 'medium', 'high'.",
                       "reasoning_effort must be one of [low, medium, high]",
                       "Unsupported value: 'max' is not supported for reasoning_effort with this model.",
                       "Invalid parameter: reasoning_effort expected one of low, medium, high.",
                       "reasoning_effort: allowed choices are low, medium"):
            with self.subTest(detail=detail):
                body = {"model": "m", "messages": [], "reasoning_effort": "xhigh"}
                memo = new_memo()
                self.assertEqual(adapt_request(body, detail, memo), "")
                self.assertEqual(body["reasoning_effort"], "xhigh", "the user's choice is not taken away")
                self.assertEqual(memo["dropped"], [])

    def test_a_refusal_that_does_not_name_it_leaves_it_alone(self) -> None:
        body = {"model": "m", "messages": [], "reasoning_effort": "low"}
        self.assertEqual(adapt_request(body, "Your credit balance is too low to access the API.", new_memo()), "")
        self.assertIn("reasoning_effort", body)

    def test_a_field_the_body_does_not_carry_is_not_dropped_from_thin_air(self) -> None:
        body = {"model": "m", "messages": []}
        self.assertEqual(adapt_request(body, "Unsupported parameter: reasoning_effort", new_memo()), "")

    def test_the_server_client_drops_it_reports_it_and_asks_again_next_call(self) -> None:
        sent: list[dict[str, Any]] = []

        def gateway(request, timeout=None, **kwargs):                   # noqa: ANN001
            body = json.loads(request.data.decode())
            sent.append(body)
            if "reasoning_effort" in body:
                raise refused("Unrecognized request argument supplied: reasoning_effort")
            return Body(READY)

        with mock.patch.dict(os.environ, {"MINIMAX_API_KEY": KEY}):
            client = server_client(gateway, reasoning_effort="low")
            self.assertEqual(client.complete("s", []), ANSWER)
            self.assertEqual([("reasoning_effort" in body) for body in sent], [True, False])
            self.assertEqual(client.adaptations, [self.dropped])
            self.assertEqual(client.complete("s", []), ANSWER)
            self.assertEqual([("reasoning_effort" in body) for body in sent], [True, False, True, False],
                             "a refusal that is not remembered is paid again, and reported again")
            self.assertEqual(client.adaptations, [self.dropped])

    def test_the_page_supplied_client_does_the_same(self) -> None:
        sent: list[dict[str, Any]] = []

        def gateway(request, timeout=None, **kwargs):                   # noqa: ANN001
            body = json.loads(request.data.decode())
            sent.append(body)
            if "reasoning_effort" in body:
                raise refused("Unsupported parameter: reasoning_effort")
            return Body(READY)

        client = page_client(gateway, reasoning_effort="medium")
        self.assertEqual(client.complete("s", []), ANSWER)
        self.assertEqual([("reasoning_effort" in body) for body in sent], [True, False])
        self.assertEqual(client.adaptations, [self.dropped])

    def test_a_refusal_about_the_value_is_an_error_not_a_retry(self) -> None:
        for build in (lambda opener: server_client(opener, reasoning_effort="xhigh"),
                      lambda opener: page_client(opener, reasoning_effort="xhigh")):
            sent: list[dict[str, Any]] = []

            def gateway(request, timeout=None, **kwargs):               # noqa: ANN001
                sent.append(json.loads(request.data.decode()))
                raise refused("Invalid value for reasoning_effort: 'xhigh'. Supported values are: 'low', 'medium'.")

            with mock.patch.dict(os.environ, {"MINIMAX_API_KEY": KEY}):
                client = build(gateway)
                with self.assertRaisesRegex(LLMError, "HTTP 400.*Supported values are"):
                    client.complete("s", [])
            self.assertEqual(len(sent), 1, "the request is not rewritten and sent again")
            self.assertEqual(sent[0]["reasoning_effort"], "xhigh")
            self.assertEqual(client.adaptations, [])


# ==========================================================================
class ARequestEndedForSilenceNamesTheSettingWhereItCanHelp(WithKeys):
    """``urllib`` raises a bare ``TimeoutError`` for a socket that was silent for the whole window."""

    @staticmethod
    def stalls(where: str):
        def opener(request, timeout=None, **kwargs):                    # noqa: ANN001
            if where == "waiting":
                raise TimeoutError("timed out")
            return Quiet(b"")
        return opener

    def test_waiting_for_the_reply_and_going_quiet_part_way_are_both_silence(self) -> None:
        for where in ("waiting", "reading"):
            with self.subTest(where=where):
                with self.assertRaises(LLMError) as caught:
                    server_client(self.stalls(where)).complete("s", [])
                text = str(caught.exception)
                self.assertTrue(text.startswith("the minimax call failed: the model API stopped sending "
                                                "data for 120 s and the request was ended; "
                                                "no completion was verified."), text)
                self.assertIn("nothing partial is shown as if it were complete.", text)

    def test_the_server_client_says_where_to_change_it(self) -> None:
        where = "by setting EAGENT_REASONING_EFFORT on the server, or --reasoning-effort on the command"
        with self.assertRaises(LLMError) as caught:
            server_client(self.stalls("waiting")).complete("s", [])
        self.assertTrue(str(caught.exception).endswith(" " + DEFAULT_NOTE.format(where=where)), str(caught.exception))

    def test_the_page_supplied_client_says_where_to_change_it(self) -> None:
        with self.assertRaises(LLMError) as caught:
            page_client(self.stalls("reading")).complete("s", [])
        text = str(caught.exception)
        self.assertTrue(text.startswith("The minimax_cn call failed: the model API stopped sending data for 120 s"), text)
        self.assertTrue(text.endswith(" " + DEFAULT_NOTE.format(where="under Model settings, Reasoning effort")), text)

    def test_a_level_in_force_is_named_and_a_low_one_has_nothing_to_add(self) -> None:
        for effort, expected in (("high", "Reasoning effort is set to high; a lower level"),
                                 ("max", "Reasoning effort is set to max; a lower level")):
            with self.subTest(effort=effort):
                with self.assertRaises(LLMError) as caught:
                    server_client(self.stalls("waiting"), reasoning_effort=effort).complete("s", [])
                self.assertIn(expected, str(caught.exception))
        for build in (lambda: server_client(self.stalls("waiting"), reasoning_effort="low"),
                      lambda: page_client(self.stalls("waiting"), reasoning_effort="low")):
            with self.assertRaises(LLMError) as caught:
                build().complete("s", [])
            self.assertNotIn("Reasoning effort", str(caught.exception))
            self.assertNotIn("lower level", str(caught.exception))

    def test_a_model_without_the_setting_and_a_provider_without_it_say_nothing_about_it(self) -> None:
        for build in (lambda: server_client(self.stalls("waiting"), model="model-example"),
                      lambda: server_client(self.stalls("waiting"), model="MiniMax-M3"),
                      lambda: OpenAIChatClient("MiniMax-M4", provider="openai", opener=self.stalls("waiting")),
                      lambda: page_client(self.stalls("waiting"), model="model-example"),
                      lambda: page_client(self.stalls("waiting"), provider="custom", model="MiniMax-M4")):
            with self.assertRaises(LLMError) as caught:
                build().complete("s", [])
            self.assertIn("stopped sending data for 120 s", str(caught.exception))
            self.assertNotIn("Reasoning effort", str(caught.exception))

    def test_a_timeout_while_connecting_is_still_a_connection_failure(self) -> None:
        def opener(request, timeout=None, **kwargs):                    # noqa: ANN001
            raise urllib.error.URLError(TimeoutError("timed out"))

        for build in (lambda: server_client(opener), lambda: page_client(opener)):
            with self.assertRaises(LLMError) as caught:
                build().complete("s", [])
            self.assertNotIn("stopped sending data", str(caught.exception))
            self.assertNotIn("Reasoning effort", str(caught.exception))
            self.assertIn("call failed", str(caught.exception))


# ==========================================================================
class AnEmptyReplyOfALongThinkNamesTheSettingAndNeverTheGenericAdviceBesideIt(WithKeys):
    kinds = {"the stream was closed on a long reply": CLOSED_ON_A_LONG_THINK,
             "it finished on its reasoning alone": ONLY_REASONING,
             "a think block that never closes": UNCLOSED_THINK}

    def failure(self, client: Any) -> str:
        with self.assertRaises(LLMError) as caught:
            client.complete("s", [])
        return str(caught.exception)

    def test_the_default_level_is_named_for_both_clients(self) -> None:
        for name, reply in self.kinds.items():
            for label, build, where in (
                    ("server", lambda reply=reply: server_client(reply),
                     "by setting EAGENT_REASONING_EFFORT on the server, or --reasoning-effort on the command"),
                    ("page", lambda reply=reply: page_client(reply), "under Model settings, Reasoning effort")):
                with self.subTest(kind=name, client=label):
                    text = self.failure(build())
                    self.assertIn(DEFAULT_NOTE.format(where=where), text)
                    for generic in GENERIC:
                        self.assertNotIn(generic, text)

    def test_a_level_in_force_is_named_and_a_low_one_keeps_the_generic_advice(self) -> None:
        for name, reply in self.kinds.items():
            with self.subTest(kind=name, level="high"):
                text = self.failure(server_client(reply, reasoning_effort="high"))
                self.assertIn("Reasoning effort is set to high; a lower level thinks for less time", text)
                for generic in GENERIC:
                    self.assertNotIn(generic, text)
            with self.subTest(kind=name, level="low"):
                text = self.failure(server_client(reply, reasoning_effort="low"))
                self.assertNotIn("Reasoning effort", text)
                self.assertTrue(any(generic in text for generic in GENERIC), text)

    def test_a_model_without_the_setting_keeps_the_generic_advice(self) -> None:
        for name, reply in self.kinds.items():
            for build in (lambda reply=reply: server_client(reply, model="model-example"),
                          lambda reply=reply: page_client(reply, model="model-example")):
                with self.subTest(kind=name):
                    text = self.failure(build())
                    self.assertNotIn("Reasoning effort", text)
                    self.assertTrue(any(generic in text for generic in GENERIC), text)

    def test_an_empty_reply_that_no_think_length_explains_does_not_mention_it(self) -> None:
        for name, reply in {"the content filter": wire(chunk({}, "content_filter")),
                            "only its terminator": wire()}.items():
            with self.subTest(kind=name):
                self.assertNotIn("Reasoning effort", self.failure(server_client(reply)))


# ==========================================================================
class TheLevelIsPartOfTheRecordOfWhatAnswered(WithKeys):
    def transcript(self, client: Any) -> dict[str, Any]:
        loop = ToolLoop(client)
        loop.register_all(reference_tools())
        return loop.run("question")

    def test_a_chosen_level_is_named_right_after_the_provider(self) -> None:
        client = EchoClient([ANSWER])
        client.reasoning_effort = "medium"                      # type: ignore[attr-defined]
        record = self.transcript(client)
        keys = list(record)
        self.assertEqual(record["reasoning_effort"], "medium")
        self.assertEqual(keys[keys.index("provider") + 1], "reasoning_effort")

    def test_none_chosen_means_the_record_reads_as_it_always_did(self) -> None:
        self.assertNotIn("reasoning_effort", self.transcript(EchoClient([ANSWER])))
        client = EchoClient([ANSWER])
        client.reasoning_effort = ""                            # type: ignore[attr-defined]
        self.assertNotIn("reasoning_effort", self.transcript(client))

    def test_the_wrapper_the_server_uses_passes_it_through(self) -> None:
        wrapped = _JSONProtocolClient(server_client(READY, reasoning_effort="xhigh"))
        self.assertEqual(wrapped.reasoning_effort, "xhigh")
        self.assertEqual(_JSONProtocolClient(server_client(READY)).reasoning_effort, "")
        self.assertEqual(_JSONProtocolClient(EchoClient([])).reasoning_effort, "")


# ==========================================================================
class TheServerSaysItTakesTheSettingBeforeAPageSendsIt(unittest.TestCase):
    def service(self, **environment: str) -> AgentService:
        # The environment stays as it was built for the rest of the test: a
        # health report asks whether the key is set when it is read.
        env = {"MINIMAX_API_KEY": KEY, "EAGENT_MODEL": "MiniMax-M4", **environment}
        patcher = mock.patch.dict(os.environ, env, clear=True)
        patcher.start()
        self.addCleanup(patcher.stop)
        return AgentService(WebConfig.from_environment())

    def test_the_health_report_lists_the_levels_a_chat_may_carry(self) -> None:
        self.assertEqual(self.service().health()["reasoning_effort_levels"], list(LEVELS))

    def test_the_servers_own_model_takes_its_level_from_the_environment(self) -> None:
        with mock.patch.dict(os.environ, {"EAGENT_REASONING_EFFORT": " high "}):
            self.assertEqual(WebConfig.from_environment().reasoning_effort, "high")
        service = self.service(EAGENT_REASONING_EFFORT="medium")
        self.assertEqual(service.loop.client.reasoning_effort, "medium")
        self.assertTrue(service.health()["ready"], service.health()["reason"])

    def test_left_out_it_sends_nothing(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(WebConfig.from_environment().reasoning_effort, "")
        self.assertEqual(self.service().loop.client.reasoning_effort, "")

    def test_a_bad_level_in_the_environment_is_a_configuration_failure_not_a_silent_default(self) -> None:
        service = self.service(EAGENT_REASONING_EFFORT="none")
        health = service.health()
        self.assertFalse(health["ready"])
        self.assertIn("Runtime initialization failed: reasoning_effort must be one of low, medium, high, xhigh, max",
                      health["reason"])
        self.assertTrue(health["runtime_ready"], "a chat that brings its own model settings still works")
        other = self.service(EAGENT_REASONING_EFFORT="ultra", EAGENT_PROVIDER="openai", OPENAI_API_KEY=KEY)
        self.assertFalse(other.health()["ready"])
        provider_without = self.service(EAGENT_REASONING_EFFORT="low", EAGENT_PROVIDER="openai", OPENAI_API_KEY=KEY)
        self.assertFalse(provider_without.health()["ready"])
        self.assertIn("is a setting for MiniMax models", provider_without.health()["reason"])


# ==========================================================================
class TheCommandTakesTheSettingToo(unittest.TestCase):
    def ask(self, *extra: str) -> tuple[Any, list[dict[str, Any]]]:
        from eagent.cli import main

        built: list[dict[str, Any]] = []
        scripted = EchoClient([json.dumps({"reasoning": "Six lineages among the entries."})])

        def fake_build(provider: str, model: str, **kwargs: Any):
            built.append({"provider": provider, "model": model, **kwargs})
            if kwargs.get("reasoning_effort"):
                scripted.reasoning_effort = kwargs["reasoning_effort"]   # type: ignore[attr-defined]
            return scripted

        with mock.patch("eagent.harness.providers.build_client", fake_build):
            result = CliRunner().invoke(main, ["model", "ask", "how many lineages?", "--provider", "minimax",
                                               "--model", "MiniMax-M4", "--allow-network", *extra])
        return result, built

    def test_a_chosen_level_reaches_the_client_and_the_provenance_names_it(self) -> None:
        result, built = self.ask("--reasoning-effort", "low")
        self.assertEqual(result.exit_code, 0, result.output)
        self.assertEqual(built[0]["reasoning_effort"], "low")
        self.assertRegex(result.output, r"reasoning effort:\s+low")

    def test_left_out_nothing_is_passed_and_nothing_is_said(self) -> None:
        result, built = self.ask()
        self.assertEqual(result.exit_code, 0, result.output)
        self.assertNotIn("reasoning_effort", built[0])
        self.assertNotIn("reasoning effort", result.output)

    def test_a_level_the_client_refuses_is_a_refusal_not_a_traceback(self) -> None:
        from eagent.cli import main

        with mock.patch.dict(os.environ, {"MINIMAX_API_KEY": KEY}):
            result = CliRunner().invoke(main, ["model", "ask", "q", "--provider", "minimax", "--model",
                                               "MiniMax-M4", "--allow-network", "--reasoning-effort", "none"])
        self.assertNotEqual(result.exit_code, 0)
        self.assertIn("must be one of low, medium, high, xhigh, max", result.output)
        self.assertNotIn("Traceback", result.output)


if __name__ == "__main__":      # pragma: no cover
    unittest.main()
