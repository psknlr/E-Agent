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
import http.client
import json
import os
import re
import time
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
    ``٩٩ %`` are the same claim as ``99.9 %`` that no pattern sees. The minus
    sign (U+2212) that typesetting puts before a negative number is a minus:
    read as no sign at all, ``−3.2`` would be the claim ``3.2``.
    """
    return re.sub(r"\d", lambda digit: str(int(digit.group())),
                  unicodedata.normalize("NFKC", text).replace("\u2212", "-"))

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
#: How long a MiniMax model may think before it answers. Its chat completions
#: take that as ``reasoning_effort`` and document five levels for the models
#: that tune it -- MiniMax-M4, MiniMax-M4-Highspeed and MiniMax-M3.1-Flash --
#: read from its model-comparison and text-generation guides on 2026-12-19.
#: Left out, the model thinks at ``max``, the slowest. ``none`` is not a level
#: here: thinking cannot be turned off on these models and asking for it is a
#: 400, so a shorter think means a lower level. MiniMax-M3 has no depth tuning.
#: The model names below only decide when a message says so; a model they do
#: not list still gets the setting if it was asked for, and a refusal is handled
#: and reported like any other (see :func:`adapt_request`). The browser port
#: keeps the same three constants (``web/browser-agent.js``,
#: ``REASONING_EFFORTS``, ``EFFORT_DEFAULT``, ``EFFORT_MODELS``).
REASONING_EFFORTS = ("low", "medium", "high", "xhigh", "max")
EFFORT_DEFAULT = "max"
EFFORT_MODELS = ("MiniMax-M4", "MiniMax-M4-Highspeed", "MiniMax-M3.1-Flash")


def check_reasoning_effort(effort: Any, *, minimax: bool, provider: str = "") -> str:
    """The level to send, ``""`` for the provider's own default, or a refusal.

    ``None`` and ``""`` both mean the default and send nothing. Anything else
    must be one of :data:`REASONING_EFFORTS`, exactly, and only a MiniMax model
    has a level to set: the other providers are refused rather than sent a field
    they were never documented to take. Raises :class:`ValueError`; callers that
    speak in :class:`LLMError` convert it.
    """
    if effort is None or effort == "":
        return ""
    if not isinstance(effort, str) or effort not in REASONING_EFFORTS:
        raise ValueError("reasoning_effort must be one of "
                         + ", ".join(REASONING_EFFORTS)
                         + ", or empty for the provider's own default.")
    if not minimax:
        raise ValueError("reasoning_effort is a setting for MiniMax models. "
                         f"Leave it empty for {provider or 'this provider'}.")
    return effort


def effort_note(model: str, effort: str, *, minimax: bool, where: str) -> str:
    """What to change when a long think is the likely reason a reply never came.

    Said only for a model MiniMax documents the setting for, and not once the
    level is already as low as it goes. It names the setting and the level now
    in force rather than promising a result. ``where`` says how this caller
    sets it: a page's field, a server's variable, a command's flag.
    """
    if (not minimax or effort == "low"
            or model.strip().lower() not in {name.lower() for name in EFFORT_MODELS}):
        return ""
    now = (f"is set to {effort}" if effort
           else f"is at the provider's default ({EFFORT_DEFAULT} for {model})")
    return (f" Reasoning effort {now}; a lower level thinks for less time, "
            f"and can be chosen {where}. Send the question again.")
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
#: A level the user chose is dropped only when the model refuses the field
#: itself. A complaint about the value -- "must be one of ...", "invalid value"
#: -- is the model saying which levels it takes, not that it takes none, so it
#: is raised as it stands. The drop is also never remembered (see
#: :func:`adapt_request`): the setting still says what it said, so every run
#: made without it has to say so itself.
_DROPPABLE = ("reasoning_split", "reasoning_effort", "stream", "temperature",
              "top_p", "seed")
_ABOUT_A_VALUE = re.compile(r"\b(?:values?|one of|expected|allowed|enum|choices?)\b", re.I)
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
                if name == "reasoning_effort":
                    # About the value, not the field: said as it stands. About
                    # the field: dropped, reported, and not remembered.
                    if _ABOUT_A_VALUE.search(detail):
                        continue
                    body.pop(name)
                    return ("dropped reasoning_effort, which this model does not "
                            "accept (it thinks at its own default depth)")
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
#: Lines of a server-sent stream end at CR, LF or CRLF and nowhere else.
#: ``str.splitlines`` also breaks at U+2028, U+2029, NEL and a few control
#: characters, all of which may sit unescaped inside a JSON string -- so it can
#: cut one event in two and silently lose the answer text it carried.
_SSE_LINE_BREAK = re.compile(r"\r\n|\r|\n")
_THINKING_PART = re.compile(r"(?:thinking|reasoning)", re.I)
#: Characters of the provider's own text kept at each end of a reply that could
#: not be used, so the next report says what was actually sent.
EXCERPT_CHARS = 400


def content_parts(content: Any) -> tuple[str, int]:
    """The answer text of a ``content``, and how much thinking rode beside it.

    ``content`` is a string, or a list of parts that some gateways use in its
    place. A part typed as thinking or reasoning is not the answer.
    """
    if isinstance(content, str):
        return content, 0
    if not isinstance(content, list):
        return "", 0
    text: list[str] = []
    thinking = 0
    for part in content:
        if isinstance(part, str):
            text.append(part)
        elif isinstance(part, Mapping):
            if _THINKING_PART.match(str(part.get("type") or "")):
                piece = part.get("thinking") if isinstance(part.get("thinking"), str) else part.get("text")
                thinking += len(piece) if isinstance(piece, str) else 0
            elif isinstance(part.get("text"), str):
                text.append(part["text"])
    return "".join(text), thinking


def native_calls(entries: Any) -> list[dict[str, str]]:
    """Tools the model called through the provider's own channel.

    ``{id, name, arguments}`` for each, with the arguments still text. An
    OpenAI-format reply carries ``{"function": {"name", "arguments"}}`` and an
    Anthropic one ``{"type": "tool_use", "name", "input"}``; both read the same.
    """
    if not isinstance(entries, list):
        return []
    found: list[dict[str, str]] = []
    for entry in entries:
        if not isinstance(entry, Mapping):
            continue
        function = entry["function"] if isinstance(entry.get("function"), Mapping) else entry
        given = function["arguments"] if "arguments" in function else entry.get("input")
        found.append({
            "id": entry["id"] if isinstance(entry.get("id"), str) else "",
            "name": function["name"] if isinstance(function.get("name"), str) else "",
            "arguments": given if isinstance(given, str)
            else "" if given is None else json.dumps(given, ensure_ascii=False)})
    return found


def tool_turn(calls: Sequence[Mapping[str, str]], reasoning: str = "") -> str:
    """A tool call the model made natively, as the agent's own tool-call turn.

    The agent describes its tools in the system prompt as name, description and
    parameters -- which is how a function definition looks, so a model trained
    to call functions may answer in kind although none were offered. The call
    is the model's own choice of tool and arguments, so it is read as the
    agent's own turn and goes through the same registry and the same argument
    checks as any other. Nothing is filled in: an empty argument string is no
    arguments, and arguments that are not a JSON object stop the run, naming
    the tool.

    A model that is offered tools often says what it is about to do and then
    calls them, in the one reply. That sentence is not an answer, because the
    model is waiting for the results; it is the turn's own ``reasoning``, word
    for word, and the numeric guard checks it like any other reasoning.
    """
    turn: list[dict[str, Any]] = []
    for call in calls:
        if not call["name"]:
            raise LLMError("The model called a tool through the provider's own "
                           "channel without naming it"
                           + ("" if reasoning else ", and wrote no answer")
                           + ", so nothing was run.")
        arguments: Any = {}
        if call["arguments"].strip():
            try:
                arguments = json.loads(call["arguments"])
            except ValueError:
                arguments = None
        if not isinstance(arguments, dict):
            raise LLMError(f"The model called {call['name']!r} through the provider's "
                           "own channel"
                           + (" beside text that was not in the agent's format"
                              if reasoning else " and wrote no answer")
                           + ", but its arguments are not a JSON object, so nothing "
                           "was run.")
        turn.append({"interface": call["name"], "arguments": arguments, "rationale": ""})
    return json.dumps({**({"reasoning": reasoning} if reasoning else {}), "tool_calls": turn},
                      ensure_ascii=False)


_FENCED_REPLY = re.compile(r"```(?:json)?\s*([\s\S]*?)\s*```")
_WRITTEN_CALL_HEAD = re.compile(r"\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?=\{)")


def _not_json(constant: str) -> None:
    raise ValueError(f"{constant} is not JSON")


def text_tool_calls(raw: str, names: Iterable[str]) -> list[dict[str, Any]] | None:
    """The tool calls a reply writes out as text, or None if it is not only that.

    A model that is offered no provider-native tools may still write a call out
    itself: the tool's name, then its arguments as a JSON object, once or
    several times and nothing else. It is read only when the whole reply is
    such calls and every name is one of ``names``; anything else is not read as
    a call and is not guessed at. The browser reads the same form
    (``web/browser-agent.js``, ``textCalls``).
    """
    text = raw.strip()
    fence = _FENCED_REPLY.fullmatch(text)
    if fence:
        text = fence.group(1)
    offered = set(names)
    decoder = json.JSONDecoder(parse_constant=_not_json)
    calls: list[dict[str, Any]] = []
    at = 0
    while at < len(text):
        head = _WRITTEN_CALL_HEAD.match(text, at)
        if head is None or head.group(1) not in offered:
            return None
        try:
            arguments, at = decoder.raw_decode(text, head.end())
        except (ValueError, RecursionError):
            return None
        calls.append({"interface": head.group(1), "arguments": arguments, "rationale": ""})
    return calls or None


@dataclass(frozen=True)
class ProtocolProblem:
    """Why a reply is not in the agent's protocol, in the two voices it is told in."""

    #: What the person is told.
    message: str
    #: What the model is told if it is asked to answer again.
    problem: str
    cause: BaseException | None = None


