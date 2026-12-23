"""Several model providers behind the one boundary, and what each is worth.

:mod:`eagent.harness.llm` defines the boundary: a client implements
:meth:`~eagent.harness.llm.LLMClient.complete` and everything else -- the
numeric guard, the restricted turn shape, the planner's refusal to send a
sequence to a remote model -- applies the same whichever provider answered.
This module adds the providers and, more importantly, keeps straight what has
actually been established about each one.

TWO DIFFERENT CLAIMS, AS ELSEWHERE IN THIS PROJECT
==================================================
The connector layer already separates *a route answers* from *this request
shape works* (see
:class:`eagent.connectors.chemistry.RequestShapeNotVerifiedError`). The same
split applies here, and the honest state is the same:

* **The route answers.** Every provider below was sent one unauthenticated
  request from this container on 2026-10-09, and every one replied with **its
  own** structured authentication error -- Anthropic's
  ``{"type":"error","error":{"type":"authentication_error"}}``, OpenAI's
  ``error.message`` naming Bearer auth, MiniMax's
  ``authorized_error`` naming Authorization on the current endpoint (the
  earlier legacy endpoint returned ``base_resp.status_code 1004``). A CDN error page and a login wall do not
  produce those, so the host, the path and the request parsing are the real API.
  :func:`probe_route` is that check, and :data:`ROUTE_MARKERS` is what it looks
  for.
* **The request shape is unverified.** Whether the body this module sends is
  accepted, and whether the reply is parsed correctly, cannot be checked
  without a credential, and **no provider credential exists in the environment
  this was written in**. Each client's shape is written from the provider's
  public API reference and driven in tests through a fake opener. Not one real
  completion has been requested from any of them.

So :attr:`ProviderSpec.shape_verified` is ``False`` everywhere, and it is a
field rather than a sentence in a docstring so that a run can record it.

WHAT IS SHARED AND WHAT IS NOT
==============================
Two wire formats cover the providers here. Anthropic's Messages API takes the
system prompt as its own top-level field; the OpenAI chat-completions format
takes it as a first message with role ``system``, and a long tail of services
speak that format at their own base URL. :class:`OpenAIChatClient` is therefore
one client with a configurable base URL rather than a class per vendor, because
a class per vendor would be four copies of one request with four chances to fix
a bug in three places.

RULES THAT DO NOT CHANGE PER PROVIDER
=====================================
* **The key is read from the environment at call time.** It is never stored on
  the object, never written to an audit file, never put in an exception
  message, and never logged. :func:`redact` is used on anything derived from a
  request before it is recorded.
* **A provider with no key refuses.** It does not fall back to another
  provider, and it does not fall back to a local stub. A silent fallback would
  make a run's results depend on which keys happened to be set.
* **No retries.** The boundary's contract is that implementations must not
  retry silently; a failure is raised with the provider's own message.
* **Which provider and model answered is recorded**, because "the model said"
  is not reproducible unless the model is named.
"""

from __future__ import annotations

import http.client
import json
import os
import re
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Sequence

from .llm import (MAX_ADAPTED_ATTEMPTS, PROVIDER_SILENCE_SECONDS,
                  AnthropicMessagesClient, LLMClient, LLMError, adapt_request,
                  check_reasoning_effort, effort_note, excerpt_of, interrupted,
                  new_memo, openai_message_text, read_reply, reply_facts,
                  replay_adaptations, silent, tool_names)

__all__ = [
    "ProviderSpec",
    "PROVIDERS",
    "ROUTE_MARKERS",
    "OpenAIChatClient",
    "redact",
    "build_client",
    "configured_providers",
    "provider_report",
    "probe_route",
    "ProviderNotConfiguredError",
]


class ProviderNotConfiguredError(LLMError):
    """No credential for the provider that was asked for.

    Its own class so that a caller can tell "you have not configured this" from
    "the provider answered with an error". The first is fixed by setting an
    environment variable; the second is a fact about the service.
    """

    def __init__(self, provider: str, api_key_env: str) -> None:
        self.provider = provider
        self.api_key_env = api_key_env
        super().__init__(
            f"provider {provider!r} needs {api_key_env} in the environment and "
            f"it is not set, so no request was made. Nothing falls back to "
            f"another provider: a run whose answer depends on which key "
            f"happened to be set is not reproducible.")


