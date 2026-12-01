#!/usr/bin/env python3
"""Fail if the tree holds personal data or anything shaped like a secret.

Usage: scripts/scan-personal.py [--words FILE] [ROOT]

Checks every text file (skipping .git, vendor and node_modules) for:
  - personal terms: one per line in a word file kept OUTSIDE the repo
    (default ~/.agentoperator/scrub-words.txt, or $AO_SCRUB_WORDS, or --words FILE).
    Each term is matched case-insensitively, not inside a longer word.
  - email addresses, except placeholder domains (example.com and friends)
  - Tailscale tailnet names (tail<hex>.ts.net) and tailnet IPs (100.64.0.0/10)
  - Apple team ids and device UDIDs: a team id after a team id key, and ANY standalone
    10-character uppercase letters-and-digits token anywhere (the shape of an Apple team id
    or signing identity, as in "Apple Development: Name (ABCDE12345)"). Known placeholders
    (ABCDE12345, TEAM000001, ...), hex bytes that spell printable ASCII (BLE values) and
    Feedback Assistant ids (FB + 8 digits) are a hit of their own ("feedback-id"). In a binary's raw text
    runs the token counts only in brackets or after an identity word (team, Apple, ...).
  - key-shaped strings (API keys, tokens, private key bodies, JWTs)
  - random-looking UUIDs (the shape of a real Claude session id) unless they are a known
    vendor constant (BLE services, the WebSocket GUID) listed in UUID_OK; test ids must look
    made up (a repeated or zero-filled group, "aaaa-4bbb", "123456", ...)
  - home folders other than placeholder names (/Users/alex, /Users/you ...)

Binary files are not skipped. Each one is decoded where the format allows (binary and XML
plists, PNG text and EXIF chunks, JPEG EXIF/XMP/comment segments) and, for every binary, the
readable text runs (ASCII and UTF-16) are pulled out; all of that text gets the same checks.
Files that cannot be inspected at all are flagged so a person looks at them:
  - signed or encrypted archives (Apple Encrypted Archive "AEA1": a signed .shortcut, ...)
  - provisioning profiles, certificates and key stores (.mobileprovision, .p12, .cer, ...)
  - zip archives (their member names are still scanned)
A binary that has been looked at and is fine can be listed, one path per line, in
scripts/scan-binaries-reviewed.txt with its sha256 ("<sha256>  <path>"); a changed file
is flagged again.

Prints file:line: kind: excerpt for each hit (secrets are masked) and exits 1 on any hit.
For binaries the line is 0 and the kind starts with "binary-".
LICENSE and THIRD-PARTY-NOTICES are exempt from the personal word list (copyright lines).
"""
import hashlib
import os
import plistlib
import re
import struct
import subprocess
import sys
import zipfile
import zlib
from pathlib import Path

SKIP_DIRS = {".git", "vendor", "node_modules"}
WORD_EXEMPT = {"LICENSE", "THIRD-PARTY-NOTICES"}

PLACEHOLDER_MAIL = re.compile(
    r"@(example\.(com|org|net)|users\.noreply\.github\.com|anthropic\.com|github\.com|"
    r"[a-z]\.(co|com)|localhost)$", re.I)
EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}")
# In text pulled out of a binary, random bytes often look like a short address: ask for more.
EMAIL_BIN = re.compile(r"[A-Za-z0-9._%+-]{2,}@[a-z0-9-]{2,}(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b")
HOMES_OK = {"alex", "sam", "jo", "kim", "lee", "you", "me", "x", "u", "sample", "example", "user", "owner", "name",
            "demo", "runner", "shared", "someone", "h"}
