"""projects: project agents and the specialists' rule about them (2026-12-17).

The owner talks to PROJECT AGENTS. A project agent is the one voice of a project (Thistle Alley,
the ring): it answers him from the project's folder in the memory vault and its own notes, gives
work to specialists (the 3D agent, the circuit board agent) by fleet message and brings him one
answer. Specialists work mostly behind the scenes; he can still open their own sessions for talk
that has nothing to do with a project. A project-level question (direction, scope,
priorities, client, money, schedule) goes to the project's leader, while hands-on craft detail
stays between him and the agent doing it (block(), the Projects (fleet standard) rule, approved
Dec 17 and written by standard-rules into every agent's CLAUDE.md; F-180). Design and dates:
.agent/handoff/projects-and-seats-plan-2026-12-17-rev2.md; feature entry F-176 (docs/features/fleet.md).

A persona's kind is its personas.json "kind": project, codebase, specialist or service (KINDS).
`fleet.py create --project "<Shown Name>"` makes a project agent in its own folder inside the ONE
projects repository (root()) and writes "kind": "project"; `--kind K` and `--for-project P` set
the kind and the optional "project" link (a code base session names the project persona it is
the software lead for). `fleet.py projects` lists project agents with their code base sessions.

Pure: no fleet state is read here. block() fills in the owner's name; template() fills the
project agent's starting CLAUDE.md from templates/project/CLAUDE.md.
"""

from __future__ import annotations

import re
from pathlib import Path

# All project agents live in ONE repository (the owner, Dec 17)
# each in its own folder: <root>/<FleetName>. root: fleet config "projects": {"root"}.
DEFAULT_ROOT = "~/code/Projects"
REPO_NAME = "Projects"
ROOT_README = (
    "# Projects\n\n"
    "One folder per project agent (made by `fleet.py create --project \"<Shown Name>\"`).\n"
    "Each project agent works and commits only in its own folder. The project's knowledge lives\n"
    "in the memory vault (kept by The Curator); a folder here is working space, its\n"
    "`OPEN_LOOPS.md`, `HANDOFF.md` and field notes waiting for The Curator.\n"
    "Secrets never go in this repository or in the vault.\n"
)

KIND_KEY = "kind"
PROJECT_KEY = "project"  # on a codebase (or specialist) entry: the project persona it serves
PROJECT = "project"
CODEBASE = "codebase"
SPECIALIST = "specialist"
SERVICE = "service"
# Four kinds (the owner, 2026-12-17, 7:10 PM): a project agent is a project's one voice; a code
# base session owns one software repository and is the software lead for the project its
# "project" link names (it takes software work from the project agent and reports to it, like a
# specialist; he can still open it directly); a specialist is a skill used across projects; a
# service stays on (operator, mail, money, health). An entry without kind is left unclassified.
KINDS = (PROJECT, CODEBASE, SPECIALIST, SERVICE)

RULE_HEADING = "## Projects (fleet standard)"
# Approved by the owner on 2026-12-17 (feature F-180) for every agent, project leaders included:
# project-level questions go to the project's leader; hands-on craft detail stays with him
# directly; nobody relays word for word; a leader keeps its context high level.

_BLOCK_TEMPLATE = (
    "## Projects (fleet standard)\n"
    "- Projects have a leader OWNER talks to (a project agent). Find them in the fleet's "
    "sessions list (`list_personas`, kind project) or with `python3 FLEET projects`.\n"
    "- A question or decision about a project's direction, scope, priorities, client, money or "
    "schedule goes to that project's leader by fleet message, not straight to OWNER. The leader "
    "answers it or brings it to OWNER in its own words.\n"
    "- Hands-on detail stays direct: when OWNER is working with you himself on the technical "
    "detail of your craft (code, a board, a model, a draft), talk with him and ask him directly. "
    "Do not route that through the leader and do not fill the leader's context with it; when "
    "something is decided that the project needs to know, send the leader one or two lines.\n"
    "- Never relay word for word: the one who owns a question asks it.\n"
    "- A project leader keeps its context high level: outcomes, decisions, next actions, who is "
    "doing what. It does not collect technical detail.\n"
)

TEMPLATE = Path(__file__).resolve().parents[1] / "templates" / "project" / "CLAUDE.md"