@dataclass(frozen=True)
class ProviderSpec:
    """One provider: how to reach it, and what is known about doing so."""

    key: str
    display_name: str
    wire: str                       # "anthropic_messages" | "openai_chat"
    api_key_env: str
    base_url: str
    #: Environment variable that overrides :attr:`base_url`. A provider that
    #: moves a path, or a self-hosted service speaking the same wire format, is
    #: then a configuration change rather than a code change.
    base_url_env: str
    documentation: str
    #: Whether one unauthenticated request from this container got this
    #: provider's own structured auth error back. Says the host and path are
    #: real; says nothing about the body.
    route_answers: bool
    #: Whether a real completion has been requested and parsed. ``False``
    #: everywhere: no credential was available where this was written.
    shape_verified: bool = False
    #: Model identifiers the provider's own documentation listed. Examples for
    #: a ``--help``, not an endorsement and not a default: every client
    #: requires the model to be named.
    documented_models: tuple[str, ...] = ()
    notes: str = ""

    def resolved_base_url(self, env: Mapping[str, str] | None = None) -> str:
        source = os.environ if env is None else env
        return (source.get(self.base_url_env) or self.base_url).rstrip("/")

    def has_key(self, env: Mapping[str, str] | None = None) -> bool:
        source = os.environ if env is None else env
        return bool((source.get(self.api_key_env) or "").strip())

    def to_dict(self) -> dict[str, Any]:
        return {"key": self.key, "display_name": self.display_name,
                "wire": self.wire, "api_key_env": self.api_key_env,
                "base_url": self.base_url, "base_url_env": self.base_url_env,
                "documentation": self.documentation,
                "route_answers": self.route_answers,
                "shape_verified": self.shape_verified,
                "documented_models": list(self.documented_models),
                "notes": self.notes}


#: Both MiniMax hosts, which take the same request.
MINIMAX_PROVIDERS = frozenset({"minimax", "minimax_cn"})
#: The models MiniMax's own OpenAPI document lists, for both hosts (read
#: 2026-12-18). The model field is editable; this is the documented set, not a
#: claim that one account may call every one of them.
MINIMAX_DOCUMENTED_MODELS = ("MiniMax-M4", "MiniMax-M4-Highspeed",
                             "MiniMax-M3.1-Flash", "MiniMax-M3")


#: Strings that only the provider's own error body carries. A 401 with one of
#: these in it proves the real API answered; a CDN page or a login wall has
#: none of them. Used by :func:`probe_route`, in the spirit of
#: :mod:`eagent.datalayer.probe`: a status code is not a check.
ROUTE_MARKERS: Mapping[str, tuple[str, ...]] = {
    "anthropic": ("authentication_error", "x-api-key"),
    "openai": ("Authorization", "Bearer"),
    "minimax": ("authorized_error", "Authorization"),
    "minimax_cn": ("authorized_error", "Authorization"),
}


