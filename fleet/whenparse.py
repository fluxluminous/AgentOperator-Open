"""whenparse: one plain-code reader for "when" (the fleet clock, Dec 8, 2026). No model, no guess.

Why (the owner, 2026-12-08): [the owner's words, omitted]

So every tool that takes a "when" passes the agent's words through
resolve(), which turns them into one absolute local time with its zone at the moment of the call,
or refuses with a plain reason and examples. The agent reads the resolved words back to the owner
("Friday, December 11 at 3:00 PM").

Accepted (case and spacing free, "at", "on", "until", commas and ordinals optional):
  relative      in 2 hours, in two hours, in 30 minutes, in 90 min, in half an hour, in 3 days,
                in a week, 2 hours from now (minutes and hours count real time; days and weeks keep
                the clock time across a daylight saving change)
  day words     today, tomorrow, tonight (8:00 PM, the ask ledger's convention), next week (the
                next Monday), each with an optional time ("tomorrow 3 PM")
  weekdays      Friday, this Friday, Fri, each with an optional time; the coming one (today counts
                only with a time still ahead)
  dates         Dec 12, December 12th, 12 December, Dec 12 2026, Dec 12, 2026, 2026-12-12, and the
                readback form "Friday, December 11 at 3:00 PM" (the weekday must match the date)
  times         3 PM, 3pm, 3:30 PM, 3:30 p.m., 15:00, noon; a time alone means today
  ISO           2026-12-12T15:00, 2026-12-12 15:00, with seconds, with Z or +hh:mm (honoured)
Refused, with a reason and examples: empty or unreadable words, a time already past, an hour with
no AM or PM ("at 3", "9:30"), midnight, next <weekday> (this week's or next week's?), vague parts
of a day (morning, afternoon, evening, end of day, this weekend, later, soon), slash dates (12/11:
December 11 or November 12?), a weekday that does not match its date, a clock time that does not
exist or happens twice on a daylight saving day, and "tomorrow" or "tonight" between midnight and
the night boundary (4 AM: is "tomorrow" later today or the day after?).

A date with no time means the start of the day for that purpose (day_start): the loop day's 4:00 AM
for loop deferrals (loops.DAY_START_HOUR, today's exact meaning), 9:00 AM for anything that reaches
The owner (the ask ledger's existing convention, asks.when). The result says date_only and keeps the
date, so a loop line can still be written with the date alone.

Pure: the caller passes now (epoch seconds) and may pass tz (a zone name); the default is this Mac's
own zone. Nothing here reads the wall clock unless now is None.
"""

from __future__ import annotations

import os
import re
import time
from datetime import date, datetime, timedelta, timezone

try:
    from zoneinfo import ZoneInfo
except ImportError:  # pragma: no cover  (Python 3.9+ has it)
    ZoneInfo = None

NIGHT_END_HOUR = 4          # before this, "tomorrow" and "tonight" are ambiguous (loops.DAY_START_HOUR)
TONIGHT = (20, 0)           # "tonight": 8:00 PM, as asks.when reads it
DAY_START_LOOP = (4, 0)     # a loop deferral with a date only: the loop day starts (loops.DAY_START_HOUR)
DAY_START_OWNER = (9, 0)    # anything that reaches the owner with a date only (asks.when's 9 AM)
PAST_DATE_DAYS = 60         # a month and day this recent in the past is refused, not moved a year on

DAYS = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")
_DAY_ABBR = {"mon": 0, "tue": 1, "tues": 1, "wed": 2, "weds": 2, "thu": 3, "thur": 3, "thurs": 3,
             "fri": 4, "sat": 5, "sun": 6}
MONTHS = ("january", "february", "march", "april", "may", "june", "july", "august", "september",
          "october", "november", "december")
_MON_ABBR = {m[:3]: i + 1 for i, m in enumerate(MONTHS)}
_MON_ABBR.update({"sept": 9})
_NUMS = {"a": 1, "an": 1, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6,
         "seven": 7, "eight": 8, "nine": 9, "ten": 10, "eleven": 11, "twelve": 12, "fifteen": 15,
         "twenty": 20, "thirty": 30, "forty": 40, "forty-five": 45, "fortyfive": 45, "ninety": 90,
         "couple": 2, "a couple": 2, "a couple of": 2}
