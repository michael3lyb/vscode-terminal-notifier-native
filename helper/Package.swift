// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "TerminalNotifierHelper",
    platforms: [.macOS(.v12)],
    targets: [
        .executableTarget(
            name: "TerminalNotifierHelper",
            path: "Sources/TerminalNotifierHelper"
        )
    ]
)