PROVIDERS: Mapping[str, ProviderSpec] = {
    "anthropic": ProviderSpec(
        key="anthropic", display_name="Anthropic Messages API",
        wire="anthropic_messages", api_key_env="ANTHROPIC_API_KEY",
        base_url="https://api.anthropic.com",
        base_url_env="EAGENT_ANTHROPIC_BASE_URL",
        documentation="https://docs.anthropic.com/en/api/messages",
        route_answers=True,
        documented_models=("claude-opus-4-20250514", "claude-sonnet-4-20250514"),
        notes=("The system prompt is a top-level field, not a message. There is "
               "no seed parameter, so seed is accepted and ignored and the "
               "planner stores the response itself. Model identifiers move "
               "faster than this file; pass the one you mean.")),
    "openai": ProviderSpec(
        key="openai", display_name="OpenAI Chat Completions",
        wire="openai_chat", api_key_env="OPENAI_API_KEY",
        base_url="https://api.openai.com/v1",
        base_url_env="EAGENT_OPENAI_BASE_URL",
        documentation="https://platform.openai.com/docs/api-reference/chat",
        route_answers=True,
        documented_models=("gpt-4o", "gpt-4o-mini"),
        notes=("The system prompt is the first message with role 'system'. "
               "Accepts seed, which this client passes through; the provider "
               "documents it as best-effort, so it is not determinism.")),
    "minimax": ProviderSpec(
        key="minimax", display_name="MiniMax (OpenAI-compatible endpoint)",
        wire="openai_chat", api_key_env="MINIMAX_API_KEY",
        base_url="https://api.minimax.io/v1",
        base_url_env="EAGENT_MINIMAX_BASE_URL",
        documentation="https://platform.minimax.io/docs/api-reference/text-chat-openai",
        route_answers=True,
        documented_models=MINIMAX_DOCUMENTED_MODELS,
        notes=("Uses the current /v1/chat/completions endpoint. An "
               "unauthenticated probe on 2026-12-18 returned authorized_error "
               "naming Authorization; no authenticated completion was tested. "
               "The model list is MiniMax's own, read from their OpenAPI "
               "document on 2026-12-18; an account may not hold all of them. "
               "Reasoning is requested separately from message content. "
               "EAGENT_MINIMAX_BASE_URL can select another endpoint, and "
               "minimax_cn is the mainland-China host as its own provider. "
               "Legacy base_resp errors inside HTTP 200 remain checked.")),
    "minimax_cn": ProviderSpec(
        key="minimax_cn", display_name="MiniMax China (OpenAI-compatible endpoint)",
        wire="openai_chat", api_key_env="MINIMAX_API_KEY",
        base_url="https://api.minimax.cn/v1",
        base_url_env="EAGENT_MINIMAX_CN_BASE_URL",
        documentation="https://platform.minimax.cn/docs/api-reference/text-chat-openai",
        route_answers=True,
        documented_models=MINIMAX_DOCUMENTED_MODELS,
        notes=("The mainland-China host. MiniMax publishes one OpenAPI "
               "document per host; read on 2026-12-18 they carry the same "
               "path, the same bearer scheme, no GroupId parameter and the "
               "same model list, so the only difference this client needs is "
               "the base URL -- which is why it is a provider of its own "
               "rather than a note telling the reader to override one. An "
               "unauthenticated probe on 2026-12-18 returned authorized_error "
               "naming Authorization. A key is issued per host: a Global key "
               "will not authenticate here, and the refusal says so. "
               "Legacy base_resp errors inside HTTP 200 remain checked.")),
}

#: Path appended to a provider's base URL for the chat-completions call.
#: Kept configurable for a regional or self-hosted compatible endpoint.
_CHAT_PATHS: Mapping[str, str] = {
    "openai": "/chat/completions",
    "minimax": "/chat/completions",
    "minimax_cn": "/chat/completions",
}


def redact(text: str, env: Mapping[str, str] | None = None) -> str:
    """Replace any configured API key found in ``text`` with a marker.

    Belt and braces. No code path here puts a key into a string, but anything
    that records a request, an error body or a URL goes through this first,
    because a credential in an audit file is permanent and the cost of the
    check is nothing.
    """
    source = os.environ if env is None else env
    out = text
    for spec in PROVIDERS.values():
        value = (source.get(spec.api_key_env) or "").strip()
        if value and len(value) >= 8:
            out = out.replace(value, f"<{spec.api_key_env} redacted>")
    return out