_UNITS = {"m": 60, "min": 60, "mins": 60, "minute": 60, "minutes": 60,
          "h": 3600, "hr": 3600, "hrs": 3600, "hour": 3600, "hours": 3600,
          "d": "day", "day": "day", "days": "day", "w": "week", "wk": "week", "wks": "week",
          "week": "week", "weeks": "week"}

EXAMPLES = ["tomorrow 3 PM", "Friday", "Friday 9:30 AM", "Dec 12 9:30 AM", "in 2 hours",
            "2026-12-12 15:00"]

_VAGUE = re.compile(r"\b(?:morning|afternoon|evening|eod|end of (?:the )?(?:day|week|month)|"
                    r"weekend|later|soon|sometime|some time|asap|whenever|someday|eventually)\b")
_TIME = re.compile(
    r"(?<![\d:])(?P<h>\d{1,2})(?:[:.](?P<m>\d{2}))?\s*(?P<ap>a\.?\s?m\.?|p\.?\s?m\.?)(?![a-z])"
    r"|(?<![\d:])(?P<h24>\d{1,2}):(?P<m24>\d{2})(?::(?P<s24>\d{2}))?(?![\d:])"
    r"|\b(?P<noon>noon|midday)\b|\b(?P<midnight>midnight)\b")
_ISO_DT = re.compile(r"^(\d{4})-(\d{2})-(\d{2})(?:[t ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?"
                     r"\s*(z|[+-]\d{2}:?\d{2})?)?$")
_REL = re.compile(r"^(?:in\s+)?(?P<n>\d+(?:\.\d+)?|half an?|an? hour and a half|a couple(?: of)?|"
                  r"[a-z]+(?:-[a-z]+)?)\s*(?P<u>[a-z]+)(?:\s+from\s+now)?$")


class Refused(ValueError):
    pass


def local_zone_name() -> str:
    """This Mac's zone name (TZ, else /etc/localtime), or "" when it cannot be told."""
    env = str(os.environ.get("TZ") or "").lstrip(":")
    if env and ZoneInfo is not None:
        try:
            ZoneInfo(env)
            return env
        except Exception:  # noqa: BLE001
            pass
    try:
        link = os.path.realpath("/etc/localtime")
        if "zoneinfo/" in link:
            return link.split("zoneinfo/", 1)[1]
    except OSError:
        pass
    return ""


def _zone(tz):
    if tz is None or tz == "":
        tz = local_zone_name()
    if isinstance(tz, str):
        if tz and ZoneInfo is not None:
            try:
                return ZoneInfo(tz)
            except Exception:  # noqa: BLE001
                pass
        return None  # the system's own local time (fixed per call through time.localtime)
    return tz


def _local(at: float, z) -> datetime:
    if z is None:
        return datetime.fromtimestamp(at).astimezone()
    return datetime.fromtimestamp(at, z)


def _wall(d: date, hh: int, mm: int, z, ss: int = 0) -> datetime:
    """The aware local datetime for a wall-clock time, refusing one that does not exist or that
    happens twice (daylight saving)."""
    naive = datetime(d.year, d.month, d.day, hh, mm, ss)
    if z is None:  # no zone database: the system's own conversion
        ts = time.mktime(naive.timetuple()[:8] + (-1,))
        return datetime.fromtimestamp(ts).astimezone()
    a, b = naive.replace(tzinfo=z, fold=0), naive.replace(tzinfo=z, fold=1)
    if a.utcoffset() != b.utcoffset():
        back = a.astimezone(timezone.utc).astimezone(z).replace(tzinfo=None)
        if back != naive:
            raise Refused(f"{clock_words(hh, mm)} does not exist on {day_words(d)} (the clocks "
                          "jump forward that night); give another time.")
        raise Refused(f"{clock_words(hh, mm)} happens twice on {day_words(d)} (the clocks go back "
                      "that night); give another time.")
    return a


def clock_words(hh: int, mm: int) -> str:
    return f"{hh % 12 or 12}:{mm:02d} {'AM' if hh < 12 else 'PM'}"