def protocol_problem(raw: str, names: Iterable[str]) -> ProtocolProblem | None:
    """Why ``raw`` is not a reply in the agent's own protocol, or None if it is one.

    The agent's protocol is one JSON object made only of ``reasoning``,
    ``questions`` and ``tool_calls`` (fenced or not), or calls written out as
    text (:func:`text_tool_calls`). The web chat refuses anything else, and the
    provider clients ask the same question to tell that reply from text that
    merely came beside the model's own tool calls, so there is one answer to it.
    The browser's ``parseTurn`` and ``textCalls`` are the same rule.
    """
    text = raw.strip()
    fence = re.search(r"```(?:json)?\s*(.*?)```", text, re.DOTALL)
    if fence:
        text = fence.group(1).strip()
    try:
        turn = json.loads(text)
    except (ValueError, RecursionError) as exc:
        if text_tool_calls(raw, names) is not None:
            return None
        return ProtocolProblem("The provider returned malformed JSON in the agent protocol.",
                               "it is not valid JSON", exc)
    fields = {"reasoning", "questions", "tool_calls"}
    unsupported = ("it is not a JSON object made only of the fields reasoning, "
                   "questions and tool_calls")
    if not isinstance(turn, dict) or not set(turn).intersection(fields):
        return ProtocolProblem("The provider returned no recognized agent JSON fields.", unsupported)
    if set(turn) - fields:
        return ProtocolProblem("The provider returned unsupported agent JSON fields.", unsupported)
    if "reasoning" in turn and not isinstance(turn["reasoning"], str):
        return ProtocolProblem("The provider's agent reasoning must be a string.",
                               '"reasoning" must be a string')
    questions = turn.get("questions", [])
    if not isinstance(questions, list) or any(not isinstance(q, str) for q in questions):
        return ProtocolProblem("The provider's agent questions must be an array of strings.",
                               '"questions" must be an array of strings')
    calls = turn.get("tool_calls", [])
    if not isinstance(calls, list) or any(
            not isinstance(call, dict) or not isinstance(call.get("interface"), str)
            or not call["interface"] or not isinstance(call.get("arguments", {}), dict)
            or not isinstance(call.get("rationale", ""), str) for call in calls):
        return ProtocolProblem("The provider returned an invalid agent tool call.",
                               'a tool call in it is not {"interface": <tool name>, '
                               '"arguments": {…}, "rationale": <text>}')
    return None


