"""A model reading the project's loaders, inside a fence that is code.

The point of giving a model tools here is that the tools know the rules. So the
tests check the rules survive the round trip: a bounded ``Km``, a censored
product, an insoluble construct and an ND all come back as a refusal with the
loader's own reason, and none of them comes back as a number.

The fence is checked structurally rather than by inspection of prose: a tool
that declares it writes or reaches the network cannot be registered, a limit a
caller sets stops the tools and asks the model to answer from what it gathered,
an oversized result is cut, and a refusal is recorded rather than raised so that
the transcript is the output. Without a limit set, the number of turns and of
calls is not capped, and a run that is stopped still ends with an answer.

The client is the offline echo client throughout, scripted turn by turn, which
keeps the parsing, guarding and recording code on the executed path.
"""

from __future__ import annotations

import json
import unittest
from unittest import mock

from eagent.harness import toolloop
from eagent.harness.llm import CallbackClient, EchoClient, GuardReport, LLMError, NumericGuard
from eagent.harness.toolloop import (
    LoopLimits, ReadOnlyTool, ToolLoop, ToolLoopError, ToolRefusal,
    answered, correction_notice, reference_tools, wrap_up_notice, wrap_up_refusal,
)

TOOLS = reference_tools()


def script(*turns: dict) -> EchoClient:
    return EchoClient([json.dumps(t) for t in turns])


def call(name: str, **arguments) -> dict:
    return {"interface": name, "arguments": arguments, "rationale": "because"}


def loop_with(client: EchoClient, **limit_kwargs) -> ToolLoop:
    loop = ToolLoop(client, limits=LoopLimits(**limit_kwargs))
    loop.register_all(reference_tools())
    return loop


def results_of(transcript: dict) -> list[dict]:
    return [r for turn in transcript["turns"] for r in turn.get("results", [])]


def scripted(replies, *, strict: bool = False, tools=None, clock=None, step: float = 0.0, **limits):
    """Run one question against replies played in order (the last one repeats).

    Returns the transcript, what the model was sent on each request (a list of
    its messages), and the loop. ``clock`` replaces the loop's time source;
    every request to the model then takes ``step`` seconds of it.
    """
    seen: list[list[dict]] = []
    queue = list(replies)

    def answer(system, messages, tools, temperature, seed):             # noqa: ARG001
        seen.append([dict(message) for message in messages])
        if clock is not None:
            clock.now += step
        reply = queue.pop(0) if queue else replies[-1]
        return reply if isinstance(reply, str) else json.dumps(reply)

    loop = ToolLoop(CallbackClient(answer, name="scripted"), limits=LoopLimits(**limits),
                    guard=NumericGuard(strict=strict))
    loop.register_all(tools if tools is not None else reference_tools())
    if clock is None:
        return loop.run("q"), seen, loop
    with mock.patch.object(toolloop, "time", clock):
        return loop.run("q"), seen, loop


class Clock:
    """Stands in for the ``time`` module, so a run can last 900 seconds in no time."""

    def __init__(self) -> None:
        self.now = 0.0

    def monotonic(self) -> float:
        return self.now


def distinct(count: int, first: int = 0) -> list[dict]:
    """Calls that are all different, so that none is a repeat."""
    return [call("kinetic_record", label_id=f"L{first + i}") for i in range(count)]


# ==========================================================================
class TheFenceIsCodeNotAnInstruction(unittest.TestCase):
    def test_a_tool_that_writes_cannot_be_registered(self) -> None:
        loop = ToolLoop(script())
        with self.assertRaisesRegex(ToolLoopError, "read-only"):
            loop.register(ReadOnlyTool("w", "writes", {}, lambda: 1, writes=True))

    def test_a_tool_that_reaches_the_network_cannot_be_registered(self) -> None:
        loop = ToolLoop(script())
        with self.assertRaisesRegex(ToolLoopError, "read-only"):
            loop.register(ReadOnlyTool("n", "fetches", {}, lambda: 1,
                                       reaches_network=True))

    def test_every_shipped_tool_is_read_only_and_local(self) -> None:
        for tool in TOOLS:
            self.assertFalse(tool.writes, tool.name)
            self.assertFalse(tool.reaches_network, tool.name)
            self.assertTrue(tool.description.strip(), tool.name)

    def test_a_tool_with_no_description_is_refused(self) -> None:
        loop = ToolLoop(script())
        with self.assertRaisesRegex(ToolLoopError, "no description"):
            loop.register(ReadOnlyTool("x", "   ", {}, lambda: 1))

    def test_a_duplicate_name_is_refused(self) -> None:
        loop = ToolLoop(script())
        loop.register(ReadOnlyTool("x", "does a thing", {}, lambda: 1))
        with self.assertRaisesRegex(ToolLoopError, "already registered"):
            loop.register(ReadOnlyTool("x", "does another", {}, lambda: 2))

    def test_a_loop_with_no_tools_refuses_to_run(self) -> None:
        with self.assertRaisesRegex(ToolLoopError, "no tools are registered"):
            ToolLoop(script()).run("anything")

    def test_the_tools_offered_are_named_in_the_transcript(self) -> None:
        transcript = loop_with(script({"reasoning": "done"})).run("q")
        self.assertEqual(transcript["tools_offered"], sorted(t.name for t in TOOLS))


