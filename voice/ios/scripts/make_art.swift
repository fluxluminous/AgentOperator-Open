// Draws Agent Operator's app art: the glyph is a voice waveform made of a fleet of dots
// (nine columns shaped like a spoken waveform), in the web client's accent #5b9dff on its
// background #0f1115 (web/styles.css). Writes:
//   <out>/icon-1024.png      app icon master (no alpha)
//   <out>/splash-2732.png    launch screen (centered glyph, aspect-fill safe)
//   <out>/nowplaying-512.png lock-screen Now Playing artwork
// Run: swift ios/scripts/make_art.swift <out dir>   (ios/scripts/patch-native.py does this)
import AppKit

let outDir = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "."
let bg = NSColor(red: 0x0f / 255, green: 0x11 / 255, blue: 0x15 / 255, alpha: 1)
let panel = NSColor(red: 0x1b / 255, green: 0x22 / 255, blue: 0x30 / 255, alpha: 1)
let accent = NSColor(red: 0x5b / 255, green: 0x9d / 255, blue: 0xff / 255, alpha: 1)

/// Dot waveform centered at (cx, cy), `width` wide.
func drawGlyph(_ ctx: CGContext, cx: CGFloat, cy: CGFloat, width: CGFloat) {
    let heights = [2, 4, 7, 5, 9, 6, 3, 5, 2] // dots per column: a spoken waveform
    let cols = CGFloat(heights.count)
    let pitch = width / cols                     // column spacing
    let r = pitch * 0.30                         // dot radius
    for (i, h) in heights.enumerated() {
        let x = cx + (CGFloat(i) - (cols - 1) / 2) * pitch
        for j in 0..<h {
            let y = cy + (CGFloat(j) - CGFloat(h - 1) / 2) * pitch
            // Brightest at the center of the wave, fading toward its edges.
            let d = abs(CGFloat(j) - CGFloat(h - 1) / 2) / 4.5
            let a = max(0.35, 1.0 - d * 0.9)
            ctx.setFillColor(accent.withAlphaComponent(a).cgColor)
            ctx.fillEllipse(in: CGRect(x: x - r, y: y - r, width: 2 * r, height: 2 * r))
        }
    }
}

func render(_ size: Int, glyphWidth: CGFloat, glow: Bool, to name: String) {
    // RGB with no alpha channel (App Store icons must be opaque).
    let ctx = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
                        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
    let s = CGFloat(size), c = s / 2
    ctx.setFillColor(bg.cgColor)
    ctx.fill(CGRect(x: 0, y: 0, width: s, height: s))
    if glow {
        // A soft lift behind the glyph so the icon is not flat black.
        let g = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(),
                           colors: [panel.cgColor, bg.cgColor] as CFArray, locations: [0, 1])!
        ctx.drawRadialGradient(g, startCenter: CGPoint(x: c, y: c), startRadius: 0,
                               endCenter: CGPoint(x: c, y: c), endRadius: s * 0.62, options: [])
    }
    drawGlyph(ctx, cx: c, cy: c, width: glyphWidth)
    let url = URL(fileURLWithPath: outDir).appendingPathComponent(name)
    let rep = NSBitmapImageRep(cgImage: ctx.makeImage()!)
    try! rep.representation(using: .png, properties: [:])!.write(to: url)
    print("wrote \(url.path)")
}

render(1024, glyphWidth: 700, glow: true, to: "icon-1024.png")
render(2732, glyphWidth: 600, glow: false, to: "splash-2732.png")
render(512, glyphWidth: 350, glow: true, to: "nowplaying-512.png")