def tool_names(tools: Sequence[Mapping[str, Any]] | None) -> list[str] | None:
    """The names of the tools a request offers, or None when it offers none."""
    names = [tool["name"] for tool in tools or ()
             if isinstance(tool, Mapping) and isinstance(tool.get("name"), str)]
    return names or None


def text_or_calls(text: str, calls: Sequence[Mapping[str, str]], facts: dict[str, Any],
                  names: Sequence[str] | None) -> str | None:
    """A reply that may hold text and the model's own tool calls, as the text the protocol reads.

    Text in the agent's own format is the reply, whatever else came with it: a
    call beside it is not added to it. Any other text beside the model's own
    calls is not an answer -- the model is waiting for the results -- so the
    calls are the reply and the text is kept as the turn's reasoning
    (:func:`tool_turn`); ``facts`` says so. A request that offered no tools
    (``names`` is None) has no call to read beside text. None: the reply held
    neither text nor a call.
    """
    written = text.strip()
    if written and not (calls and names is not None
                        and protocol_problem(written, names) is not None):
        return text
    if calls:
        turn = tool_turn(calls, written)
        facts["read_as_tool_calls"] = len(calls)
        if written:
            facts["text_beside_calls"] = len(written)
        return turn
    return None


def accumulate_stream(raw: str, protocol: str) -> dict[str, Any] | None:
    """Rebuild a streamed reply as the one response object the parsers know.

    Returns ``None`` when the body carried no server-sent events at all, which
    is exactly what a service that accepted ``stream`` and answered with a
    single JSON object looks like; the caller then parses the body as before.
    Nothing downstream has to learn about streaming: every check on the reply
    -- MiniMax's ``base_resp``, a ``length`` finish, an Anthropic
    ``max_tokens`` stop, the ``<think>`` strip -- reads the same shape it
    always did.

    Thinking is read and counted rather than concatenated. MiniMax's
    ``reasoning_content`` and Anthropic's ``thinking_delta`` are not the
    answer, and letting either through is the precise mistake that separating
    them was meant to prevent. A whole message that follows the deltas -- the
    closing summary MiniMax's older stream sent, which repeats everything they
    said -- is the reply only when no delta carried text, never added on top of
    one that did. The result carries ``eagent_reply``: what the stream held, in
    counts, so an empty reply can say whether the model wrote nothing, wrote
    only reasoning, or had the connection closed on it.
    """
    answer: list[str] = []
    whole = ""
    whole_calls: list[dict[str, str]] = []
    thinking = 0
    finish = ""
    failure: Any = None
    seen = False
    events = unreadable = 0
    ended = False
    calls: dict[int, dict[str, str]] = {}
    for line in _SSE_LINE_BREAK.split(raw):
        line = line.strip()
        if not line.startswith("data:"):
            continue                 # `event:` lines, comments, blank framing
        # One `data:` line is enough to know this is a stream, even if it is
        # only the terminator. A stream that carried no completion must reach
        # the parser as an empty reply -- "holds no message content" -- and not
        # be mistaken for a body that was never a stream and re-parsed as JSON.
        seen = True
        data = line[len("data:"):].strip()
        if not data:
            continue
        if data == _STREAM_DONE:
            ended = True
            continue
        try:
            event = json.loads(data)
        except ValueError:
            unreadable += 1
            continue
        if not isinstance(event, Mapping):
            continue
        events += 1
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
            block = event.get("content_block")
            if kind == "content_block_start" and isinstance(block, Mapping) and block.get("type") == "tool_use":
                given = block.get("input")
                calls[int(event.get("index") or 0)] = {
                    "id": str(block.get("id") or ""), "name": str(block.get("name") or ""),
                    "arguments": json.dumps(given) if isinstance(given, Mapping) and given else ""}
            elif kind == "content_block_delta" and isinstance(delta, Mapping):
                if delta.get("type") == "text_delta" and isinstance(delta.get("text"), str):
                    answer.append(delta["text"])
                elif delta.get("type") == "thinking_delta" and isinstance(delta.get("thinking"), str):
                    thinking += len(delta["thinking"])
                elif (delta.get("type") == "input_json_delta" and isinstance(delta.get("partial_json"), str)
                      and int(event.get("index") or 0) in calls):
                    calls[int(event.get("index") or 0)]["arguments"] += delta["partial_json"]
            elif kind == "message_delta" and isinstance(delta, Mapping):
                if isinstance(delta.get("stop_reason"), str):
                    finish = delta["stop_reason"]
            elif kind == "message_stop":
                ended = True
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
        message = first.get("message")
        if isinstance(delta, Mapping):
            piece, beside = content_parts(delta.get("content"))
            answer.append(piece)
            thinking += beside
            # MiniMax documents the thinking channel as reasoning_content;
            # other gateways spell it reasoning, and MiniMax's older split form
            # is a list of reasoning_details. None of them is the answer.
            for name in ("reasoning_content", "reasoning"):
                if isinstance(delta.get(name), str):
                    thinking += len(delta[name])
                    break
            else:
                details = delta.get("reasoning_details")
                if isinstance(details, list):
                    thinking += sum(len(part["text"]) for part in details
                                    if isinstance(part, Mapping) and isinstance(part.get("text"), str))
            pieces = delta.get("tool_calls")
            for position, entry in enumerate(pieces if isinstance(pieces, list) else []):
                if not isinstance(entry, Mapping):
                    continue
                function = entry["function"] if isinstance(entry.get("function"), Mapping) else {}
                index = entry["index"] if isinstance(entry.get("index"), int) else position
                slot = calls.get(index)
                # A gateway that sends each call whole may reuse index 0 for all
                # of them; a different id at the same index is a different call.
                if slot and isinstance(entry.get("id"), str) and entry["id"] and slot["id"] and entry["id"] != slot["id"]:
                    index = max(calls) + 1
                    slot = None
                if slot is None:
                    slot = calls[index] = {"id": "", "name": "", "arguments": ""}
                if isinstance(entry.get("id"), str) and entry["id"] and not slot["id"]:
                    slot["id"] = entry["id"]
                if isinstance(function.get("name"), str) and function["name"] and not slot["name"]:
                    slot["name"] = function["name"]
                if isinstance(function.get("arguments"), str):
                    slot["arguments"] += function["arguments"]
                elif isinstance(function.get("arguments"), Mapping):
                    slot["arguments"] = json.dumps(function["arguments"])
        elif isinstance(message, Mapping):
            whole = content_parts(message.get("content"))[0]
            whole_calls = native_calls(message.get("tool_calls"))
        if isinstance(first.get("finish_reason"), str) and first["finish_reason"]:
            finish = first["finish_reason"]
    if not seen:
        return None
    if failure is not None:
        return failure
    text = "".join(answer) or whole
    used = [calls[index] for index in sorted(calls) if calls[index]["name"] or calls[index]["arguments"]] or whole_calls
    facts: dict[str, Any] = {
        "events": events, "answer_chars": len(text), "thinking_chars": thinking,
        "finish_reason": finish, "end_marker": ended, "tool_calls": len(used)}
    if unreadable:
        facts["unreadable_events"] = unreadable
    if protocol == "anthropic_messages":
        uses = []
        for call in used:
            given: Any = {}
            if call["arguments"].strip():
                try:
                    given = json.loads(call["arguments"])
                except ValueError:
                    given = call["arguments"]       # kept as text: refused by name later
            uses.append({"type": "tool_use", "id": call["id"], "name": call["name"], "input": given})
        return {"content": [{"type": "text", "text": text}, *uses],
                "stop_reason": finish or None, "eagent_reply": facts}
    message_out: dict[str, Any] = {"content": text}
    if used:
        message_out["tool_calls"] = [
            {"id": call["id"], "type": "function",
             "function": {"name": call["name"], "arguments": call["arguments"]}} for call in used]
    return {"choices": [{"finish_reason": finish or None, "message": message_out}],
            "eagent_reply": facts}


