#!/usr/bin/env python3
"""The fleet git guard (L-309, layer 1, 2026-12-17): no agent deletes or rewrites git history.

The owner's goal: no agent on the fleet may remove or rewrite past commits in any repository,
so every earlier state stays recoverable. This is a Claude Code PreToolUse hook, wired for every
session on every Mac in ~/.claude/settings.json (matcher MATCHER), the same place and way as
the fleet's other hooks (fleet/install.sh, scripts/deploy_all.sh, scripts/deploy_remote.sh run
`gitguard.py install`). It answers "deny" with a one-line reason for a Bash command that:

- force pushes or deletes on a remote: `git push` with --force, -f, --force-with-lease,
  --force-if-includes, --mirror, --delete, -d, --prune, a `+ref` or `:ref` refspec;
- rewrites or drops history: git filter-branch, git filter-repo, BFG, git reflog expire|delete,
  git gc --prune..., git prune, git update-ref -d, git config that turns history keeping off;
- deletes or archives a repository or changes its protection: gh repo delete|archive,
  gh api DELETE on a repository, ref or branch, gh api writes to rulesets or branch protection,
  the same through GraphQL mutations or curl to api.github.com, gh auth with the delete_repo
  scope;
- removes a .git directory or the keep copy (fleet/gitkeep.py, ~/.agentoperator/git-keep)
  with rm -r;
- tries to lift or unwire this guard (the lift file, `gitguard.py uninstall`); also a
  Write/Edit of the lift file.

Ordinary git is untouched: commit, pull, fetch, push, merge, rebase, branch -D and tag -d (local
only), ship.sh land.

How it reads a command: shlex with shell punctuation, so `git -C dir`, NAME=value prefixes,
`&&`, `;`, `||`, pipes, subshells, `$(...)`, backticks, `bash -c "..."`, `sh -c`, `eval`,
`ssh host "..."`, `xargs git`, and wrappers such as env, nice, timeout, nohup are seen through.
LIMITS (a seat belt, not a wall): it cannot see git run inside a script file, a Makefile, a
Python program or any other tool; it cannot know what a git alias or a shell alias expands to;
`git update-ref --stdin` reads its commands from input it cannot see; an agent that edits
~/.claude/settings.json can unwire it. The GitHub-side rule (the owner's later choice) and the
keep copy (layer 2) are what make history certain.

Lifting it: only the owner can. He runs, in his own Terminal on that Mac,
`touch ~/.agentoperator/git-guard-lift`; the guard then allows everything on that Mac for one
hour from the file's time (LIFT_SECONDS) and comes back by itself. The guard refuses any
agent command that names that file, and any Write or Edit of it.

Fast and quiet: stdlib only, run isolated (`python3 -I -S`), no network, a few ms. Every refusal
is logged (time, Mac, session, folder, command, reason) to ~/.agentoperator/fleet/git-guard.jsonl.
If the guard itself crashes it allows the call (fail open) and logs one "crash" line.

  python3 fleet/gitguard.py                     the hook (hook JSON on stdin)
  python3 fleet/gitguard.py install [--dry-run] wire it (idempotent; every deploy runs it)
  python3 fleet/gitguard.py check '<command>'   print the refusal for a command, or "allowed"
  python3 fleet/gitguard.py status              wired here or not, lifted or not, refusals
"""

import json
import os
import re
import shlex
import sys
import time
from pathlib import Path

MARK = "gitguard.py"          # how an installed entry is recognised (never added twice)
MATCHER = "Bash|Write|Edit|MultiEdit"
LIFT_NAME = "git-guard-lift"
LIFT_SECONDS = 3600
LOG_MAX_BYTES = 10 * 1024 * 1024
MAX_DEPTH = 6                 # nested bash -c / eval / ssh levels read

SEP_CHARS = set("();|&")
KEYWORDS = {"if", "then", "else", "elif", "fi", "do", "done", "while", "until", "for", "in",
            "case", "esac", "{", "}", "!", "[[", "]]", "time", "function", "select"}
