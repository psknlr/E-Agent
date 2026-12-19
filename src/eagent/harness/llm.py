"""The language-model boundary.

The controller uses a model for four things only: understanding the task,
organising retrieval, proposing testable hypotheses, and interpreting evidence
into a plan. Everything measurable -- alignments, coordinates, atom mappings,
distances, model inference, statistics -- is computed by deterministic code or
by a dedicated scientific model.

That split is enforced here rather than requested in a prompt. :class:`NumericGuard`
inspects model output and rejects quantities that are presented as results
without an artifact to back them, because the characteristic failure of a
research agent is not refusing to answer: it is answering with a number that
reads like a measurement and was never measured.
"""

from __future__ import annotations

import abc
import json
import os
import re
import unicodedata
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Callable, Iterable, Mapping, Sequence

from ..errors import EAgentError, FabricationGuardError
from . import citation as citation_mod
from .citation import ArtifactIndex, Citation


# Units whose appearance in model prose implies a measurement was made.
#
# The pattern is case-insensitive so "NM" and "Percent" are caught, but a
# single-letter unit is a unit only in capitals: angstrom is written "A" (or
# with the angstrom sign) and molar "M". A lowercase letter after a number is an
# identifier -- substrate "2a" in the reference set -- and reading it as "2
# angstroms" made the guard refuse every sentence that named one.
# ``(?-i:...)`` switches the flag off for just those letters. The angstrom sign,
# the degree sign and the micro sign are units too, as are "pct" and "per
# cent". Text is normalised (see ``_readable``) before it is searched, so the
# full-width and compatibility forms of these characters reach the pattern as the
# ones written here. Keep this in step with ``measurement`` in
# web/reference-tools.js.
MEASUREMENT_PATTERN = re.compile(
    r"""(?<![\w.])
    (-?\d+(?:\.\d+)?)
    \s*
    (
        %|per\s?cent|pct\b|
        angstrom|angstroms|(?-i:Å)|(?-i:A\b)|nm|
        kcal/mol|kJ/mol|
        s-1|s\^-1|/s|
        mM|[uµμ]M|nM|(?-i:M\b)|
        pLDDT|ee\b|
        kcat|Km|
        degrees?|deg\b|°
    )
    """,
    re.VERBOSE | re.IGNORECASE,
)


def _readable(text: str) -> str:
    """The text as a person reads it, for the patterns that look for numbers.

    Full-width digits and signs, the angstrom and micro signs and superscript
    forms are folded to the characters the patterns know (NFKC), and the digits
    of other scripts become ASCII digits. Without it ``９９．９％`` and
    ``٩٩ %`` are the same claim as ``99.9 %`` that no pattern sees.
    """
    return re.sub(r"\d", lambda digit: str(int(digit.group())),
                  unicodedata.normalize("NFKC", text))

#: The old citation form: a bracketed file name and nothing else. Recognised
#: only so the guard can say what is wrong with it. It names no row, no field,
#: no version and no method, so there is nothing to check a number against.
LEGACY_CITATION_PATTERN = re.compile(
    r"\[(?:artifact|table|file|record|evidence):[^\]]{1,300}\]", re.IGNORECASE
)


@dataclass
class GuardReport:
    """What the guard found in one model response."""

    uncited_quantities: list[str] = field(default_factory=list)
    cited_quantities: list[str] = field(default_factory=list)
    #: Quantities whose citation was checked against the cell and matched.
    verified_quantities: list[str] = field(default_factory=list)
    #: Quantities whose citation is well formed but whose value this guard
    #: cannot check -- a derivation it was not given the arithmetic for.
    declared_quantities: list[str] = field(default_factory=list)
    #: Citations that are malformed, name an artifact the run never produced,
    #: cite the wrong version of it, or contradict the cell they point at.
    broken_citations: list[str] = field(default_factory=list)

    @property
    def clean(self) -> bool:
        return not (self.uncited_quantities or self.broken_citations)

    @property
    def fully_verified(self) -> bool:
        return self.clean and not self.declared_quantities

    def summary(self) -> str:
        return (f"{len(self.verified_quantities)} verified, "
                f"{len(self.declared_quantities)} declared but unchecked, "
                f"{len(self.uncited_quantities)} uncited, "
                f"{len(self.broken_citations)} broken citation(s)")


