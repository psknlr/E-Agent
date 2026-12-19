"""Request-scoped model connections for the browser's editable provider setup.

No request credential enters the process environment or shared service state.
Endpoints are explicit and redirects are refused before credentials can move.
"""

from __future__ import annotations

from dataclasses import dataclass, field
import http.client
import ipaddress
import json
import re
import socket
import time
from typing import Any, Callable, Iterable
from urllib.parse import quote, quote_plus, urlsplit
import urllib.error
import urllib.request

from .llm import (MAX_ADAPTED_ATTEMPTS, OPENING_OUTPUT_LIMIT,
                  PROVIDER_SILENCE_SECONDS, LLMClient, LLMError, adapt_request,
                  check_reasoning_effort, effort_note, empty_reply_message,
                  excerpt_of, interrupted, native_calls, openai_message_text,
                  read_reply, reply_facts, replay_adaptations, new_memo, silent,
                  tool_turn)

PROVIDER_PROTOCOLS = {
    "minimax": "openai_chat", "minimax_cn": "openai_chat", "openai": "openai_chat",
    "anthropic": "anthropic_messages", "custom": None,
}
#: MiniMax's global and China platforms are one API on two hosts, so they share
#: every request and reply quirk below.
MINIMAX_PROVIDERS = frozenset({"minimax", "minimax_cn"})
PROTOCOLS = {"openai_chat", "anthropic_messages"}
MAX_RESPONSE_BYTES = 2_097_152
#: A streamed reply is read with a larger ceiling than the object it yields.
#: Every event carries its own `data: ` framing and its own JSON envelope, and
#: a reasoning model's discarded thinking crosses the wire too, so the bytes
#: read are legitimately several times the answer that survives them.
MAX_STREAM_BYTES = 16_777_216
REDACTABLE_SECRET_LENGTH = 8


def redact_credentials(text: str, secrets: Iterable[str]) -> str:
    """Remove literal, JSON-escaped and URL-escaped credential representations.

    Only a secret of at least ``REDACTABLE_SECRET_LENGTH`` characters is
    searched for. A shorter one cannot be a real credential, and looking for it
    mangles ordinary prose -- a one-character secret turns every answer and
    transcript into redaction markers. ``providers.redact`` applies the same
    floor, as does the browser port in ``web/browser-agent.js``.
    """
    variants: set[str] = set()
    for secret in secrets:
        if not isinstance(secret, str) or len(secret) < REDACTABLE_SECRET_LENGTH:
            continue
        variants.update((secret, quote(secret, safe=""), quote_plus(secret, safe="")))
        escaped = secret
        # Error bodies may themselves contain JSON-serialized error details.
        for _ in range(4):
            escaped = json.dumps(escaped, ensure_ascii=False)[1:-1]
            variants.add(escaped)
    for variant in sorted(variants, key=len, reverse=True):
        text = text.replace(variant, "[credential redacted]")
    return text


def _safe_address(address: str, *, allow_local: bool, scheme: str) -> bool:
    ip = ipaddress.ip_address(address)
    # Treat IPv4-mapped IPv6 by its embedded IPv4 classification too.
    ip = getattr(ip, "ipv4_mapped", None) or ip
    return (ip.is_global and not ip.is_multicast and not ip.is_reserved and scheme == "https"
            or allow_local and ip.is_loopback)


def validate_api_url(url: str, *, allow_local: bool = False) -> tuple[str, ...]:
    """Allow public HTTPS; a locally bound backend may also reach loopback.

    The returned addresses are pinned for the actual socket connection; the
    transport retains the original hostname for Host and TLS SNI verification.
    """
    if not isinstance(url, str) or not url or len(url) > 2048:
        raise ValueError("api_url must be a full endpoint URL of at most 2048 characters.")
    if any(character.isspace() or ord(character) < 32 for character in url) or "\\" in url:
        raise ValueError("api_url must not contain whitespace or backslashes.")
    try:
        parsed = urlsplit(url)
        hostname = parsed.hostname
        port = parsed.port
    except ValueError as exc:
        raise ValueError("api_url is not a valid endpoint URL.") from exc
    if (parsed.scheme not in {"https", "http"} or not hostname
            or parsed.username is not None or parsed.password is not None
            or parsed.query or parsed.fragment or not parsed.path or parsed.path == "/"):
        raise ValueError("api_url must be a full HTTPS API endpoint without credentials, query or fragment.")
    if parsed.scheme == "http" and not allow_local:
        raise ValueError("Public backends require an HTTPS API endpoint.")
    try:
        addresses = [str(ipaddress.ip_address(hostname))]
    except ValueError:
        try:
            addresses = list({item[4][0] for item in socket.getaddrinfo(
                hostname, port or (443 if parsed.scheme == "https" else 80),
                type=socket.SOCK_STREAM)})
        except OSError as exc:
            raise ValueError("The API hostname could not be resolved.") from exc
    if not addresses or any(not _safe_address(address, allow_local=allow_local,
                                               scheme=parsed.scheme) for address in addresses):
        raise ValueError("The API endpoint must resolve to public HTTPS or permitted local loopback.")
    return tuple(addresses)