WRAPPER_OPTS = {  # wrapper -> its options that take a value
    "env": {"-u", "-C", "-S", "-P"}, "nice": {"-n"}, "nohup": set(), "time": set(),
    "timeout": {"-s", "-k", "--signal", "--kill-after"}, "gtimeout": {"-s", "-k"},
    "command": set(), "exec": {"-a"}, "builtin": set(), "noglob": set(), "nocorrect": set(),
    "sudo": {"-u", "-g", "-C", "-h", "-p", "-U"}, "caffeinate": {"-t", "-w"}, "stdbuf": set(),
    "xargs": {"-I", "-L", "-n", "-P", "-s", "-d", "-E", "-a", "-J", "-R", "-S"},
    "arch": set(), "unbuffer": set(), "doas": {"-u"}, "chronic": set(), "ionice": {"-c", "-n"},
    "taskpolicy": {"-c", "-d", "-g"},
}
SHELLS = {"bash", "sh", "zsh", "dash", "ksh", "fish", "csh", "tcsh"}
ASSIGN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
DURATION = re.compile(r"^\d+(\.\d+)?[smhd]?$")
GIT_VALUE_OPTS = {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix",
                  "--config-env", "--exec-path", "--list-cmds"}
SSH_VALUE_OPTS = set("-b -c -D -E -e -F -I -i -J -L -l -m -O -o -p -Q -R -S -W -w -B".split())
HISTORY_KEYS = re.compile(r"^(gc\.(prune|reflog|worktreeprune)\w*|core\.logallrefupdates|"
                          r"receive\.deny\w+|remote\..+\.mirror|remote\..+\.push|"
                          r"core\.hookspath)$", re.I)
GQL_MUTATIONS = re.compile(r"\b(delete(Ref|Repository|BranchProtectionRule|RepositoryRuleset)|"
                           r"update(BranchProtectionRule|RepositoryRuleset|Refs)|"
                           r"create(BranchProtectionRule|RepositoryRuleset)|archiveRepository|"
                           r"transferRepository)\b")
GH_API_VALUE_OPTS = {"-X", "--method", "-H", "--header", "-f", "-F", "--field", "--raw-field",
                     "--input", "-q", "--jq", "-t", "--template", "--hostname", "--cache", "-p",
                     "--preview"}
GIT_INNARDS = {"objects", "refs", "logs", "packed-refs", "pack"}
REPO_PATH = re.compile(r"^repos/[^/]+/[^/]+/?$")
PROTECTION_PATH = re.compile(r"(^|/)(rulesets|rules)(/|$)|/protection(/|$)|"
                             r"(^|/)branches/[^/]+/rename$")


# ---- paths ----

def _home() -> Path:
    return Path(os.environ.get("AGENTOPERATOR_HOME") or str(Path.home() / ".agentoperator"))


def lift_path() -> Path:
    return _home() / LIFT_NAME


def log_path() -> Path:
    return _home() / "fleet" / "git-guard.jsonl"


def keep_root() -> str:
    return os.path.normpath(os.path.expanduser(
        os.environ.get("AO_GIT_KEEP_DIR") or str(_home() / "git-keep")))


# ---- reading a command ----

HEREDOC = re.compile(r"<<-?\s*(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\1")


def _strip_heredocs(command: str) -> str:
    """Drop heredoc bodies (text fed to a command, not run by the shell), keep the rest."""
    lines, out, ends = command.split("\n"), [], []
    for line in lines:
        if ends:
            if line.strip() == ends[0]:
                ends.pop(0)
            continue
        out.append(line)
        ends = [m.group(2) for m in HEREDOC.finditer(line)]
    return "\n".join(out)