class NumericGuard:
    """Bind every quantity in model prose to the cell it came from, or refuse.

    The guard this replaces looked for a bracketed string on the same line. It
    accepted one citation covering two numbers from two different files, a
    citation naming a file that was never written, a citation with no row or
    column, a value contradicting the file it cited, and a citation placed
    before the number it was meant to back. A check that accepts all five is
    not stopping a fabricated measurement; it is teaching the model which
    punctuation to add.

    What is enforced now:

    * **A citation says where the number can be found again** -- artifact,
      version hash, row, field, method. See :mod:`eagent.harness.citation`
      for the grammar and for what each key is load-bearing against.
    * **Binding is by adjacency.** A quantity belongs to the first citation
      that follows it with no other quantity in between, so one citation can
      no longer license a line.
    * **The value is checked against the cell**, when an
      :class:`~eagent.harness.citation.ArtifactIndex` is supplied. Without one
      the grammar and the binding are still enforced: a syntax check is weak,
      but a syntax check nobody can satisfy by accident is not nothing.

    ``require_verified`` refuses a value whose method this guard cannot check
    -- a declared derivation. It is off by default because a run with no
    artifact index could never satisfy it, and a guard that always raises gets
    switched off.
    """

    def __init__(self, strict: bool = True,
                 index: ArtifactIndex | None = None,
                 require_verified: bool = False) -> None:
        self.strict = strict
        self.index = index
        self.require_verified = require_verified

    # -- inspection --------------------------------------------------------
    def inspect(self, text: str) -> GuardReport:
        report = GuardReport()
        text = _readable(text)
        citations, problems = citation_mod.parse_citations(text)
        report.broken_citations.extend(problems)
        for legacy in LEGACY_CITATION_PATTERN.finditer(text):
            report.broken_citations.append(
                f"{legacy.group(0)}: the old citation form names no version, "
                f"row, field or method, so no number can be checked against "
                f"it. Use [cite artifact=... sha256=... row=... field=... "
                f"method=read]")

        for match in MEASUREMENT_PATTERN.finditer(text):
            value, unit = match.group(1), match.group(2)
            token = f"{value} {unit}".strip()
            bound = self._binding(match, citations, text)
            if bound is None:
                report.uncited_quantities.append(token)
                continue
            report.cited_quantities.append(token)
            if self.index is None:
                report.declared_quantities.append(token)
                continue
            outcome = citation_mod.verify(value, bound, self.index)
            if not outcome.ok:
                report.broken_citations.append(outcome.describe())
            elif outcome.verified:
                report.verified_quantities.append(token)
            else:
                report.declared_quantities.append(token)
        return report

    @staticmethod
    def _binding(match: "re.Match[str]", citations: Sequence[Citation],
                 text: str) -> Citation | None:
        """The citation that backs this quantity, or ``None``.

        The first citation after the number, provided no other quantity comes
        between them. ``3.6 A [cite ...] and 42 pLDDT [cite ...]`` binds each
        number to its own; ``3.6 A and 42 pLDDT [cite ...]`` leaves the 3.6
        unbound, which is what the sentence actually says. A citation before
        the number backs nothing: it was written about something else.
        """
        after = [c for c in citations if c.start >= match.end()]
        if not after:
            return None
        nearest = min(after, key=lambda c: c.start)
        if MEASUREMENT_PATTERN.search(text[match.end():nearest.start]):
            return None
        return nearest

    # -- enforcement -------------------------------------------------------
    def check(self, text: str) -> str:
        report = self.inspect(text)
        if not self.strict:
            return text
        problems: list[str] = []
        if report.uncited_quantities:
            problems.append(
                "quantities with no citation bound to them: "
                + ", ".join(sorted(set(report.uncited_quantities))[:8]))
        if report.broken_citations:
            problems.append("broken citation(s): "
                            + "; ".join(report.broken_citations[:4]))
        if self.require_verified and report.declared_quantities:
            problems.append(
                "quantities whose citation could not be checked against the "
                "artifact: "
                + ", ".join(sorted(set(report.declared_quantities))[:8]))
        if problems:
            raise FabricationGuardError(
                "model output would state a measurement nobody can find "
                "again. " + " | ".join(problems)
                + ". Cite the cell the value came from -- [cite artifact=<key> "
                  "sha256=<digest> row=<id> field=<column> method=read] -- or "
                  "compute it with a tool.")
        return text