class OpenAIChatClient(LLMClient):
    """The chat-completions wire format, at a configurable base URL.

    One client for every service that speaks it: OpenAI itself, MiniMax's
    compatible endpoint, and anything self-hosted. The differences that matter
    are the base URL, the path and the model identifier, and all three are
    configuration.

    NOT RUN AGAINST ANY LIVE SERVICE. The body (``model``, ``messages`` with
    the system prompt as a leading ``system`` message, ``temperature``,
    ``max_tokens``, optional ``seed``) and the reply path
    (``choices[0].message.content``) are written from the published reference.
    The route answers -- see the module docstring -- and the shape does not
    have a credential behind it.

    One provider-specific hazard is handled: MiniMax returns failures inside a
    200 response as ``base_resp.status_code``, so a non-zero status there is
    raised rather than parsed as an empty completion.

    ``reasoning_effort`` is MiniMax's setting for how long a model thinks
    before it answers: one of :data:`~eagent.harness.llm.REASONING_EFFORTS`, or
    unset to send nothing and leave the model at its own default (``max`` for
    the models that have one). It is refused for any other provider rather than
    sent to a service that was never documented to take it, and a MiniMax model
    that refuses the field has it dropped and reported like any other extra.

    ``max_tokens`` defaults to None, and that is deliberate. In this wire
    format the field is optional, so leaving it out lets whichever model was
    selected answer up to its own maximum rather than a number written here
    that would truncate a long one. Pass an integer to cap it. A service that
    requires the field despite the format says so in its 400, and
    :func:`~eagent.harness.llm.adapt_request` supplies it then.
    """

    name = "openai-chat"
    runs_remotely = True

    def __init__(self, model: str, *, provider: str = "openai",
                 max_tokens: int | None = None,
                 timeout_s: float = PROVIDER_SILENCE_SECONDS,
                 base_url: str | None = None, path: str | None = None,
                 api_key_env: str | None = None,
                 reasoning_effort: str | None = None,
                 opener: Callable[..., Any] | None = None) -> None:
        if not model or not model.strip():
            raise ValueError("a model identifier is required; there is no default")
        spec = PROVIDERS.get(provider)
        self.provider = provider
        self.model = model
        #: ``""`` is the provider's own default: nothing is sent, and the
        #: transcript names no level.
        self.reasoning_effort = check_reasoning_effort(
            reasoning_effort, minimax=provider in MINIMAX_PROVIDERS, provider=provider)
        self.max_tokens = max_tokens
        self.timeout_s = timeout_s
        self.api_key_env = api_key_env or (spec.api_key_env if spec else "OPENAI_API_KEY")
        base = base_url or (spec.resolved_base_url() if spec else None)
        if not base:
            raise ValueError(
                f"provider {provider!r} is not in PROVIDERS and no base_url was "
                f"given; this client does not guess a URL")
        self.base_url = base.rstrip("/")
        self.path = path or _CHAT_PATHS.get(provider, "/chat/completions")
        self._opener = opener or urllib.request.urlopen
        self.name = f"{provider}:{model}"

    @property
    def endpoint(self) -> str:
        return self.base_url + self.path

    def _advice(self) -> str:
        """What to change when a long think is the likely reason a reply never came."""
        return effort_note(
            self.model, self.reasoning_effort, minimax=self.provider in MINIMAX_PROVIDERS,
            where="by setting EAGENT_REASONING_EFFORT on the server, or --reasoning-effort on the command")

    def complete(self, system: str, messages: list[dict[str, str]],
                 tools: list[dict[str, Any]] | None = None,
                 temperature: float = 0.0, seed: int | None = None) -> str:
        # What the previous call's reply carried is not this call's: a call that
        # fails before any reply arrives must not be recorded with it.
        self.last_reply = None
        key = (os.environ.get(self.api_key_env) or "").strip()
        if not key:
            raise ProviderNotConfiguredError(self.provider, self.api_key_env)
        body: dict[str, Any] = {
            "model": self.model,
            "temperature": temperature,
            "messages": ([{"role": "system", "content": system}] if system else [])
                        + [{"role": m["role"], "content": m["content"]}
                           for m in messages],
        }
        if self.max_tokens is not None:
            # Only a cap that was actually asked for is sent. MiniMax
            # documents max_tokens as deprecated in favour of
            # max_completion_tokens, so the ask is spelled their way.
            field = ("max_completion_tokens" if self.provider in MINIMAX_PROVIDERS
                     else "max_tokens")
            body[field] = self.max_tokens
        if self.provider in MINIMAX_PROVIDERS:
            body["reasoning_split"] = True
            # Only a level that was chosen is sent. The provider's own default
            # sends nothing, and neither ``thinking`` nor ``none`` is ever sent:
            # MiniMax answers both with a 400 on these models.
            if self.reasoning_effort:
                body["reasoning_effort"] = self.reasoning_effort
        if seed is not None:
            body["seed"] = seed
        # Streamed, and the reason is the timeout, not the user experience:
        # urllib's timeout applies to each socket read, so an unstreamed reply
        # that takes four minutes to generate is four minutes of silence and
        # raises, while the same reply streamed keeps the socket busy and the
        # timeout bounds a stall instead of a model that is working. See
        # llm.accumulate_stream. A service that will not stream says so in its
        # 400 and adapt_request drops the field.
        body["stream"] = True
        # A 400 is the one status a differently written request could satisfy:
        # the service says what it wants, adapt_request makes that one change,
        # and the change is recorded. Any other status is the key, the path or
        # the service itself, and is raised as it stands.
        self.adaptations: list[str] = []
        self._learned = getattr(self, "_learned", None) or new_memo()
        replay_adaptations(body, self._learned)
        started = time.monotonic()
        raw = b""
        for attempt in range(1, MAX_ADAPTED_ATTEMPTS + 1):
            request = urllib.request.Request(
                self.endpoint, data=json.dumps(body).encode("utf-8"), method="POST",
                headers={"Authorization": f"Bearer {key}",
                         "content-type": "application/json"})
            try:
                with self._opener(request, timeout=self.timeout_s) as response:
                    raw = response.read()
                    payload = read_reply(raw, "openai_chat")
                break
            except urllib.error.HTTPError as exc:
                detail = ""
                try:
                    detail = exc.read().decode("utf-8", "replace")[:500]
                except Exception:                                # noqa: BLE001
                    pass
                change = (adapt_request(body, detail, self._learned)
                          if exc.code == 400 and attempt < MAX_ADAPTED_ATTEMPTS else "")
                if not change:
                    asked = (f" (after it asked for, and was given: "
                             f"{'; '.join(self.adaptations)})" if self.adaptations else "")
                    raise LLMError(
                        f"HTTP {exc.code} from {self.provider}: "
                        f"{redact(detail or str(exc.reason))}{asked}") from exc
                self.adaptations.append(change)
            except http.client.HTTPException as exc:
                raise interrupted(f"the {self.provider} call failed", exc, "openai_chat",
                                  redact, started=started) from exc
            except TimeoutError as exc:
                # A timeout while connecting is a URLError and falls through to
                # the generic message below; this one is the socket having been
                # silent for the whole window.
                raise silent(f"the {self.provider} call failed", self.timeout_s,
                             self._advice()) from exc
            except (urllib.error.URLError, OSError, ValueError) as exc:
                raise LLMError(f"the {self.provider} call failed: {redact(str(exc))}") from exc

        # MiniMax reports failures inside a 200. Checked before the reply is
        # read, so a refusal is not parsed as an empty completion.
        base_resp = payload.get("base_resp")
        if isinstance(base_resp, Mapping) and base_resp.get("status_code"):
            raise LLMError(
                f"{self.provider} returned status_code "
                f"{base_resp.get('status_code')}: "
                f"{redact(str(base_resp.get('status_msg', '')))}")
        choices = payload.get("choices")
        if not isinstance(choices, list) or not choices:
            raise LLMError(f"the {self.provider} reply has no choices")
        if choices[0].get("finish_reason") == "length":
            raise LLMError(
                f"the {self.provider} reply reached its output token limit; "
                + ("raise or remove max_tokens, which this client set to "
                   f"{self.max_tokens}" if self.max_tokens is not None else
                   "this client sent no limit, so the ceiling is the model's "
                   "own and a shorter answer must be asked for instead"))
        message = (choices[0] or {}).get("message") or {}
        # What the reply carried, in counts, kept for the run's transcript; and,
        # for a reply that cannot be used, beside a bounded excerpt of it.
        facts = {**reply_facts(payload, "openai_chat"),
                 "elapsed_ms": int((time.monotonic() - started) * 1000)}
        self.last_reply = facts
        try:
            return openai_message_text(
                message, facts, head=f"the {self.provider} reply holds no message content",
                final_head=f"the {self.provider} reply holds no final message content",
                minimax=self.provider in MINIMAX_PROVIDERS, advice=self._advice(),
                names=tool_names(tools))
        except LLMError as exc:
            exc.reply = {**facts, **({"excerpt": excerpt_of(
                raw.decode("utf-8", "replace") if isinstance(raw, (bytes, bytearray)) else str(raw),
                redact)} if raw else {})}
            raise


