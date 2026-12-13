"""An agent's opening number is never given twice in one round (Dec 12, 2026, 8:35 PM): the page's
bubble and the agent's history key an opening by round, session and number, so a number given again
drew The Planner's new opening into the bubble of its 7:35 PM opening (spoken, never shown) and the
history dropped it. Before the fix the entry, pruned after KEEP_S, began again at 1."""
import json

from app import liveround as R


class Clock:
    def __init__(self, t=1000.0):
        self.t = t

    def __call__(self):
        return self.t


def stop(sid, agent, ids=("L-76",)):
    return {"session_id": sid, "name": agent, "agent": agent, "machine": "goldmac",
            "loops": [{"id": i, "title": f"t {i}"} for i in ids]}


SID = "5cf21aea-0000-47bc-9f21-6b0e3d8a1c52"


def book(tmp_path, clock):
    return R.RoundBook(tmp_path / "round.json", log_path=tmp_path / "rounds.jsonl", clock=clock)


def test_a_pruned_entry_does_not_begin_again_at_one(tmp_path):
    c = Clock()
    b = book(tmp_path, c)
    b.start([stop(SID, "PlanBot")], fresh=True)
    c.t += 5
    assert b.ready({"session_id": SID}, "The Planner here. Send the Prometheus note?", "L-76")[1]["n"] == 1
    rid = b.round["id"]
    assert b.landed(SID, 1)  # he heard it (a ready one he has not heard is kept while the round is on, L-290)
    c.t += R.KEEP_S + 60  # the entry is pruned; the round goes on
    b.view()
    assert SID not in b.agents
    b.start([stop(SID, "PlanBot")])
    assert b.round["id"] == rid
    c.t += 5
    code, out = b.ready({"session_id": SID}, "The Planner here. Cowork with Tiah on Monday?", "L-76")
    assert code == 200 and out["n"] == 2


def test_a_round_saved_before_the_fix_is_seeded_from_its_log(tmp_path):
    c = Clock()
    b = book(tmp_path, c)
    b.start([stop(SID, "PlanBot")], fresh=True)
    rid = b.round["id"]
    for k in range(1, 5):  # four openings: n 1 to 4, as at 7:35 PM
        c.t += 5
        b.agents[SID]["n"] = k - 1
        b.agents[SID]["status"] = "asked"
        assert b.ready({"session_id": SID}, f"The Planner here. Question number {k} about Tiah?", "L-76")[1]["n"] == k
    # The saved round as the bridge had it before this fix: no "hi", the entry gone.
    d = json.loads((tmp_path / "round.json").read_text())
    d["round"].pop("hi", None)
    d["agents"] = {}
    (tmp_path / "round.json").write_text(json.dumps(d))
    b2 = book(tmp_path, c)
    b2.start([stop(SID, "PlanBot")])
    assert b2.round["id"] == rid
    c.t += 5
    code, out = b2.ready({"session_id": SID}, "The Planner here. Roll over to DnD together?", "L-76")
    assert code == 200 and out["n"] == 5