@dataclass
class ToolCall:
    """A model's request to run one registered interface."""

    interface: str
    arguments: dict[str, Any] = field(default_factory=dict)
    rationale: str = ""


@dataclass
class Hypothesis:
    """A falsifiable statement the model proposes, with how to test it."""

    statement: str
    rationale: str = ""
    evidence_refs: list[str] = field(default_factory=list)
    test: str = ""
    would_falsify: str = ""

    def is_testable(self) -> bool:
        return bool(self.test and self.would_falsify)


@dataclass
class ModelTurn:
    """The only three shapes a model response may take."""

    reasoning: str = ""
    tool_calls: list[ToolCall] = field(default_factory=list)
    hypotheses: list[Hypothesis] = field(default_factory=list)
    questions: list[str] = field(default_factory=list)
    raw: str = ""

    @property
    def is_empty(self) -> bool:
        return not (self.tool_calls or self.hypotheses or self.questions)


#: How many times one request may be sent, counting the first.
MAX_ADAPTED_ATTEMPTS = 3
#: How long one provider request may stay SILENT -- not how long it may take.
#: ``urllib`` applies its timeout to each socket read, so with every request
#: streamed (see :func:`accumulate_stream`) this bounds a stalled connection
#: while leaving a model that is still writing alone, however long it thinks.
#: The browser port bounds the same thing at the same number
#: (``web/browser-agent.js``, ``SILENCE_MS``).
PROVIDER_SILENCE_SECONDS = 120.0
#: The output limit to ask for where a limit is *required* -- the Anthropic
#: Messages API, and any gateway that insists on one. It is an opening ask and
#: nothing more: where the wire format makes the field optional it is left out
#: entirely, so the selected model answers up to its own maximum, and where it
#: is sent, a model whose ceiling is lower says so in its 400 and
#: :func:`adapt_request` lowers it to the number the model itself stated. No
#: table of per-model limits is kept here, because such a table is wrong by the
#: next release and a number written in this file cannot know what was selected.
OPENING_OUTPUT_LIMIT = 8192
_LIMIT_FIELDS = ("max_tokens", "max_completion_tokens")
_UNSUPPORTED = re.compile(
    r"unsupported|unrecognized|unrecognised|unknown|not supported"
    r"|invalid[_ ]?(?:request|parameter|argument)|extra inputs"
    r"|additional properties", re.I)
_CEILING_PAIR = re.compile(
    r"max(?:_completion)?_tokens[^0-9]{0,24}(\d{1,7})[^0-9]{0,8}>[^0-9]{0,8}(\d{1,7})", re.I)
_CEILING_WORDS = re.compile(
    r"maximum[^.]{0,40}?(?:output |completion )tokens[^.]{0,40}?\b(\d{2,7})\b", re.I)
#: Only fields this code adds may be dropped; never ``model`` or ``messages``.
_DROPPABLE = ("reasoning_split", "stream", "temperature", "top_p", "seed")
_SAMPLING = {"temperature", "top_p"}
#: A refusal that asks for a field rather than objecting to one.
_REQUIRES = re.compile(
    r"required|missing|must be (?:set|specified|provided|present)"
    r"|cannot be (?:null|empty|omitted)|please (?:provide|specify|set)", re.I)


def _limit_field(body: dict[str, Any]) -> str:
    for field in _LIMIT_FIELDS:
        if isinstance(body.get(field), int):
            return field
    return ""


def new_memo() -> dict[str, Any]:
    """What one model has already asked for, replayed on its later calls."""
    return {"limit": "", "ceiling": 0, "fold": False, "dropped": [],
            "require": ""}


