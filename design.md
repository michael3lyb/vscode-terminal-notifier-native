# vscode-terminal-notifier-native — Design

Status: draft
Last updated: 2026-04-22

A VS Code extension that turns terminal OSC notification sequences into native macOS system notifications, with proper Notification Center persistence, per-window click routing, and no process-management hacks.

The goal is to replace the well-intentioned-but-structurally-constrained [`wenbopan.vscode-terminal-osc-notifier`](https://github.com/wbopan/vscode-terminal-osc-notifier) with an architecture that matches how native Mac apps actually deliver notifications — a persistent, code-signed Swift helper that owns the `UNUserNotificationCenter` delegate for the extension's lifetime.

---

## 1. Motivation

### The problem in one paragraph

When a long-running terminal process finishes (e.g., Claude Code, a build, a test run), you want a macOS notification you can click from either the banner or Notification Center to jump back to the exact terminal. On macOS this is what native apps do via `UNUserNotificationCenter`. VS Code doesn't expose system-notification APIs to extensions, so extensions have to shell out. The standard path — `node-notifier` wrapping `terminal-notifier` — is fundamentally a CLI-tool hack: every notification is a separate short-lived process whose delegate dies with it, trading click handling for NC persistence.

### Concretely, what breaks with `wenbopan.vscode-terminal-osc-notifier` + node-notifier on macOS 26

Documented during a multi-hour debugging session, reproducible:

1. **Notification Center never accumulates history.** `node-notifier`'s `mapToMac` forces `-timeout 5` onto every call. `terminal-notifier` then blocks for 5s, runs its cleanup, and **removes the delivered notification from NC**. Nothing persists.
2. **Click lands on the wrong VS Code window.** `opts.activate = "com.microsoft.VSCode"` activates VS Code by bundle ID — macOS brings the most-recently-focused window forward, not the one that owns the originating terminal.
3. **Notification title is hardcoded `"Terminal"`.** Every Claude session's notification looks identical — you can't tell which finished.
4. **AppleScript `AXRaise` fallback is unreliable.** `System Events → process "Code" → name of every window` returns empty strings for windows on other Spaces, even with `"window.title": "${rootName}"` set. Matcher finds nothing.
5. **`vscode://` URI-handler routing lands on the frontmost window.** VS Code dispatches `handleUri` to whichever window is frontmost — not the one whose extension host registered the handler. So the URI-based "focus specific tab" path misroutes in multi-window setups.

Working-but-hack workaround we built: bypass node-notifier, invoke bundled terminal-notifier directly with `-timeout 86400` (24h), `-execute "open -a VSCode <folder> && sleep 0.2 && open vscode://.../focus?tid=X"`, and SIGKILL 5s before the 24h fires to skip cleanup so NC history survives.

Result works, but each notification is a live process. 10 pending notifications = 10 × ~15 MB RSS. A 24h upper bound on clickability. SIGKILL-to-skip-cleanup is pure hack.

### What native Mac apps actually do

```
  App main process (signed, bundled, long-lived)
  └── registers UNUserNotificationCenterDelegate once at launch
        │
        ▼
  UNUserNotificationCenter
        │
        ├── show(request)   → OS delivers banner + stores in NC
        ├── click event     → delegate method fires (in app main process)
        └── NC history      → managed by OS, clickable as long as app is alive
```

No per-notification process. No timeout tricks. No SIGKILL. Click works as long as the app is running. When the app quits, NC entries can even survive and re-launch the app on click (via `application:didFinishLaunchingWithOptions:`).

### Why VS Code can't expose this

VS Code's Electron main process *does* use `UNUserNotificationCenter` internally (via Electron's `Notification` class), but the extension host is a deliberately-sandboxed utility process and cannot reach main-process Electron APIs. No `vscode.notifications.showSystemNotification()` API exists. Requesting one upstream is the textbook-clean solution but has a years-long timeline.

### This project's bet

**An extension can ship its own "app main process" — a tiny code-signed Swift helper** that does everything VS Code's main process would do if it exposed the API: register the UN delegate, hold it for the extension host's lifetime, deliver notifications, route clicks back to the extension via IPC. One persistent helper per VS Code window instead of one process per notification.

---

## 2. Goals & non-goals

### Goals