def day_words(d, this_year: int = 0) -> str:
    """'Friday, December 11' (with the year when it is not this_year)."""
    s = f"{DAYS[d.weekday()].capitalize()}, {MONTHS[d.month - 1].capitalize()} {d.day}"
    return s + (f", {d.year}" if this_year and d.year != this_year else "")


def words(at: float, tz=None, date_only: bool = False, now: float = None) -> str:
    """The readback: 'Friday, December 11 at 3:00 PM' (date_only: 'Friday, December 11')."""
    z = _zone(tz)
    d = _local(float(at), z)
    year = _local(float(now), z).year if now is not None else d.year
    s = day_words(d.date(), year)
    return s if date_only else f"{s} at {clock_words(d.hour, d.minute)}"


def now_words(now: float = None, tz=None) -> str:
    """The real time written out for a message: 'Tuesday, December 8, 2026, 3:00 PM MST'."""
    z = _zone(tz)
    d = _local(time.time() if now is None else float(now), z)
    zone = d.tzname() or ""
    return (f"{DAYS[d.weekday()].capitalize()}, {MONTHS[d.month - 1].capitalize()} {d.day}, "
            f"{d.year}, {clock_words(d.hour, d.minute)}" + (f" {zone}" if zone else ""))


def _clean(text: str) -> str:
    t = " ".join(str(text or "").replace(" ", " ").replace(" ", " ").split()).lower()
    t = t.strip(" .;!?")
    t = re.sub(r"^(?:until|till|til|by|on|at|for|from)\s+", "", t)
    return t


def _num(word: str):
    w = word.strip()
    if re.fullmatch(r"\d+(?:\.\d+)?", w):
        return float(w)
    if w in ("half a", "half an"):
        return 0.5
    if w in ("an hour and a half", "a hour and a half"):
        return None  # handled by the caller
    return _NUMS.get(w)


def _relative(t: str, now: float, z):
    m = _REL.match(t)
    if not m:
        m2 = re.match(r"^(?:in\s+)?(an?|one) hour and a half$|^(?:in\s+)?(\d+) and a half hours?$", t)
        if m2:
            n = 1.5 if m2.group(1) else int(m2.group(2)) + 0.5
            return now + n * 3600
        return None
    unit = _UNITS.get(m.group("u"))
    if unit is None:
        return None
    raw = m.group("n")
    n = _num(raw)
    if n is None:
        return None
    if n <= 0:
        raise Refused("a time from now needs a number above zero.")
    if isinstance(unit, (int, float)):
        if n * unit > 400 * 86400:
            raise Refused("that is more than a year ahead; give a date.")
        return now + n * unit
    days = n * (7 if unit == "week" else 1)
    if days != int(days):
        return now + days * 86400  # half a day: real time
    if days > 400:
        raise Refused("that is more than a year ahead; give a date.")
    d = _local(now, z)
    target = (d.replace(tzinfo=None) + timedelta(days=int(days)))
    return _wall(target.date(), target.hour, target.minute, z).timestamp()


def _take_time(t: str):
    """(hh, mm, rest) with the one time of day taken out of t, or (None, None, t)."""
    found = list(_TIME.finditer(t))
    if not found:
        return None, None, t
    if len(found) > 1:
        raise Refused("two times of day in one when; give one.")
    m = found[0]
    if m.group("midnight"):
        raise Refused("midnight is between two days; say 11:59 PM, or 12:01 AM on the day you mean.")
    if m.group("noon"):
        hh, mm = 12, 0
    elif m.group("ap"):
        hh, mm = int(m.group("h")), int(m.group("m") or 0)
        if not 1 <= hh <= 12 or mm > 59:
            raise Refused(f"'{m.group(0).strip()}' is not a clock time.")
        pm = m.group("ap").startswith("p")
        hh = (hh % 12) + (12 if pm else 0)
    else:
        hh, mm = int(m.group("h24")), int(m.group("m24"))
        if hh > 23 or mm > 59:
            raise Refused(f"'{m.group(0)}' is not a clock time.")
        if 1 <= hh <= 12 and not m.group(0).startswith("0"):
            raise Refused(f"'{m.group(0)}' could be morning or evening; say {clock_words(hh % 12, mm)} or "
                          f"{clock_words(hh % 12 + 12, mm)}.")
    rest = (t[:m.start()] + " " + t[m.end():])
    return hh, mm, rest