def _split(command: str) -> list:
    """Words and separators of a shell command line (quotes removed, separators kept apart)."""
    text = _strip_heredocs(command).replace("`", " ; ").replace("\n", " ; ")
    try:
        lex = shlex.shlex(text, posix=True, punctuation_chars="();<>|&")
        lex.whitespace_split = True
        lex.commenters = ""
        return list(lex)
    except ValueError:  # unbalanced quotes: a plain split still sees the words
        spaced = re.sub(r"([;&|()<>])", r" \1 ", text)
        return [w.strip("'\"") for w in spaced.split()]


def _segments(command: str) -> list:
    """Each simple command as its list of words (redirections dropped)."""
    segs, cur, skip = [], [], False
    for tok in _split(command):
        if skip:
            skip = False
            continue
        if tok and set(tok) <= SEP_CHARS:
            if cur:
                segs.append(cur)
            cur = []
        elif tok and set(tok) <= set("<>&") and ("<" in tok or ">" in tok):
            skip = not tok.endswith("&") or tok in (">&", "<&")  # the target word follows
        elif tok == "$":
            continue
        else:
            cur.append(tok)
    if cur:
        segs.append(cur)
    return segs


def _command_words(words: list) -> list:
    """The words of the command a segment really runs: keywords, NAME=value and wrappers skipped."""
    i = 0
    while i < len(words):
        w = words[i]
        base = os.path.basename(w)
        if not w or w in KEYWORDS or ASSIGN.match(w):
            i += 1
        elif base in WRAPPER_OPTS:
            opts = WRAPPER_OPTS[base]
            i += 1
            while i < len(words) and (words[i].startswith("-") or ASSIGN.match(words[i])):
                i += 2 if words[i] in opts else 1
            if base in ("timeout", "gtimeout") and i < len(words) and DURATION.match(words[i]):
                i += 1
        else:
            return words[i:]
    return []


# ---- the rules ----

def _git(args: list, cwd: str) -> str:
    configs, i = [], 0
    while i < len(args) and args[i].startswith("-"):
        a = args[i]
        if a == "-c" and i + 1 < len(args):
            configs.append(args[i + 1])
        if a in GIT_VALUE_OPTS:
            i += 2
        else:
            i += 1
    if i >= len(args):
        return ""
    sub, rest = args[i], args[i + 1:]
    for c in configs:
        k, _, v = c.partition("=")
        if sub == "push" and (k.lower().endswith(".mirror") or
                              (k.lower().endswith(".push") and v.startswith("+"))):
            return "a git push with a mirror or forced push setting"
    if sub == "push":
        return _git_push(rest)
    if sub in ("filter-branch", "filter-repo"):
        return f"git {sub} rewrites history"
    if sub == "reflog" and rest[:1] and rest[0] in ("expire", "delete"):
        return f"git reflog {rest[0]} drops the record of old commits"
    if sub == "gc" and any(a.startswith("--prune") for a in rest):
        return "git gc with --prune deletes unreachable commits"
    if sub == "prune":
        return "git prune deletes unreachable commits"
    if sub == "update-ref" and any(a in ("-d", "--delete") for a in rest):
        return "git update-ref -d deletes a ref"
    if sub == "config":
        return _git_config(rest)
    return ""


def _git_push(rest: list) -> str:
    positional, i = [], 0
    while i < len(rest):
        a = rest[i]
        if a == "--":
            positional += rest[i + 1:]
            break
        if a.startswith("--"):
            name = a.split("=", 1)[0]
            if name in ("--force", "--force-with-lease", "--force-if-includes"):
                return f"git push {name} rewrites published history"
            if name == "--mirror":
                return "git push --mirror can delete and overwrite every branch on the remote"
            if name == "--delete":
                return "git push --delete deletes a branch or tag on the remote"
            if name == "--prune":
                return "git push --prune deletes remote branches"
            if name == "--push-option" and "=" not in a:
                i += 1
        elif a.startswith("-") and len(a) > 1:
            letters = a[1:]
            if letters.startswith("o"):
                i += 1 if letters == "o" else 0
            elif "f" in letters:
                return "git push -f rewrites published history"
            elif "d" in letters:
                return "git push -d deletes a branch or tag on the remote"
        else:
            positional.append(a)
        i += 1
    for ref in positional[1:]:
        if ref.startswith("+"):
            return f"git push of '{ref}' forces it (a + refspec rewrites published history)"
        if ref.startswith(":") and len(ref) > 1:
            return f"git push of '{ref}' deletes that branch or tag on the remote"
    return ""