class TheLoopIsBounded(unittest.TestCase):
    """What stops a run: a limit a caller set, its time, its request size, a repeat.

    The counts of turns and of tool calls have no default limit. A limit that is
    set, or any other reason to stop, ends the tools, not the run: the model is
    asked to answer from what it gathered.
    """

    def test_no_limit_on_turns_or_calls_unless_one_is_set(self) -> None:
        limits = LoopLimits()
        self.assertIsNone(limits.max_turns)
        self.assertIsNone(limits.max_calls_per_turn)
        self.assertIsNone(limits.max_calls_total)
        turns = [{"tool_calls": distinct(3, first=3 * n)} for n in range(30)]
        transcript, seen, _ = scripted(turns + [{"reasoning": "Done."}])
        self.assertEqual(transcript["tool_calls_made"], 90)
        self.assertEqual(len(transcript["turns"]), 31)
        self.assertEqual(len(seen), 31)
        self.assertEqual(transcript["stopped_because"], "the model answered without asking for another tool")
        self.assertEqual(transcript["answer"], "Done.")
        self.assertNotIn("wrapped_up", transcript)
        self.assertEqual(transcript["limits"]["max_turns"], None)
        self.assertEqual(transcript["limits"]["max_calls_per_turn"], None)
        self.assertEqual(transcript["limits"]["max_calls_total"], None)
        self.assertTrue(all("clipped" not in turn for turn in transcript["turns"]))

    def test_a_turn_limit_stops_the_tools_and_asks_for_the_answer(self) -> None:
        transcript, seen, _ = scripted(
            [{"tool_calls": distinct(1, 0)}, {"tool_calls": distinct(1, 1)},
             {"reasoning": "From what ran."}], max_turns=2)
        self.assertEqual(len(seen), 3, "two turns with tools, then the request for the answer")
        self.assertEqual(transcript["tool_calls_made"], 2)
        self.assertEqual(transcript["wrapped_up"], "the turn limit of 2 was reached")
        self.assertEqual(transcript["stopped_because"],
                         "the agent stopped running tools (the turn limit of 2 was reached) and the "
                         "model answered from the evidence gathered up to then")
        self.assertTrue(answered(transcript["stopped_because"]))
        self.assertEqual(transcript["answer"], "From what ran.")
        last = seen[-1][-1]
        self.assertEqual(last["role"], "user")
        self.assertTrue(last["content"].startswith("Tool results:"), "the results come first")
        self.assertTrue(last["content"].endswith(wrap_up_notice("the turn limit of 2 was reached", 2)))
        self.assertNotIn("The agent cannot run any more tool calls", seen[1][-1]["content"],
                         "the model is not told before the request in which it answers")
        self.assertIn("the run was stopped before the model chose to answer (the turn limit of 2 was "
                      "reached), so the answer was written from the 2 tool results gathered up to "
                      "then, and no further tool call was run for it", transcript["caveat"])

    def test_a_total_limit_stops_the_tools_and_asks_for_the_answer(self) -> None:
        asking = {"tool_calls": [call("reference_summary"), call("activity_summary")]}
        transcript, seen, _ = scripted([asking, asking, {"reasoning": "From what ran."}],
                                       max_calls_total=3)
        self.assertEqual(transcript["tool_calls_made"], 3)
        self.assertEqual(transcript["wrapped_up"], "the total limit of 3 tool calls was reached")
        self.assertTrue(answered(transcript["stopped_because"]))
        self.assertEqual(transcript["answer"], "From what ran.")
        self.assertEqual(len(seen), 3)

    def test_a_total_limit_reached_in_the_middle_of_a_turn_runs_no_further_call_of_it(self) -> None:
        asking = {"tool_calls": [call("reference_summary"), call("activity_summary"),
                                 call("audit_verdict")]}
        transcript, seen, _ = scripted([asking, {"reasoning": "Done."}], max_calls_total=2)
        self.assertEqual(transcript["tool_calls_made"], 2)
        self.assertEqual([r["tool"] for r in results_of(transcript)], ["reference_summary", "activity_summary"])
        self.assertEqual(transcript["turns"][0]["clipped"],
                         "Only the first 2 of 3 tool calls were executed: the total limit of 2 tool "
                         "calls was reached.")
        told = seen[1][-1]["content"]
        self.assertIn("Note: only the first 2 of your 3 tool calls were run, because the total limit "
                      "of 2 tool calls was reached.", told)
        self.assertEqual(transcript["wrapped_up"], "the total limit of 2 tool calls was reached")

    def test_it_clips_at_the_per_turn_call_limit_and_goes_on(self) -> None:
        asking = {"tool_calls": [call("reference_summary"), call("activity_summary"),
                                 call("audit_verdict"), call("source_verification")]}
        transcript, _, _ = scripted([asking, {"reasoning": "done"}], max_calls_per_turn=2)
        self.assertEqual(transcript["tool_calls_made"], 2)
        self.assertEqual(transcript["turns"][0]["clipped"],
                         "Only the first 2 of 4 tool calls were executed: the per-turn limit of 2 tool "
                         "calls was reached.")
        self.assertNotIn("wrapped_up", transcript, "a per-turn limit clips a turn; it does not end the tools")
        self.assertEqual(transcript["stopped_because"], "the model answered without asking for another tool")

    def test_an_oversized_result_is_cut_and_says_so(self) -> None:
        transcript = loop_with(
            script({"tool_calls": [call("list_kinetic_records")]},
                   {"reasoning": "done"}),
            max_result_bytes=50).run("q")
        result = results_of(transcript)[0]
        self.assertTrue(result["truncated"])
        self.assertTrue(result["value"]["truncated"])
        self.assertIn("ask a narrower question", result["value"]["note"])

    def test_a_model_that_answers_immediately_makes_no_call(self) -> None:
        transcript = loop_with(script({"reasoning": "I already know."})).run("q")
        self.assertEqual(transcript["tool_calls_made"], 0)
        self.assertEqual(transcript["answer"], "I already know.")
        self.assertIn("without asking for another tool",
                      transcript["stopped_because"])

    def test_the_limits_must_be_sane(self) -> None:
        for bad in ({"max_turns": 0}, {"max_calls_per_turn": 0},
                    {"max_calls_total": 0}, {"max_result_bytes": 0},
                    {"max_wall_seconds": 0}, {"max_corrections": -1},
                    {"max_request_bytes": 0}, {"max_turns": -3}):
            with self.assertRaises(ToolLoopError, msg=str(bad)):
                LoopLimits(**bad)
        self.assertEqual(LoopLimits(max_corrections=0).max_corrections, 0)
        self.assertIsNone(LoopLimits(max_turns=None).max_turns)
        self.assertEqual(LoopLimits(max_turns=1, max_calls_total=1).max_calls_total, 1)

    def test_the_limits_in_force_are_recorded(self) -> None:
        transcript = loop_with(script({"reasoning": "x"}), max_turns=3).run("q")
        self.assertEqual(transcript["limits"]["max_turns"], 3)
        self.assertEqual(transcript["limits"]["max_corrections"], 2)
        self.assertEqual(transcript["limits"]["max_wall_seconds"], 900.0)
        self.assertIsNone(transcript["limits"]["max_calls_total"])