def _strip_words(t: str) -> str:
    t = re.sub(r"\b(?:at|on|the|of|@)\b", " ", t)
    t = re.sub(r"(\d)(?:st|nd|rd|th)\b", r"\1", t)
    t = t.replace(",", " ")
    return " ".join(t.split())


def _weekday(word: str):
    w = word.rstrip(".")
    if w in DAYS:
        return DAYS.index(w)
    return _DAY_ABBR.get(w)


def _month(word: str):
    w = word.rstrip(".")
    if w in MONTHS:
        return MONTHS.index(w) + 1
    return _MON_ABBR.get(w)


def _date_part(rest: str, today: date, has_time: bool, small_hours: bool):
    """(date or None, kind) for what is left once the time is out. kind: today, tomorrow,
    tonight, nextweek, weekday, date, none. Raises Refused."""
    r = _strip_words(rest)
    if not r:
        return None, "none"
    if "/" in r:
        raise Refused(f"'{r}' could be read two ways (month first or day first); write the month "
                      "as a word, like Dec 11.")
    toks = r.split()
    # the readback form: "friday december 11 2026"; or "this friday"; or "december 11"
    wd = None
    if toks and toks[0] in ("this", "coming", "the"):
        toks = toks[1:]
    if toks and toks[0] == "next" and len(toks) > 1 and _weekday(toks[1]) is not None:
        raise Refused(f"'next {toks[1]}' could mean this coming {DAYS[_weekday(toks[1])].capitalize()} "
                      "or the one after; give the date, like Dec 18.")
    if toks and _weekday(toks[0]) is not None:
        wd = _weekday(toks[0])
        toks = toks[1:]
    if not toks:
        if wd is None:
            return None, "none"
        ahead = (wd - today.weekday()) % 7
        if ahead == 0 and not has_time:
            raise Refused(f"today is {DAYS[wd].capitalize()}: say today with a time, or the date of "
                          f"next {DAYS[wd].capitalize()} ({(today + timedelta(days=7)).strftime('%b')} "
                          f"{(today + timedelta(days=7)).day}).")
        return today + timedelta(days=ahead), "weekday"
    j = " ".join(toks)
    if wd is None and j in ("today", "tonight", "tomorrow", "tmrw", "tmr", "next week"):
        if j == "today":
            return today, "today"
        if j in ("tomorrow", "tmrw", "tmr"):
            if small_hours:
                raise Refused("it is after midnight, so 'tomorrow' could mean later today or the day "
                              f"after; name the day, like {DAYS[today.weekday()].capitalize()} 3 PM or "
                              f"{(today + timedelta(days=1)).strftime('%b')} {(today + timedelta(days=1)).day}.")
            return today + timedelta(days=1), "tomorrow"
        if j == "tonight":
            if small_hours:
                raise Refused("it is after midnight, so 'tonight' could mean now or this evening; give "
                              "a time, like today 8 PM.")
            return today, "tonight"
        return today + timedelta(days=7 - today.weekday()), "nextweek"
    iso = re.fullmatch(r"(\d{4})-(\d{2})-(\d{2})", j)
    d = None
    year_given = False
    if iso:
        try:
            d = date(int(iso.group(1)), int(iso.group(2)), int(iso.group(3)))
        except ValueError:
            raise Refused(f"'{j}' is not a real date.")
        year_given = True
    else:
        mon = day = year = None
        if len(toks) in (2, 3):
            if _month(toks[0]) and re.fullmatch(r"\d{1,2}", toks[1]):
                mon, day = _month(toks[0]), int(toks[1])
            elif re.fullmatch(r"\d{1,2}", toks[0]) and _month(toks[1]):
                mon, day = _month(toks[1]), int(toks[0])
            if mon and len(toks) == 3:
                if re.fullmatch(r"\d{4}", toks[2]):
                    year = int(toks[2])
                else:
                    mon = None
        if not mon:
            bad = next((w for w in toks if _month(w) is None and _weekday(w) is None
                        and not re.fullmatch(r"\d+", w)), toks[0])
            if re.fullmatch(r"\d{1,2}", " ".join(toks)):
                raise Refused(f"'{' '.join(toks)}' has no AM or PM; say {clock_words(int(toks[0]) % 12, 0)} "
                              f"or {clock_words(int(toks[0]) % 12 + 12, 0)}.")
            raise Refused(f"could not read '{bad}' as a day or a time.")
        year_given = year is not None
        try:
            d = date(year or today.year, mon, day)
        except ValueError:
            raise Refused(f"'{j}' is not a real date.")
        if not year_given and d < today:
            if (today - d).days <= PAST_DATE_DAYS:
                raise Refused(f"{day_words(d)} has passed; give a date ahead.")
            d = date(d.year + 1, d.month, d.day)
    if wd is not None and d.weekday() != wd:
        raise Refused(f"{MONTHS[d.month - 1].capitalize()} {d.day}, {d.year} is a "
                      f"{DAYS[d.weekday()].capitalize()}, not a {DAYS[wd].capitalize()}.")
    return d, "date"