def reply_facts(payload: Any, protocol: str) -> dict[str, Any]:
    """What a reply carried, in counts: the stream's own, or a JSON body's."""
    if isinstance(payload, Mapping) and isinstance(payload.get("eagent_reply"), Mapping):
        return {"streamed": True, **dict(payload["eagent_reply"])}
    facts: dict[str, Any] = {"streamed": False, "events": 0, "answer_chars": 0,
                             "thinking_chars": 0, "finish_reason": "", "tool_calls": 0}
    if not isinstance(payload, Mapping):
        return facts
    if protocol == "anthropic_messages":
        blocks = [b for b in payload["content"] if isinstance(b, Mapping)] \
            if isinstance(payload.get("content"), list) else []
        facts.update(
            answer_chars=sum(len(b["text"]) for b in blocks
                             if b.get("type") == "text" and isinstance(b.get("text"), str)),
            thinking_chars=sum(len(b["thinking"]) for b in blocks
                               if b.get("type") == "thinking" and isinstance(b.get("thinking"), str)),
            finish_reason=payload["stop_reason"] if isinstance(payload.get("stop_reason"), str) else "",
            tool_calls=sum(1 for b in blocks if b.get("type") == "tool_use"))
        return facts
    choices = payload.get("choices")
    choice = choices[0] if isinstance(choices, list) and choices and isinstance(choices[0], Mapping) else {}
    message = choice.get("message") if isinstance(choice.get("message"), Mapping) else {}
    text, beside = content_parts(message.get("content"))
    reasoning = next((message[n] for n in ("reasoning_content", "reasoning")
                      if isinstance(message.get(n), str)), "")
    facts.update(answer_chars=len(text), thinking_chars=beside + len(reasoning),
                 finish_reason=choice["finish_reason"] if isinstance(choice.get("finish_reason"), str) else "",
                 tool_calls=len(message["tool_calls"]) if isinstance(message.get("tool_calls"), list) else 0)
    return facts


