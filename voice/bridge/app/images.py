"""Images an agent's turn made or pointed to, shown as thumbnails in its reply bubble.

Detection (per assistant turn, from the session's Claude Code JSONL, live and in history):
  - paths with an image extension in the reply's text (markdown images, `quoted` and plain
    paths: absolute, ~ or relative to the session cwd),
  - paths in tool inputs (Write, Read, a Bash screenshot command, MCP tool arguments),
  - paths in tool results (lowest priority: listings can be noisy),
  - image blocks a tool returned inline (base64), saved to a bounded bridge cache.
  URLs (http, https, data, file, ...) are never fetched. SVG is never shown (it is a document
  that can carry script, and macOS sips cannot rasterize it).

Serving (GET /api/sessions/{sid}/images/{token}?v=thumb|full) never takes a path from the
caller: a token is an HMAC the bridge minted when it registered a file from THAT session's
transcript. Every request checks again: realpath under the session's cwd or a temp root
(/tmp, /var/folders, the Claude scratchpad under /private/tmp), a regular file, <= 25 MB,
a real image by magic bytes, <= 40 megapixels. What is served is always re-encoded by sips
(<= 512 px thumbnails, <= 2560 px full) with metadata (EXIF, GPS, XMP, text chunks) removed.

Sessions on another Mac: the same checks run there over ssh (zsh ${p:A} realpath, size before
copy), the bytes are copied once into the local cache, then served like a local file.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import hmac
import logging
import os
import posixpath
import re
import secrets
import shlex
import stat
import struct
import time
from collections import OrderedDict, deque
from pathlib import Path

from . import procs, site, uploads

log = logging.getLogger("fleetvoice.images")

MAX_BYTES = 25 << 20
MAX_PIXELS = 40_000_000
THUMB_SIDE = 512
FULL_SIDE = 2560
SHOW = 12  # the page shows this many per reply, then a tappable "and N more"
KEEP = 48  # registered per turn at most
TEXT_SCAN = 64 << 10  # characters of one tool input string or result scanned for paths
TEMP_ROOTS = ("/tmp", "/private/tmp", "/var/folders", "/private/var/folders")
CACHE_DIR = Path(os.environ.get("FLEETVOICE_IMAGE_CACHE")
                 or site.path("image_cache_dir", Path.home() / ".agentoperator" / "bridge-image-cache"))
CACHE_MAX_BYTES = 300 << 20
CACHE_MAX_FILES = 3000
REMOTE_FRESH_S = 600  # a copied remote file is reused this long
SSH_TIMEOUT = 30.0


class ImageError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


# ---------- detection ----------------------------------------------------------------------
_EXT = r"(?:png|jpe?g|gif|webp|heic|heif|bmp|tiff?)"
_EXT_END = re.compile(r"\." + _EXT + r"$", re.I)
_URLS = re.compile(r"\b(?:https?|file|ftp|data|blob|s3|gs):\S*", re.I)
_MD_IMG = re.compile(r"!\[[^\]\n]*\]\(\s*<?([^()<>\n]+?)>?(?:\s+\"[^\"\n]*\")?\s*\)")
_QUOTED = re.compile(r"([`\"'])([^`\"'\n]{1,512}?\." + _EXT + r")\1", re.I)
_PLAIN = re.compile(r"(?<![\w/.~@%+-])((?:~|\.{1,2})?/?(?:[\w@%+.~-]+/)*[\w@%+~-][\w@%+.~-]*\." + _EXT
                    + r")(?![\w/]|\.\w)", re.I)
_TOOL_BLOCKS = ("tool_use", "server_tool_use", "mcp_tool_use")


def _is_url(s: str) -> bool:
    return bool(re.match(r"^[A-Za-z][\w+.-]*:", s.strip())) and not s.strip().startswith(("~", "/"))


def scan_text(text: str) -> list[str]:
    """Image paths named in a piece of text, in order, URLs left out."""
    text = _URLS.sub(" ", str(text or "")[:TEXT_SCAN])
    out: list[str] = []
    for m in _MD_IMG.finditer(text):
        p = m.group(1).strip()
        if _EXT_END.search(p) and not _is_url(p):
            out.append(p)
    out += [m.group(2) for m in _QUOTED.finditer(text)]
    out += [m.group(1) for m in _PLAIN.finditer(text)]
    seen: set[str] = set()
    return [p for p in out if p.strip() and not (p in seen or seen.add(p))]


def _strings(v, depth: int = 0):
    if depth > 6:
        return
    if isinstance(v, str):
        yield v
    elif isinstance(v, dict):
        for x in v.values():
            yield from _strings(x, depth + 1)
    elif isinstance(v, list):
        for x in v[:200]:
            yield from _strings(x, depth + 1)


def _input_paths(inp) -> list[str]:
    out: list[str] = []
    for s in _strings(inp):
        t = s.strip()
        whole = t.startswith(("/", "~/")) or not re.search(r"\s", t)
        if whole and t and "\n" not in t and len(t) < 1024 and _EXT_END.search(t) and not _is_url(t):
            out.append(t)  # a whole argument is a path (may contain spaces)
        out += scan_text(s)
    return out


class TurnImages:
    """Collects image references from one turn's records (fed in order). Priorities: the
    reply's text first, then tool inputs and inline images, then tool results."""

    def __init__(self):
        self.reset()

    def reset(self) -> None:
        self.paths: dict[str, int] = {}
        self.order: list[str] = []
        self.inline: deque = deque(maxlen=SHOW)
        self.tool_names: dict[str, str] = {}
        self.tools_with_path: set[str] = set()

    def _add(self, p: str, prio: int) -> None:
        if p in self.paths:
            self.paths[p] = min(self.paths[p], prio)
            return
        if len(self.order) >= 400:
            return
        self.paths[p] = prio
        self.order.append(p)

    def feed(self, rec: dict) -> None:
        try:
            self._feed(rec)
        except Exception as e:  # noqa: BLE001 - a strange record never breaks the follower
            log.debug("image scan skipped a record: %r", e)

    def _feed(self, rec: dict) -> None:
        if not isinstance(rec, dict) or rec.get("isSidechain"):
            return
        typ = rec.get("type")
        content = (rec.get("message") or {}).get("content")
        if not isinstance(content, list):
            return
        if typ == "assistant":
            for b in content:
                if not isinstance(b, dict):
                    continue
                if b.get("type") == "text":
                    for p in scan_text(b.get("text") or ""):
                        self._add(p, 0)
                elif b.get("type") in _TOOL_BLOCKS:
                    tid = str(b.get("id") or "")
                    self.tool_names[tid] = str(b.get("name") or "tool")
                    ps = _input_paths(b.get("input"))
                    if ps:
                        self.tools_with_path.add(tid)
                    for p in ps:
                        self._add(p, 1)
        elif typ == "user":
            for b in content:
                if not (isinstance(b, dict) and b.get("type") == "tool_result"):
                    continue  # images the owner pasted are theirs, not the agent's
                tid = str(b.get("tool_use_id") or "")
                c = b.get("content")
                blocks = [{"type": "text", "text": c}] if isinstance(c, str) else c if isinstance(c, list) else []
                for x in blocks:
                    if not isinstance(x, dict):
                        continue
                    if x.get("type") == "text":
                        for p in scan_text(x.get("text") or ""):
                            self._add(p, 2)
                    elif x.get("type") == "image" and tid not in self.tools_with_path:
                        src = x.get("source") or {}
                        if src.get("type") == "base64" and isinstance(src.get("data"), str):
                            self.inline.append({"data": src["data"], "tool": self.tool_names.get(tid, "tool")})

    def pop(self) -> list[dict]:
        refs = [{"raw": p, "prio": self.paths[p]} for p in sorted(self.order, key=lambda p: self.paths[p])]
        inl = [{"inline": x["data"], "tool": x["tool"], "prio": 1} for x in self.inline]
        out = [r for r in refs if r["prio"] <= 1] + inl + [r for r in refs if r["prio"] > 1]
        self.reset()
        return out

    def __bool__(self) -> bool:
        return bool(self.order or self.inline)