def resolve(text, now: float = None, tz=None, day_start=DAY_START_OWNER) -> dict:
    """{"ok": True, "at": epoch, "local": ISO with offset, "zone", "date": YYYY-MM-DD, "time":
    "HH:MM" ("" when date_only), "date_only", "words" (the readback), "words_at" (always with the
    clock time), "from": the words given} or {"ok": False, "why", "examples", "from"}."""
    now = time.time() if now is None else float(now)
    given = " ".join(str(text or "").split())[:200]
    try:
        r = _resolve(given, now, tz, day_start)
    except Refused as e:
        return {"ok": False, "why": str(e), "examples": list(EXAMPLES), "from": given}
    r["from"] = given
    return r


def _out(dt: datetime, now: float, date_only: bool, tz, zname: str) -> dict:
    at = dt.timestamp()
    if at <= now:
        when = words(at, tz, False, now)
        raise Refused(f"{when} has passed; give a time ahead." if not date_only else
                      f"{words(at, tz, True, now)} has started (its day starts at "
                      f"{clock_words(dt.hour, dt.minute)}); give a time, or a day ahead.")
    return {"ok": True, "at": at, "local": dt.isoformat(timespec="seconds"),
            "zone": zname or (dt.tzname() or ""), "date": dt.date().isoformat(),
            "time": "" if date_only else f"{dt.hour:02d}:{dt.minute:02d}", "date_only": date_only,
            "words": words(at, tz, date_only, now), "words_at": words(at, tz, False, now)}