def build_client(provider: str, model: str, **kwargs: Any) -> LLMClient:
    """A client for one provider, or a refusal naming what is missing.

    Refuses an unknown provider rather than guessing a base URL, and refuses a
    configured provider with no key rather than falling back to another one.
    """
    spec = PROVIDERS.get(provider)
    if spec is None:
        raise LLMError(
            f"{provider!r} is not a known provider; known: "
            f"{', '.join(sorted(PROVIDERS))}. A provider needs an entry with "
            f"its wire format, key variable and documented base URL -- this "
            f"function does not guess a URL from a name.")
    # A setting that only some providers have is refused for the others here, in
    # the one place that turns a provider name into a client, in the boundary's
    # own error type. It is a usage error, so it is said before a missing key
    # is. What passes is a level for a MiniMax provider, or nothing.
    try:
        check_reasoning_effort(kwargs.get("reasoning_effort"),
                               minimax=spec.key in MINIMAX_PROVIDERS, provider=spec.key)
    except ValueError as exc:
        raise LLMError(str(exc)) from exc
    if not spec.has_key():
        raise ProviderNotConfiguredError(spec.key, spec.api_key_env)
    if spec.wire == "anthropic_messages":
        kwargs.pop("reasoning_effort", None)
        endpoint = spec.resolved_base_url() + "/v1/messages"
        return AnthropicMessagesClient(
            model, api_key_env=spec.api_key_env, endpoint=endpoint, **kwargs)
    if spec.wire == "openai_chat":
        return OpenAIChatClient(model, provider=spec.key, **kwargs)
    raise LLMError(f"provider {provider!r} declares wire format {spec.wire!r}, "
                   f"which this module has no client for")