class ARunThatIsStoppedStillEndsWithAnAnswer(unittest.TestCase):
    """The model is asked for its answer; no tool is run for the reply."""

    REASON = "the turn limit of 1 was reached"

    def test_tool_calls_in_the_reply_that_was_to_be_the_answer_are_refused_and_asked_again(self) -> None:
        asking = {"tool_calls": distinct(1)}
        transcript, seen, _ = scripted([asking, {"reasoning": "Still reading.", "tool_calls": distinct(1, 5)},
                                        {"reasoning": "Answer."}], max_turns=1)
        self.assertEqual(transcript["tool_calls_made"], 1, "nothing in the discarded reply was run")
        refused = transcript["turns"][1]
        self.assertEqual(refused["not_run"], ["kinetic_record"])
        self.assertNotIn("results", refused)
        self.assertEqual(refused["correction"]["attempt"], 1)
        self.assertEqual(refused["correction"]["sent"], wrap_up_refusal(self.REASON))
        self.assertEqual(seen[2][-1]["content"], wrap_up_refusal(self.REASON) + "\n\n"
                         + wrap_up_notice(self.REASON, 1))
        self.assertEqual(transcript["wrap_up_refusals"], 1)
        self.assertEqual(transcript["answer"], "Answer.")
        self.assertTrue(answered(transcript["stopped_because"]))
        self.assertIn("after the agent told the model that no more tool calls could run, the model asked "
                      "for tools once instead of answering; the agent told it again and discarded that "
                      "reply, and nothing in it was run", transcript["caveat"])

    def test_what_an_earlier_turn_wrote_beside_its_calls_is_not_the_answer_of_a_failed_run(self) -> None:
        thinking = {"reasoning": "Let me look that up first.", "tool_calls": distinct(1)}
        transcript, _, _ = scripted([thinking, {"tool_calls": distinct(1, 3)}], max_turns=1)
        self.assertFalse(answered(transcript["stopped_because"]))
        self.assertEqual(transcript["answer"], "")

    def test_a_model_that_only_asks_for_tools_fails_in_words_and_runs_none(self) -> None:
        asking = {"tool_calls": distinct(1)}
        transcript, seen, _ = scripted([asking], max_turns=1)
        self.assertEqual(len(seen), 4, "the turn, the request for the answer, two corrections")
        self.assertEqual(transcript["tool_calls_made"], 1)
        self.assertEqual(transcript["wrap_up_refusals"], 2)
        self.assertEqual(transcript["stopped_because"],
                         "the model asked for tool calls instead of answering, after it was told that "
                         f"none could run ({self.REASON})")
        self.assertFalse(answered(transcript["stopped_because"]))
        self.assertEqual(transcript["answer"], "")

    def test_what_it_wrote_beside_the_calls_is_its_answer_once_no_correction_is_left(self) -> None:
        asking = {"tool_calls": distinct(1)}
        beside = {"reasoning": "What the one result shows.", "tool_calls": distinct(1, 9)}
        transcript, _, _ = scripted([asking, beside], max_turns=1, max_corrections=0)
        self.assertEqual(transcript["tool_calls_made"], 1)
        self.assertEqual(transcript["answer"], "What the one result shows.")
        self.assertTrue(answered(transcript["stopped_because"]))
        self.assertEqual(transcript["turns"][1]["not_run"], ["kinetic_record"])
        self.assertNotIn("results", transcript["turns"][1])

    def test_no_tool_has_run_and_it_is_told_so(self) -> None:
        transcript, seen, _ = scripted([{"reasoning": "No tool is needed for this."}], max_calls_total=5,
                                       max_turns=1)
        self.assertEqual(transcript["tool_calls_made"], 0)
        self.assertNotIn("wrapped_up", transcript, "an answer given before any limit is reached is not a wrap-up")
        self.assertEqual(len(seen), 1)
        self.assertIn("No tool has run yet, so there are no results", wrap_up_notice(self.REASON, 0))
        self.assertNotIn("from the tool results above", wrap_up_notice(self.REASON, 0))
        self.assertIn("from the tool results above and nothing else", wrap_up_notice(self.REASON, 2))

    def test_the_corrections_are_one_budget_whatever_they_were_for(self) -> None:
        # One refusal by the guard, then two replies that ask for tools after being told none can run: the
        # second of those finds the budget of two spent, so it is the last request.
        asking = {"tool_calls": distinct(1)}
        bad = {"reasoning": "The kcat is 30 s-1, clearly."}
        transcript, seen, _ = scripted([asking, bad, asking, asking], strict=True, max_turns=1)
        self.assertEqual(len(seen), 4)
        self.assertEqual(transcript["guard_corrections"], 1)
        self.assertEqual(transcript["wrap_up_refusals"], 1)
        self.assertEqual([turn.get("correction", {}).get("attempt") for turn in transcript["turns"]],
                         [None, 1, 2, None])
        self.assertFalse(answered(transcript["stopped_because"]))

    def test_the_guard_still_checks_the_answer_it_asked_for(self) -> None:
        asking = {"tool_calls": distinct(1)}
        bad = {"reasoning": "The kcat is 30 s-1, clearly."}
        transcript, seen, _ = scripted([asking, bad, {"reasoning": "No record states a kcat for it."}],
                                       strict=True, max_turns=1)
        self.assertEqual(transcript["guard_corrections"], 1)
        self.assertTrue(transcript["turns"][1]["guard"]["refused"])
        self.assertEqual(transcript["answer"], "No record states a kcat for it.")
        self.assertTrue(answered(transcript["stopped_because"]))
        # The guard's findings and the request for the answer are in one message.
        self.assertTrue(seen[2][-1]["content"].startswith("The numeric guard did not accept your last reply"))
        self.assertTrue(seen[2][-1]["content"].endswith(wrap_up_notice(self.REASON, 1)))

    def test_a_refused_answer_after_every_correction_is_a_failure_with_no_answer(self) -> None:
        asking = {"tool_calls": distinct(1)}
        bad = {"reasoning": "The kcat is 30 s-1, clearly."}
        transcript, seen, _ = scripted([asking, bad], strict=True, max_turns=1)
        self.assertEqual(len(seen), 4)
        self.assertEqual(transcript["answer"], "")
        self.assertIn("it was still refused after 2 corrections", transcript["stopped_because"])
        self.assertFalse(answered(transcript["stopped_because"]))

    def test_an_empty_answer_to_the_request_is_a_failure(self) -> None:
        transcript, _, _ = scripted([{"tool_calls": distinct(1)}, {"reasoning": ""}], max_turns=1)
        self.assertEqual(transcript["answer"], "")
        self.assertEqual(transcript["stopped_because"],
                         "the provider returned no answer or clarification in the agent's JSON protocol")
        self.assertFalse(answered(transcript["stopped_because"]))

    def test_a_clarifying_question_is_an_answer(self) -> None:
        transcript, _, _ = scripted([{"tool_calls": distinct(1)},
                                     {"reasoning": "", "questions": ["Which substrate?"]}], max_turns=1)
        self.assertTrue(answered(transcript["stopped_because"]))

    def test_answered_names_only_runs_that_ended_with_an_answer(self) -> None:
        self.assertTrue(answered("the model answered without asking for another tool"))
        self.assertTrue(answered("the agent stopped running tools (anything) and the model answered"))
        for failed in ("the provider call failed: x", "the numeric guard refused the model's output: x",
                       "the model asked for tool calls instead of answering, after it was told that none "
                       "could run (x)", ""):
            self.assertFalse(answered(failed), failed)