def _resolve(given: str, now: float, tz, day_start) -> dict:
    t = _clean(given)
    if not t:
        raise Refused("no time given.")
    if t in ("now", "right now", "asap", "immediately"):
        raise Refused("that is now, not a time ahead; give a time ahead, or do it now.")
    z = _zone(tz)
    zname = tz if isinstance(tz, str) and tz else (local_zone_name() if tz is None else "")
    if _VAGUE.search(t):
        raise Refused(f"'{_VAGUE.search(t).group(0)}' is not a time; give a clock time or a day.")
    iso = _ISO_DT.match(t)
    if iso:
        y, mo, d_ = int(iso.group(1)), int(iso.group(2)), int(iso.group(3))
        try:
            day = date(y, mo, d_)
        except ValueError:
            raise Refused(f"'{given}' is not a real date.")
        if iso.group(4) is None:
            return _out(_wall(day, day_start[0], day_start[1], z), now, True, tz, zname)
        hh, mm, ss = int(iso.group(4)), int(iso.group(5)), int(iso.group(6) or 0)
        if hh > 23 or mm > 59 or ss > 59:
            raise Refused(f"'{given}' is not a clock time.")
        off = iso.group(7)
        if off:
            if off == "z":
                tzinfo = timezone.utc
            else:
                sign = -1 if off[0] == "-" else 1
                o = off[1:].replace(":", "")
                tzinfo = timezone(sign * timedelta(hours=int(o[:2]), minutes=int(o[2:])))
            dt = datetime(y, mo, d_, hh, mm, ss, tzinfo=tzinfo)
            local = _local(dt.timestamp(), z)
            return _out(local, now, False, tz, zname)
        return _out(_wall(day, hh, mm, z, ss), now, False, tz, zname)
    rel = _relative(t, now, z)
    if rel is not None:
        return _out(_local(rel, z), now, False, tz, zname)
    if re.match(r"^(?:in\s+)?(?!next\b|this\b|last\b)\S+\s+(?:minutes?|mins?|hours?|hrs?|days?|weeks?)\b", t):
        raise Refused(f"could not read '{given}' as a time from now; write it like 'in 2 hours'.")
    loc = _local(now, z)
    small = loc.hour < NIGHT_END_HOUR
    hh, mm, rest = _take_time(t)
    day, kind = _date_part(rest, loc.date(), hh is not None, small)
    if day is None:
        if hh is None:
            raise Refused(f"could not read '{given}' as a day or a time.")
        dt = _wall(loc.date(), hh, mm, z)
        if dt.timestamp() <= now:
            raise Refused(f"{clock_words(hh, mm)} today has passed; say tomorrow {clock_words(hh, mm)} "
                          "or name the day.")
        return _out(dt, now, False, tz, zname)
    if kind == "tonight":
        if hh is None:
            hh, mm = TONIGHT
            if loc.hour >= TONIGHT[0]:
                raise Refused(f"it is already {clock_words(loc.hour, loc.minute)}; give a time, like "
                              "in 1 hour.")
        elif hh < 12:
            raise Refused(f"tonight at {clock_words(hh, mm)} is not tonight; give the day too.")
        return _out(_wall(day, hh, mm, z), now, False, tz, zname)
    if hh is None:
        dt = _wall(day, day_start[0], day_start[1], z)
        return _out(dt, now, True, tz, zname)
    return _out(_wall(day, hh, mm, z), now, False, tz, zname)


def loop_value(r: dict) -> str:
    """The date (and time) as a Deferred until line writes it: '2026-12-11' or
    '2026-12-11 3:00 PM'."""
    if not r.get("ok"):
        return ""
    if r.get("date_only"):
        return r["date"]
    hh, mm = (int(x) for x in r["time"].split(":"))
    return f"{r['date']} {clock_words(hh, mm)}"


# ---- free words (the owner's own reply): an explicit time he gave, never a guess -------------
_EXPLICIT = re.compile(
    r"\b(?:(?:this\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)"
    r"|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|"
    r"sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{1,2}(?:st|nd|rd|th)?"
    r"(?:,?\s+\d{4})?|\d{4}-\d{2}-\d{2}|today|tomorrow)"
    r"(?:\s*(?:,|at|@)?\s*\d{1,2}(?:[:.]\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)(?![a-z])|\s*(?:,|at)?\s*noon)?"
    r"|\bat\s+\d{1,2}(?:[:.]\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)(?![a-z])", re.I)
_CLOCK_OR_DATE = re.compile(r"(?i)\d\s*(?:a\.?m|p\.?m)|noon|\d{4}-\d{2}-\d{2}|"
                            r"monday|tuesday|wednesday|thursday|friday|saturday|sunday|"
                            r"jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec")


def explicit_in(said: str, now: float = None, tz=None, day_start=DAY_START_OWNER):
    """The one explicit time in free words ([the owner's words, omitted]): a weekday, a date or
    a clock time he named, resolved; None when there is none, when its parts disagree, or when it
    cannot be read without a guess. "tomorrow" alone, "later", "next week" are not explicit (the
    vague-words cap keeps applying to them)."""
    t = " ".join(str(said or "").split())
    if not t:
        return None
    hits = []
    for m in _EXPLICIT.finditer(t):
        phrase = m.group(0)
        if not _CLOCK_OR_DATE.search(phrase):
            continue  # "today" or "tomorrow" with no clock time: not explicit enough
        r = resolve(phrase, now, tz, day_start)
        if r.get("ok"):
            hits.append(r)
    if not hits:
        return None
    if len({round(h["at"]) for h in hits}) != 1:
        return None  # two different times named: not a guess
    return hits[0]