def replay_adaptations(body: dict[str, Any], memo: Mapping[str, Any]) -> None:
    """Start from what this model asked for last time, in place.

    A run of six turns should pay a provider's refusal once, not once a turn.
    Only changes the provider itself asked for are replayed.
    """
    if memo.get("require") and not _limit_field(body):
        body[memo["require"]] = OPENING_OUTPUT_LIMIT
    if memo.get("limit"):
        field = _limit_field(body)
        if field and field != memo["limit"]:
            body[memo["limit"]] = body.pop(field)
    field = _limit_field(body)
    if memo.get("ceiling") and field and body[field] > memo["ceiling"]:
        body[field] = memo["ceiling"]
    if memo.get("fold"):
        _fold_system(body)
    for name in memo.get("dropped", ()):
        body.pop(name, None)


def adapt_request(body: dict[str, Any], detail: str,
                  memo: dict[str, Any] | None = None) -> str:
    """Make the one change a provider's refusal asks for; say what it was.

    Services disagree, and keep changing their minds, about which field
    carries the output limit, how large it may be, whether a system role
    exists and which extras they tolerate. A table of model names for that is
    wrong by the next release, so this keeps none: the refusal itself names
    the change, and exactly that is made. Returns a description of the change,
    or ``""`` when the text asks for nothing this can do -- in which case the
    caller must raise, because nothing here guesses.

    The body is edited in place. ``model`` and ``messages`` are never dropped.
    """
    unsupported = bool(_UNSUPPORTED.search(detail))
    field = _limit_field(body)
    # The ceiling first: that refusal names the limit field as well.
    if field:
        pair = _CEILING_PAIR.search(detail)
        words = None if pair else _CEILING_WORDS.search(detail)
        ceiling = int(pair.group(2)) if pair else int(words.group(1)) if words else 0
        if 0 < ceiling < body[field]:
            asked, body[field] = body[field], ceiling
            if memo is not None:
                memo["ceiling"] = ceiling
            return (f"lowered {field} from {asked} to {ceiling}, "
                    "the ceiling this model stated")
    if unsupported and field:
        other = _LIMIT_FIELDS[1] if field == _LIMIT_FIELDS[0] else _LIMIT_FIELDS[0]
        if re.search(rf"\b{other}\b", detail, re.I):
            body[other] = body.pop(field)
            if memo is not None:
                memo["limit"] = other
            return (f"sent the output limit as {other}, the field this model "
                    f"asked for in place of {field}")
    if unsupported and re.search(r"\brole\b", detail, re.I) and re.search(r"\bsystem\b", detail, re.I):
        moved = _fold_system(body)
        if moved:
            if memo is not None:
                memo["fold"] = True
            return moved
    if unsupported:
        for name in _DROPPABLE:
            if name in body and re.search(rf"\b{name}\b", detail, re.I):
                body.pop(name)
                if memo is not None and name not in memo["dropped"]:
                    memo["dropped"].append(name)
                if name in _SAMPLING:
                    return (f"dropped {name}, which this model fixes at its own "
                            "default, so the reply was not requested at the "
                            "setting this harness asks for")
                if name == "stream":
                    return ("dropped stream, which this service does not "
                            "accept, so the reply was read whole and a long "
                            "generation is again a long silence")
                return f"dropped {name}, which this model does not accept"
    # A service that requires the limit its own format calls optional. Supply
    # one, in whichever field the refusal names, and remember that it insists.
    if (not field and re.search(r"max(?:_completion)?_tokens", detail, re.I)
            and _REQUIRES.search(detail)):
        wanted = ("max_completion_tokens"
                  if re.search(r"max_completion_tokens", detail, re.I)
                  else "max_tokens")
        body[wanted] = OPENING_OUTPUT_LIMIT
        if memo is not None:
            memo["require"] = wanted
        return (f"sent {wanted} of {OPENING_OUTPUT_LIMIT}, which this service "
                "requires although its format makes the field optional")
    return ""