class TheWordsTheAgentSaysToTheModel(unittest.TestCase):
    """The browser says exactly these (tests/browser-agent.test.cjs holds the same strings)."""

    WITH_RESULTS = (
        "The agent cannot run any more tool calls in this run: the turn limit of 2 was reached. Do not "
        "request tools. Answer now, from the tool results above and nothing else: say what they establish, "
        "what they do not, and what would settle the rest. Reply with one JSON object with \"reasoning\" "
        "(your answer, citing the rows it rests on) and, only if the data cannot settle something you need, "
        "\"questions\", and no \"tool_calls\".")
    NO_RESULTS = (
        "The agent cannot run any more tool calls in this run: the run reached its 900 s time limit. Do not "
        "request tools. No tool has run yet, so there are no results: answer only what needs none, say "
        "plainly that no evidence was gathered, and say what would have to be looked up. Reply with one JSON "
        "object with \"reasoning\" (your answer, citing the rows it rests on) and, only if the data cannot "
        "settle something you need, \"questions\", and no \"tool_calls\".")
    REFUSAL = (
        "No tool call can run in this run: the turn limit of 1 was reached. Your last reply asked for tools "
        "and held no answer, so it was discarded: nothing in it was run. Answer now from the tool results "
        "already above, in one JSON object with \"reasoning\" and no \"tool_calls\".")
    REPEAT_ONE = (
        "Note: the call in your last turn repeated a call you had already made, with the same arguments, so "
        "it returned what it returned before. Asking again will not give more: use the results you have, "
        "make a different call, or answer.")
    REPEAT_THREE = (
        "Note: all 3 calls in your last turn repeated calls you had already made, with the same arguments, "
        "so they returned what they returned before. Asking again will not give more: use the results you "
        "have, make a different call, or answer.")
    CLIPPED = (
        "Note: only the first 2 of your 3 tool calls were run, because the total limit of 2 tool calls was "
        "reached. The others were not run and are not in the results above; ask for them again if you still "
        "need them.")
    NONE_RUN = "Note: none of your 1 tool calls was run, because the run reached its 900 s time limit."

    def test_the_request_for_the_answer(self) -> None:
        self.assertEqual(wrap_up_notice("the turn limit of 2 was reached", 2), self.WITH_RESULTS)
        self.assertEqual(wrap_up_notice("the run reached its 900 s time limit", 0), self.NO_RESULTS)

    def test_the_refusal_of_tools_in_the_reply_that_was_to_be_the_answer(self) -> None:
        self.assertEqual(wrap_up_refusal("the turn limit of 1 was reached"), self.REFUSAL)

    def test_what_a_turn_that_repeats_or_is_clipped_is_told(self) -> None:
        self.assertEqual(toolloop.repeat_note(1), self.REPEAT_ONE)
        self.assertEqual(toolloop.repeat_note(3), self.REPEAT_THREE)
        self.assertEqual(toolloop.clip_note(2, 3, "the total limit of 2 tool calls was reached"), self.CLIPPED)

    def test_and_in_the_requests_the_model_is_sent(self) -> None:
        same = {"tool_calls": [call("reference_summary"), call("activity_summary"), call("audit_verdict")]}
        transcript, seen, _ = scripted([same, same, {"reasoning": "From the results."}], max_turns=2)
        self.assertTrue(seen[2][-1]["content"].endswith(self.REPEAT_THREE + "\n\n" + self.WITH_RESULTS))
        asking = {"tool_calls": [call("reference_summary"), call("activity_summary"), call("audit_verdict")]}
        transcript, seen, _ = scripted([asking, {"reasoning": "From the results."}], max_calls_total=2)
        self.assertTrue(seen[1][-1]["content"].endswith(
            self.CLIPPED + "\n\n" + self.WITH_RESULTS.replace("the turn limit of 2 was reached",
                                                              "the total limit of 2 tool calls was reached")))
        transcript, seen, _ = scripted([{"tool_calls": distinct(1)}, {"tool_calls": distinct(1, 4)},
                                        {"reasoning": "Answer."}], max_turns=1)
        self.assertEqual(seen[2][-1]["content"], self.REFUSAL + "\n\n"
                         + self.WITH_RESULTS.replace("the turn limit of 2 was reached", "the turn limit of 1 was reached"))
        clock = Clock()

        def slow(**_arguments):
            clock.now += 1000
            return {"slow": True}

        transcript, seen, _ = scripted(
            [{"tool_calls": [{"interface": "slow", "arguments": {}, "rationale": "r"}]}, {"reasoning": "Done."}],
            tools=[ReadOnlyTool("slow", "takes a long time", {}, slow)], clock=clock, max_wall_seconds=900)
        self.assertTrue(seen[1][-1]["content"].endswith(
            self.WITH_RESULTS.replace("the turn limit of 2 was reached", "the run reached its 900 s time limit")))
        clock.now = 0
        transcript, seen, _ = scripted([{"tool_calls": distinct(1)}, {"reasoning": "Done."}], clock=clock,
                                       step=1000, max_wall_seconds=900)
        self.assertTrue(seen[1][-1]["content"].endswith(self.NONE_RUN + "\n\n" + self.NO_RESULTS))


class TheTimeALoopMayTake(unittest.TestCase):
    """Its time is spent between requests and between calls, never in the middle of one."""

    def test_a_run_past_its_time_stops_the_tools_and_asks_for_the_answer(self) -> None:
        clock = Clock()
        transcript, seen, _ = scripted([{"tool_calls": distinct(1, n)} for n in range(3)] + [{"reasoning": "Out of time."}],
                                       clock=clock, step=400, max_wall_seconds=900)
        # 400 s per request. Turns 0 and 1 end at 400 s and 800 s and run their calls. Turn 2's reply arrives
        # at 1,200 s, past the limit: its call has not started, so it is not run. Turn 3 is the request for the answer.
        self.assertEqual(transcript["wrapped_up"], "the run reached its 900 s time limit")
        self.assertEqual(transcript["tool_calls_made"], 2)
        self.assertEqual(transcript["turns"][2]["clipped"],
                         "None of the 1 tool calls was executed: the run reached its 900 s time limit.")
        self.assertEqual(transcript["turns"][2]["results"], [])
        self.assertEqual(len(seen), 4)
        self.assertTrue(answered(transcript["stopped_because"]))
        self.assertEqual(transcript["answer"], "Out of time.")
        self.assertTrue(seen[-1][-1]["content"].endswith(
            wrap_up_notice("the run reached its 900 s time limit", 2)))
        self.assertIn("Note: none of your 1 tool calls was run, because the run reached its 900 s time limit.",
                      seen[-1][-1]["content"])

    def test_calls_that_have_not_started_when_the_time_is_up_are_not_run(self) -> None:
        clock = Clock()

        def slow(**_arguments):
            clock.now += 1000
            return {"slow": True}

        tools = [ReadOnlyTool("slow", "takes a long time", {}, slow)]
        asking = {"tool_calls": [{"interface": "slow", "arguments": {}, "rationale": "r"}] * 1
                  + [{"interface": "slow", "arguments": {"x": 1}, "rationale": "r"}]}
        transcript, _, _ = scripted([asking, {"reasoning": "Done."}], tools=tools, clock=clock,
                                    max_wall_seconds=900)
        self.assertEqual(transcript["tool_calls_made"], 1)
        # The second call has an argument the tool does not take, so it never gets as far as a refusal here:
        self.assertEqual(transcript["turns"][0]["clipped"],
                         "Only the first 1 of 2 tool calls were executed: the run reached its 900 s time limit.")
        self.assertEqual(transcript["wrapped_up"], "the run reached its 900 s time limit")

    def test_the_time_limit_is_recorded_in_force(self) -> None:
        transcript, _, _ = scripted([{"reasoning": "x"}], max_wall_seconds=120)
        self.assertEqual(transcript["limits"]["max_wall_seconds"], 120)


class AModelThatOnlyRepeatsItselfIsStopped(unittest.TestCase):
    def test_three_turns_in_a_row_of_calls_already_made_end_the_tools(self) -> None:
        same = {"tool_calls": [call("reference_summary")]}
        transcript, seen, _ = scripted([same, same, same, same, {"reasoning": "From the one result."}])
        self.assertEqual([turn.get("repeated", False) for turn in transcript["turns"]],
                         [False, True, True, True, False])
        self.assertEqual(transcript["wrapped_up"], "the model asked for the same tool calls again, 3 turns in a row")
        self.assertEqual(len(seen), 5)
        self.assertEqual(transcript["tool_calls_made"], 4, "repeated calls still ran")
        self.assertTrue(answered(transcript["stopped_because"]))
        self.assertIn("Note: the call in your last turn repeated a call you had already made, with the "
                      "same arguments, so it returned what it returned before.", seen[2][-1]["content"])
        self.assertNotIn("repeated a call", seen[1][-1]["content"], "the first time is not a repeat")
        self.assertEqual(transcript["answer"], "From the one result.")

    def test_calls_are_the_same_whatever_order_their_keys_were_written_in(self) -> None:
        one = {"tool_calls": [call("activity_endpoint", enzyme_id="E1", substrate_id="S1")]}
        two = {"tool_calls": [call("activity_endpoint", substrate_id="S1", enzyme_id="E1")]}
        transcript, _, _ = scripted([one, two, {"reasoning": "Done."}])
        self.assertEqual([turn.get("repeated", False) for turn in transcript["turns"]], [False, True, False])

    def test_a_new_call_ends_a_streak_of_repeats(self) -> None:
        a, b = {"tool_calls": distinct(1, 0)}, {"tool_calls": distinct(1, 1)}
        transcript, _, _ = scripted([a, a, b, b, a, {"reasoning": "Done."}])
        self.assertEqual([turn.get("repeated", False) for turn in transcript["turns"]],
                         [False, True, False, True, True, False])
        self.assertNotIn("wrapped_up", transcript)

    def test_a_turn_with_one_new_call_is_not_a_repeat(self) -> None:
        a = distinct(1, 0)[0]
        transcript, _, _ = scripted([{"tool_calls": [a]}, {"tool_calls": [a, distinct(1, 1)[0]]},
                                     {"reasoning": "Done."}])
        self.assertEqual([turn.get("repeated", False) for turn in transcript["turns"]], [False, False, False])


