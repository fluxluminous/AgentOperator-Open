#!/bin/bash
# Unit test of FrameBacklog (AgentAudio.swift, the frames kept while capture runs in the
# background). The app has no XCTest target, so the struct (between the BEGIN/END
# FrameBacklog markers) is compiled on its own with a small test main for macOS.
#   ios/scripts/test-backlog.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
{
    echo "import Foundation"
    sed -n '/^\/\/ BEGIN FrameBacklog/,/^\/\/ END FrameBacklog/p' "$IOS/native/App/App/AgentAudio.swift"
    cat <<'SWIFT'
var fails = 0
func check(_ ok: Bool, _ what: String) { print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }
func entry(_ seq: Int, _ n: Int = 1536) -> FrameBacklog.Entry { .init(seq: seq, t: Double(seq), n: n, pcm: Data(count: n * 2)) }

var b = FrameBacklog(maxSamples: 16000 * 300)
for s in 1...100 { b.append(entry(s)) }
check(b.entries.count == 100 && b.samples == 153600 && b.dropped == 0, "keeps everything under the limit")
var p = b.page(after: 0, limit: 16000 * 30)
check(p.entries.count == 100 && !p.more && p.entries.first?.seq == 1 && p.entries.last?.seq == 100, "one page holds 9.6 s")
p = b.page(after: 40, limit: 16000 * 30)
check(p.entries.first?.seq == 41 && p.entries.count == 60, "after a seq: only newer ones, oldest first")
p = b.page(after: 100, limit: 16000 * 30)
check(p.entries.isEmpty && !p.more, "nothing newer: empty")

// 6 minutes at about 10 events a second: the oldest minute goes, in order.
var c = FrameBacklog(maxSamples: 16000 * 300)
for s in 1...3750 { c.append(entry(s)) }
check(c.samples <= 16000 * 300 && c.samples > 16000 * 300 - 1536, "capped at 5 min (\(c.samples / 16) ms)")
check(c.dropped == 3750 * 1536 - c.samples, "dropped counts what went (\(c.dropped / 16) ms)")
check(c.entries.first!.seq == 3750 - c.entries.count + 1 && c.entries.last!.seq == 3750, "the newest are kept, contiguous")

// Paging through 5 min in 30 s pages: every entry once, in order.
var after = 0, got: [Int] = [], pages = 0
while true {
    let r = c.page(after: after, limit: 16000 * 30)
    got += r.entries.map { $0.seq }
    pages += 1
    if let last = r.entries.last { after = last.seq }
    if !r.more || r.entries.isEmpty { break }
}
check(got == c.entries.map { $0.seq }, "pages deliver every kept frame once, in order (\(pages) pages)")
check(pages == 10 || pages == 11, "about 30 s per page (\(pages))")

// A single entry bigger than a page still comes out.
var d = FrameBacklog(maxSamples: 100000)
d.append(entry(1, 20000))
check(d.page(after: 0, limit: 1000).entries.count == 1, "an entry over the page limit is still delivered")
// One entry bigger than the cap is kept (never an empty backlog right after an append).
var e = FrameBacklog(maxSamples: 1000)
e.append(entry(1, 500)); e.append(entry(2, 5000))
check(e.entries.map { $0.seq } == [2] && e.dropped == 500, "an oversize newest entry is kept, older ones dropped")
e.clear()
check(e.entries.isEmpty && e.samples == 0 && e.dropped == 0, "clear")
print(fails == 0 ? "PASS" : "FAIL \(fails)")
exit(fails == 0 ? 0 : 1)
SWIFT
} > "$TMP/main.swift"
swiftc -O -o "$TMP/test" "$TMP/main.swift" 2>&1 | grep -v "^$" || true
"$TMP/test"
