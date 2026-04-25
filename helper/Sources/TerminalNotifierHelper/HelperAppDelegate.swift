import Foundation
import AppKit
import UserNotifications

// Owns the UNUserNotificationCenter delegate for the lifetime of the helper.
// Boots once on launch, stays alive while the parent (VS Code extension host) is alive.
final class HelperAppDelegate: NSObject, NSApplicationDelegate {

    private let center = UNUserNotificationCenter.current()
    private let ipc: IPCChannel
    private let categoryRegistry = CategoryRegistry()
    private var stdinMonitor: StdinMonitor?
    private var parentPID: pid_t = 0
    private var parentWatchdog: DispatchSourceTimer?

    override init() {
        self.ipc = IPCChannel()
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        center.delegate = self

        // Log the runtime bundle context so we can diagnose why a UN authorization
        // might get denied on some launches (wrong Bundle.main, missing Info.plist, etc).
        let b = Bundle.main
        ipc.log("launched bundlePath=\(b.bundlePath) id=\(b.bundleIdentifier ?? "nil") exec=\(b.executablePath ?? "nil")")

        // Log current authorization settings for diagnosis. This tells us whether the
        // OS has a record for our bundle id (notDetermined means first-run, authorized/denied
        // mean the user's already decided, ephemeral means a transient state).
        center.getNotificationSettings { settings in
            self.ipc.log("current settings: authStatus=\(settings.authorizationStatus.rawValue) alertSetting=\(settings.alertSetting.rawValue) notificationCenterSetting=\(settings.notificationCenterSetting.rawValue)")
        }

        // The parent extension host may pass its PID via env so we can die with it
        // even if stdin handling ever wedges.
        if let s = ProcessInfo.processInfo.environment["TERMINAL_NOTIFIER_HELPER_PARENT_PID"],
           let pid = pid_t(s) {
            parentPID = pid
            startParentWatchdog()
        }

        // Provisional auth ([.provisional, .alert, .sound]) does NOT require a user dialog.
        // Ad-hoc signed agent apps silently succeed here and can deliver notifications
        // (they arrive quietly in NC; users can later promote them to banners from
        // System Settings → Notifications). This sidesteps the macOS 26+ policy where
        // unsigned apps' `requestAuthorization` for full alerts is denied immediately.
        center.requestAuthorization(options: [.provisional, .alert, .sound, .badge]) { [weak self] granted, error in
            guard let self = self else { return }
            let permission: String
            if let error = error {
                self.ipc.send(["type": "error", "stage": "authorization", "error": error.localizedDescription])
                permission = "denied"
            } else {
                permission = granted ? "granted" : "denied"
            }
            self.ipc.send(["type": "ready", "permission": permission])
        }

        startStdinLoop()
    }

    private func startStdinLoop() {
        // When the parent (extension host) pipes stdin, we want to die if the pipe closes —
        // that's how we know the parent is gone. When the helper is launched standalone
        // (e.g. `open TerminalNotifierHelper.app` during first-run auth), stdin is /dev/null
        // or a TTY and would EOF immediately, so we must ignore EOF in that case.
        let stdinIsPipe = Self.isStdinPipeFromParent()

        let monitor = StdinMonitor { [weak self] line in
            self?.handleIncoming(line: line)
        } onEOF: { [weak self] in
            if stdinIsPipe {
                self?.shutdown(reason: "stdin-eof")
            }
            // else: standalone launch — stay alive until SIGTERM / quit message.
        }
        monitor.start()
        self.stdinMonitor = monitor

        signal(SIGTERM) { _ in
            // Simple clean exit on SIGTERM. We do not tear down delivered notifications —
            // matches native-app behaviour (quitting Safari leaves its NC entries intact).
            exit(0)
        }
        signal(SIGINT) { _ in exit(0) }
    }

    private static func isStdinPipeFromParent() -> Bool {
        var info = stat()
        guard fstat(fileno(stdin), &info) == 0 else { return false }
        let mode = mode_t(info.st_mode) & S_IFMT
        // S_IFIFO covers pipes/FIFOs (Process.standardInput=Pipe() gives us this).
        // S_IFSOCK also implies a real IPC channel.
        return mode == S_IFIFO || mode == S_IFSOCK
    }