def empty_reply_message(head: str, facts: Mapping[str, Any], *, unclosed: bool = False,
                        tools: bool = True, advice: str = "") -> str:
    """Why a reply holds no answer, said from what it carried.

    An empty reply is not one failure. A model that wrote nothing, a model that
    wrote only its reasoning, a connection closed on a long answer, a safety
    filter and a tool call nobody read all arrive as "no content", and which
    one it was decides what to do next. ``head`` is the caller's own opening
    ("the minimax reply holds no message content") and is always kept.
    ``advice`` is :func:`effort_note`'s sentence for a model that has a setting
    for how long it thinks; it replaces the generic suggestion, which is kept
    for every model that has none.
    """
    reasoned = int(facts.get("thinking_chars") or 0) > 0
    spent = f"{int(facts.get('thinking_chars') or 0):,} characters of reasoning"
    seconds = facts.get("elapsed_ms")
    took = f" in {seconds / 1000:.1f} s" if isinstance(seconds, (int, float)) else ""
    finish = str(facts.get("finish_reason") or "")
    events = int(facts.get("events") or 0)
    if unclosed:
        return (f"{head}: the reply opened a <think> block and never closed it, so "
                "everything the model wrote is reasoning, which is never used as the "
                "answer." + (advice or " Send the question again; if it repeats, choose "
                             "a model or a setting that thinks for less time."))
    if int(facts.get("tool_calls") or 0) > 0 and not tools:
        return (f"{head}: the model called a tool through the provider's own channel, "
                "and this request offered none.")
    # No finish reason and no end-of-stream marker: nobody ended this reply on
    # purpose. The connection was closed on it.
    if facts.get("streamed") and not finish and not facts.get("end_marker"):
        sent = f"{spent} and no answer" if reasoned else f"no text ({events:,} events)"
        garbled = int(facts.get("unreadable_events") or 0)
        cut = (f" {garbled:,} of its events could not be read as JSON, which is what a "
               "connection cut in the middle of an event leaves." if garbled else "")
        return (f"{head}: the stream ended before the model finished. It sent {sent}"
                f"{took}, with no finish reason and no end-of-stream marker, so a "
                f"gateway, a proxy or the provider closed the connection on a long reply.{cut}"
                + (advice or " Send the question again; if it repeats, a model or a "
                   "setting that thinks for less time is the likelier way through."))
    if finish == "content_filter":
        return f"{head}: the provider stopped the reply with its content filter (finish reason content_filter)."
    if reasoned:
        return (f"{head}: the model finished (finish reason {finish or 'not given'}) "
                f"without writing an answer. It sent {spent}{took}, and reasoning is "
                "never used as the answer."
                + (advice or " Send the question again; if it repeats, choose a model "
                   "or a setting that thinks for less time."))
    return (head + (f" (finish reason {finish})" if finish else "")
            + (f": the stream carried {events:,} events and no text" if facts.get("streamed") and events else "")
            + ".")