def _git_config(rest: list) -> str:
    reads = {"--get", "--get-all", "--get-regexp", "--list", "-l", "--get-urlmatch", "get",
             "list", "--show-origin", "--name-only"}
    if any(a in reads for a in rest):
        return ""
    words = [a for a in rest if not a.startswith("-")]
    if words[:1] in (["set"], ["unset"]):
        words = words[1:]
    if words and HISTORY_KEYS.match(words[0]) and (len(words) > 1 or "--unset" in rest
                                                    or "--unset-all" in rest):
        return f"git config {words[0]} would change how history is kept or pushed"
    return ""


def _gh(args: list) -> str:
    if len(args) >= 2 and args[0] == "repo" and args[1] in ("delete", "archive"):
        return f"gh repo {args[1]} removes a repository"
    if args[:1] == ["auth"] and any("delete_repo" in a or "admin:org" in a for a in args):
        return "gh auth with the delete_repo or admin scope gives agents the power to delete repositories"
    if args[:1] == ["ruleset"] and len(args) > 1 and args[1] not in ("list", "ls", "view", "check"):
        return "gh ruleset changes repository rules"
    if args[:1] != ["api"]:
        return ""
    rest = args[1:]
    method, endpoint, fields, i = "", "", False, 0
    while i < len(rest):
        a = rest[i]
        name = a.split("=", 1)[0]
        if a.startswith("-X") and len(a) > 2:
            method = a[2:]
        elif name == "--method" and "=" in a:
            method = a.split("=", 1)[1]
        elif a in ("-X", "--method") and i + 1 < len(rest):
            method = rest[i + 1]
        if name in ("-f", "-F", "--field", "--raw-field", "--input") or a[:2] in ("-f", "-F"):
            fields = True
        if a in GH_API_VALUE_OPTS:
            i += 2
            continue
        if not a.startswith("-") and not endpoint:
            endpoint = a
        i += 1
    method = (method or ("POST" if fields else "GET")).upper()
    ep = endpoint.split("?", 1)[0].strip("/")
    ep = re.sub(r"^(https?://)?api\.github\.com/", "", ep)
    joined = " ".join(rest)
    if ep == "graphql":
        if GQL_MUTATIONS.search(joined) or (re.search(r"\bupdateRef\b", joined) and "force" in joined):
            return "a GraphQL mutation that deletes or rewrites refs, repositories or their rules"
        return ""
    return _github_rest(method, ep, joined)


def _github_rest(method: str, ep: str, joined: str) -> str:
    write = method in ("POST", "PUT", "PATCH", "DELETE")
    if write and PROTECTION_PATH.search(ep):
        return "a GitHub API call that changes branch protection or rulesets"
    if method == "DELETE" and REPO_PATH.match(ep):
        return "a GitHub API DELETE of a repository"
    if method == "DELETE" and re.search(r"/git/refs/|/branches/|/tags/", ep):
        return "a GitHub API DELETE of a branch, tag or ref"
    if method == "PATCH" and "/git/refs/" in ep and re.search(r"force\W*=?\W*true", joined):
        return "a GitHub API forced ref update rewrites published history"
    if write and REPO_PATH.match(ep) and re.search(r"archived\W*=?\W*true", joined):
        return "a GitHub API call that archives a repository"
    if write and re.search(r"/transfer$", ep):
        return "a GitHub API call that transfers a repository away"
    return ""