    private func startParentWatchdog() {
        let timer = DispatchSource.makeTimerSource(queue: .global())
        timer.schedule(deadline: .now() + 5.0, repeating: 5.0)
        timer.setEventHandler { [weak self] in
            guard let self = self, self.parentPID > 0 else { return }
            // kill(pid, 0) → 0 on alive, -1 with ESRCH once parent is gone.
            if kill(self.parentPID, 0) != 0 && errno == ESRCH {
                exit(0)
            }
        }
        timer.resume()
        self.parentWatchdog = timer
    }

    private func handleIncoming(line: String) {
        guard let data = line.data(using: .utf8),
              let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let type = obj["type"] as? String else {
            ipc.send(["type": "error", "error": "invalid-json", "raw": line])
            return
        }

        switch type {
        case "show":
            handleShow(obj)
        case "dismiss":
            if let id = obj["id"] as? String {
                center.removeDeliveredNotifications(withIdentifiers: [id])
            }
        case "dismissAll":
            center.removeAllDeliveredNotifications()
        case "ping":
            ipc.send(["type": "pong"])
        case "quit":
            shutdown(reason: "quit-requested")
        default:
            ipc.send(["type": "error", "error": "unknown-type", "value": type])
        }
    }

    private func handleShow(_ obj: [String: Any]) {
        guard let id = obj["id"] as? String else {
            ipc.send(["type": "error", "error": "missing-id"])
            return
        }

        let content = UNMutableNotificationContent()
        content.title = (obj["title"] as? String) ?? ""
        if let subtitle = obj["subtitle"] as? String { content.subtitle = subtitle }
        content.body = (obj["body"] as? String) ?? ""
        content.userInfo = (obj["userInfo"] as? [String: Any]) ?? [:]

        switch obj["sound"] {
        case let s as String:
            if s == "default" {
                content.sound = .default
            } else if s.lowercased() == "none" || s.lowercased() == "silent" {
                content.sound = nil
            } else {
                content.sound = UNNotificationSound(named: UNNotificationSoundName(s))
            }
        case is NSNull:
            content.sound = nil
        default:
            content.sound = .default
        }

        // Optional action buttons and text reply
        if let actions = obj["actions"] as? [[String: Any]] {
            let categoryID = categoryRegistry.registerIfNeeded(actions: actions, center: center)
            content.categoryIdentifier = categoryID
        }

        // Optional image attachment
        if let attachmentPath = obj["attachment"] as? String,
           let attachment = makeAttachment(path: attachmentPath) {
            content.attachments = [attachment]
        }

        let request = UNNotificationRequest(identifier: id, content: content, trigger: nil)
        center.add(request) { [weak self] error in
            if let error = error {
                self?.ipc.send(["type": "failed", "id": id, "error": error.localizedDescription])
            } else {
                self?.ipc.send(["type": "delivered", "id": id])
            }
        }
    }

    private func makeAttachment(path: String) -> UNNotificationAttachment? {
        let url = URL(fileURLWithPath: (path as NSString).expandingTildeInPath)
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        return try? UNNotificationAttachment(identifier: UUID().uuidString, url: url, options: nil)
    }

    private func shutdown(reason: String) {
        ipc.send(["type": "shutdown", "reason": reason])
        exit(0)
    }
}

// MARK: - UNUserNotificationCenterDelegate

extension HelperAppDelegate: UNUserNotificationCenterDelegate {

    // Show banner+sound even when our helper is "frontmost" (agent — no real foreground).
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .list, .sound])
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let id = response.notification.request.identifier
        let userInfo = response.notification.request.content.userInfo
        let action = response.actionIdentifier

        switch action {
        case UNNotificationDefaultActionIdentifier:
            ipc.send(["type": "clicked", "id": id, "userInfo": userInfo])
        case UNNotificationDismissActionIdentifier:
            ipc.send(["type": "dismissed", "id": id, "reason": "user", "userInfo": userInfo])
        default:
            if let textResponse = response as? UNTextInputNotificationResponse {
                ipc.send([
                    "type": "reply",
                    "id": id,
                    "actionId": action,
                    "text": textResponse.userText,
                    "userInfo": userInfo
                ])
            } else {
                ipc.send(["type": "action", "id": id, "actionId": action, "userInfo": userInfo])
            }
        }

        completionHandler()
    }
}