- **NC persistence that works.** Notifications accumulate in Notification Center; clicks work as long as VS Code is running (and optionally across restarts).
- **Correct multi-window click routing.** Click a notification → the specific VS Code window that owns the originating terminal comes to front (even from another Space) → the specific terminal tab is focused, regardless of how many VS Code windows are open or which one is currently frontmost.
- **Notification title reflects the session.** The terminal's current tab name (which Claude Code, emoji hooks, `/rename`, and bare OSC 0/1 all feed) appears as the notification title so the user can tell which session finished.
- **One helper process per VS Code window**, not one per notification. Memory-bounded.
- **No hacks**: no timeout tricks, no SIGKILL-to-preserve-state, no bundle-ID impersonation.
- **First-run experience that doesn't require the user to read documentation** (ideally: Developer ID signed; fallback: ad-hoc signed + one-time macOS approval).

### Non-goals (explicit)

- **Windows and Linux feature parity.** This project is macOS-first. Windows/Linux can defer to `node-notifier` or a separate codepath — the native-UN-framework part is the macOS-specific hard problem.
- **Generic OSC 777 support beyond what Claude / claude-code / similar tools emit.** We parse OSC 9 and OSC 777, same as wenbopan, but we don't chase every possible OSC extension.
- **Replacing VS Code's internal notification toast.** `vscode.window.showInformationMessage` stays as-is; we augment, not replace.
- **A general-purpose notification library for Node.js.** We're a VS Code extension, not a node-notifier replacement.

---

## 3. Architecture

```
┌───────────────────────── VS Code process tree ──────────────────────┐
│                                                                      │
│  Main process (Electron)                                             │
│    └── Extension Host (one per window)                               │
│          └── our extension code                                      │
│                ├── OSC parser (reads shell execution data stream)    │
│                ├── Helper lifecycle (spawn/kill/restart)             │
│                └── IPC to helper (stdin/stdout JSON)                 │
│                │                                                     │
│                ▼                                                     │
│  Swift helper (our code, bundled in extension)                       │
│    ├── Proper .app bundle + Info.plist + code signature              │
│    ├── Registers UNUserNotificationCenterDelegate at launch          │
│    ├── Reads newline-delimited JSON from stdin                       │
│    ├── Calls UNUserNotificationCenter.add(request)                   │
│    ├── Delegate methods fire on click → write event JSON to stdout   │
│    └── Lives as long as parent (extension host) is alive             │
│                │                                                     │
└────────────────┼─────────────────────────────────────────────────────┘
                 │
                 ▼ (OS-level)
         Notification Center
```

### Process ownership rules

- Extension host spawns **one** helper on activation.
- Helper stdin: notification requests (JSON lines).
- Helper stdout: events — `ready`, `delivered`, `clicked`, `action`, `reply`, `dismissed`, `error` (JSON lines).
- Helper dies when extension host dies (explicit `kill()` on deactivate; parent-exit heartbeat as belt-and-suspenders).
- If helper crashes, extension restarts it (with exponential backoff, max 3 attempts; after that, fall back to no-notification mode and surface an error via `showInformationMessage`).

### Why one helper per window, not one per VS Code instance

VS Code's extension host is per-window. Making one shared helper would require some kind of lock-file coordination across extension hosts. Simpler to have each window own its helper; the small memory duplication (tens of MB per window) is fine.

---

## 4. Swift helper: spec

### Deliverables

- `TerminalNotifierHelper.app` — proper `.app` bundle:
  - `Contents/Info.plist` with `CFBundleIdentifier`, `CFBundleDisplayName`, `CFBundleIconFile`, `LSUIElement=1` (agent — no Dock icon), `NSPrincipalClass=NSApplication`.
  - `Contents/MacOS/TerminalNotifierHelper` — Swift-compiled binary.
  - `Contents/Resources/AppIcon.icns` — icon shown in notifications and NC.
- Code signature: Developer ID (preferred) or ad-hoc (`codesign --sign -`).

### Responsibilities

1. On launch:
   - Instantiate `NSApplication`, set delegate, run main event loop (`NSApp.run()` or `RunLoop.current.run()`).
   - `UNUserNotificationCenter.current().delegate = self`.
   - Request authorization (`requestAuthorization(options: [.alert, .sound, .badge])`).
   - Emit `{ "type": "ready", "permission": "granted|denied" }` on stdout.
2. On stdin line `{type: "show", id, title, body, sound, attachment?, actions?, userInfo}`:
   - Build `UNMutableNotificationContent`, set fields, optionally attach image.
   - If `actions` present, register the corresponding `UNNotificationCategory` (idempotent — cache category-id → actions map).
   - Create `UNNotificationRequest(identifier: id, content, trigger: nil)` and `add(_:)`.
   - Emit `{ "type": "delivered", "id" }` on success; `{ "type": "failed", "id", "error" }` on failure.
