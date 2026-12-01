#!/bin/bash
# Unit test of the on-phone transcriber's gate (NativeTranscriber.swift, between the BEGIN/END
# RecognizerGate markers): one Apple analyzer at a time, partials skipped while busy, the
# message ahead of probes, waiters past their deadline answered without starting, and the
# same actor pattern NativeTranscriber uses (overlapping calls never run two at once).
#   ios/scripts/test-transcriber.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
{
    echo "import Foundation"
    sed -n '/^\/\/ BEGIN RecognizerGate/,/^\/\/ END RecognizerGate/p' "$IOS/native/App/App/NativeTranscriber.swift"
    cat <<'SWIFT'
var fails = 0
var n = 0
func check(_ ok: Bool, _ what: String) { n += 1; print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }

var g = RecognizerGate()
check(g.arrive(id: 1, partial: false, final: false, deadline: 100) == .run, "idle: a wake probe runs at once")
check(g.arrive(id: 2, partial: true, final: false, deadline: 100) == .skip, "busy: a live partial is skipped (as before)")
check(g.arrive(id: 3, partial: false, final: false, deadline: 100) == .wait, "busy: another probe waits (it used to start a second analyzer)")
check(g.arrive(id: 4, partial: false, final: true, deadline: 100) == .wait, "busy: the message's final waits too")
var r = g.done(id: 1, now: 10)
check(r.next == 4 && r.expired.isEmpty, "the message goes ahead of the waiting probe (next \(String(describing: r.next)))")
check(g.running == 4, "one running at a time")
r = g.done(id: 4, now: 11)
check(r.next == 3, "then the probe")
r = g.done(id: 3, now: 12)
check(r.next == nil && g.running == nil && g.queue.isEmpty, "then idle")

// Waiters past their deadline are answered, never started.
g = RecognizerGate()
_ = g.arrive(id: 1, partial: false, final: true, deadline: 100)
_ = g.arrive(id: 2, partial: false, final: false, deadline: 8)
_ = g.arrive(id: 3, partial: false, final: true, deadline: 50)
r = g.done(id: 1, now: 20)
check(r.expired == [2] && r.next == 3, "a probe that waited past its 8 s is dropped; the next live one runs (\(r))")
r = g.done(id: 3, now: 60)
check(r.next == nil && r.expired.isEmpty, "empty")

// A cancelled waiter leaves the queue; done() of something not running changes nothing.
g = RecognizerGate()
_ = g.arrive(id: 1, partial: false, final: true, deadline: 100)
_ = g.arrive(id: 2, partial: false, final: true, deadline: 100)
check(g.drop(id: 2) && !g.drop(id: 2), "cancel takes a waiter out once")
r = g.done(id: 9, now: 1)
check(r.next == nil && g.running == 1, "done of a clip that is not running: no change")
r = g.done(id: 1, now: 2)
check(r.next == nil && g.running == nil, "the cancelled one never runs")

check(RecognizerGate.deadline(clipSec: 3, now: 10) == 18 && RecognizerGate.deadline(clipSec: 80, now: 10) == 26, "deadline: the page's own (8 s, or 0.2 s per second of audio)")
check(RecognizerGate.isLimitError("Error Domain=kAFAssistantErrorDomain Code=1100 \"Maximum number of recognizers reached\""), "recognizer-limit error recognised")
check(!RecognizerGate.isLimitError("The operation couldn't be completed"), "other errors are not")

// The same actor pattern as NativeTranscriber.transcribe: 30 overlapping calls (probes,
// partials, finals) with suspensions inside; never two analyzers at once, every final done.
actor Fake {
    var gate = RecognizerGate()
    var seq = 0
    var waiters: [Int: CheckedContinuation<Void, Error>] = [:]
    var live = 0
    var maxLive = 0
    var finals = 0
    var skipped = 0
    func call(partial: Bool, final: Bool) async throws {
        seq += 1
        let id = seq
        switch gate.arrive(id: id, partial: partial, final: final, deadline: .infinity) {
        case .skip: skipped += 1; return
        case .wait: try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in waiters[id] = c }
        case .run: break
        }
        defer { release(id) }
        live += 1
        maxLive = max(maxLive, live)
        try await Task.sleep(nanoseconds: UInt64.random(in: 1_000_000...5_000_000)) // the analyzer
        live -= 1
        if final { finals += 1 }
    }
    func release(_ id: Int) {
        let (next, _) = gate.done(id: id, now: 0)
        if let n = next { waiters.removeValue(forKey: n)?.resume() }
    }
}
let fake = Fake()
let sem = DispatchSemaphore(value: 0)
Task {
    await withTaskGroup(of: Void.self) { tg in
        for i in 0..<30 {
            tg.addTask { try? await fake.call(partial: i % 3 == 0, final: i % 5 == 1) }
        }
    }
    sem.signal()
}
sem.wait()
let maxLive = DispatchQueue.global().sync { () -> Int in
    let s2 = DispatchSemaphore(value: 0); var m = 0, f = 0, sk = 0
    Task { m = await fake.maxLive; f = await fake.finals; sk = await fake.skipped; s2.signal() }
    s2.wait()
    print("     30 overlapping calls: at most \(m) at once, \(f) finals done, \(sk) partials skipped")
    return m * 1000 + f
}
check(maxLive / 1000 == 1, "overlapping calls through the actor: never two analyzers at once")
check(maxLive % 1000 == 4, "every final ran (4 of 4; partials are never finals)")

print(fails == 0 ? "PASS \(n) checks" : "FAIL \(fails) of \(n)")
exit(fails == 0 ? 0 : 1)
SWIFT
} > "$TMP/main.swift"
cd "$TMP"
swiftc -O -o transcriber main.swift
./transcriber
