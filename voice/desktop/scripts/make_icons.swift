// Makes the desktop icons from the iOS app icon (ios/.../AppIcon-512@2x.png, 1024 px):
//   <outdir>/app-icon.png   1024 px macOS-style icon: the iOS art in a rounded square with margin
//   <outdir>/tray.png       44 px menu bar template image (black mic glyph on transparent)
// Run: swift desktop/scripts/make_icons.swift <ios-icon.png> <outdir>
import AppKit

let args = CommandLine.arguments
guard args.count > 2, let src = NSImage(contentsOfFile: args[1]) else {
    FileHandle.standardError.write("usage: make_icons.swift <ios-icon.png> <outdir>\n".data(using: .utf8)!)
    exit(1)
}
let outdir = args[2]

func render(_ px: Int, _ draw: (CGContext) -> Void) -> NSBitmapImageRep {
    let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8,
                               samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                               bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    draw(NSGraphicsContext.current!.cgContext)
    NSGraphicsContext.restoreGraphicsState()
    return rep
}
func save(_ rep: NSBitmapImageRep, _ name: String) {
    try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: outdir + "/" + name))
}

// App icon: Apple's macOS grid puts an 824 px rounded square (radius about 185) in a 1024 canvas.
save(render(1024) { ctx in
    let rect = CGRect(x: 100, y: 100, width: 824, height: 824)
    let path = CGPath(roundedRect: rect, cornerWidth: 185, cornerHeight: 185, transform: nil)
    ctx.saveGState()
    ctx.setShadow(offset: CGSize(width: 0, height: -10), blur: 24, color: NSColor(white: 0, alpha: 0.35).cgColor)
    ctx.addPath(path); ctx.setFillColor(NSColor.black.cgColor); ctx.fillPath()
    ctx.restoreGState()
    ctx.addPath(path); ctx.clip()
    NSGraphicsContext.current!.imageInterpolation = .high
    src.draw(in: rect)
}, "app-icon.png")

// Tray: SF Symbol mic.fill, black, used as a template image (macOS tints it for light and dark bars).
let cfg = NSImage.SymbolConfiguration(pointSize: 30, weight: .semibold)
let sym = NSImage(systemSymbolName: "mic.fill", accessibilityDescription: nil)!.withSymbolConfiguration(cfg)!
save(render(44) { ctx in
    let s = sym.size
    let r = CGRect(x: (44 - s.width) / 2, y: (44 - s.height) / 2, width: s.width, height: s.height)
    sym.draw(in: r)
    ctx.setBlendMode(.sourceIn); ctx.setFillColor(NSColor.black.cgColor); ctx.fill(CGRect(x: 0, y: 0, width: 44, height: 44))
}, "tray.png")
print("wrote \(outdir)/app-icon.png and \(outdir)/tray.png")