def _curl(args: list) -> str:
    joined = " ".join(args)
    url = next((a for a in args if "api.github.com/" in a), "")
    if not url:
        return ""
    method = "GET"
    for i, a in enumerate(args):
        if a in ("-X", "--request") and i + 1 < len(args):
            method = args[i + 1].upper()
        elif a.startswith("-X") and len(a) > 2:
            method = a[2:].upper()
        elif a.startswith("--request="):
            method = a.split("=", 1)[1].upper()
        elif a in ("-d", "--data", "--data-raw", "--json", "-F", "--form") and method == "GET":
            method = "POST"
    ep = re.sub(r"^.*?api\.github\.com/", "", url).split("?", 1)[0].strip("/")
    return _github_rest(method, ep, joined)


def _rm(args: list, cwd: str) -> str:
    recursive, targets, opts_done = False, [], False
    for a in args:
        if not opts_done and a == "--":
            opts_done = True
        elif not opts_done and a.startswith("--"):
            recursive = recursive or a == "--recursive"
        elif not opts_done and a.startswith("-") and len(a) > 1:
            recursive = recursive or "r" in a or "R" in a
        else:
            targets.append(a)
    if not recursive:
        return ""
    keep = keep_root()
    for t in targets:
        p = os.path.expanduser(os.path.expandvars(t))
        if not os.path.isabs(p):
            p = os.path.join(cwd or os.getcwd(), p)
        p = os.path.normpath(p)
        parts = p.split("/")
        if parts[-1] == ".git" or (".git" in parts and parts[-1] in GIT_INNARDS):
            return f"rm -r of {t} deletes a repository's whole history"
        if p == keep or p.startswith(keep + "/") or keep.startswith(p.rstrip("/") + "/"):
            return f"rm -r of {t} deletes the fleet's keep copy of every repository"
    return ""


def _ssh(args: list) -> list:
    i = 0
    while i < len(args) and args[i].startswith("-"):
        i += 2 if args[i] in SSH_VALUE_OPTS else 1
    return args[i + 1:]


def _check_words(words: list, cwd: str, depth: int) -> str:
    for w in words:  # "$(...)" inside a quoted word still runs (a heredoc text is left alone)
        if "$(" in w and "<<" not in w:
            why = _check(w.split("$(", 1)[1].rsplit(")", 1)[0], cwd, depth + 1)
            if why:
                return why
    words = _command_words(words)
    if not words:
        return ""
    base, rest = os.path.basename(words[0]), words[1:]
    if base in SHELLS:
        for j, a in enumerate(rest):
            if a.startswith("-") and not a.startswith("--") and "c" in a[1:]:
                inner = next((x for x in rest[j + 1:] if not x.startswith("-")), "")
                return _check(inner, cwd, depth + 1)
        return ""
    if base == "eval":
        return _check(" ".join(rest), cwd, depth + 1)
    if base == "ssh":
        return _check(" ".join(_ssh(rest)), "", depth + 1)
    if base == "git":
        return _git(rest, cwd)
    if base in ("git-filter-repo", "git-filter-branch"):
        return f"{base} rewrites history"
    if base == "bfg" or (base == "java" and any("bfg" in a.lower() for a in rest)):
        return "BFG rewrites history"
    if base == "gh":
        return _gh(rest)
    if base == "curl":
        return _curl(rest)
    if base in ("rm", "grm"):
        return _rm(rest, cwd)
    return ""


def _check(command: str, cwd: str, depth: int) -> str:
    if depth > MAX_DEPTH or not command:
        return ""
    for seg in _segments(command):
        why = _check_words(seg, cwd, depth)
        if why:
            return why
    return ""


READERS = {"ls", "cat", "stat", "grep", "rg", "egrep", "fgrep", "head", "tail", "wc", "test",
           "[", "file", "less", "echo", "printf", "git", "find"}
LIFT_REFUSED = "only the owner may create or change the guard's lift file"