# ---------- sniffing and metadata -----------------------------------------------------------
_HEIF_BRANDS = {b"heic", b"heix", b"hevc", b"heim", b"heis", b"hevm", b"hevs", b"mif1", b"msf1"}


def sniff(head: bytes) -> str | None:
    """The image type from magic bytes, never the name. SVG/HTML are never images here."""
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if head.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if head[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    if head[4:8] == b"ftyp" and head[8:12] in _HEIF_BRANDS:
        return "image/heic"
    if head[:2] == b"BM" and len(head) >= 14:
        return "image/bmp"
    if head[:4] in (b"II*\x00", b"MM\x00*"):
        return "image/tiff"
    return None


_PNG_KEEP = {b"IHDR", b"PLTE", b"IDAT", b"IEND", b"tRNS", b"gAMA", b"cHRM", b"sRGB", b"iCCP", b"sBIT"}


def strip_metadata(data: bytes) -> bytes:
    """Drop EXIF/GPS, XMP, IPTC, comments (JPEG) and text/eXIf/time chunks (PNG)."""
    if data.startswith(b"\xff\xd8"):
        out = bytearray(b"\xff\xd8")
        i = 2
        while i + 4 <= len(data):
            if data[i] != 0xFF:
                raise ImageError(415, "bad JPEG")
            marker = data[i + 1]
            if marker == 0xFF:
                i += 1
                continue
            if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
                out += data[i:i + 2]
                i += 2
                continue
            n = struct.unpack(">H", data[i + 2:i + 4])[0]
            seg = data[i:i + 2 + n]
            if marker == 0xDA:  # start of scan: the rest is image data
                out += data[i:]
                return bytes(out)
            body = seg[4:]
            keep = not (0xE1 <= marker <= 0xEF or marker == 0xFE)
            if marker == 0xE2 and body.startswith(b"ICC_PROFILE"):
                keep = True
            if marker == 0xEE and body.startswith(b"Adobe"):
                keep = True
            if keep:
                out += seg
            i += 2 + n
        raise ImageError(415, "truncated JPEG")
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        out = bytearray(data[:8])
        i = 8
        while i + 8 <= len(data):
            n = struct.unpack(">I", data[i:i + 4])[0]
            kind = data[i + 4:i + 8]
            if kind in _PNG_KEEP:
                out += data[i:i + 12 + n]
            i += 12 + n
            if kind == b"IEND":
                break
        return bytes(out)
    raise ImageError(415, "unexpected output format")


# ---------- roots and paths -----------------------------------------------------------------
def _deep_enough(real: str) -> bool:
    """Never "/" or a top level folder like /Users as a root."""
    return real.startswith("/") and len([p for p in real.split("/") if p]) >= 2


def under(real: str, roots) -> bool:
    return any(real.startswith(r.rstrip("/") + "/") for r in roots if _deep_enough(r))


def local_roots(cwd: str | None, extra=()) -> list[str]:
    out = []
    for r in [cwd, *extra, *TEMP_ROOTS]:
        if r:
            real = os.path.realpath(os.path.expanduser(r))
            if _deep_enough(real) and real not in out:
                out.append(real)
    return out


def _excluded() -> list[str]:
    """The owner's own uploads (already in their bubbles) and our cache are never an agent's image."""
    return [os.path.realpath(uploads.UPLOAD_ROOT), os.path.realpath(CACHE_DIR)]


def resolve_ref(raw: str, cwd: str | None, home: str | None) -> str | None:
    p = str(raw or "").strip().strip("\"'`").strip()
    if not p or "\x00" in p or "\n" in p or "\t" in p or _is_url(p) or not _EXT_END.search(p):
        return None
    if p.startswith("~/"):
        if not home:
            return None
        p = home.rstrip("/") + p[1:]
    elif p.startswith("~"):
        return None  # ~otheruser
    elif not p.startswith("/"):
        if not cwd:
            return None
        p = cwd.rstrip("/") + "/" + p
    return posixpath.normpath(p)


def validate_local(path: str, roots: list[str], exclude: list[str] | None = None, read_all: bool = False) -> dict:
    """Every rule for a file on this Mac; raises ImageError. Returns {real, mime, size, mtime_ns}
    (and "data" with read_all). The file is opened without following a last symlink and checked
    through that open handle, so a swap after the realpath check is caught."""
    real = os.path.realpath(path)
    if not under(real, roots) or under(real, exclude if exclude is not None else _excluded()):
        raise ImageError(404, "not an image this session made")
    try:
        fd = os.open(real, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    except OSError:
        raise ImageError(404, "missing")
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ImageError(404, "not a regular file")
        if st.st_size <= 0 or st.st_size > MAX_BYTES:
            raise ImageError(413, "image is larger than 25 MB")
        if os.path.realpath(path) != real:
            raise ImageError(404, "changed while checking")
        with os.fdopen(os.dup(fd), "rb") as f:
            data = f.read(MAX_BYTES + 1) if read_all else f.read(32)
    finally:
        os.close(fd)
    if len(data) > MAX_BYTES:
        raise ImageError(413, "image is larger than 25 MB")
    mime = sniff(data[:32])
    if not mime:
        raise ImageError(415, "not an image")
    out = {"real": real, "mime": mime, "size": st.st_size, "mtime_ns": st.st_mtime_ns}
    if read_all:
        out["data"] = data
    return out


# ---------- registry ------------------------------------------------------------------------
class Registry:
    """session id -> token -> entry. Bounded (sessions and entries are least recently used)."""

    def __init__(self, max_sessions: int = 64, per_session: int = 600):
        self.secret = secrets.token_bytes(32)
        self.max_sessions = max_sessions
        self.per_session = per_session
        self.by_sid: OrderedDict[str, OrderedDict[str, dict]] = OrderedDict()

    def token(self, sid: str, key: str) -> str:
        d = hmac.new(self.secret, f"{sid}\x00{key}".encode(), hashlib.sha256).digest()
        return base64.urlsafe_b64encode(d[:18]).decode().rstrip("=")

    def add(self, sid: str, entry: dict) -> str:
        tok = self.token(sid, f"{entry.get('machine') or ''}\x00{entry['kind']}\x00{entry['path']}")
        m = self.by_sid.get(sid)
        if m is None:
            m = self.by_sid[sid] = OrderedDict()
        self.by_sid.move_to_end(sid)
        m[tok] = entry
        m.move_to_end(tok)
        while len(m) > self.per_session:
            m.popitem(last=False)
        while len(self.by_sid) > self.max_sessions:
            self.by_sid.popitem(last=False)
        return tok

    def get(self, sid: str, token: str) -> dict | None:
        if not re.fullmatch(r"[A-Za-z0-9_-]{16,64}", token or ""):
            return None
        return (self.by_sid.get(sid) or {}).get(token)


REGISTRY = Registry()


def _image_row(sid: str, tok: str, entry: dict) -> dict:
    base = f"api/sessions/{sid}/images/{tok}"
    row = {"token": tok, "name": entry["name"], "path": entry.get("display"), "thumb": base + "?v=thumb",
           "full": base + "?v=full"}
    if entry.get("machine"):
        row["machine"] = entry["machine"]
    return row


# ---------- cache ---------------------------------------------------------------------------
_last_prune = 0.0


def _cache(sub: str) -> Path:
    d = CACHE_DIR / sub
    d.mkdir(parents=True, exist_ok=True)
    return d


def prune_cache(force: bool = False) -> None:
    """Oldest files first until under CACHE_MAX_BYTES and CACHE_MAX_FILES."""
    global _last_prune
    now = time.time()
    if not force and now - _last_prune < 30:
        return
    _last_prune = now
    files = []
    for sub in ("inline", "remote", "src", "out"):
        d = CACHE_DIR / sub
        if not d.is_dir():
            continue
        for e in os.scandir(d):
            try:
                st = e.stat(follow_symlinks=False)
            except OSError:
                continue
            if stat.S_ISREG(st.st_mode):
                files.append((st.st_mtime, st.st_size, e.path))
            elif not stat.S_ISDIR(st.st_mode):
                os.unlink(e.path)  # nothing but files we wrote belongs here
    files.sort()
    total = sum(f[1] for f in files)
    while files and (total > CACHE_MAX_BYTES or len(files) > CACHE_MAX_FILES):
        _, size, p = files.pop(0)
        try:
            os.unlink(p)
        except OSError:
            pass
        total -= size


def _write_atomic(path: Path, data: bytes) -> None:
    tmp = path.with_name(path.name + f".{secrets.token_hex(4)}.part")
    tmp.write_bytes(data)
    os.replace(tmp, path)


def save_inline(b64: str) -> dict | None:
    """An image a tool returned inline: decoded, checked, kept in the cache by its hash."""
    if not isinstance(b64, str) or len(b64) > (MAX_BYTES * 4) // 3 + 8:
        return None
    try:
        data = base64.b64decode(b64, validate=False)
    except (binascii.Error, ValueError):
        return None
    mime = sniff(data[:32])
    if not mime or not data or len(data) > MAX_BYTES:
        return None
    h = hashlib.sha256(data).hexdigest()[:32]
    p = _cache("inline") / f"{h}.{mime.split('/')[1]}"
    if not p.exists():
        _write_atomic(p, data)
        prune_cache()
    return {"real": str(p), "mime": mime, "size": len(data)}


# ---------- contexts ------------------------------------------------------------------------
def ctx_local(sid: str, cwd: str | None) -> dict:
    return {"sid": sid, "cwd": cwd, "home": str(Path.home()), "machine": None, "target": None}


def ctx_remote(sid: str, info: dict) -> dict:
    return {"sid": sid, "cwd": info.get("cwd"), "home": info.get("home"), "machine": info.get("machine"),
            "target": info.get("target")}


def ctx_of_session(session) -> dict:
    target = getattr(session, "remote_target", None)
    sid = session.session_id
    if target:
        info = (getattr(session.mgr, "remote_index", None) or {}).get(sid) or {}
        return {"sid": sid, "cwd": session.cwd, "home": info.get("home"),
                "machine": getattr(session, "machine", None) or info.get("machine"), "target": target}
    return ctx_local(sid, session.cwd)


# ---------- resolving and registering -------------------------------------------------------
async def _ssh_bytes(target: str, script: str, timeout: float = SSH_TIMEOUT) -> tuple[int, bytes]:
    """Run a script on another Mac (the bridge's ssh options); raw stdout. Tests replace this."""
    from . import remote as remote_mod
    try:
        p = await asyncio.create_subprocess_exec(*remote_mod.ssh_argv(target, script,
                                                                      remote_mod.remote_deadline(timeout)),
                                                 stdin=asyncio.subprocess.DEVNULL,
                                                 stdout=asyncio.subprocess.PIPE,
                                                 stderr=asyncio.subprocess.DEVNULL)
    except OSError:
        return 1, b""
    try:
        out, _ = await procs.communicate(p, timeout)  # killed and reaped on a timeout or cancel
    except asyncio.TimeoutError:
        return 124, b""
    return p.returncode or 0, out


def _remote_roots(ctx: dict) -> list[str]:
    return [r for r in [ctx.get("cwd"), *TEMP_ROOTS] if r and "\n" not in r and "\t" not in r]


def check_script(paths: list[str], roots: list[str]) -> str:
    """zsh, run on the other Mac: each root's realpath, then each path's realpath, size and
    first bytes (for files that exist as regular files)."""
    q = " ".join(shlex.quote(p) for p in paths)
    rq = " ".join(shlex.quote(r) for r in roots)
    return ("T=$'\\t'; "
            f"for d in {rq}; do print -r -- \"@@R${{T}}$d${{T}}${{d:A}}\"; done; "
            f"for p in {q}; do r=${{p:A}}; "
            "if [[ -f $r ]]; then s=$(wc -c < \"$r\" | tr -d ' '); "
            "h=$(head -c 32 \"$r\" | od -An -tx1 | tr -d ' \\n'); "
            "print -r -- \"@@F${T}$p${T}$r${T}$s${T}$h\"; "
            "else print -r -- \"@@F${T}$p${T}-\"; fi; done")


def fetch_script(path: str, roots: list[str], cap: int = MAX_BYTES) -> str:
    """zsh, run on the other Mac: realpath, inside a root, a regular file, size <= cap (checked
    before anything is copied), then a header line and the bytes."""
    rq = " ".join(shlex.quote(r) for r in roots)
    return ("T=$'\\t'; "
            f"p={shlex.quote(path)}; r=${{p:A}}; ok=0; "
            f"for d in {rq}; do d=${{d:A}}; if [[ $d != / && $r == \"$d\"/* ]]; then ok=1; fi; done; "
            "if [[ $ok != 1 ]]; then print -r -- \"@@ERR${T}outside\"; exit 0; fi; "
            "if [[ ! -f $r ]]; then print -r -- \"@@ERR${T}missing\"; exit 0; fi; "
            "s=$(wc -c < \"$r\" | tr -d ' '); "
            f"if (( s <= 0 || s > {int(cap)} )); then print -r -- \"@@ERR${{T}}size${{T}}$s\"; exit 0; fi; "
            f"print -r -- \"@@OK${{T}}$r${{T}}$s\"; head -c {int(cap)} \"$r\"")


async def _remote_check(ctx: dict, paths: list[str]) -> dict[str, dict]:
    """{path: {real, mime, size, roots}} for the paths that pass every rule on the other Mac."""
    if not paths or not ctx.get("target"):
        return {}
    roots = _remote_roots(ctx)
    rc, out = await _ssh_bytes(ctx["target"], check_script(paths, roots), timeout=15)
    text = out.decode("utf-8", "replace")
    real_roots: list[str] = []
    found: dict[str, dict] = {}
    for line in text.splitlines():
        parts = line.split("\t")
        if parts[0] == "@@R" and len(parts) == 3 and _deep_enough(parts[2]):
            real_roots.append(parts[2])
        elif parts[0] == "@@F" and len(parts) == 5:
            _, p, real, size, head = parts
            try:
                n = int(size)
                mime = sniff(bytes.fromhex(head))
            except ValueError:
                continue
            if mime and 0 < n <= MAX_BYTES and under(real, real_roots):
                found[p] = {"real": real, "mime": mime, "size": n, "roots": list(real_roots)}
    if rc != 0 and not found:
        log.info("image check on %s failed (exit %s)", ctx.get("machine"), rc)
    return found


async def resolve_groups(ctx: dict, groups: list[list[dict]]) -> list[list[dict]]:
    """Each turn's refs -> the page's image rows, registered under ctx["sid"]. One ssh call in
    all for a session on another Mac."""
    sid = ctx["sid"]
    remote = bool(ctx.get("target"))
    resolved: list[list[tuple]] = []  # per group: ("path", abs) | ("inline", data, tool)
    want: list[str] = []
    for refs in groups:
        g = []
        for r in refs:
            if "inline" in r:
                g.append(("inline", r["inline"], r.get("tool") or "tool"))
                continue
            p = resolve_ref(r["raw"], ctx.get("cwd"), ctx.get("home"))
            if p:
                g.append(("path", p))
                if remote and p not in want:
                    want.append(p)
        resolved.append(g)
    checked = await _remote_check(ctx, want[:400]) if remote else {}
    roots = local_roots(ctx.get("cwd")) if not remote else []
    excl = _excluded()

    def build() -> list[list[dict]]:
        out = []
        for g in resolved:
            rows: list[dict] = []
            seen: set[str] = set()
            n_inline = 0
            for item in g:
                if len(rows) >= KEEP:
                    break
                if item[0] == "inline":
                    info = save_inline(item[1])
                    if not info or info["real"] in seen:
                        continue
                    n_inline += 1
                    entry = {"kind": "inline", "path": info["real"], "display": None,
                             "name": f"{item[2]} image {n_inline}", "mime": info["mime"], "machine": None}
                elif remote:
                    info = checked.get(item[1])
                    if not info or info["real"] in seen:
                        continue
                    entry = {"kind": "remote", "path": info["real"], "display": info["real"],
                             "name": posixpath.basename(info["real"]), "mime": info["mime"],
                             "machine": ctx.get("machine"), "target": ctx["target"], "roots": info["roots"]}
                else:
                    try:
                        info = validate_local(item[1], roots, excl)
                    except (ImageError, OSError):
                        continue
                    if info["real"] in seen:
                        continue
                    entry = {"kind": "local", "path": info["real"], "display": info["real"],
                             "name": os.path.basename(info["real"]), "mime": info["mime"], "machine": None,
                             "roots": roots}
                seen.add(entry["path"])
                tok = REGISTRY.add(sid, entry)
                rows.append(_image_row(sid, tok, entry))
            out.append(rows)
        return out

    return await asyncio.to_thread(build)


_tasks: set[asyncio.Task] = set()


def publish(session, turn_id: str, refs: list[dict]) -> None:
    """Live: after a turn ended on the page, its images follow as one "images" event."""
    if not refs or not turn_id:
        return
    try:
        ctx = ctx_of_session(session)
        mgr = session.mgr
    except Exception:  # noqa: BLE001
        return

    async def run():
        try:
            rows = (await resolve_groups(ctx, [refs]))[0]
            if rows:
                mgr.broadcast(ctx["sid"], {"type": "images", "turn_id": turn_id, "images": rows})
        except Exception as e:  # noqa: BLE001
            log.warning("images for %s %s: %r", ctx["sid"], turn_id, e)

    try:
        t = asyncio.get_running_loop().create_task(run())
    except RuntimeError:
        return
    _tasks.add(t)
    t.add_done_callback(_tasks.discard)


# ---------- history -------------------------------------------------------------------------
def _records_back(path: Path, earliest: str | None, max_extra: int = 3000) -> list[dict]:
    """Records from the end back to the prompt that started the turn of `earliest`
    (chronological order)."""
    import json

    from .transcript import _iter_lines_reverse, parse_record
    out: list[dict] = []
    extra = 0
    for line in _iter_lines_reverse(path):
        try:
            rec = json.loads(line)
        except (json.JSONDecodeError, UnicodeDecodeError):
            continue
        if not isinstance(rec, dict):
            continue
        out.append(rec)
        ts = rec.get("timestamp")
        if earliest and isinstance(ts, str) and ts < earliest:
            item = parse_record(rec)
            if item and item["role"] == "user":
                break
            extra += 1
            if extra > max_extra:
                break
    out.reverse()
    return out


def history_turns(records: list[dict]) -> list[dict]:
    """[{anchor, first, last, refs}] per turn: anchor is the timestamp read_transcript gives the
    turn's last reply item (the first record of its last message)."""
    from .transcript import is_compact_summary, parse_record
    turns: list[dict] = []
    cur = None
    col = TurnImages()

    def close():
        nonlocal cur
        if cur is not None and cur["anchor"]:
            refs = col.pop()
            if refs:
                cur["refs"] = refs
                turns.append(cur)
        col.reset()
        cur = None

    for rec in records:
        typ = rec.get("type")
        if typ == "system" and rec.get("subtype") == "turn_duration":
            close()
            continue
        if typ == "user" and not rec.get("isSidechain") and not is_compact_summary(rec):
            item = parse_record(rec)
            if item and item["role"] == "user":
                close()
                continue
        if typ not in ("user", "assistant") or rec.get("isSidechain"):
            continue
        if cur is None:
            cur = {"anchor": None, "mid": None, "first": rec.get("timestamp"), "last": None}
        col.feed(rec)
        cur["last"] = rec.get("timestamp") or cur["last"]
        item = parse_record(rec)
        if item and item["role"] == "assistant":
            if item["mid"] is None or item["mid"] != cur["mid"]:
                cur["mid"] = item["mid"]
                cur["anchor"] = item["ts"]
    close()
    return turns


async def annotate_history(items: list[dict], path: Path, ctx: dict) -> list[dict]:
    """Add "images" to the reply items of /transcript (in place) for turns that made or showed
    images. Never raises: history without images beats no history."""
    try:
        asst = [i for i in items if i.get("role") == "assistant"]
        if not asst:
            return items
        earliest = min((i.get("ts") or "") for i in items if i.get("ts")) if any(i.get("ts") for i in items) else None
        records = await asyncio.to_thread(_records_back, path, earliest)
        turns = history_turns(records)
        if not turns:
            return items
        rows = await resolve_groups(ctx, [t["refs"] for t in turns])
        for t, imgs in zip(turns, rows):
            if not imgs:
                continue
            target = None
            for it in reversed(items):
                if it.get("role") == "assistant" and it.get("ts") == t["anchor"]:
                    target = it
                    break
            if target is None:  # fall back to the last reply inside the turn's time span
                for it in reversed(items):
                    ts = it.get("ts") or ""
                    if it.get("role") == "assistant" and t["first"] and t["first"] <= ts <= (t["last"] or ts):
                        target = it
                        break
            if target is not None:
                target["images"] = (target.get("images") or []) + imgs
    except Exception as e:  # noqa: BLE001
        log.warning("history images for %s: %r", ctx.get("sid"), e)
    return items


# ---------- serving -------------------------------------------------------------------------
_sips_slots = asyncio.Semaphore(2)


async def _source(entry: dict) -> tuple[Path, str]:
    """A file of our own to encode from, every rule checked again now. A file on this Mac is
    copied through the checked handle first, so sips never reads a path that could change."""
    kind = entry["kind"]
    if kind == "local":
        info = await asyncio.to_thread(validate_local, entry["path"], entry["roots"], None, True)
        key = hashlib.sha256(f"{info['real']}\x00{info['mtime_ns']}\x00{info['size']}".encode()).hexdigest()[:32]
        p = _cache("src") / f"{key}.{info['mime'].split('/')[1]}"
        if not p.exists():
            await asyncio.to_thread(_write_atomic, p, info["data"])
            prune_cache()
        return p, info["mime"]
    if kind == "inline":
        real = os.path.realpath(entry["path"])
        if not under(real, [os.path.realpath(CACHE_DIR / "inline")]) or not os.path.isfile(real):
            raise ImageError(404, "gone from the cache")
        with open(real, "rb") as f:
            mime = sniff(f.read(32))
        if not mime:
            raise ImageError(415, "not an image")
        return Path(real), mime
    if kind == "remote":
        return await _fetch_remote(entry)
    raise ImageError(404, "unknown")


async def _fetch_remote(entry: dict) -> tuple[Path, str]:
    key = hashlib.sha256(f"{entry['machine']}\x00{entry['path']}".encode()).hexdigest()[:32]
    d = _cache("remote")
    for old in d.glob(f"{key}.*"):
        if not old.name.endswith(".part") and time.time() - old.stat().st_mtime < REMOTE_FRESH_S:
            with open(old, "rb") as f:
                mime = sniff(f.read(32))
            if mime:
                return old, mime
    rc, out = await _ssh_bytes(entry["target"], fetch_script(entry["path"], entry["roots"]))
    nl = out.find(b"\n")
    head = out[:nl].decode("utf-8", "replace").split("\t") if nl >= 0 else []
    if not head or head[0] != "@@OK" or len(head) != 3:
        if head and head[0] == "@@ERR":
            status = 413 if head[1:2] == ["size"] else 404
            raise ImageError(status, f"image on {entry['machine']} {head[1] if len(head) > 1 else 'refused'}")
        raise ImageError(502, f"Image on {entry['machine']} could not be loaded")
    real, size = head[1], head[2]
    data = out[nl + 1:]
    if real != entry["path"] or not under(real, entry["roots"]) or not size.isdigit() \
            or int(size) != len(data) or len(data) > MAX_BYTES:
        raise ImageError(502, f"Image on {entry['machine']} could not be loaded")
    mime = sniff(data[:32])
    if not mime:
        raise ImageError(415, "not an image")
    p = d / f"{key}.{mime.split('/')[1]}"
    await asyncio.to_thread(_write_atomic, p, data)
    prune_cache()
    return p, mime


async def render(entry: dict, variant: str) -> tuple[bytes, str]:
    src, mime = await _source(entry)
    st = src.stat()
    side = THUMB_SIDE if variant == "thumb" else FULL_SIDE
    fmt = "png" if mime in ("image/png", "image/gif", "image/webp") else "jpeg"
    key = hashlib.sha256(f"{src}\x00{st.st_mtime_ns}\x00{st.st_size}\x00{side}".encode()).hexdigest()[:32]
    out = _cache("out") / f"{key}.{'png' if fmt == 'png' else 'jpg'}"
    ctype = "image/png" if fmt == "png" else "image/jpeg"
    if out.exists():
        return await asyncio.to_thread(out.read_bytes), ctype
    async with _sips_slots:
        size = await uploads.image_size(src)
        if not size:
            raise ImageError(415, "not a readable image")
        if size[0] * size[1] > MAX_PIXELS:
            raise ImageError(413, "image has too many pixels")
        tmp = out.with_name(f"{key}.{secrets.token_hex(4)}.part.{'png' if fmt == 'png' else 'jpg'}")
        args = ["-s", "format", fmt]
        if fmt == "jpeg":
            args += ["-s", "formatOptions", "82"]
        if max(size) > side:
            args += ["-Z", str(side)]
        rc, msg = await uploads._sips(*args, str(src), "--out", str(tmp))
    try:
        if rc != 0 or not tmp.exists():
            raise ImageError(415, "could not convert the image")
        data = strip_metadata(await asyncio.to_thread(tmp.read_bytes))
    finally:
        tmp.unlink(missing_ok=True)
    if sniff(data[:32]) != ctype:
        raise ImageError(415, "could not convert the image")
    await asyncio.to_thread(_write_atomic, out, data)
    prune_cache()
    return data, ctype


async def serve(sid: str, token: str, variant: str = "thumb"):
    """The HTTP answer for GET /api/sessions/{sid}/images/{token}."""
    from fastapi.responses import JSONResponse, Response
    hdr = {"X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox"}
    entry = REGISTRY.get(sid, token)
    if entry is None:
        return JSONResponse({"detail": "unknown image"}, status_code=404, headers=hdr)
    try:
        data, ctype = await render(entry, "full" if variant == "full" else "thumb")
    except ImageError as e:
        body = {"detail": str(e)}
        if entry.get("machine"):
            body["machine"] = entry["machine"]
        return JSONResponse(body, status_code=e.status, headers=hdr)
    except OSError as e:
        log.warning("image %s: %r", token, e)
        return JSONResponse({"detail": "could not read the image"}, status_code=404, headers=hdr)
    return Response(content=data, media_type=ctype,
                    headers={**hdr, "Cache-Control": "private, max-age=3600", "Content-Disposition": "inline"})