def openai_message_text(message: Mapping[str, Any], facts: dict[str, Any], *, head: str,
                        final_head: str, minimax: bool, advice: str = "",
                        names: Sequence[str] | None = None) -> str:
    """The text of an OpenAI-format reply message, or the reason it holds none.

    Only final content belongs in the JSON protocol. A legacy or regional
    MiniMax endpoint may still embed its thinking in ``content`` despite the
    split request, so complete ``<think>`` blocks are removed first; one that
    is never closed leaves nothing but reasoning. A reply with no text that
    called a tool through the provider's own channel is read as that call (see
    :func:`tool_turn`) and says so in ``facts``; so is one whose text is not in
    the agent's own format, when ``names`` says which tools the request offered
    (:func:`text_or_calls`). ``head`` opens the message when the reply held no
    text to begin with, ``final_head`` when removing thinking left none.
    """
    text = content_parts(message.get("content"))[0]
    calls = native_calls(message.get("tool_calls"))
    stripped = unclosed = False
    if minimax and text.strip():
        text = re.sub(r"<think>.*?</think>", "", text, flags=re.DOTALL).strip()
        stripped = True
        if "<think>" in text:
            unclosed, text = True, ""
    read = text_or_calls(text, calls, facts, names)
    if read is not None:
        return read
    raise LLMError(empty_reply_message(final_head if stripped else head, facts,
                                       unclosed=unclosed, advice=advice),
                   reply=facts)


