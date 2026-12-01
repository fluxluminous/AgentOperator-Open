// Test helper for the dictation self-test: posts synthetic key events (needs Accessibility for
// whoever runs it). Steps: fn-down fn-up ropt-down ropt-up esc space sleep:<seconds>
//   swift postkeys.swift fn-down sleep:3 fn-up
import CoreGraphics
import Foundation

func post(_ code: CGKeyCode, _ type: CGEventType, _ flags: CGEventFlags) {
    let src = CGEventSource(stateID: .privateState)
    guard let e = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: type != .keyUp) else { return }
    e.type = type
    e.flags = flags
    e.post(tap: .cghidEventTap)
}
for step in CommandLine.arguments.dropFirst() {
    switch step {
    case "fn-down": post(63, .flagsChanged, .maskSecondaryFn)
    case "fn-up": post(63, .flagsChanged, [])
    case "ropt-down": post(61, .flagsChanged, CGEventFlags(rawValue: CGEventFlags.maskAlternate.rawValue | 0x40))
    case "ropt-up": post(61, .flagsChanged, [])
    case "esc": post(53, .keyDown, []); post(53, .keyUp, [])
    case "space": post(49, .keyDown, []); post(49, .keyUp, [])
    default:
        if step.hasPrefix("sleep:"), let s = Double(step.dropFirst(6)) { Thread.sleep(forTimeInterval: s) }
    }
}