@dataclass(frozen=True)
class RequestModelConfig:
    provider: str
    protocol: str
    api_key: str = field(repr=False)
    model: str
    api_url: str
    #: MiniMax's setting for how long a model thinks before it answers; ``""``
    #: is the provider's own default and sends nothing. The one field a payload
    #: may carry beyond the five it requires, and only when a level was chosen.
    reasoning_effort: str = ""

    @classmethod
    def from_payload(cls, payload: Any, *, allow_local: bool = False) -> "RequestModelConfig":
        fields = {"provider", "protocol", "api_key", "model", "api_url"}
        if (not isinstance(payload, dict) or not fields <= set(payload)
                or set(payload) - fields - {"reasoning_effort"}):
            raise ValueError("model_config requires provider, protocol, api_key, model and api_url.")
        if any(not isinstance(payload[name], str) or not payload[name].strip() for name in fields):
            raise ValueError("All model_config fields must be nonempty strings.")
        values = {name: payload[name].strip() for name in fields}
        provider, protocol = values["provider"], values["protocol"]
        if provider not in PROVIDER_PROTOCOLS:
            raise ValueError("provider must be minimax, minimax_cn, openai, anthropic or custom.")
        if protocol not in PROTOCOLS:
            raise ValueError("protocol must be openai_chat or anthropic_messages.")
        expected = PROVIDER_PROTOCOLS[provider]
        if expected and protocol != expected:
            raise ValueError("The selected provider and protocol do not match.")
        if (len(values["api_key"]) > 8192 or any(ord(c) < 32 or ord(c) > 126
                                                for c in values["api_key"])):
            raise ValueError("api_key must be a bounded printable ASCII credential.")
        if len(values["model"]) > 256 or any(ord(c) < 32 for c in values["model"]):
            raise ValueError("model must be an identifier of at most 256 characters.")
        if values["api_key"] in values["api_url"]:
            raise ValueError("Put API credentials in api_key, not api_url.")
        validate_api_url(values["api_url"], allow_local=allow_local)
        effort = ""
        if "reasoning_effort" in payload:
            if not isinstance(payload["reasoning_effort"], str):
                raise ValueError("reasoning_effort must be text: a level, or empty for the "
                                 "provider's own default.")
            effort = check_reasoning_effort(payload["reasoning_effort"],
                                            minimax=provider in MINIMAX_PROVIDERS,
                                            provider=provider)
        return cls(**values, reasoning_effort=effort)

    def public_metadata(self) -> dict[str, str]:
        """What a reply may say about the model; the setting only when one was chosen."""
        return {"provider": self.provider, "protocol": self.protocol,
                "model": self.model, "api_url": self.api_url,
                **({"reasoning_effort": self.reasoning_effort}
                   if self.reasoning_effort else {})}


class _RejectRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req: Any, fp: Any, code: int, msg: str,
                         headers: Any, newurl: str) -> None:
        raise LLMError("The API endpoint redirected; use its final URL in model settings.")


def _connect_addresses(addresses: tuple[str, ...], port: int, timeout: float,
                       source_address: Any = None) -> socket.socket:
    """Dial validated numeric IPs without a second DNS resolution."""
    deadline = time.monotonic() + timeout
    last_error: OSError | None = None
    for address in addresses:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("The provider connection timed out.")
        family = socket.AF_INET6 if ":" in address else socket.AF_INET
        connection = socket.socket(family, socket.SOCK_STREAM)
        try:
            connection.settimeout(remaining)
            if source_address:
                connection.bind(source_address)
            destination = (address, port, 0, 0) if family == socket.AF_INET6 else (address, port)
            connection.connect(destination)
            return connection
        except OSError as exc:
            last_error = exc
            connection.close()
    raise last_error or OSError("No validated API address was available.")


class _PinnedHTTPHandler(urllib.request.HTTPHandler):
    def __init__(self, addresses: tuple[str, ...]) -> None:
        super().__init__()
        self.addresses = addresses

    def http_open(self, request: Any) -> Any:
        def connection(host: str, **kwargs: Any) -> http.client.HTTPConnection:
            client = http.client.HTTPConnection(host, **kwargs)
            client._create_connection = lambda address, timeout, source_address=None: _connect_addresses(
                self.addresses, address[1], timeout, source_address)
            return client
        return self.do_open(connection, request)