class ALongRunStaysInsideTheRequestSizeLimit(unittest.TestCase):
    LIMIT = 40_000

    def big_tools(self) -> list[ReadOnlyTool]:
        return [ReadOnlyTool("big", "returns a large record", {"n": "which"},
                             lambda n: {"n": n, "claim_kind": "measured", "rows": ["x" * 90] * 40})]

    def many(self, turns: int) -> list[dict]:
        return [{"tool_calls": [{"interface": "big", "arguments": {"n": str(i)}, "rationale": "r"}]}
                for i in range(turns)]

    def run_long(self, turns: int = 14, **limits):
        return scripted(self.many(turns) + [{"reasoning": "Answer from the newest results."}],
                        tools=self.big_tools(), max_request_bytes=self.LIMIT, **limits)

    def test_no_request_is_larger_than_the_limit(self) -> None:
        transcript, seen, loop = self.run_long()
        self.assertEqual(transcript["tool_calls_made"], 14)
        self.assertEqual(transcript["answer"], "Answer from the newest results.")
        for index, messages in enumerate(seen):
            size = len(json.dumps({"system": loop.system, "messages": messages}).encode("utf-8"))
            self.assertLessEqual(size, self.LIMIT, f"request {index} is {size} bytes")

    def test_older_results_are_left_out_of_what_is_sent_and_kept_in_the_record(self) -> None:
        transcript, seen, _ = self.run_long()
        compacted = transcript["context_compacted"]
        self.assertGreater(compacted["results"], 0)
        self.assertEqual(compacted["request_limit_bytes"], self.LIMIT)
        last = seen[-1]
        first_results = json.loads(last[2]["content"].removeprefix("Tool results:\n"))
        self.assertEqual(first_results[0]["value"]["left_out"], toolloop._LEFT_OUT)
        self.assertEqual(first_results[0]["tool"], "big")
        self.assertEqual(first_results[0]["arguments"], {"n": "0"})
        self.assertTrue(first_results[0]["ok"])
        self.assertEqual(first_results[0]["value"]["claim_kind"], "measured")
        self.assertGreater(first_results[0]["value"]["bytes"], 3000)
        self.assertNotIn("rows", first_results[0]["value"])
        newest = json.loads(last[-1]["content"].split("\n\nThe agent")[0].removeprefix("Tool results:\n"))
        self.assertEqual(len(newest[0]["value"]["rows"]), 40, "the newest result is sent in full")
        # The record has every value, and says which turns were left out of what was sent.
        for result in results_of(transcript):
            self.assertEqual(len(result["value"]["rows"]), 40)
        self.assertEqual(transcript["turns"][0]["left_out"], ["results"])
        self.assertNotIn("left_out", transcript["turns"][-2])

    def test_the_model_is_told_what_was_left_out(self) -> None:
        transcript, _, _ = self.run_long()
        self.assertIn("to keep each request inside the size limit (39 KiB)", transcript["caveat"])
        self.assertIn("left out of what the model was sent on later turns, and it was told so; the "
                      "transcript keeps every value in full", transcript["caveat"])

    def test_nothing_is_left_out_when_everything_fits(self) -> None:
        transcript, seen, _ = scripted(self.many(3) + [{"reasoning": "Done."}], tools=self.big_tools())
        self.assertNotIn("context_compacted", transcript)
        self.assertNotIn("left_out", json.dumps(seen[-1]))
        self.assertNotIn("size limit", transcript["caveat"])

    def test_the_model_s_own_older_turns_go_after_the_results_when_that_is_not_enough(self) -> None:
        wordy = [{"reasoning": "thinking " * 400,
                  "tool_calls": [{"interface": "big", "arguments": {"n": str(i)}, "rationale": "r"}]}
                 for i in range(16)]
        transcript, seen, _ = scripted(wordy + [{"reasoning": "Done."}], tools=self.big_tools(),
                                       max_request_bytes=self.LIMIT)
        self.assertGreater(transcript["context_compacted"]["turns"], 0)
        self.assertEqual(transcript["answer"], "Done.")
        stub = json.loads(seen[-1][1]["content"])
        self.assertEqual(sorted(stub), ["asked_for", "left_out"])
        self.assertEqual(stub["asked_for"], ["big"], "what it asked for is kept")
        self.assertIn("thinking " * 400, seen[-1][-2]["content"], "the newest turn is sent in full")
        self.assertTrue(json.loads(seen[-1][-1]["content"].removeprefix("Tool results:\n"))[0]["value"]["rows"],
                        "and so are its results")
        sent = [m for m in seen[-1] if m["role"] == "assistant"]
        self.assertTrue(all("left_out" in m["content"] for m in sent[:3]), "the oldest turns are left out first")
        self.assertFalse(any("left_out" in m["content"] for m in sent[-2:]), "the newest are not")
        self.assertEqual(transcript["turns"][0]["left_out"], ["results", "turn"])
        self.assertEqual(transcript["turns"][0]["reasoning"], "thinking " * 400,
                         "the record keeps the model's words in full")

    def test_a_question_larger_than_the_limit_is_still_sent(self) -> None:
        # Nothing but tool results and the model's own turns are ever left out.
        seen: list[int] = []

        def answer(system, messages, tools, temperature, seed):         # noqa: ARG001
            seen.append(len(messages[0]["content"]))
            return json.dumps({"reasoning": "ok"})

        loop = ToolLoop(CallbackClient(answer, name="s"), limits=LoopLimits(max_request_bytes=1000))
        loop.register_all(reference_tools())
        loop.run("q" * 5000)
        self.assertEqual(seen, [5000])


