"""A stand-in for `claude -p --input-format stream-json --output-format stream-json` (fastack tests).

Reads user lines from stdin and answers as the real CLI does (shapes seen 2026-12-06): an init
line on the first message, then one result line per message. Its own controls, in the message:
  REPLY=<text>   the answer (else "Got it, looking at that now.")
  DIE            exit 3 without answering
  HANG           never answer this one
"/clear" gives a result line with no tokens, unless FAKE_CLEAR=silent (then nothing).
FAKE_ERROR=1: every answer is an error result. Each process writes its pid to FAKE_PIDS (a file).
"""

import json
import os
import re
import sys

pids = os.environ.get("FAKE_PIDS")
if pids:
    with open(pids, "a") as f:
        f.write(f"{os.getpid()}\n")
first, total = True, 0.0
for line in sys.stdin:
    try:
        msg = json.loads(line)
    except ValueError:
        continue
    text = str(((msg.get("message") or {}).get("content")) or "")
    if first:
        print(json.dumps({"type": "system", "subtype": "init", "model": "claude-haiku-9-9", "session_id": "s"}), flush=True)
        first = False
    if text.strip() == "/clear":
        total = 0.0  # as the real CLI does: a fresh running total
        if os.environ.get("FAKE_CLEAR") != "silent":
            print(json.dumps({"type": "result", "subtype": "success", "result": "", "num_turns": 0,
                              "usage": {"input_tokens": 0, "output_tokens": 0}, "total_cost_usd": total}), flush=True)
        continue
    if "DIE" in text:
        sys.exit(3)
    if "HANG" in text:
        continue
    m = re.search(r"REPLY=([^\n<]*)", text)
    reply = m.group(1).strip() if m else "Got it, looking at that now."
    total += 0.0001
    out = {"type": "result", "subtype": "success", "result": reply, "num_turns": 1, "is_error": False,
           "duration_api_ms": 400,
           "usage": {"input_tokens": 2, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 700,
                     "output_tokens": 12},
           "modelUsage": {"claude-haiku-9-9": {"inputTokens": 2, "outputTokens": 12}}, "total_cost_usd": total}
    if os.environ.get("FAKE_ERROR") == "1":
        out.update(is_error=True, subtype="error_during_execution", result="Invalid API key")
    print(json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": reply}]}}), flush=True)
    print(json.dumps(out), flush=True)