def configured_providers(env: Mapping[str, str] | None = None) -> list[str]:
    """Providers whose key variable is set. Order is :data:`PROVIDERS`'."""
    return [k for k, spec in PROVIDERS.items() if spec.has_key(env)]


def provider_report(env: Mapping[str, str] | None = None) -> dict[str, Any]:
    """What is configured and what each provider is worth, for a run record.

    Carries no key and no fragment of one: only whether the variable is set.
    """
    return {
        "providers": {
            key: {**spec.to_dict(),
                  "key_present": spec.has_key(env),
                  "base_url_in_effect": spec.resolved_base_url(env)}
            for key, spec in PROVIDERS.items()},
        "configured": configured_providers(env),
        "what_route_answers_means": (
            "one unauthenticated request from the container this was written "
            "in came back as this provider's own structured authentication "
            "error, so the host, the path and the request parsing are the real "
            "API rather than a CDN page or a login wall"),
        "what_shape_verified_means": (
            "a real completion was requested and parsed. False for every "
            "provider here: no credential was available, so every request "
            "shape is written from the published reference and exercised only "
            "against a fake opener"),
    }


def probe_route(provider: str, *,
                opener: Callable[..., Any] | None = None,
                timeout_s: float = 20.0) -> dict[str, Any]:
    """Send one unauthenticated request and check the provider's own error back.

    What a pass establishes: the host resolves, the path exists, and the
    service parsed the request enough to complain about the credential. What it
    does not establish: that the body this module sends is accepted, or that
    the reply is parsed correctly. Both need a key.

    Deliberately not run on import and not part of any run: it is a check a
    person asks for.
    """
    spec = PROVIDERS.get(provider)
    if spec is None:
        raise LLMError(f"{provider!r} is not a known provider")
    url = spec.resolved_base_url() + (
        "/v1/messages" if spec.wire == "anthropic_messages"
        else _CHAT_PATHS.get(spec.key, "/chat/completions"))
    request = urllib.request.Request(
        url, data=b"{}", method="POST", headers={"content-type": "application/json"})
    open_it = opener or urllib.request.urlopen
    status: int | None = None
    body = ""
    try:
        with open_it(request, timeout=timeout_s) as response:
            status = int(getattr(response, "status", 200) or 200)
            body = response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        status = int(exc.code)
        try:
            body = exc.read().decode("utf-8", "replace")
        except Exception:                                        # noqa: BLE001
            body = ""
    except (urllib.error.URLError, OSError) as exc:
        return {"provider": provider, "url": url, "ok": False, "status": None,
                "failure": f"the request did not complete: {redact(str(exc))}",
                "markers_found": [], "establishes": "nothing"}
    markers = ROUTE_MARKERS.get(spec.key, ())
    found = [m for m in markers if m in body]
    missing = [m for m in markers if m not in body]
    return {
        "provider": provider, "url": url, "status": status,
        "ok": not missing,
        "markers_found": found, "markers_missing": missing,
        "failure": "" if not missing else (
            f"the service answered HTTP {status} but the body does not contain "
            f"{missing}; something replied and it is not this provider's API"),
        "establishes": (
            "the host, the path and the request parsing are this provider's "
            "own API. NOT that the request body this module sends is accepted, "
            "and NOT that the reply is parsed correctly -- both need a key."),
    }