#: Every provider request asks to be streamed, and the reason is the timeout.
#: ``urllib`` applies its timeout to each socket read, not to the whole call,
#: so an unstreamed request that takes four minutes to generate is four minutes
#: of silence on the socket and raises; the identical request streamed never
#: goes quiet, and that same timeout then bounds a stalled connection instead
#: of a model that is working. The browser port makes the same change for the
#: same reason (``web/browser-agent.js``, ``SILENCE_MS``).
_STREAM_DONE = "[DONE]"


def accumulate_stream(raw: str, protocol: str) -> dict[str, Any] | None:
    """Rebuild a streamed reply as the one response object the parsers know.

    Returns ``None`` when the body carried no server-sent events at all, which
    is exactly what a service that accepted ``stream`` and answered with a
    single JSON object looks like; the caller then parses the body as before.
    Nothing downstream has to learn about streaming: every check on the reply
    -- MiniMax's ``base_resp``, a ``length`` finish, an Anthropic
    ``max_tokens`` stop, the ``<think>`` strip -- reads the same shape it
    always did.

    Thinking is read and discarded rather than concatenated. MiniMax's
    ``reasoning_content`` and Anthropic's ``thinking_delta`` are not the
    answer, and letting either through is the precise mistake that separating
    them was meant to prevent.
    """
    answer: list[str] = []
    finish: str | None = None
    stop: str | None = None
    failure: Any = None
    seen = False
    for line in raw.splitlines():
        line = line.strip()
        if not line.startswith("data:"):
            continue                 # `event:` lines, comments, blank framing
        # One `data:` line is enough to know this is a stream, even if it is
        # only the terminator. A stream that carried no completion must reach
        # the parser as an empty reply -- "holds no message content" -- and not
        # be mistaken for a body that was never a stream and re-parsed as JSON.
        seen = True
        data = line[len("data:"):].strip()
        if not data or data == _STREAM_DONE:
            continue
        try:
            event = json.loads(data)
        except ValueError:
            continue
        if not isinstance(event, Mapping):
            continue
        if event.get("error"):
            failure = {"error": event["error"]}
            continue
        reported = event.get("base_resp")
        if isinstance(reported, Mapping) and reported.get("status_code"):
            failure = {"base_resp": dict(reported)}
            continue
        if protocol == "anthropic_messages":
            kind = event.get("type")
            delta = event.get("delta")
            if kind == "content_block_delta" and isinstance(delta, Mapping):
                if delta.get("type") == "text_delta" and isinstance(delta.get("text"), str):
                    answer.append(delta["text"])
            elif kind == "message_delta" and isinstance(delta, Mapping):
                if isinstance(delta.get("stop_reason"), str):
                    stop = delta["stop_reason"]
            elif kind == "error":
                failure = {"error": event.get("error") or event}
            continue
        choices = event.get("choices")
        if not isinstance(choices, list) or not choices:
            continue
        first = choices[0]
        if not isinstance(first, Mapping):
            continue
        delta = first.get("delta")
        if isinstance(delta, Mapping):
            piece = delta.get("content")
            if isinstance(piece, str):
                answer.append(piece)
            elif isinstance(piece, list):
                answer.extend(part["text"] for part in piece
                              if isinstance(part, Mapping) and isinstance(part.get("text"), str))
        if isinstance(first.get("finish_reason"), str):
            finish = first["finish_reason"]
    if not seen:
        return None
    if failure is not None:
        return failure
    if protocol == "anthropic_messages":
        return {"content": [{"type": "text", "text": "".join(answer)}],
                "stop_reason": stop}
    return {"choices": [{"finish_reason": finish,
                         "message": {"content": "".join(answer)}}]}


def read_reply(raw: bytes | str, protocol: str) -> Any:
    """The reply as one object, however it arrived -- streamed or whole."""
    text = raw.decode("utf-8") if isinstance(raw, (bytes, bytearray)) else raw
    payload = accumulate_stream(text, protocol)
    return json.loads(text) if payload is None else payload