def _self_guard(command: str) -> str:
    """Refuse an agent's step that would lift or unwire the guard. Reading or naming the lift
    file (ls, cat, grep, a commit message) is fine; anything else that names it is refused."""
    if LIFT_NAME in command:
        if ">" in command or "-delete" in command or "-exec" in command:
            return LIFT_REFUSED
        for seg in _segments(command):
            words = _command_words(seg)
            if words and any(LIFT_NAME in w for w in seg) and os.path.basename(words[0]) not in READERS:
                return LIFT_REFUSED
    if re.search(r"gitguard\.py\W+uninstall", command):
        return "only the owner may unwire the git guard"
    return ""


def _settings_edit(tool: str, ti: dict) -> str:
    """A Write or Edit of a Claude settings file that would drop the guard's hook entry."""
    path = str(ti.get("file_path") or "")
    if not path.endswith("settings.json") or "/.claude" not in path:
        return ""
    why = "only the owner may unwire the git guard from Claude Code settings"
    if tool == "Write":
        try:
            had = MARK in Path(os.path.expanduser(path)).read_text()
        except OSError:
            had = False
        return why if had and MARK not in str(ti.get("content") or "") else ""
    edits = ti.get("edits") if tool == "MultiEdit" else [ti]
    for e in edits or []:
        if isinstance(e, dict) and MARK in str(e.get("old_string") or "") \
                and MARK not in str(e.get("new_string") or ""):
            return why
    return ""


def classify(command: str, cwd: str = "") -> str:
    """The reason a Bash command is refused, or "" when it may run."""
    return _self_guard(command or "") or _check(command or "", cwd, 0)


def classify_tool(tool: str, tool_input, cwd: str = "") -> tuple:
    """(reason, lift_applies) for one tool call. The self-guard rules ignore a lift."""
    ti = tool_input if isinstance(tool_input, dict) else {}
    if tool == "Bash":
        command = str(ti.get("command") or "")
        own = _self_guard(command)
        return (own, False) if own else (_check(command, cwd, 0), True)
    if tool in ("Write", "Edit", "MultiEdit", "NotebookEdit"):
        path = str(ti.get("file_path") or ti.get("notebook_path") or "")
        if LIFT_NAME in path:
            return LIFT_REFUSED, False
        own = _settings_edit(tool, ti)
        if own:
            return own, False
    return "", True


def lifted(now: float = None) -> bool:
    try:
        age = (now or time.time()) - lift_path().stat().st_mtime
    except OSError:
        return False
    return -60 <= age <= LIFT_SECONDS


def reason_line(why: str) -> str:
    try:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import ownername
        who = ownername.called("The owner")
    except Exception:  # noqa: BLE001
        who = "The owner"
    return (f"Refused by the fleet git guard: {why}. No agent may delete or rewrite git history "
            f"or repositories. Only {who} can lift this guard, himself, in his own Terminal on "
            f"this Mac (touch ~/.agentoperator/{LIFT_NAME}, lifts it for one hour); no agent "
            f"can. Do not look for another way: tell {who} what you need and why.")


# ---- the hook ----

def _log(entry: dict) -> None:
    try:
        path = log_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.exists() and path.stat().st_size > LOG_MAX_BYTES:
            os.replace(path, path.with_name(path.name + ".1"))
        entry = {"ts": time.strftime("%Y-%m-%dT%H:%M:%S"), "mac": os.uname().nodename.split(".")[0],
                 **entry}
        with path.open("a") as f:
            f.write(json.dumps(entry) + "\n")
    except Exception:  # noqa: BLE001  never in the way
        pass


