"""Answers reused for a short time and refreshed in the background (dashboard/reused_answers.py), and the routes that
use them: every Insights card, and the session finder (test_session_finder.py checks the finder's own cases).

Under load each Insights view took 15 to 90 s and failed at the 60 s limit, because every page open computed it
again. The rules: a fresh answer is reused; an older one stands in while one background read refreshes it; one older
than the stale limit is never returned; every answer says when it was read."""

from __future__ import annotations

import threading

import pytest

from aictl.dashboard import insights
from aictl.dashboard.board_filters import Filters
from aictl.dashboard.projections.history import HistoryScope
from aictl.dashboard.reused_answers import FRESH_S, STALE_S, ReusedAnswers
from aictl.stores.base import StoreError
from aictl.stores.testing import FixtureReader


class _Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


def _reuse():
    clock, started = _Clock(), []
    answers = ReusedAnswers("test", clock=clock, background=lambda refresh, pending: started.append(lambda: refresh(pending)))
    return answers, clock, started


def _reader(reads: list[int]):
    def read():
        reads.append(len(reads) + 1)
        return {"total": len(reads)}
    return read


def test_a_fresh_answer_is_reused_and_says_when_it_was_read():
    answers, clock, started = _reuse()
    reads: list[int] = []
    first = answers.answer("k", _reader(reads), 2000.0)
    clock.now += FRESH_S - 1
    assert answers.answer("k", _reader(reads), 2044.0) is first
    assert reads == [1] and first["generated_at"] == 2000.0 and not started


def test_after_the_fresh_window_an_older_answer_stands_in_and_one_refresh_starts():
    answers, clock, started = _reuse()
    reads: list[int] = []
    answers.answer("k", _reader(reads), 2000.0)
    clock.now += FRESH_S
    assert answers.answer("k", _reader(reads), 2045.0)["total"] == 1  # at once, the older answer
    assert answers.answer("k", _reader(reads), 2046.0)["total"] == 1
    assert len(started) == 1 and reads == [1]  # one refresh, however many ask meanwhile
    started[0]()
    assert answers.answer("k", _reader(reads), 2047.0) == {"total": 2, "generated_at": 2045.0}


def test_an_answer_past_the_stale_limit_is_never_returned():
    answers, clock, started = _reuse()
    reads: list[int] = []
    answers.answer("k", _reader(reads), 2000.0)
    clock.now += STALE_S
    assert answers.answer("k", _reader(reads), 2600.0)["total"] == 2 and not started


def test_a_failed_refresh_keeps_the_older_answer_until_the_stale_limit_then_fails():
    answers, clock, started = _reuse()
    answers.answer("k", lambda: {"total": 1}, 2000.0)

    def fail():
        raise StoreError("Kusto view insights.pause_tax failed: timed out")

    clock.now += FRESH_S + 1
    assert answers.answer("k", fail, 2046.0)["total"] == 1
    started.pop()()  # the background read fails
    clock.now += 10
    assert answers.answer("k", fail, 2056.0)["total"] == 1 and len(started) == 1  # a new refresh starts
    started.pop()()
    clock.now = 1000.0 + STALE_S
    with pytest.raises(StoreError):
        answers.answer("k", fail, 2600.0)


def test_requests_for_one_key_wait_for_the_same_read():
    answers = ReusedAnswers("test")
    entered, release, reads = threading.Event(), threading.Event(), []

    def read():
        reads.append(1)
        entered.set()
        release.wait()
        return {"total": 1}

    results: list[dict] = []
    first = threading.Thread(target=lambda: results.append(answers.answer("k", read, 1.0)))
    first.start()
    entered.wait()
    second = threading.Thread(target=lambda: results.append(answers.answer("k", read, 2.0)))
    second.start()
    while not answers._reads["k"]._condition._waiters:  # the second request waits on the first one's read
        pass
    release.set()
    first.join()
    second.join()
    assert reads == [1] and results[0] is results[1]


def test_the_number_of_kept_answers_is_bounded():
    answers = ReusedAnswers("test", keys=3)
    for key in range(5):
        answers.answer(key, lambda: {}, 1.0)
    assert list(answers._answers) == [2, 3, 4]


def test_the_limits_must_be_ordered():
    with pytest.raises(ValueError):
        ReusedAnswers("test", fresh_s=60, stale_s=30)


# ── Insights: every card's route reuses its answer per card and parameters ──

def _history():
    views = {view: [] for view in {*insights.CARDS.values(), "insights.repo_rank"}}
    return HistoryScope(FixtureReader(views), None)


def _card_reads(history, view):
    return sum(1 for name, _params in history.reader.calls if name == view)


@pytest.mark.parametrize("card", sorted(insights.CARDS))
def test_every_insights_card_reuses_its_answer_and_says_when_it_was_read(card):
    answers, clock, started = _reuse()
    history = _history()
    period = Filters(since=0.0, until=3600.0)
    status, first = insights.insight(card, period, 5000.0, history=history, answers=answers)
    assert status == 200 and first["generated_at"] == 5000.0
    clock.now += FRESH_S - 1
    assert insights.insight(card, period, 5044.0, history=history, answers=answers)[1] is first
    assert _card_reads(history, insights.CARDS[card]) == 1
    # Asked again after the fresh window: the answer stands in and a refresh starts.
    clock.now += 1
    assert insights.insight(card, period, 5045.0, history=history, answers=answers)[1] is first
    assert len(started) == 1
    started[0]()
    assert _card_reads(history, insights.CARDS[card]) == 2
    assert insights.insight(card, period, 5046.0, history=history, answers=answers)[1]["generated_at"] == 5045.0


def test_another_period_or_filter_is_another_answer():
    answers, _clock, _started = _reuse()
    history = _history()
    insights.insight("pause", Filters(since=0.0, until=3600.0), 1.0, history=history, answers=answers)
    insights.insight("pause", Filters(since=0.0, until=7200.0), 1.0, history=history, answers=answers)
    insights.insight("pause", Filters(since=0.0, until=7200.0, tools=()), 1.0, history=history, answers=answers)
    insights.insight("carry", Filters(since=0.0, until=7200.0), 1.0, history=history, answers=answers)
    assert _card_reads(history, "insights.pause_tax") == 3 and _card_reads(history, "insights.context_carry") == 1


def test_an_unknown_card_is_not_read():
    assert insights.insight("nope", Filters(since=0.0, until=1.0), 1.0, history=_history())[0] == 404