def _fold_system(body: dict[str, Any]) -> str:
    """Move a system message into the first user message, losing nothing."""
    messages = body.get("messages")
    if not isinstance(messages, list):
        return ""
    at = next((i for i, m in enumerate(messages)
               if isinstance(m, Mapping) and m.get("role") == "system"), -1)
    if at < 0:
        return ""
    instructions = messages[at].get("content")
    user = next((i for i, m in enumerate(messages)
                 if i != at and isinstance(m, Mapping) and m.get("role") == "user"), -1)
    if not isinstance(instructions, str) or user < 0 or not isinstance(messages[user].get("content"), str):
        return ""
    messages[user] = {**messages[user],
                      "content": instructions + "\n\n" + messages[user]["content"]}
    messages.pop(at)
    return ("moved the system instructions into the first user message, which "
            "this model takes in place of a system role")


class LLMClient(abc.ABC):
    """Provider-agnostic client. Implementations must not retry silently.

    A client may send one request more than once only when the provider
    refused it and named the change it wants (see :func:`adapt_request`), and
    only if every change is recorded in :attr:`adaptations` for the caller to
    show. A retry that nothing asked for, or that is not recorded, is a silent
    retry and is not allowed.
    """

    name: str = "abstract"
    #: What this client changed because the provider's own refusal asked for
    #: it, in the order the changes were made, for the most recent call.
    adaptations: Sequence[str] = ()
    #: Whether a prompt leaves this machine. Assumed true: a client that is
    #: local must say so, because a remote one sees everything in the prompt
    #: and disclosure cannot be taken back.
    runs_remotely: bool = True

    @abc.abstractmethod
    def complete(self, system: str, messages: list[dict[str, str]],
                 tools: list[dict[str, Any]] | None = None,
                 temperature: float = 0.0, seed: int | None = None) -> str:
        """Return the raw response text."""

    def propose(self, system: str, messages: list[dict[str, str]],
                tools: list[dict[str, Any]] | None = None,
                guard: NumericGuard | None = None,
                temperature: float = 0.0, seed: int | None = None) -> ModelTurn:
        """Complete, guard, and parse into the restricted turn shape."""
        raw = self.complete(system, messages, tools, temperature, seed)
        (guard or NumericGuard()).check(raw)
        return parse_turn(raw)


class EchoClient(LLMClient):
    """Deterministic offline client used in tests and dry runs.

    Returns a scripted sequence of responses. Having a real client in the test
    path matters: it keeps the parsing and guarding code on the executed path
    instead of only on the production one.
    """

    name = "echo"
    runs_remotely = False

    def __init__(self, scripted: Iterable[str] | None = None) -> None:
        self._scripted = list(scripted or [])
        self._i = 0
        self.calls: list[dict[str, Any]] = []

    def complete(self, system: str, messages: list[dict[str, str]],
                 tools: list[dict[str, Any]] | None = None,
                 temperature: float = 0.0, seed: int | None = None) -> str:
        self.calls.append({"system": system, "messages": messages,
                           "tools": [t.get("name") for t in (tools or [])],
                           "temperature": temperature, "seed": seed})
        if self._i < len(self._scripted):
            out = self._scripted[self._i]
            self._i += 1
            return out
        return json.dumps({"reasoning": "no scripted response", "questions":
                           ["What should happen next?"]})


class CallbackClient(LLMClient):
    """Wraps any callable, for embedding the harness in another runtime."""

    name = "callback"

    def __init__(self, fn: Callable[..., str], name: str = "callback",
                 runs_remotely: bool = True) -> None:
        self._fn = fn
        self.name = name
        self.runs_remotely = runs_remotely

    def complete(self, system: str, messages: list[dict[str, str]],
                 tools: list[dict[str, Any]] | None = None,
                 temperature: float = 0.0, seed: int | None = None) -> str:
        return self._fn(system=system, messages=messages, tools=tools,
                        temperature=temperature, seed=seed)


class LLMError(EAgentError):
    """A provider call failed. Carries the provider's own message."""