def excerpt_of(text: str, redact: Callable[[str], str]) -> dict[str, str]:
    """A bounded stretch of the provider's own text at each end, credentials removed."""
    if not text:
        return {}
    kept = {"head": redact(text[:EXCERPT_CHARS])}
    if len(text) > 2 * EXCERPT_CHARS:
        kept["tail"] = redact(text[-EXCERPT_CHARS:])
    return kept


def read_reply(raw: bytes | str, protocol: str) -> Any:
    """The reply as one object, however it arrived -- streamed or whole.

    A body is UTF-8 and is read strictly, except that a stream cut inside a
    multi-byte character -- Chinese reasoning is three bytes a character --
    ends in half of one. Every event before it was whole, so it is read as the
    stream that was cut, which the caller then says; a body that is not a
    stream and is not UTF-8 still raises.
    """
    if isinstance(raw, (bytes, bytearray)):
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            text = raw.decode("utf-8", "replace")
            if accumulate_stream(text, protocol) is None:
                raise
    else:
        text = raw
    payload = accumulate_stream(text, protocol)
    return json.loads(text) if payload is None else payload


def silent(label: str, seconds: float, advice: str = "") -> LLMError:
    """The error for a provider that stopped sending data and was ended.

    ``urllib`` raises a bare timeout when the socket was silent for the whole
    window -- while waiting for the reply to begin, or part-way through it --
    and what had arrived is lost with it, because the stream is read whole.
    The message says what is known: how long it was quiet, that nothing partial
    is used, and, for a model with a setting for how long it thinks, which one.
    The browser port says the same (``web/browser-agent.js``, ``readRequest``).
    """
    return LLMError(
        f"{label}: the model API stopped sending data for {seconds:g} s and the request "
        "was ended; no completion was verified. The answer so far was discarded, so "
        f"nothing partial is shown as if it were complete.{advice}")