3. On user interaction:
   - `userNotificationCenter:didReceive:withCompletionHandler:` → parse `response.actionIdentifier`:
     - `UNNotificationDefaultActionIdentifier` → `{ "type": "clicked", "id", "userInfo" }`
     - `UNNotificationDismissActionIdentifier` → `{ "type": "dismissed", "id", "reason": "user" }`
     - Custom action id → `{ "type": "action", "id", "actionId", "userInfo" }`
     - Text input → `{ "type": "reply", "id", "actionId", "text", "userInfo" }`
4. On stdin line `{type: "dismiss", id}`:
   - `UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [id])`.
5. On stdin EOF or SIGTERM:
   - Graceful shutdown: remove all our delivered notifications (optional — might not be desired), exit 0.

### IPC protocol: JSON lines over stdin/stdout

One newline-terminated JSON object per message, both directions. Example:

```jsonc
// stdin (extension → helper)
{ "type": "show",
  "id":    "7f3a1c0b-…",
  "title": "🎮 fix-auth-bug",
  "body":  "Claude 处理完毕",
  "sound": "default",
  "userInfo": { "tid": "7f3a1c0b-…", "folder": "/Users/yourname/projects/myrepo" }
}

// stdout (helper → extension)
{ "type": "ready", "permission": "granted" }
{ "type": "delivered", "id": "7f3a1c0b-…" }
{ "type": "clicked", "id": "7f3a1c0b-…",
  "userInfo": { "tid": "7f3a1c0b-…", "folder": "/Users/yourname/projects/myrepo" } }
```

### macOS-specific details