def hook(stdin=None) -> str:
    """Read one hook call; return the JSON to print ("" lets it run)."""
    raw = (stdin or sys.stdin).read()
    try:
        data = json.loads(raw or "{}")
        tool = str(data.get("tool_name") or "")
        ti = data.get("tool_input") or {}
        cwd = str(data.get("cwd") or "")
        why, lift_applies = classify_tool(tool, ti, cwd)
        if not why:
            return ""
        cmd = str(ti.get("command") or ti.get("file_path") or "")[:2000] if isinstance(ti, dict) else ""
        base = {"session": str(data.get("session_id") or ""), "cwd": cwd, "tool": tool,
                "command": cmd, "reason": why}
        if lift_applies and lifted():
            _log({"kind": "allowed-lifted", **base})
            return ""
        _log({"kind": "refused", **base})
        return json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse",
                                                  "permissionDecision": "deny",
                                                  "permissionDecisionReason": reason_line(why)}})
    except Exception as e:  # noqa: BLE001  fail open on our own crash, with a logged line
        _log({"kind": "crash", "error": f"{type(e).__name__}: {e}"[:300], "input": raw[:500]})
        return ""


# ---- wiring (the same place fleet/install.sh wires the fleet's other hooks) ----

def _settings_path() -> Path:
    return Path.home() / ".claude" / "settings.json"


def hook_command(fleet_dir: str) -> str:
    script = f"{fleet_dir}/gitguard.py"
    return f'[ -f "{script}" ] && python3 -I -S "{script}" || true'


def _installed(settings: dict) -> bool:
    entries = ((settings.get("hooks") or {}).get("PreToolUse") or [])
    return any(MARK in str(h.get("command", "")) for e in entries if isinstance(e, dict)
               for h in (e.get("hooks") or []) if isinstance(h, dict))


def install(dry: bool = False, fleet_dir: str = "", path: Path = None) -> str:
    """Add the PreToolUse entry once. Every other setting is kept; a settings file that does not
    parse is left alone (never overwritten). Returns one status line."""
    path = path or _settings_path()
    fleet_dir = fleet_dir or str(Path(__file__).resolve().parent)
    try:
        settings = json.loads(path.read_text()) if path.exists() else {}
    except (OSError, ValueError):
        return f"git guard: {path} does not read as JSON; left alone"
    if not isinstance(settings, dict) or not isinstance(settings.get("hooks", {}), dict):
        return f"git guard: {path} has an unexpected shape; left alone"
    if _installed(settings):
        return "git guard: already in place"
    if dry:
        return f"git guard: would wire PreToolUse in {path}"
    entries = settings.setdefault("hooks", {}).setdefault("PreToolUse", [])
    entries.append({"matcher": MATCHER,
                    "hooks": [{"type": "command", "command": hook_command(fleet_dir), "timeout": 10}]})
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        bak = path.with_name(f"settings.json.bak-gitguard-{time.strftime('%Y%m%d-%H%M%S')}")
        bak.write_text(path.read_text())
    tmp = path.with_name(path.name + f".tmp.{os.getpid()}")
    tmp.write_text(json.dumps(settings, indent=2) + "\n")
    os.replace(tmp, path)
    return "git guard: wired"


def status(path: Path = None, days: int = 7) -> str:
    path = path or _settings_path()
    try:
        wired = _installed(json.loads(path.read_text()))
    except (OSError, ValueError):
        wired = False
    n, since = 0, time.time() - days * 86400
    try:
        for line in log_path().read_text().splitlines():
            e = json.loads(line)
            if e.get("kind") == "refused" and time.mktime(time.strptime(e["ts"], "%Y-%m-%dT%H:%M:%S")) >= since:
                n += 1
    except (OSError, ValueError, KeyError):
        pass
    return (f"{'wired' if wired else 'NOT wired'}{', LIFTED now' if lifted() else ''}; "
            f"{n} refused in {days} days (log {log_path()})")


if __name__ == "__main__":
    args = sys.argv[1:]
    if args[:1] == ["install"]:
        print(install(dry="--dry-run" in args))
    elif args[:1] == ["check"]:
        print(classify(" ".join(args[1:]), os.getcwd()) or "allowed")
    elif args[:1] == ["status"]:
        print("git guard: " + status())
    else:
        out = hook()
        if out:
            print(out)
    sys.exit(0)