def interrupted(label: str, exc: http.client.HTTPException, protocol: str,
                redact: Callable[[str], str], *, started: float | None = None) -> LLMError:
    """The error for an HTTP exchange that failed after it had begun.

    ``http.client`` raises ``IncompleteRead`` -- which is not an ``OSError`` --
    when a chunked or sized body ends early, and the bytes it had read are on
    the exception. They are read the way a whole stream is, so the report says
    how far the reply got instead of leaving a raw exception to escape the
    client. Anything else from ``http.client`` is a malformed exchange, named.
    """
    if not isinstance(exc, http.client.IncompleteRead):
        return LLMError(f"{label}: the HTTP exchange failed ({type(exc).__name__}: {redact(str(exc))})")
    partial = exc.partial if isinstance(exc.partial, (bytes, bytearray)) else b""
    text = bytes(partial).decode("utf-8", "replace")
    payload = accumulate_stream(text, protocol) if text else None
    facts = reply_facts(payload, protocol) if payload is not None else {
        "streamed": True, "events": 0, "answer_chars": 0, "thinking_chars": 0,
        "finish_reason": "", "end_marker": False, "tool_calls": 0}
    if started is not None:
        facts["elapsed_ms"] = int((time.monotonic() - started) * 1000)
    events = int(facts.get("events") or 0)
    arrived = (f" Before that it had sent {events:,} events: "
               f"{int(facts.get('thinking_chars') or 0):,} characters of reasoning and "
               f"{int(facts.get('answer_chars') or 0):,} of the answer."
               if events else " Nothing readable had arrived before that.")
    reply = {**facts, **({"excerpt": excerpt_of(text, redact)} if text else {})}
    return LLMError(
        f"{label}: the connection closed while the reply was still arriving "
        f"({type(exc).__name__}: {redact(str(exc))}), so the reply is incomplete and "
        f"was discarded.{arrived}", reply=reply)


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
    """A provider call failed. Carries the provider's own message.

    ``reply``, when a reply arrived, is what it carried in counts (see
    :func:`reply_facts`) plus a bounded excerpt of the provider's own text, so
    a run's transcript can say what a failed reply held and not only that it
    failed.
    """

    def __init__(self, *args: object, reply: Mapping[str, Any] | None = None) -> None:
        super().__init__(*args)
        self.reply: dict[str, Any] | None = dict(reply) if reply else None


class UnreadableReply(LLMError):
    """A reply arrived and is not in the agent's format.

    ``problem`` is what the model is told when it is asked to answer again, and
    ``text`` is what it wrote, which it is shown back.
    """

    def __init__(self, message: str, *, problem: str, text: str,
                 reply: Mapping[str, Any] | None = None) -> None:
        super().__init__(message, reply=reply)
        self.problem = problem
        self.text = text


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
        # What the previous call's reply carried is not this call's: a call that
        # fails before any reply arrives must not be recorded with it.
        self.last_reply = None
        key = os.environ.get(self.api_key_env)
        if not key:
            raise LLMError(f"{self.api_key_env} is not set; no request was made")
        # This API requires an output limit, so one is sent. It is an opening
        # ask: a model with a lower ceiling names its number in a 400 and
        # adapt_request lowers the field to it, for this call and the next.
        # Streamed, so the socket timeout bounds silence rather than the
        # length of the answer; see accumulate_stream.
        started = time.monotonic()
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
            except http.client.HTTPException as exc:
                raise interrupted("the Messages API call failed", exc, "anthropic_messages",
                                  lambda text: text.replace(key, "<redacted>"), started=started) from exc
            except (urllib.error.URLError, OSError, ValueError) as exc:
                raise LLMError(f"the Messages API call failed: {exc}") from exc
        blocks = payload.get("content")
        if not isinstance(blocks, list):
            raise LLMError("the reply has no content blocks")
        facts = {**reply_facts(payload, "anthropic_messages"),
                 "elapsed_ms": int((time.monotonic() - started) * 1000)}
        self.last_reply = facts
        text = "".join(b.get("text", "") for b in blocks
                       if isinstance(b, dict) and b.get("type") == "text")
        calls = native_calls([b for b in blocks if isinstance(b, dict) and b.get("type") == "tool_use"])
        read = text_or_calls(text, calls, facts, tool_names(tools))
        if read is None:
            raise LLMError(empty_reply_message("the reply holds no text block", facts), reply=facts)
        return read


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