class _PinnedHTTPSHandler(urllib.request.HTTPSHandler):
    def __init__(self, addresses: tuple[str, ...]) -> None:
        super().__init__()
        self.addresses = addresses

    def https_open(self, request: Any) -> Any:
        def connection(host: str, **kwargs: Any) -> http.client.HTTPSConnection:
            client = http.client.HTTPSConnection(host, **kwargs)
            client._create_connection = lambda address, timeout, source_address=None: _connect_addresses(
                self.addresses, address[1], timeout, source_address)
            return client
        # HTTPSConnection performs TLS verification with the original hostname.
        return self.do_open(connection, request, context=self._context)


def _request_opener(addresses: tuple[str, ...]) -> Callable[..., Any]:
    # Direct requests make the URL address policy independent of proxy settings.
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), _RejectRedirects(),
                                       _PinnedHTTPHandler(addresses), _PinnedHTTPSHandler(addresses)).open


class RequestModelClient(LLMClient):
    """One explicit credential, model, protocol and endpoint for one chat run."""

    runs_remotely = True

    def __init__(self, config: RequestModelConfig, *, allow_local: bool = False,
                 max_tokens: int = OPENING_OUTPUT_LIMIT,
                 timeout_s: float = PROVIDER_SILENCE_SECONDS,
                 opener: Callable[..., Any] | None = None) -> None:
        self.config = config
        self.allow_local = allow_local
        self.max_tokens = max_tokens
        self.timeout_s = timeout_s
        self._opener = opener
        self.name = f"{config.provider}:{config.model}"
        #: Named in the run's transcript, because the depth the model was asked
        #: to think at is part of what answered.
        self.reasoning_effort = config.reasoning_effort

    def _advice(self) -> str:
        """What to change when a long think is the likely reason a reply never came."""
        return effort_note(
            self.config.model, self.config.reasoning_effort,
            minimax=self.config.provider in MINIMAX_PROVIDERS,
            where="under Model settings, Reasoning effort")

    def _redact(self, text: Any) -> str:
        serialized = json.dumps(text, ensure_ascii=False) if isinstance(text, (dict, list)) else str(text)
        return redact_credentials(serialized, (self.config.api_key,))

    def complete(self, system: str, messages: list[dict[str, str]],
                 tools: list[dict[str, Any]] | None = None,
                 temperature: float = 0.0, seed: int | None = None) -> str:
        # What the previous call's reply carried is not this call's: a call that
        # fails before any reply arrives must not be recorded with it.
        self.last_reply = None
        config = self.config
        try:
            addresses = validate_api_url(config.api_url, allow_local=self.allow_local)
        except ValueError as exc:
            raise LLMError(self._redact(exc)) from exc
        body: dict[str, Any] = {"model": config.model,
                               "messages": [{"role": m["role"], "content": m["content"]}
                                            for m in messages]}
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if config.protocol == "anthropic_messages":
            # The Messages API requires an output limit. It is an opening ask,
            # not a claim about this model: a lower ceiling is stated in a 400
            # and adapt_request lowers it to the model's own number.
            body.update(system=system, max_tokens=self.max_tokens)
            headers.update({"x-api-key": config.api_key, "anthropic-version": "2023-06-01"})
        else:
            body["messages"] = ([{"role": "system", "content": system}] if system else []) + body["messages"]
            headers["Authorization"] = "Bearer " + config.api_key
            # No output limit: the chat-completions format makes it optional,
            # so leaving it out lets each model answer up to its own maximum
            # instead of a number chosen here, and sidesteps the disagreement
            # over whether the field is max_tokens or max_completion_tokens.
            # A service that requires one says so, and adapt_request supplies
            # it. New GPT reasoning models reject temperature and seed; both
            # are omitted.
            if config.provider in MINIMAX_PROVIDERS:
                body["reasoning_split"] = True
                # Only a level that was chosen is sent; never ``thinking`` or
                # ``none``, which MiniMax answers with a 400 on these models.
                if config.reasoning_effort:
                    body["reasoning_effort"] = config.reasoning_effort
        # Streamed in both formats, so the socket timeout bounds silence rather
        # than the length of the answer: urllib applies it to each read, and an
        # unstreamed reply that takes minutes to generate is minutes of silence.
        # See llm.accumulate_stream; a service that refuses says so in its 400.
        body["stream"] = True
        # A 400 is the one status a differently written request could satisfy.
        # The service names the change, that one change is made and recorded,
        # and what it asked for is remembered for this client's later calls.
        self.adaptations: list[str] = []
        self._learned = getattr(self, "_learned", None) or new_memo()
        replay_adaptations(body, self._learned)
        payload = None
        raw = b""
        started = time.monotonic()
        for attempt in range(1, MAX_ADAPTED_ATTEMPTS + 1):
            request = urllib.request.Request(config.api_url, data=json.dumps(body).encode("utf-8"),
                                             method="POST", headers=headers)
            try:
                opener = self._opener or _request_opener(addresses)
                with opener(request, timeout=self.timeout_s) as response:
                    status = int(getattr(response, "status", 200) or 200)
                    if 300 <= status < 400:
                        raise LLMError("The API endpoint redirected; use its final URL in model settings.")
                    raw = response.read(MAX_STREAM_BYTES + 1)
                    if len(raw) > MAX_STREAM_BYTES:
                        raise LLMError("The provider response exceeded the size limit.")
                    payload = read_reply(raw, config.protocol)
                break
            except urllib.error.HTTPError as exc:
                if 300 <= exc.code < 400:
                    raise LLMError("The API endpoint redirected; use its final URL in model settings.") from exc
                try:
                    detail = exc.read(MAX_RESPONSE_BYTES).decode("utf-8", "replace")
                except Exception:
                    detail = str(exc.reason)
                change = (adapt_request(body, detail, self._learned)
                          if exc.code == 400 and attempt < MAX_ADAPTED_ATTEMPTS else "")
                if not change:
                    asked = (f" (after it asked for, and was given: "
                             f"{'; '.join(self.adaptations)})" if self.adaptations else "")
                    # Redact before truncation so a long error cannot reveal a key prefix.
                    raise LLMError(f"HTTP {exc.code} from {config.provider}: "
                                   f"{self._redact(detail)[:500]}{asked}") from exc
                self.adaptations.append(change)
            except LLMError as exc:
                raise LLMError(self._redact(exc), reply=exc.reply) from exc
            except http.client.HTTPException as exc:
                raise interrupted(f"The {config.provider} call failed", exc, config.protocol,
                                  self._redact, started=started) from exc
            except TimeoutError as exc:
                # A timeout while connecting reaches here as a URLError, not as
                # this: the socket was silent for the whole window.
                raise silent(f"The {config.provider} call failed", self.timeout_s,
                             self._advice()) from exc
            except Exception as exc:
                raise LLMError(f"The {config.provider} call failed: {self._redact(exc)}") from exc
        if not isinstance(payload, dict):
            raise LLMError("The provider returned an invalid response object.")
        base_resp = payload.get("base_resp")
        if isinstance(base_resp, dict) and base_resp.get("status_code"):
            raise LLMError(f"The provider returned an error: {self._redact(base_resp.get('status_msg', ''))}")
        if payload.get("error"):
            raise LLMError(f"The provider returned an error: {self._redact(payload['error'])}")
        # What the reply carried, in counts, kept for the run's transcript; and,
        # for a reply that cannot be used, beside a bounded excerpt of it.
        facts = {**reply_facts(payload, config.protocol),
                 "elapsed_ms": int((time.monotonic() - started) * 1000)}
        self.last_reply = facts
        head = "The provider reply holds no final message content"
        try:
            if config.protocol == "anthropic_messages":
                if payload.get("stop_reason") == "max_tokens":
                    raise LLMError("The provider reply reached its output token limit.")
                content = payload.get("content")
                if not isinstance(content, list):
                    raise LLMError("The provider returned no text content blocks.")
                text = "".join(part["text"] for part in content if isinstance(part, dict)
                               and part.get("type") == "text" and isinstance(part.get("text"), str))
                if not text.strip():
                    calls = native_calls([part for part in content
                                          if isinstance(part, dict) and part.get("type") == "tool_use"])
                    if not calls:
                        raise LLMError(empty_reply_message(head, facts))
                    turn = tool_turn(calls)
                    facts["read_as_tool_calls"] = len(calls)
                    return turn
                return text
            choices = payload.get("choices")
            if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
                raise LLMError("The provider reply has no choices.")
            if choices[0].get("finish_reason") == "length":
                raise LLMError("The provider reply reached its output token limit.")
            message = choices[0].get("message")
            return openai_message_text(
                message if isinstance(message, dict) else {}, facts, head=head,
                final_head=head, minimax=config.provider in MINIMAX_PROVIDERS,
                advice=self._advice())
        except LLMError as exc:
            text_seen = raw.decode("utf-8", "replace") if isinstance(raw, (bytes, bytearray)) else str(raw)
            exc.reply = {**facts, **({"excerpt": excerpt_of(text_seen, self._redact)} if raw else {})}
            raise