- `UNUserNotificationCenter.requestAuthorization` must be called from the main actor of a running `NSApplication`. If we miss this, the first `add(_:)` returns but no banner shows.
- The helper needs `LSUIElement = 1` in Info.plist to be an "agent" (no Dock icon, no menu bar). Otherwise every VS Code window will add a Dock icon.
- Notifications are attributed to the **registering app's bundle ID**. This means the helper's bundle ID (`com.yourname.TerminalNotifierHelper` or whatever) is what shows in the notification, not VS Code's. This is a correctness/honesty win: we're not lying about who sent the notification. Icon is our own. Users who want "looks like VS Code" must accept the hack path (which we're explicitly not taking).

### Code-signing story

| Path | Cost | User experience |
|---|---|---|
| **Developer ID signed + notarized** | $99/year Apple Developer account + CI setup | Zero friction. Notification works first time, no prompts. |
| **Ad-hoc signed** (`codesign --sign -`) | Free | First launch: macOS Gatekeeper blocks, user sees "cannot verify developer" dialog. Right-click → Open → Open (once) → cached as approved. Subsequent launches work. Documented in README. |
| **Unsigned** | Free | First launch blocked with harsher warning. Feasible but not recommended. |

For personal use / small audience: ad-hoc is fine. For broad marketplace distribution: Developer ID.

### Handling macOS updates

UN framework is stable API. macOS minor/major updates are unlikely to break us. Test on each macOS major (26 currently, test on next beta when available).

---

## 5. TypeScript extension: spec

### Responsibilities

1. **Parse OSC sequences.** Reuse wenbopan's `OscParser` (same license, same logic, same tests). Listens to `vscode.window.onDidStartTerminalShellExecution` data streams; on OSC 9 / OSC 777 notify messages, enqueue a show-request.
2. **Assemble notification request.**
   - `title` = OSC 777 title if present, else `terminal.name` (the tab name — reflects Claude Code's session title, emoji hooks, etc.), else `"Terminal"`.
   - `body` = OSC 9/777 body.
   - `userInfo` = `{ tid, folder: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath }`.
3. **Helper lifecycle manager.**
   - On activation: spawn `TerminalNotifierHelper.app/Contents/MacOS/TerminalNotifierHelper`, attach stdin/stdout pipes, buffer lines, emit events.
   - On unexpected exit: restart with exponential backoff, cap attempts, disable after 3 failures.
   - On deactivation: SIGTERM the helper, await 500ms for graceful exit, SIGKILL if needed.
4. **Route click events.** On `{type: "clicked", userInfo: {tid, folder}}`:
   - Step A: `spawn("open", ["-a", "Visual Studio Code", folder])` to raise the specific window that owns this folder. (VS Code's Open AppleEvent handler focuses an existing window; macOS switches Spaces if needed.)
   - Step B: `sleep(200ms)` to let activation complete.
   - Step C: trigger `vscode://<extId>/focus?tid=<tid>` URI. Our `handleUri` (running in the now-frontmost window's extension host) calls `focusTerminalById(tid)` → `term.show()` to focus the exact tab.
   - **Why three steps?** Because in a multi-window setup, step A is what moves the right window to frontmost; without it, step C's URI dispatches to whatever happened to be frontmost and misroutes. Empirically verified during our debugging.
5. **Skip-when-watching logic** (from wenbopan patch 1): if the VS Code window is focused AND the emitting terminal is the active terminal, don't send a notification (the user's already watching).
6. **Sound** (from wenbopan patch 2): UN framework notifications play their own sound (via `sound` field in content). No separate `afplay` dance needed.

### Settings

```jsonc
"terminalNotifier.preferOsNotifications": true,      // fire system notifications (set false to disable)
"terminalNotifier.showVsCodeNotification": false,    // also show VS Code internal toast
"terminalNotifier.ignoreProgressOsc9_4": true,       // ignore OSC 9;4 progress messages (not user-facing notifications)
"terminalNotifier.notificationSound": "default",     // sound name or null for silent
"terminalNotifier.skipWhenActiveTerminal": true      // skip notifications when user is watching
```

### Commands

- `terminalNotification.enable` — set enabled=true
- `terminalNotification.disable` — set enabled=false
- `terminalNotification.showHelperLog` — open `/tmp/terminal-notifier-native.log` for debugging
- `terminalNotification.reset` — kill helper, clear state, respawn

---

## 6. Build, sign, distribute

### Dev workflow

- Swift helper built with `swiftc` or `xcodebuild` into `build/TerminalNotifierHelper.app`.
- Extension built with esbuild or tsc; copy `build/TerminalNotifierHelper.app` into `extension/bin/` at package time.
- `vscode:prepublish` / `package` script bundles everything into `.vsix`.

### CI (GitHub Actions)

- macOS runner (ARM + Intel).
- Build helper for both archs, lipo-fuse into universal binary.
- If `APPLE_DEVELOPER_ID_CERT` + signing secrets present → sign + notarize; else → ad-hoc.
- `vsce package`, upload artifact.

### Release channels

- **v0 (personal)**: ad-hoc signed, installed via `code --install-extension *.vsix` locally. Test daily, collect issues.
- **v1 (marketplace, ad-hoc)**: publish to VS Code Marketplace with clear README instructions for the one-time Gatekeeper approval.
- **v2 (marketplace, Developer ID)**: once user base justifies it, pay for Developer ID + notarization.

---

## 7. What we keep from `wenbopan.vscode-terminal-osc-notifier`

Same license (MIT) means we can reuse code with attribution.

| Component | Action |
|---|---|
| `OscParser` (OSC 9 / OSC 777 parsing, tmux DCS passthrough) | Reuse verbatim, credit in comments + NOTICE file |
| Settings schema (names, defaults) | Reuse — drop-in replacement intent |
| `sendVsCodeNotification` (internal toast with "Focus Terminal" button) | Reuse |
| `sendOsNotification` (node-notifier path) | **Replace entirely on macOS**; keep node-notifier path for Windows/Linux |
| `focusTerminalById` (terminal.show() by tid) | Reuse core logic |
| `terminal-notifier` binary vendor | **Remove on macOS**; ship Swift helper instead |

---

## 8. Open questions

Things to decide before implementing:

1. **Name.** Currently `vscode-terminal-notifier-native` — descriptive but long. Candidates: `vscode-osc-native`, `terminal-notifier-native`, `native-notify`, something with brand. Stays descriptive or go for brand?
2. **Scope of OSC support.** OSC 9 + OSC 777 are sufficient for Claude and similar tools. Do we care about OSC 9;4 (progress), 9;9 (CWD), other OSC 9 subcodes? Probably no — keep minimal.
3. **Cross-session click persistence.** Users can technically click a notification days old if `UNNotification.launchOptions` is handled on re-launch. Worth it? Likely no for v1 — VS Code session-scoped is plenty.
4. **Windows / Linux.** Keep node-notifier for non-macOS in v1? Drop them entirely and mark "macOS-only"? Given macOS is where the hard problem lives and the user base likely skews Mac for Claude Code users, "macOS-only" seems fine for v1, with an explicit note.
5. **Shared helper across VS Code windows.** Nice-to-have for memory (1 helper total instead of N), but coordination is non-trivial (unix socket? lock file? first-extension-host-wins?). Defer until v2 unless RSS becomes an issue.
6. **Developer ID funding.** $99/year. User-funded? Or ad-hoc forever and document the Gatekeeper dance? For MVP, ad-hoc.
7. **Notification removal on shutdown.** On extension deactivate (VS Code quit), should the helper remove all its delivered notifications from NC? Or leave them as history? Probably **leave them** — matches how native Mac apps behave. If user quits Safari, yesterday's Safari notifications don't vanish from NC.

---

## 9. Comparison matrix

| Capability | wenbopan stock | wenbopan + our patches (24h hack) | This project |
|---|---|---|---|
| NC persistence | ❌ (timeout removes) | ✅ (via `-timeout 86400` + SIGKILL) | ✅ (native UN framework) |
| Click works in banner | ✅ | ✅ | ✅ |
| Click works in NC | ❌ | ✅ within 24h | ✅ always (while VS Code alive) |
| Right window focused (multi-window) | ❌ | ✅ (open -a + sleep + URI) | ✅ (same pattern, still needed) |
| Right terminal tab focused | ❌ | ✅ | ✅ |
| Title = session name | ❌ (hardcoded "Terminal") | ✅ (patch 3) | ✅ (built in) |
| Process count | 1 / notification | 1 / notification | 1 / window |
| Memory (10 notifications) | ~150 MB | ~150 MB | ~20 MB |
| Notification icon | VS Code (impersonated) | VS Code (impersonated) | Our helper's (honest) |
| Survives VS Code restart | — | — | Optional (UN launchOptions) |
| Hacks | — | `-timeout 86400`, SIGKILL, sender impersonation | None |
| Code signing required | Pre-signed terminal-notifier | Pre-signed terminal-notifier | Helper needs Developer ID or ad-hoc |
| Upstream extension update overwrites patches | — | Yes, every update | N/A (own project) |

---

## 10. Roadmap

### M0: Scratch prototype (validate viability)

Goal: prove the Swift helper approach actually works before investing in a full extension.

- [ ] Standalone Swift CLI: registers UN delegate, reads one JSON from stdin, shows a notification, writes click to stdout, exits after first interaction.
- [ ] Ad-hoc sign, run manually.
- [ ] Verify: notification shows, persists in NC, click → JSON written to stdout.
- [ ] Verify Gatekeeper UX: document the right-click-Open dance for first run.
- [ ] Verify from a Node.js script that spawns the helper and sends JSON.

Exit criteria: a 5-minute demo video showing the loop working end to end.

### M1: Extension MVP

- [ ] Extension scaffold (TypeScript, esbuild, VS Code API).
- [ ] Port `OscParser` from wenbopan.
- [ ] Helper lifecycle manager: spawn, restart, SIGTERM on deactivate.
- [ ] Click routing (open -a folder → sleep → vscode:// URI).
- [ ] Skip-when-watching logic.
- [ ] Settings + commands from spec.
- [ ] README with Gatekeeper instructions.

Exit criteria: feature-parity with "wenbopan + our patches" but zero hacks.

### M2: Polish + marketplace

- [ ] Windows/Linux fallback (node-notifier) or explicit "macOS-only" note.
- [ ] CI: build + sign (ad-hoc) + package `.vsix` on every tag.
- [ ] Marketplace listing with clear positioning.
- [ ] Migration guide from wenbopan.

### M3 (stretch): quality-of-life

- [ ] Notification actions (buttons): "Dismiss", "Copy Output", "Open Terminal".
- [ ] Text reply: send a line back to Claude from the notification.
- [ ] Cross-session click via UNNotification.launchOptions.
- [ ] Developer ID + notarization if adoption justifies cost.

---

## 11. References / prior art

- [`wenbopan.vscode-terminal-osc-notifier`](https://github.com/wbopan/vscode-terminal-osc-notifier) — the extension we're replacing. MIT licensed. Its OSC parser is reusable.
- [`julienXX/terminal-notifier`](https://github.com/julienXX/terminal-notifier) — the CLI tool wenbopan + node-notifier shell out to. Documents `-sender`, `-execute`, `-timeout`, `-group` semantics.
- [`mikaelbr/node-notifier`](https://github.com/mikaelbr/node-notifier) — the JS wrapper. Read `lib/utils.js` `mapToMac` to understand why `-timeout 5` is forced.
- [Apple `UserNotifications` framework docs](https://developer.apple.com/documentation/usernotifications) — the API our helper targets.
- [`phtdacosta/notifier-hook`](https://github.com/phtdacosta/notifier-hook) — a Rust-daemon approach with similar architecture. 4 weeks old as of this writing, 2 stars; not production-ready but validates the design direction.
