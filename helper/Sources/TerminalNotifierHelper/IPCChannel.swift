import Foundation

// Thread-safe JSON-lines writer to stdout. All helper→extension messages funnel through here.
// Every message is also mirrored to the debug log so standalone launches (via `open`,
// where stdout goes to /dev/null) remain inspectable.
final class IPCChannel {
    private let queue = DispatchQueue(label: "terminal-notifier-helper.stdout")
    private let handle = FileHandle.standardOutput
    private let logHandle: FileHandle?

    init() {
        // Log path is stable so the extension can expose a "show helper log" command.
        let logPath = "/tmp/terminal-notifier-native.log"
        if !FileManager.default.fileExists(atPath: logPath) {
            FileManager.default.createFile(atPath: logPath, contents: nil)
        }
        self.logHandle = FileHandle(forWritingAtPath: logPath)
        self.logHandle?.seekToEndOfFile()
    }

    func send(_ payload: [String: Any]) {
        queue.async { [handle, logHandle] in
            guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]) else {
                return
            }
            handle.write(data)
            handle.write(Data([0x0A]))
            if let logHandle = logHandle {
                let prefix = "[\(ISO8601DateFormatter().string(from: Date()))] out: ".data(using: .utf8) ?? Data()
                logHandle.write(prefix)
                logHandle.write(data)
                logHandle.write(Data([0x0A]))
            }
        }
    }

    func log(_ message: String) {
        queue.async { [logHandle] in
            guard let logHandle = logHandle else { return }
            let line = "[\(ISO8601DateFormatter().string(from: Date()))] log: \(message)\n"
            logHandle.write(line.data(using: .utf8) ?? Data())
        }
    }
}

// Reads stdin as newline-delimited strings on a background queue.
// Using readabilityHandler rather than blocking reads so signals / shutdown aren't blocked.
final class StdinMonitor {
    private let onLine: (String) -> Void
    private let onEOF: () -> Void
    private let handle = FileHandle.standardInput
    private var buffer = Data()
    private let lock = NSLock()

    init(onLine: @escaping (String) -> Void, onEOF: @escaping () -> Void) {
        self.onLine = onLine
        self.onEOF = onEOF
    }

    func start() {
        handle.readabilityHandler = { [weak self] fh in
            guard let self = self else { return }
            let chunk = fh.availableData
            if chunk.isEmpty {
                // EOF: parent closed stdin or died.
                fh.readabilityHandler = nil
                self.onEOF()
                return
            }
            self.lock.lock()
            self.buffer.append(chunk)
            while let nlIdx = self.buffer.firstIndex(of: 0x0A) {
                let lineData = self.buffer.subdata(in: 0..<nlIdx)
                self.buffer.removeSubrange(0...nlIdx)
                if let line = String(data: lineData, encoding: .utf8) {
                    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmed.isEmpty {
                        self.lock.unlock()
                        self.onLine(trimmed)
                        self.lock.lock()
                    }
                }
            }
            self.lock.unlock()
        }
    }
}