class ARefusalIsRecordedNotRaised(unittest.TestCase):
    def test_structure_ids_can_be_discovered_then_read_from_actual_data(self) -> None:
        tools = {tool.name: tool for tool in reference_tools()}
        entries = tools["list_structure_entries"].run()["entries"]
        self.assertTrue(entries)
        for entry in entries:
            record = tools["structure_entry"].run(pdb_id=entry["pdb_id"])
            self.assertEqual(record["enzyme"], entry["enzyme"])

    def test_activity_ids_can_be_discovered_before_a_real_endpoint_read(self) -> None:
        tools = {tool.name: tool for tool in reference_tools()}
        catalog = tools["list_activity_constructs"].run()
        self.assertTrue(catalog["enzyme_ids"])
        self.assertIn("2a", catalog["substrate_ids"])
        for enzyme_id in catalog["enzyme_ids"]:
            endpoint = tools["activity_endpoint"].run(enzyme_id=enzyme_id, substrate_id="2a")
            self.assertEqual(endpoint["enzyme_id"], enzyme_id)

    def test_an_unknown_tool_lists_the_real_ones(self) -> None:
        transcript = loop_with(script({"tool_calls": [call("no_such_tool")]},
                                      {"reasoning": "done"})).run("q")
        result = results_of(transcript)[0]
        self.assertFalse(result["ok"])
        self.assertIn("there is no tool named", result["refusal"])
        self.assertIn("reference_summary", result["refusal"])

    def test_an_unexpected_argument_names_the_real_parameters(self) -> None:
        transcript = loop_with(
            script({"tool_calls": [call("kinetic_record", nonsense="x")]},
                   {"reasoning": "done"})).run("q")
        result = results_of(transcript)[0]
        self.assertFalse(result["ok"])
        self.assertIn("has no parameter(s) ['nonsense']", result["refusal"])
        self.assertIn("label_id", result["refusal"])

    def test_a_missing_argument_is_reported_not_crashed(self) -> None:
        transcript = loop_with(script({"tool_calls": [call("kinetic_record")]},
                                      {"reasoning": "done"})).run("q")
        self.assertFalse(results_of(transcript)[0]["ok"])

    def test_a_tool_raising_unexpectedly_is_contained(self) -> None:
        loop = ToolLoop(script({"tool_calls": [call("boom")]},
                               {"reasoning": "done"}))
        def boom() -> None:
            raise RuntimeError("something broke")
        loop.register(ReadOnlyTool("boom", "raises", {}, boom))
        transcript = loop.run("q")
        result = results_of(transcript)[0]
        self.assertFalse(result["ok"])
        self.assertIn("RuntimeError", result["refusal"])

    def test_a_provider_failure_ends_the_loop_with_the_reason(self) -> None:
        class Failing(EchoClient):
            def complete(self, *a, **k):          # noqa: ANN002, ANN003
                raise LLMError("HTTP 429 from the provider")
        loop = ToolLoop(Failing())
        loop.register_all(reference_tools())
        transcript = loop.run("q")
        self.assertIn("429", transcript["stopped_because"])
        self.assertEqual(transcript["tool_calls_made"], 0)

    def test_a_tool_refusal_class_reaches_the_model_as_a_refusal(self) -> None:
        loop = ToolLoop(script({"tool_calls": [call("picky")]},
                               {"reasoning": "done"}))
        def picky() -> None:
            raise ToolRefusal("I will not answer that, because reasons")
        loop.register(ReadOnlyTool("picky", "declines", {}, picky))
        result = results_of(loop.run("q"))[0]
        self.assertFalse(result["ok"])
        self.assertEqual(result["refusal"], "I will not answer that, because reasons")


class TheLoadersRulesSurviveTheRoundTrip(unittest.TestCase):
    """The reason to give a model these tools rather than the CSVs."""

    def one(self, name: str, **arguments) -> dict:
        transcript = loop_with(script({"tool_calls": [call(name, **arguments)]},
                                      {"reasoning": "done"})).run("q")
        return results_of(transcript)[0]

    def test_a_bounded_michaelis_constant_comes_back_as_a_refusal(self) -> None:
        value = self.one("kinetic_record",
                         label_id="PaHBDH_H150N_AAE_activity_only")["value"]
        self.assertIsNone(value["km"])
        self.assertIn("bound is not a point", value["refusals"]["km"])
        self.assertEqual(value["label_type"], "kcat_only_km_bounded")
        self.assertEqual(value["kcat"], 0.014)

    def test_a_not_determined_record_yields_no_quantity_at_all(self) -> None:
        value = self.one("kinetic_record", label_id="PNAS2015_Y190F_1")["value"]
        self.assertEqual(value["record_status"], "not_determined")
        self.assertEqual(value["available_quantities"], [])
        for quantity in ("kcat", "km", "efficiency_reported"):
            self.assertIsNone(value[quantity])
            self.assertIn("not determined", value["refusals"][quantity])

    def test_a_censored_endpoint_refuses_rather_than_returning_zero(self) -> None:
        value = self.one("activity_endpoint", enzyme_id="Ort-EZM-6",
                         substrate_id="2a")["value"]
        self.assertEqual(value["status"], "below_detection")
        self.assertIsNone(value["total_product_mM"])
        self.assertIn("left-censored", value["refusal"])
        self.assertIn("not a measured zero", value["refusal"])
        self.assertEqual(value["product_r_mM_as_printed"], 0.0,
                         "the source's printed value is still visible")

    def test_an_insoluble_construct_is_never_assayed_not_inactive(self) -> None:
        value = self.one("activity_endpoint", enzyme_id="Ort-RDM-2",
                         substrate_id="3a")["value"]
        self.assertFalse(value["solubly_expressed"])
        self.assertEqual(value["status"], "not_assayed")
        self.assertIn("not a catalytic negative", value["refusal"])

    def test_the_two_bad_ee_cells_are_withheld_from_the_model_too(self) -> None:
        value = self.one("activity_endpoint", enzyme_id="Ort-EZM-24",
                         substrate_id="2a")["value"]
        self.assertIsNone(value["ee_reported"])
        self.assertIn("ee_reported", value["withheld"])

    def test_the_relative_slope_is_flagged_as_a_different_label_type(self) -> None:
        value = self.one("activity_endpoint", enzyme_id="Ssal-KRED",
                         substrate_id="1a")["value"]
        self.assertEqual(value["label_type"], "relative_depletion_slope")
        self.assertIn("do not pool", value["note"])

    def test_a_quarantined_substrate_is_marked_as_such(self) -> None:
        """5a's deposited structure is wrong, and the model is told before it reasons."""
        flagged = self.one("activity_endpoint", enzyme_id="Ssal-KRED",
                           substrate_id="5a")["value"]
        self.assertTrue(flagged["substrate_smiles_quarantined"])
        clean = self.one("activity_endpoint", enzyme_id="Ssal-KRED",
                         substrate_id="4a")["value"]
        self.assertFalse(clean["substrate_smiles_quarantined"])

    def test_counts_come_with_the_warning_that_they_are_not_enzymes(self) -> None:
        value = self.one("reference_summary")["value"]
        self.assertIn("not counts of independent enzymes", value["note"])
        self.assertEqual(value["independence"]["n_independent_structure_lineages"], 6)

    def test_the_ortholog_group_count_is_available_to_the_model(self) -> None:
        value = self.one("activity_independence_groups")["value"]
        self.assertEqual(value["n_independent_at_cited_threshold"], 5)
        self.assertEqual(value["soluble_constructs"], 69)

    def test_the_audit_verdict_says_nothing_is_calibrated(self) -> None:
        value = self.one("audit_verdict")["value"]
        self.assertTrue(value["scenarios"])
        for scenario in value["scenarios"]:
            self.assertFalse(scenario["any_constraint_calibrated"],
                             scenario["scenario"])
            self.assertEqual(scenario["n_known_inactives"], 0)

    def test_the_source_verification_is_available_with_its_split(self) -> None:
        value = self.one("source_verification")["value"]
        self.assertEqual(value["summary"]["kinetic_quantities"]["mismatch"], 0)
        self.assertEqual(
            len(value["summary"]["records_fully_matched_against_the_papers_own_table"]),
            25)

    def test_an_unknown_identifier_is_refused_with_a_way_forward(self) -> None:
        self.assertIn("call list_kinetic_records",
                      self.one("kinetic_record", label_id="NOPE")["refusal"])
        self.assertIn("it holds",
                      self.one("structure_entry", pdb_id="9ZZZ")["refusal"])
        self.assertIn("the substrates are",
                      self.one("activity_endpoint", enzyme_id="Ssal-KRED",
                               substrate_id="9z")["refusal"])

    def test_every_result_carries_the_citation_keys_for_its_rows(self) -> None:
        for name, arguments in (("reference_summary", {}),
                                ("kinetic_record", {"label_id": "6ZZO_PaHBDH_AAE"}),
                                ("structure_entry", {"pdb_id": "1IPF"}),
                                ("activity_summary", {})):
            value = self.one(name, **arguments)["value"]
            self.assertIn("cite", value, name)
            self.assertEqual(set(value["cite"]),
                             {"artifact", "sha256", "row", "method"}, name)
            self.assertRegex(value["cite"]["sha256"], r"^[0-9a-f]{64}$", name)