class AnthropicMessagesClient(LLMClient):
    """The Anthropic Messages API, over plain HTTPS.

    NOT YET RUN AGAINST THE LIVE API. The request shape (``POST /v1/messages``,
    ``x-api-key`` and ``anthropic-version`` headers, a ``system`` string,
    ``messages``, ``max_tokens``, ``temperature``; the reply's ``content``
    blocks of type ``text``) is written from the public API reference, and the
    tests drive it through a fake opener. Nothing here has been sent to the
    service, because no credential was available when this was written.

    * The key is read from the environment at call time and is never stored on
      the object, logged, or written to an audit file.
    * There is no ``seed`` parameter in the API, so ``seed`` is accepted and
      ignored; the planner stores the response itself for exactly that reason.
    * There are no retries. A failure is raised with the provider's message and
      the planner records it; "implementations must not retry silently".
    * It runs remotely, so the planner will not call it while the network is
      disabled and will not send it a sequence.
    """

    name = "anthropic-messages"
    runs_remotely = True
    ENDPOINT = "https://api.anthropic.com/v1/messages"
    API_VERSION = "2023-06-01"

    def __init__(self, model: str, *, max_tokens: int = OPENING_OUTPUT_LIMIT,
                 api_key_env: str = "ANTHROPIC_API_KEY",
                 endpoint: str | None = None,
                 timeout_s: float = PROVIDER_SILENCE_SECONDS,
                 opener: Callable[..., Any] | None = None) -> None:
        if not model or not model.strip():
            raise ValueError("a model identifier is required; there is no default")
        self.model = model
        self.max_tokens = max_tokens
        self.api_key_env = api_key_env
        self.endpoint = endpoint or self.ENDPOINT
        self.timeout_s = timeout_s
        self._opener = opener or urllib.request.urlopen
        self.name = f"anthropic-messages:{model}"

    def complete(self, system: str, messages: list[dict[str, str]],
                 tools: list[dict[str, Any]] | None = None,
                 temperature: float = 0.0, seed: int | None = None) -> str:
        key = os.environ.get(self.api_key_env)
        if not key:
            raise LLMError(f"{self.api_key_env} is not set; no request was made")
        # This API requires an output limit, so one is sent. It is an opening
        # ask: a model with a lower ceiling names its number in a 400 and
        # adapt_request lowers the field to it, for this call and the next.
        # Streamed, so the socket timeout bounds silence rather than the
        # length of the answer; see accumulate_stream.
        body = {"model": self.model, "max_tokens": self.max_tokens,
                "system": system, "messages": messages,
                "temperature": temperature, "stream": True}
        # As in the OpenAI-compatible client: a 400 names the change it wants
        # -- an older model's output ceiling, most often -- and that one change
        # is made and recorded. Anything else is raised as it stands.
        self.adaptations: list[str] = []
        self._learned = getattr(self, "_learned", None) or new_memo()
        replay_adaptations(body, self._learned)
        for attempt in range(1, MAX_ADAPTED_ATTEMPTS + 1):
            request = urllib.request.Request(
                self.endpoint, data=json.dumps(body).encode("utf-8"), method="POST",
                headers={"x-api-key": key, "anthropic-version": self.API_VERSION,
                         "content-type": "application/json"})
            try:
                with self._opener(request, timeout=self.timeout_s) as response:
                    payload = read_reply(response.read(), "anthropic_messages")
                break
            except urllib.error.HTTPError as exc:
                detail = ""
                try:
                    detail = exc.read().decode("utf-8", "replace")[:500]
                except Exception:                    # noqa: BLE001
                    pass
                change = (adapt_request(body, detail, self._learned)
                          if exc.code == 400 and attempt < MAX_ADAPTED_ATTEMPTS else "")
                if not change:
                    asked = (f" (after it asked for, and was given: "
                             f"{'; '.join(self.adaptations)})" if self.adaptations else "")
                    raise LLMError(f"HTTP {exc.code} from the Messages API: "
                                   f"{detail or exc.reason}{asked}") from exc
                self.adaptations.append(change)
            except (urllib.error.URLError, OSError, ValueError) as exc:
                raise LLMError(f"the Messages API call failed: {exc}") from exc
        blocks = payload.get("content")
        if not isinstance(blocks, list):
            raise LLMError("the reply has no content blocks")
        text = "".join(b.get("text", "") for b in blocks
                       if isinstance(b, dict) and b.get("type") == "text")
        if not text:
            raise LLMError("the reply holds no text block")
        return text