def root(cfg) -> str:
    """The projects repository's folder (expanded): config "projects": {"root"}, else
    DEFAULT_ROOT."""
    got = ((cfg or {}).get("projects") or {}).get("root") if isinstance(cfg, dict) else ""
    return str(Path(str(got or DEFAULT_ROOT)).expanduser())


def fleet_name(shown) -> str:
    """A fleet name from a shown name: words joined, each starting upper case, only letters,
    digits, . _ - kept ("Thistle Alley" -> "ThistleAlley"), at most 40 characters; "" when none
    is left."""
    words = re.findall(r"[A-Za-z0-9]+", str(shown or ""))
    return "".join(w[:1].upper() + w[1:] for w in words)[:40]


def is_project(entry) -> bool:
    """True for a personas.json entry marked as a project agent."""
    return isinstance(entry, dict) and str(entry.get(KIND_KEY) or "").strip().casefold() == PROJECT


def kind_of(entry) -> str:
    """The entry's kind when it is one of KINDS, else ""."""
    k = str((entry or {}).get(KIND_KEY) or "").strip().casefold() if isinstance(entry, dict) else ""
    return k if k in KINDS else ""


def clean_kind(kind) -> str:
    """kind lowercased when it is one of KINDS, else "" (the caller refuses it)."""
    k = str(kind or "").strip().casefold()
    return k if k in KINDS else ""


def serves(entry, project_name: str) -> bool:
    """True when entry's "project" link names project_name (any case)."""
    link = str((entry or {}).get(PROJECT_KEY) or "").strip().casefold() if isinstance(entry, dict) else ""
    return bool(link) and link == str(project_name or "").strip().casefold()


def listing(personas: dict, machine: str = "") -> list:
    """[{name, title, cwd, machine, session_id, codebases: [{name, kind, cwd}]}] for every
    project agent in a personas mapping ({sid: entry}), sorted by name. codebases: the
    sessions whose "project" link names it (code base sessions, and any specialist so linked)."""
    out = []
    ps = personas or {}
    for sid, e in ps.items():
        if is_project(e):
            name = e.get("name") or ""
            linked = [{"name": o.get("name") or "", "kind": kind_of(o), "cwd": o.get("cwd") or ""}
                      for o in ps.values() if o is not e and serves(o, name)
                      or o is not e and serves(o, e.get("title") or "")]
            out.append({"name": name, "title": e.get("title") or name,
                        "cwd": e.get("cwd") or "", "machine": machine, "session_id": sid,
                        "codebases": sorted(linked, key=lambda r: str(r["name"]).casefold())})
    return sorted(out, key=lambda r: str(r["name"]).casefold())


def is_project_folder(personas: dict, folder: str) -> bool:
    """True when folder is a project agent's own folder (the specialists' rule is not written
    there: it is the project agent itself)."""
    want = _norm(folder)
    return bool(want) and any(is_project(e) and _norm(e.get("cwd")) == want
                              for e in (personas or {}).values())


def _norm(p) -> str:
    try:
        return str(Path(str(p or "")).expanduser().resolve()) if p else ""
    except (OSError, ValueError):
        return str(p or "")


def block(owner: str = "", fleet_path: str = "~/code/AgentOperator/fleet/fleet.py") -> str:
    """The Projects (fleet standard) CLAUDE.md block for every agent, naming the owner from settings ("the owner" when none
    is set)."""
    name = " ".join(str(owner or "").split())
    text = _BLOCK_TEMPLATE.replace("FLEET", fleet_path)
    return text.replace("OWNER", name or "the owner")


def template(title: str, name: str, folder: str, date: str, owner: str = "",
             text: str = None) -> str:
    """The project agent's starting CLAUDE.md: templates/project/CLAUDE.md (or text) with its
    shown name, fleet name, folder, date and the owner's name filled in."""
    src = text if text is not None else TEMPLATE.read_text(encoding="utf-8")
    owner = " ".join(str(owner or "").split()) or "the owner"
    for key, val in (("{{TITLE}}", title), ("{{NAME}}", name), ("{{FOLDER}}", folder),
                     ("{{DATE}}", date), ("{{OWNER}}", owner)):
        src = src.replace(key, val)
    return re.sub(r"\n{3,}", "\n\n", src)