class TheGuardStillAppliesToWhatTheModelSays(unittest.TestCase):
    def test_a_strict_guard_refuses_an_uncited_quantity_and_withholds_the_answer(self) -> None:
        loop = ToolLoop(script({"reasoning": "The kcat is 30 s-1, clearly."}),
                        limits=LoopLimits(max_corrections=0),
                        guard=NumericGuard(strict=True))
        loop.register_all(reference_tools())
        transcript = loop.run("q")
        self.assertIn("numeric guard refused", transcript["stopped_because"])
        self.assertEqual(transcript["answer"], "")
        self.assertTrue(transcript["turns"][0]["guard"]["refused"])
        self.assertIn("30 s-1", transcript["turns"][0]["guard"]["uncited_quantities"])
        self.assertNotIn("guard_corrections", transcript, "none were allowed, so none are claimed")
        self.assertNotIn("correction", transcript["turns"][0])

    def test_a_lenient_guard_never_hands_anything_back(self) -> None:
        client = script({"reasoning": "The kcat is 30 s-1, clearly."})
        loop = ToolLoop(client, guard=NumericGuard(strict=False))
        loop.register_all(reference_tools())
        transcript = loop.run("q")
        self.assertEqual(len(client.calls), 1)
        self.assertNotIn("guard_corrections", transcript)

    def test_a_lenient_guard_records_the_problem_and_keeps_the_answer(self) -> None:
        loop = ToolLoop(script({"reasoning": "The kcat is 30 s-1, clearly."}),
                        guard=NumericGuard(strict=False))
        loop.register_all(reference_tools())
        transcript = loop.run("q")
        self.assertEqual(transcript["answer"], "The kcat is 30 s-1, clearly.")
        self.assertFalse(transcript["turns"][0]["guard"]["clean"])
        self.assertIn("30 s-1", transcript["turns"][0]["guard"]["uncited_quantities"])

    def test_prose_with_no_quantity_is_clean(self) -> None:
        loop = ToolLoop(script({"reasoning": "No record carries that value."}),
                        guard=NumericGuard(strict=True))
        loop.register_all(reference_tools())
        transcript = loop.run("q")
        self.assertTrue(transcript["turns"][0]["guard"]["clean"])
        self.assertEqual(transcript["answer"], "No record carries that value.")

    def test_the_transcript_says_what_it_is_worth(self) -> None:
        transcript = loop_with(script({"reasoning": "ok"})).run("q")
        self.assertIn("nothing was written", transcript["caveat"])
        self.assertIn("without a citation naming its row", transcript["caveat"])
        self.assertIn("provider", transcript)
        self.assertIn("runs_remotely", transcript)


class TheTranscriptIsTheOutput(unittest.TestCase):
    def test_it_records_the_question_every_call_and_why_it_stopped(self) -> None:
        transcript = loop_with(
            script({"reasoning": "looking", "tool_calls": [call("reference_summary")]},
                   {"reasoning": "answered"})).run("how many lineages?")
        self.assertEqual(transcript["question"], "how many lineages?")
        self.assertEqual(transcript["turns"][0]["requested"], ["reference_summary"])
        self.assertEqual(transcript["turns"][0]["reasoning"], "looking")
        self.assertEqual(transcript["answer"], "answered")
        self.assertEqual(transcript["tool_calls_made"], 1)

    def test_it_is_json_serialisable(self) -> None:
        transcript = loop_with(
            script({"tool_calls": [call("kinetic_record",
                                        label_id="6ZZO_PaHBDH_AAE")]},
                   {"reasoning": "done"})).run("q")
        json.loads(json.dumps(transcript, default=str))

    def test_a_question_the_model_cannot_settle_is_carried_through(self) -> None:
        transcript = loop_with(
            script({"questions": ["Which conformer should be used?"]})).run("q")
        self.assertEqual(transcript["turns"][0]["questions"],
                         ["Which conformer should be used?"])

    def test_the_model_is_shown_the_tool_schemas(self) -> None:
        client = script({"reasoning": "done"})
        loop = ToolLoop(client)
        loop.register_all(reference_tools())
        loop.run("q")
        offered = client.calls[0]["tools"]
        self.assertEqual(sorted(offered), sorted(t.name for t in TOOLS))


if __name__ == "__main__":
    unittest.main()# ==========================================================================