def parse_turn(raw: str) -> ModelTurn:
    """Parse a JSON model turn, tolerating a fenced code block around it.

    An unparseable response becomes a turn carrying the text as a question
    rather than an exception, so the controller can surface it to the operator
    instead of crashing a long run.
    """
    text = raw.strip()
    fence = re.search(r"```(?:json)?\s*(.*?)```", text, re.DOTALL)
    if fence:
        text = fence.group(1).strip()
    try:
        obj = json.loads(text)
    except json.JSONDecodeError:
        return ModelTurn(reasoning="", questions=[raw.strip()], raw=raw)
    if not isinstance(obj, dict):
        return ModelTurn(questions=[raw.strip()], raw=raw)

    calls = [
        ToolCall(interface=c.get("interface", ""),
                 arguments=c.get("arguments", {}) or {},
                 rationale=c.get("rationale", ""))
        for c in obj.get("tool_calls", []) or []
        if isinstance(c, dict) and c.get("interface")
    ]
    hyps = [
        Hypothesis(statement=h.get("statement", ""),
                   rationale=h.get("rationale", ""),
                   evidence_refs=list(h.get("evidence_refs", []) or []),
                   test=h.get("test", ""),
                   would_falsify=h.get("would_falsify", ""))
        for h in obj.get("hypotheses", []) or []
        if isinstance(h, dict) and h.get("statement")
    ]
    return ModelTurn(
        reasoning=str(obj.get("reasoning", "")),
        tool_calls=calls,
        hypotheses=hyps,
        questions=[str(q) for q in (obj.get("questions", []) or [])],
        raw=raw,
    )


def validate_turn(turn: ModelTurn, known_interfaces: Iterable[str]) -> list[str]:
    """Problems with a turn, as messages. Empty list means acceptable."""
    known = set(known_interfaces)
    problems: list[str] = []
    for call in turn.tool_calls:
        if call.interface not in known:
            problems.append(
                f"unknown interface '{call.interface}'; the model may only call "
                f"registered interfaces"
            )
    for h in turn.hypotheses:
        if not h.is_testable():
            problems.append(
                f"hypothesis is not falsifiable as stated: {h.statement!r}; "
                f"it needs both a test and what result would refute it"
            )
    if turn.is_empty:
        problems.append("turn contains no tool call, hypothesis or question")
    return problems


SYSTEM_PROMPT = """\
You are the research controller of an enzyme function mining and substrate-directed
engineering agent.

Your role is to understand the chemical task, organise evidence retrieval, propose
falsifiable hypotheses, interpret results and plan the next step.

You do not compute scientific quantities. Alignments, structural coordinates, atom
mappings, distances, angles, model confidences, docking results and statistics are
produced only by the registered interfaces. If you need a number, call the interface
that measures it.

Rules you must follow:
- A field whose value is unknown stays unknown. Never fill a substrate structure,
  stereochemistry, cofactor state, pH or temperature with a plausible value. Ask instead.
- Quote a quantity only with a citation that lets somebody find it again, written
  immediately after the number as
  [cite artifact=<key> sha256=<digest> row=<id> field=<column> method=read].
  One citation backs one number: the next quantity needs its own, and a citation
  placed before a number backs nothing. Use method=rounded when you have rounded
  the cell, and method=derived:<how> when the number is worked out rather than
  read -- a derived number is reported as unchecked, so prefer calling the
  interface that measures it.
- A modelling failure is not an experimental negative. An expression failure is not
  evidence about catalysis. An untested pair is not a negative.
- A hypothesis must come with the experiment that would refute it.
- Never claim that a candidate will work. Rank by the evidence that exists and say what
  is missing.

Respond with a single JSON object containing any of:
  "reasoning":   brief statement of what you concluded and why
  "tool_calls":  [{"interface": ..., "arguments": {...}, "rationale": ...}]
  "hypotheses":  [{"statement":..., "rationale":..., "evidence_refs":[...],
                   "test":..., "would_falsify":...}]
  "questions":   [strings, for decisions only a human operator may make]
"""
