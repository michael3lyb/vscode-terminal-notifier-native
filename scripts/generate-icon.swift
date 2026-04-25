#!/usr/bin/env swift
// Generate AppIcon.icns for the helper. Produces a rounded-square icon with a
// terminal prompt + bell badge, in the style of a macOS system icon. Renders
// at every size macOS wants, drops them into an .iconset, then iconutil
// folds that into AppIcon.icns.
//
// Run from anywhere:
//   swift scripts/generate-icon.swift
// Output:
//   helper/Resources/AppIcon.icns

import Foundation
import AppKit
import CoreText

let projectRoot = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
let outputIcns = projectRoot.appendingPathComponent("helper/Resources/AppIcon.icns")
let iconsetDir = projectRoot.appendingPathComponent("helper/Resources/AppIcon.iconset")

try? FileManager.default.createDirectory(
    at: iconsetDir, withIntermediateDirectories: true, attributes: nil)

// (filename, pixel size). macOS wants both 1x and 2x variants.
let sizes: [(String, Int)] = [
    ("icon_16x16.png",      16),
    ("icon_16x16@2x.png",   32),
    ("icon_32x32.png",      32),
    ("icon_32x32@2x.png",   64),
    ("icon_128x128.png",    128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png",    256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png",    512),
    ("icon_512x512@2x.png", 1024),
]

func makeIcon(pixelSize px: Int) -> Data? {
    let size = CGFloat(px)
    let rect = CGRect(x: 0, y: 0, width: size, height: size)

    let bitmap = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: px, pixelsHigh: px,
        bitsPerSample: 8, samplesPerPixel: 4,
        hasAlpha: true, isPlanar: false,
        colorSpaceName: .deviceRGB,
        bitmapFormat: [.alphaFirst],
        bytesPerRow: 0, bitsPerPixel: 32)!

    guard let ctx = NSGraphicsContext(bitmapImageRep: bitmap) else { return nil }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = ctx
    let cg = ctx.cgContext
    cg.setShouldAntialias(true)
    cg.interpolationQuality = .high

    // Rounded-square background with gradient (Apple's iOS/macOS icon style)
    let corner = size * 0.22
    let bgPath = NSBezierPath(roundedRect: rect, xRadius: corner, yRadius: corner)
    bgPath.addClip()

    // Dark terminal gradient — subtly brighter at top-left
    let colors = [
        NSColor(calibratedRed: 0.13, green: 0.17, blue: 0.23, alpha: 1.0).cgColor,
        NSColor(calibratedRed: 0.06, green: 0.08, blue: 0.12, alpha: 1.0).cgColor,
    ] as CFArray
    let gradient = CGGradient(
        colorsSpace: CGColorSpaceCreateDeviceRGB(),
        colors: colors, locations: [0, 1])!
    cg.drawLinearGradient(gradient,
        start: CGPoint(x: 0, y: size),
        end:   CGPoint(x: size, y: 0),
        options: [])

    // Prompt character "❯" — thick chevron, terminal-connotation
    let promptFontSize = size * 0.42
    let promptFont = NSFont.systemFont(ofSize: promptFontSize, weight: .heavy)
    let promptAttrs: [NSAttributedString.Key: Any] = [
        .font: promptFont,
        .foregroundColor: NSColor(calibratedRed: 0.55, green: 0.90, blue: 0.50, alpha: 1.0),
    ]
    let prompt = NSAttributedString(string: "❯", attributes: promptAttrs)
    let promptSize = prompt.size()
    // Offset slightly left of center to leave room for the bell badge on the right.
    let promptRect = CGRect(
        x: size * 0.18,
        y: (size - promptSize.height) / 2 - size * 0.02,
        width: promptSize.width,
        height: promptSize.height)
    prompt.draw(in: promptRect)

    // Underscore cursor to the right of the prompt
    let cursorRect = CGRect(
        x: size * 0.40,
        y: size * 0.30,
        width: size * 0.28,
        height: size * 0.07)
    NSColor(calibratedRed: 0.55, green: 0.90, blue: 0.50, alpha: 1.0).setFill()
    NSBezierPath(roundedRect: cursorRect, xRadius: size*0.02, yRadius: size*0.02).fill()

    // Bell badge — red circle with white bell — in top-right corner
    let badgeSize = size * 0.42
    let badgeRect = CGRect(
        x: size - badgeSize - size * 0.05,
        y: size - badgeSize - size * 0.05,
        width: badgeSize,
        height: badgeSize)
    // White ring around the badge so it pops against the dark background
    NSColor(calibratedWhite: 1.0, alpha: 1.0).setFill()
    let ringInset: CGFloat = -size * 0.02
    NSBezierPath(ovalIn: badgeRect.insetBy(dx: ringInset, dy: ringInset)).fill()
    // Badge fill
    NSColor(calibratedRed: 0.95, green: 0.35, blue: 0.35, alpha: 1.0).setFill()
    NSBezierPath(ovalIn: badgeRect).fill()
    // Bell glyph inside badge
    let bellFont = NSFont.systemFont(ofSize: badgeSize * 0.62, weight: .bold)
    let bellAttrs: [NSAttributedString.Key: Any] = [
        .font: bellFont,
        .foregroundColor: NSColor.white,
    ]
    let bell = NSAttributedString(string: "🔔", attributes: bellAttrs)
    let bellGlyphSize = bell.size()
    let bellRect = CGRect(
        x: badgeRect.midX - bellGlyphSize.width / 2,
        y: badgeRect.midY - bellGlyphSize.height / 2,
        width: bellGlyphSize.width,
        height: bellGlyphSize.height)
    bell.draw(in: bellRect)

    NSGraphicsContext.restoreGraphicsState()
    return bitmap.representation(using: .png, properties: [:])
}

for (name, px) in sizes {
    guard let png = makeIcon(pixelSize: px) else {
        print("failed to render size \(px)")
        exit(1)
    }
    let path = iconsetDir.appendingPathComponent(name)
    try png.write(to: path)
}

// iconutil -c icns <iconset> -o <icns>
let task = Process()
task.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
task.arguments = ["-c", "icns", iconsetDir.path, "-o", outputIcns.path]
try task.run()
task.waitUntilExit()
if task.terminationStatus != 0 {
    print("iconutil failed: \(task.terminationStatus)")
    exit(1)
}
print("wrote \(outputIcns.path)")
