#!/bin/bash
# Unit test of stopping phone sentences nobody waits for (NativeSpeakerPure.swift TtsRequests,
# TtsCancelBox; 2026-12-12), compiled alone for macOS. The plugin (NativeSpeaker.swift) registers
# each page request by id and group before its Task exists; cancel({id}) or cancel({group}) stops
# only those. Here a request is a real Swift Task that "makes" a sentence in stages and checks
# cancellation between them, as FluidAudio's Kokoro chain does.
#   ios/scripts/test-ttscancel.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp "$IOS/native/App/App/NativeSpeakerPure.swift" "$TMP/"
cat > "$TMP/main.swift" <<'SWIFT'
import Foundation

var fails = 0
var n = 0
func check(_ ok: Bool, _ what: String) { n += 1; print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }

// A fake engine: each request runs `stages` stages of `ms` each, checking cancellation between
// them (KokoroAneSynthesizer does between its Core ML stages). Records what each request did.
actor Log {
    var events: [String] = []
    func add(_ e: String) { events.append(e) }
}
let log = Log()
let reqs = TtsRequests()

/// The plugin's synthesize, minus Capacitor: register, make the Task, hand the box its cancel.
func synthesize(_ id: String, group: String? = nil, stages: Int = 5, ms: UInt64 = 20) -> Task<String, Never> {
    let box = reqs.add(id: id, group: group)
    let t = Task<String, Never> {
        defer { reqs.finish(id: id) }
        do {
            try Task.checkCancellation()
            await log.add("\(id) start")
            for s in 0..<stages {
                try Task.checkCancellation()
                try? await Task.sleep(nanoseconds: ms * 1_000_000) // one stage
                await log.add("\(id) stage \(s)")
            }
            return "made"
        } catch {
            return "cancelled"
        }
    }
    box.set { t.cancel() }
    return t
}

func run() async {
    // 1. A request finishes untouched; a cancel after it ended does nothing.
    let a = synthesize("a")
    check(await a.value == "made", "a request nobody stops is made")
    check(!reqs.has("a") && reqs.count == 0, "a finished request leaves the registry")
    check(reqs.cancel(id: "a") == false, "cancelling a finished clip does nothing (it is already the page's)")

    // 2. Stopped before it starts: never reaches the engine.
    let box = TtsCancelBox()
    var ran = 0
    box.cancel()
    box.set { ran += 1 }
    check(ran == 1 && box.isCancelled, "box: a cancel before the Task exists runs as soon as it is set")
    let early = reqs.cancel(id: "b")
    check(early == false, "cancel of an id not seen yet: nothing in flight")
    let b = synthesize("b")
    check(await b.value == "cancelled", "a request whose cancel came first is dropped")
    check(!(await log.events).contains("b start"), "and never reaches the engine")
    check(reqs.count == 0, "the early cancel is used once")
    let b2 = synthesize("b")
    check(await b2.value == "made", "an id reused after its early cancel was used runs normally")

    // 3. Stopped mid-way: ends at the next stage boundary; the request after it is not disturbed.
    let c = synthesize("c", stages: 6, ms: 30)
    let d = synthesize("d", stages: 3, ms: 30)
    try? await Task.sleep(nanoseconds: 70_000_000)
    check(reqs.cancel(id: "c"), "cancel of a request in flight: true")
    let cv = await c.value, dv = await d.value
    let ev = await log.events
    let cStages = ev.filter { $0.hasPrefix("c stage") }.count
    check(cv == "cancelled" && cStages >= 1 && cStages < 6, "stopped mid-sentence at a stage boundary (\(cStages) of 6 stages)")
    check(dv == "made" && ev.filter { $0.hasPrefix("d stage") }.count == 3, "the other request runs to its end")
    check(!reqs.has("c") && !reqs.has("d"), "both leave the registry")

    // 4. A group: one agent's prefetch stopped, the sentence he waits for kept.
    let p1 = synthesize("p1", group: "round:X", stages: 5, ms: 30)
    let p2 = synthesize("p2", group: "round:X", stages: 5, ms: 30)
    let w = synthesize("w", group: "round:Y", stages: 3, ms: 30)
    let plain = synthesize("plain", stages: 3, ms: 30)
    try? await Task.sleep(nanoseconds: 40_000_000)
    let gone = reqs.cancel(group: "round:X")
    check(gone == ["p1", "p2"], "cancel(group): exactly that group's requests (\(gone))")
    let v1 = await p1.value, v2 = await p2.value, vw = await w.value, vp = await plain.value
    check(v1 == "cancelled" && v2 == "cancelled", "both prefetches stopped")
    check(vw == "made" && vp == "made", "another group's and an ungrouped request are made")
    check(reqs.cancel(group: "round:X").isEmpty, "a second group cancel finds nothing")

    // 5. The early list is bounded.
    for i in 0..<(TtsRequests.earlyMax + 10) { reqs.cancel(id: "ghost\(i)") }
    let g0 = synthesize("ghost0", stages: 1, ms: 1)
    check(await g0.value == "made", "the oldest early cancels are forgotten past \(TtsRequests.earlyMax)")
    let gl = synthesize("ghost\(TtsRequests.earlyMax + 9)", stages: 1, ms: 1)
    check(await gl.value == "cancelled", "the newest early cancel is kept")

    // 6. Many at once from several threads: no crash, every request ends exactly once.
    await withTaskGroup(of: String.self) { g in
        for i in 0..<40 {
            let t = synthesize("m\(i)", group: i % 2 == 0 ? "even" : nil, stages: 3, ms: 5)
            g.addTask { await t.value }
            if i % 3 == 0 { g.addTask { reqs.cancel(id: "m\(i)"); return "-" } }
        }
        g.addTask { _ = reqs.cancel(group: "even"); return "-" }
        var ends = 0
        for await r in g where r != "-" { ends += 1 }
        check(ends == 40, "40 requests, 40 ends")
    }
    check(reqs.count == 0, "nothing left registered")
}

let sem = DispatchSemaphore(value: 0)
Task { await run(); sem.signal() }
sem.wait()
print("\(n - fails)/\(n) passed")
exit(fails == 0 ? 0 : 1)
SWIFT
cd "$TMP"
swiftc -O -o t NativeSpeakerPure.swift main.swift 2>&1 | grep -E "error" || true
./t