class TheGuardHandsARefusedReplyBack(unittest.TestCase):
    """A refusal is not the end while the model can still be told what was wrong.

    The refused reply is discarded and kept in the transcript, the model is sent
    the guard's own findings, and whatever it answers is checked from scratch.
    """

    BAD = {"reasoning": "The kcat is 30 s-1, clearly."}

    def run_with(self, replies, **limits):
        """Run a strict loop; the client records the messages as it saw them."""
        seen: list[list[dict]] = []
        queue = list(replies)

        def answer(system, messages, tools, temperature, seed):         # noqa: ARG001
            seen.append([dict(message) for message in messages])
            return json.dumps(queue.pop(0) if queue else replies[-1])

        loop = ToolLoop(CallbackClient(answer, name="scripted"), limits=LoopLimits(**limits),
                        guard=NumericGuard(strict=True))
        loop.register_all(reference_tools())
        return loop.run("q"), seen

    def test_a_corrected_answer_is_accepted_and_said_to_be_corrected(self) -> None:
        transcript, seen = self.run_with([self.BAD, {"reasoning": "No record states a kcat for it."}])
        self.assertEqual(transcript["stopped_because"], "the model answered without asking for another tool")
        self.assertEqual(transcript["answer"], "No record states a kcat for it.")
        self.assertEqual(transcript["guard_corrections"], 1)
        refused, accepted = transcript["turns"]
        self.assertTrue(refused["guard"]["refused"], "what was refused stays in the transcript, as refused")
        self.assertEqual(refused["reasoning"], "The kcat is 30 s-1, clearly.")
        self.assertEqual(refused["correction"]["attempt"], 1)
        self.assertTrue(accepted["guard"]["clean"])
        self.assertNotIn("correction", accepted)
        # The model saw its own refused reply, then the guard's findings.
        refused_by_model, told = seen[1][-2], seen[1][-1]
        self.assertEqual(refused_by_model["role"], "assistant")
        self.assertIn("30 s-1", refused_by_model["content"])
        self.assertEqual(told["role"], "user")
        self.assertEqual(refused["correction"]["sent"], told["content"])
        self.assertTrue(told["content"].startswith(
            "The numeric guard did not accept your last reply (0 verified, 0 declared but "
            "unchecked, 1 uncited, 0 broken citation(s)). It was discarded: nothing in it "
            "was run, shown or kept as an answer."))
        self.assertTrue(told["content"].endswith(
            "\n- 30 s-1: a number with no citation after it; cite the tool result it came "
            "from, or leave it out"))
        self.assertIn("its keys from the top joined by dots, a list item by its number "
                      "(ligand_rscc.0), and nothing added in front of it. A number that no "
                      "tool result holds must not be written.", told["content"])
        # Nothing is silent.
        self.assertIn("the numeric guard refused the model's reply once: the agent told the "
                      "model which citations or numbers failed and asked it to answer again, "
                      "and the refused reply was discarded. The answer shown is the last "
                      "reply, and it passed the same numeric guard unchanged; the refused "
                      "reply is in the transcript", transcript["caveat"])

    def test_the_tool_calls_in_a_refused_reply_are_not_run(self) -> None:
        refused = {**self.BAD, "tool_calls": [call("reference_summary")]}
        transcript, _ = self.run_with([refused, {"reasoning": "No record states a kcat."}])
        self.assertEqual(transcript["tool_calls_made"], 0)
        self.assertNotIn("results", transcript["turns"][0])
        self.assertEqual(transcript["guard_corrections"], 1)

    def test_a_corrected_reply_may_go_on_to_use_tools(self) -> None:
        transcript, _ = self.run_with([
            {**self.BAD, "tool_calls": [call("reference_summary")]},
            {"reasoning": "Reading the summary first.", "tool_calls": [call("reference_summary")]},
            {"reasoning": "It states no kcat."}])
        self.assertEqual(transcript["tool_calls_made"], 1, "the corrected reply's call ran, the refused one's did not")
        self.assertEqual(len(results_of(transcript)), 1)
        self.assertEqual(transcript["answer"], "It states no kcat.")

    def test_a_model_that_writes_the_refused_reply_again_is_stopped_after_two_corrections(self) -> None:
        transcript, seen = self.run_with([self.BAD])
        self.assertEqual(len(seen), 3, "the first reply and two corrections, no more")
        self.assertEqual(transcript["answer"], "")
        self.assertEqual(transcript["guard_corrections"], 2)
        self.assertEqual(transcript["stopped_because"],
                         "the numeric guard refused the model's output: 0 verified, 0 declared "
                         "but unchecked, 1 uncited, 0 broken citation(s); it was still refused "
                         "after 2 corrections")
        self.assertEqual([(turn["guard"]["refused"], turn.get("correction", {}).get("attempt"))
                          for turn in transcript["turns"]], [(True, 1), (True, 2), (True, None)])
        self.assertIn("refused the model's reply 2 times", transcript["caveat"])
        self.assertIn("the refused replies were discarded", transcript["caveat"])

    def test_the_number_of_corrections_is_the_limit_in_force(self) -> None:
        transcript, seen = self.run_with([self.BAD], max_corrections=1)
        self.assertEqual(len(seen), 2)
        self.assertIn("still refused after 1 correction", transcript["stopped_because"])
        self.assertNotIn("1 corrections", transcript["stopped_because"])
        self.assertEqual(transcript["limits"]["max_corrections"], 1)

    def test_a_turn_limit_does_not_stop_a_refused_reply_from_being_handed_back(self) -> None:
        # A correction is a request of its own, whatever limit on turns was set; once the limit is
        # reached the correction is also the request for the answer, in one message.
        transcript, seen = self.run_with([self.BAD], max_turns=1)
        self.assertEqual(len(seen), 3, "the first reply and two corrections, as without a limit")
        self.assertTrue(transcript["stopped_because"].endswith("; it was still refused after 2 corrections"))
        self.assertEqual(transcript["guard_corrections"], 2)
        self.assertEqual(transcript["answer"], "")
        self.assertTrue(seen[1][-1]["content"].endswith(
            wrap_up_notice("the turn limit of 1 was reached", 0)))
        self.assertNotIn("The agent cannot run any more tool calls", seen[0][-1]["content"])

    def test_a_turn_limit_and_no_correction_to_give_stops_at_the_first_refusal(self) -> None:
        transcript, seen = self.run_with([self.BAD], max_turns=1, max_corrections=0)
        self.assertEqual(len(seen), 1)
        self.assertTrue(transcript["stopped_because"].endswith(
            "1 uncited, 0 broken citation(s)"))
        self.assertNotIn("guard_corrections", transcript)
        self.assertEqual(transcript["answer"], "")

    def test_a_refused_reply_is_never_left_as_the_answer(self) -> None:
        # The first reply was refused; the corrected one fails at the provider.
        # What the run ends with is no answer, not the discarded draft.
        calls = {"n": 0}

        def answer(system, messages, tools, temperature, seed):         # noqa: ARG001
            calls["n"] += 1
            if calls["n"] == 1:
                return json.dumps(self.BAD)
            raise LLMError("provider went away")

        loop = ToolLoop(CallbackClient(answer, name="scripted"), guard=NumericGuard(strict=True))
        loop.register_all(reference_tools())
        transcript = loop.run("q")
        self.assertEqual(transcript["answer"], "")
        self.assertIn("provider went away", transcript["stopped_because"])
        self.assertTrue(transcript["turns"][0]["guard"]["refused"])

    def test_the_findings_sent_back_are_capped_and_say_how_many_more_there_were(self) -> None:
        many = " and ".join(f"{index}.5 A" for index in range(1, 31))
        _, seen = self.run_with([{"reasoning": many}, {"reasoning": "None."}])
        lines = [line for line in seen[1][-1]["content"].splitlines() if line.startswith("- ")]
        self.assertEqual(len(lines), 13)
        self.assertEqual(lines[-1], "- …and 18 more like these.")
        self.assertEqual(lines[0], "- 1.5 A: a number with no citation after it; cite the tool result it came from, or leave it out")

    def test_the_notice_is_the_guards_own_words_and_each_problem_is_capped(self) -> None:
        report = GuardReport(uncited_quantities=["3.4 A", "3.4 A", "5 pLDDT"],
                             broken_citations=["x" * 1000])
        notice = correction_notice(report)
        lines = notice.splitlines()
        self.assertEqual(lines[0], "The numeric guard did not accept your last reply (0 verified, 0 declared but "
                                   "unchecked, 3 uncited, 1 broken citation(s)). It was discarded: nothing in it "
                                   "was run, shown or kept as an answer.")
        problems = [line for line in lines if line.startswith("- ")]
        self.assertEqual(len(problems), 3, "the same uncited number is said once")
        self.assertEqual(len(problems[0]), 2 + 400, "a long finding is cut, and says so")
        self.assertTrue(problems[0].endswith("…"))

    def test_the_bracketed_list_item_is_told_how_to_be_written(self) -> None:
        report = NumericGuard(strict=True).inspect(
            "It is 3.4 A wide [cite artifact=x sha256=abcdefabcdef row=1 field=entries[0] method=read].")
        self.assertIn("a citation ends at the first \u201c]\u201d, so write a list item by its number "
                      "after a dot (entries.0), never in brackets", " ".join(report.broken_citations))