CHECKS = [
    ("tailnet", re.compile(r"\btail[0-9a-f]{5,}\b", re.I)),
    ("tailnet-ip", re.compile(r"(?<![\d.])100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(?!0\.\d)\d{1,3}\.\d{1,3}(?![\d.])")),
    ("team-id", re.compile(r"(DEVELOPMENT_TEAM\s*=\s*\"?|team_?id\"?\s*[:=]\s*\"|TeamIdentifier\W{0,40})(?!ABCDE12345|TEAM0)[A-Z0-9]{10}\b", re.I)),
    ("udid", re.compile(r"\b(?!0{8})[0-9A-F]{8}-[0-9A-F]{16}\b")),
    ("anthropic-key", re.compile(r"sk-ant-[A-Za-z0-9_-]{16,}")),
    ("openai-key", re.compile(r"\bsk-[A-Za-z0-9]{32,}")),
    ("aws-key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("github-token", re.compile(r"\b(ghp|gho|ghs|ghu)_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}")),
    ("slack-token", re.compile(r"\bxox[abprs]-[A-Za-z0-9-]{10,}")),
    ("google-key", re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b")),
    ("tailscale-key", re.compile(r"\btskey-[A-Za-z0-9-]{10,}")),
    ("stripe-key", re.compile(r"\b[sr]k_live_[A-Za-z0-9]{10,}")),
    ("jwt", re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}")),
    ("bot-token", re.compile(r"\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b")),
]
# Any standalone 10-character token of uppercase letters and digits with both in it.
APPLE_ID = re.compile(r"(?<![A-Za-z0-9_])(?=[A-Z0-9]*[0-9])(?=[A-Z0-9]*[A-Z])[A-Z0-9]{10}(?![A-Za-z0-9_])")
APPLE_CTX = re.compile(r"team|identifier|apple|developer|distribution|OU=", re.I)
APPLE_ID_OK = {"ABCDE12345", "TEAM000001", "B00EXAMPLE", "KEY1234567", "CFGKEY0001"}


FEEDBACK_ID = re.compile(r"\bFB\d{7,9}\b")
UUID = re.compile(r"\b[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\b")
# Published vendor constants: whole UUIDs, or the shared tail of a vendor's family.
UUID_OK = {"258EAFA5-E914-47DA-95CA-C5AB0DC85B11", "89A8591D-BB19-485B-9F59-58492BC33E24",
           "894C8042-E841-461C-A5C9-5A73D25DB08E", "8D53DC1D-1DB7-4CD3-868B-8A527460AA84",
           "DA2E7828-FBCE-4E01-AE9E-261174997C48", "0F0E0D0C-0B0A-0908-0706-050403020100"}
UUID_OK_TAILS = ("-0002A5D5C51B", "-0800200C9A66", "-D104768A1214", "-874B72CFC984", "-00805F9B34FB",
                 "-E50E24DCCA9E", "-346EAC492E92", "-506954696D65", "-960CEBF8B91E")


def _uuid_ok(u):
    u = u.upper()
    if u in UUID_OK or u.endswith(UUID_OK_TAILS):
        return True
    groups = u.split("-")
    if "0000" in u or any(len(set(g)) == 1 for g in groups):
        return True  # zero-filled or repeated: a made-up test id
    return any(seq in u.replace("-", "") for seq in ("ABCDEF", "123456", "AAAA4BBB"))


def _apple_id_ok(tok):
    if tok in APPLE_ID_OK or FEEDBACK_ID.fullmatch(tok):
        return True  # a Feedback id is reported as its own kind
    if re.fullmatch(r"[0-9A-F]{10}", tok):  # hex bytes: fine when they spell printable ASCII
        return all(0x20 <= c < 0x7f for c in bytes.fromhex(tok))
    return False


PEM = re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")
B64_LINE = re.compile(r"^[A-Za-z0-9+/=]{40,}$")
HOME = re.compile(r"/Users/([A-Za-z0-9_-]+)")


def load_words(path):
    try:
        lines = Path(path).expanduser().read_text().splitlines()
    except OSError:
        sys.exit(f"scan-personal: no word list at {path} (it lives outside the repo; see --help)")
    words = [w.strip() for w in lines if w.strip() and not w.strip().startswith("#")]
    if not words:
        return None
    alts = "|".join(re.escape(w) for w in sorted(words, key=len, reverse=True))
    # Not inside a longer word: no letter before, no lowercase letter after (a plural s is fine).
    return re.compile(r"(?<![A-Za-z])(" + alts + r")(?![a-rt-z])", re.I)


OPAQUE_EXT = {".mobileprovision", ".provisionprofile", ".p12", ".pfx", ".cer", ".der", ".keychain", ".keychain-db",
              ".jks", ".keystore", ".pem", ".key", ".shortcut", ".aea", ".ipa", ".xcarchive", ".dmg", ".pkg"}
REVIEWED = "scripts/scan-binaries-reviewed.txt"


def reviewed(root):
    """{relative path: sha256} of binaries a person has looked at."""
    out = {}
    try:
        for line in (Path(root) / REVIEWED).read_text().splitlines():
            parts = line.split()
            if len(parts) == 2 and not line.startswith("#"):
                out[parts[1]] = parts[0]
    except OSError:
        pass
    return out


def _plist_strings(obj):
    if isinstance(obj, dict):
        for k, v in obj.items():
            if isinstance(v, (str, int, float)):
                yield f"{k}: {v}"  # key and value on one line, so "TeamIdentifier: X" is checked
            else:
                yield str(k)
                yield from _plist_strings(v)
    elif isinstance(obj, (list, tuple)):
        for v in obj:
            yield from _plist_strings(v)
    elif isinstance(obj, bytes):
        try:
            inner = plistlib.loads(obj)  # nested archives (NSKeyedArchiver, Shortcuts)
            yield from _plist_strings(inner)
        except Exception:
            yield obj.decode("latin-1", "replace")
    elif obj is not None:
        yield str(obj)


def _png_text(b):
    """tEXt, iTXt, zTXt and eXIf chunk contents of a PNG."""
    i = 8
    while i + 8 <= len(b):
        n, kind = struct.unpack(">I4s", b[i:i + 8])
        data = b[i + 8:i + 8 + n]
        if kind in (b"tEXt", b"iTXt", b"eXIf"):
            yield data.decode("latin-1", "replace")
        elif kind == b"zTXt":
            try:
                key, _, rest = data.partition(b"\0")
                yield key.decode("latin-1") + " " + zlib.decompress(rest[1:]).decode("latin-1", "replace")
            except Exception:
                pass
        i += 12 + n


def _jpeg_text(b):
    """APP1 (EXIF, XMP), APP13 (IPTC) and COM segments of a JPEG."""
    i = 2
    while i + 4 <= len(b) and b[i] == 0xFF:
        marker = b[i + 1]
        if marker in (0xD9, 0xDA):
            break
        n = struct.unpack(">H", b[i + 2:i + 4])[0]
        if marker in (0xE1, 0xED, 0xFE):
            yield b[i + 4:i + 2 + n].decode("latin-1", "replace")
        i += 2 + n


RUNS = re.compile(rb"[\x20-\x7e]{5,}")
RUNS16 = re.compile(rb"(?:[\x20-\x7e]\x00){5,}")


def binary_text(b, name):
    """(texts, opaque reason or None) for a binary file."""
    texts, why = [], None
    ext = Path(name).suffix.lower()
    if b[:4] == b"AEA1":
        why = "signed or encrypted archive (AEA1); its contents cannot be checked"
    elif ext in OPAQUE_EXT:
        why = f"{ext} files can carry identities, keys or signatures; check by hand"
    if b[:6] == b"bplist" or (ext == ".plist" and b.lstrip()[:5] == b"<?xml"):
        try:
            texts += list(_plist_strings(plistlib.loads(b)))
        except Exception:
            pass
    if b[:8] == b"\x89PNG\r\n\x1a\n":
        texts += list(_png_text(b))
    if b[:2] == b"\xff\xd8":
        texts += list(_jpeg_text(b))
    if b[:4] == b"PK\x03\x04":
        try:
            import io
            with zipfile.ZipFile(io.BytesIO(b)) as z:
                texts += z.namelist()
            why = why or "zip archive; its member files are not checked"
        except Exception:
            pass
    texts += [m.group(0).decode("ascii") for m in RUNS.finditer(b)]
    texts += [m.group(0).decode("utf-16-le") for m in RUNS16.finditer(b)]
    return texts, why


def mask(s):
    return s[:6] + "..." if len(s) > 8 else "..."


def check_text(text, words, fn, binary=False):
    """[(line, kind, shown)] for one file's text."""
    hits = []
    email = EMAIL_BIN if binary else EMAIL
    lines = text.splitlines()
    for i, line in enumerate(lines, 1):
        if words is not None and fn not in WORD_EXEMPT:
            for m in words.finditer(line):
                hits.append((i, "personal", m.group(0)))
        for m in email.finditer(line):
            if not PLACEHOLDER_MAIL.search(m.group(0)) and not m.group(0).startswith("git@"):
                hits.append((i, "email", m.group(0)))
        for kind, rx in CHECKS:
            for m in rx.finditer(line):
                shown = m.group(0) if kind in ("tailnet", "tailnet-ip", "team-id", "udid") else mask(m.group(0))
                hits.append((i, kind, shown))
        for m in APPLE_ID.finditer(line):
            # In a binary's raw text runs random bytes make this shape too (audio, models), so
            # there it counts only in an identity context: in brackets, or after team,
            # identifier, Apple, developer, distribution or OU=.
            if binary and not (line[m.start() - 1:m.start()] == "(" and line[m.end():m.end() + 1] == ")"
                               or APPLE_CTX.search(line[max(0, m.start() - 40):m.start()])):
                continue
            if not _apple_id_ok(m.group(0)):
                hits.append((i, "apple-id", m.group(0)))
        if not binary:
            for m in FEEDBACK_ID.finditer(line):
                hits.append((i, "feedback-id", m.group(0)))
            for m in UUID.finditer(line):
                if not _uuid_ok(m.group(0)):
                    hits.append((i, "uuid", m.group(0)))
        for m in HOME.finditer(line):
            if m.group(1).lower() not in HOMES_OK:
                hits.append((i, "home-folder", m.group(0)))
        if PEM.search(line) and i < len(lines) and B64_LINE.match(lines[i].strip()):
            hits.append((i, "private-key", "PEM block with key material"))
    return hits


def files(root):
    """Every file git would publish (tracked, plus untracked ones not ignored); without git,
    every file under root except SKIP_DIRS."""
    try:
        out = subprocess.run(["git", "-C", str(root), "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
                             capture_output=True, timeout=60, check=True).stdout
        names = sorted({x for x in out.decode("utf-8", "surrogateescape").split("\0") if x})
        return [Path(root) / x for x in names if (Path(root) / x).is_file()]
    except (OSError, subprocess.SubprocessError):
        found = []
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
            found += [Path(dirpath) / fn for fn in filenames]
        return found


def scan(root, words):
    hits = []
    ok_bins = reviewed(root)
    for p in files(root):
        if any(part in SKIP_DIRS for part in p.relative_to(root).parts):
            continue
        fn = p.name
        try:
            b = p.read_bytes()
        except OSError:
            continue
        text = None
        if not (b"\0" in b[:8192] or b[:4] == b"AEA1" or b[:6] == b"bplist"):
            try:
                text = b.decode("utf-8")
            except UnicodeDecodeError:
                pass  # not UTF-8 text: checked as a binary
        rel = p.relative_to(root)
        if text is None:
            if words is not None:
                for m in words.finditer(str(rel)):
                    hits.append((rel, 0, "personal-path", m.group(0)))
            if ok_bins.get(str(rel)) == hashlib.sha256(b).hexdigest():
                continue
            texts, why = binary_text(b, fn)
            if why:
                hits.append((rel, 0, "binary-opaque", why))
            found = {(kind, sh) for _, kind, sh in check_text("\n".join(texts), words, fn, binary=True)}
            hits += [(rel, 0, "binary-" + kind, sh) for kind, sh in sorted(found)]
            continue
        if words is not None and fn not in WORD_EXEMPT:
            for m in words.finditer(str(rel)):
                hits.append((rel, 0, "personal-path", m.group(0)))
        hits += [(rel, i, kind, sh) for i, kind, sh in check_text(text, words, fn)]
    return hits


def main():
    args = sys.argv[1:]
    if "-h" in args or "--help" in args:
        print(__doc__)
        return 0
    words_file = os.environ.get("AO_SCRUB_WORDS", "~/.agentoperator/scrub-words.txt")
    if "--words" in args:
        k = args.index("--words")
        words_file = args[k + 1]
        del args[k:k + 2]
    root = Path(args[0] if args else Path(__file__).resolve().parent.parent)
    hits = scan(root, load_words(words_file))
    for rel, i, kind, s in hits:
        print(f"{rel}:{i}: {kind}: {s}")
    print(f"scan-personal: {len(hits)} hit(s)")
    return 1 if hits else 0


if __name__ == "__main__":
    sys.exit(main())
