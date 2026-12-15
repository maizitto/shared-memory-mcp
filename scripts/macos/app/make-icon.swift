import AppKit
import Foundation

// Generates the Memory Studio .icns source iconset using the project's visual identity:
// white paper tile, near-black ink geometry, one orange accent, flat surfaces, crisp border.
let args = CommandLine.arguments
guard args.count == 2 else {
    fputs("usage: make-icon.swift <output.iconset>\n", stderr)
    exit(2)
}
let outputDirectory = URL(fileURLWithPath: args[1], isDirectory: true)
try FileManager.default.createDirectory(at: outputDirectory, withIntermediateDirectories: true)

let entries: [(String, Int)] = [
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024)
]

let paper = NSColor(srgbRed: 1.0, green: 1.0, blue: 1.0, alpha: 1.0)
let ink = NSColor(srgbRed: 0.039, green: 0.039, blue: 0.039, alpha: 1.0)
let accent = NSColor(srgbRed: 1.0, green: 0.451, blue: 0.0, alpha: 1.0)
let line = NSColor(srgbRed: 0.894, green: 0.894, blue: 0.894, alpha: 1.0)

func drawIcon(pixels: Int) -> Data? {
    guard let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: pixels,
        pixelsHigh: pixels,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    ) else { return nil }
    NSGraphicsContext.saveGraphicsState()
    guard let context = NSGraphicsContext(bitmapImageRep: rep) else { return nil }
    NSGraphicsContext.current = context
    context.imageInterpolation = .high
    let size = CGFloat(pixels)

    // Flat white rounded tile with a crisp hairline; macOS adds its own shadow on the Dock.
    let margin = size * 0.075
    let tile = NSRect(x: margin, y: margin, width: size - margin * 2, height: size - margin * 2)
    let radius = tile.width * 0.225
    let tilePath = NSBezierPath(roundedRect: tile, xRadius: radius, yRadius: radius)
    paper.setFill()
    tilePath.fill()
    line.setStroke()
    tilePath.lineWidth = max(1.0, size * 0.012)
    tilePath.stroke()

    // Three fact cards/bars: two ink lines and a shorter orange accent line.
    let left = tile.minX + tile.width * 0.25
    let barHeight = tile.height * 0.095
    let corner = barHeight * 0.32
    let widths: [CGFloat] = [0.50, 0.36, 0.22]
    let colors = [ink, ink, accent]
    for index in 0..<3 {
        let barWidth = tile.width * widths[index]
        let y = tile.midY + tile.height * 0.15 - CGFloat(index) * tile.height * 0.16 - barHeight
        let bar = NSRect(x: left, y: y, width: barWidth, height: barHeight)
        colors[index].setFill()
        NSBezierPath(roundedRect: bar, xRadius: corner, yRadius: corner).fill()
    }

    // Small ink dot in the empty upper-right area balances the stack.
    let dotSize = tile.width * 0.075
    let dot = NSRect(x: tile.maxX - tile.width * 0.25 - dotSize,
                     y: tile.midY + tile.height * 0.15,
                     width: dotSize, height: dotSize)
    ink.setFill()
    NSBezierPath(ovalIn: dot).fill()

    NSGraphicsContext.restoreGraphicsState()
    return rep.representation(using: .png, properties: [:])
}

for (name, pixels) in entries {
    guard let data = drawIcon(pixels: pixels) else {
        fputs("failed to render \(name)\n", stderr)
        exit(1)
    }
    try data.write(to: outputDirectory.appendingPathComponent(name))
}
