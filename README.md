# Terminal Notifier Native

Native macOS notifications for VS Code terminal OSC sequences — persistent in Notification Center, correctly routed per-window, no `terminal-notifier` / `node-notifier` / `SIGKILL` hacks.

See [`design.md`](./design.md) for the full motivation and architecture.

## What it fixes

| | wenbopan + node-notifier | This project |
|---|---|---|
| NC history | removed after 5s | stays until cleared |
| Multi-window click routing | lands on frontmost | lands on owning window |
| Notification title | hardcoded "Terminal" | terminal tab name |
| Process cost | 1 per notification (~15 MB) | 1 per VS Code window (~10 MB) |
| Hacks | `-timeout 86400` + `SIGKILL` | none |

## How it works

A tiny Swift helper (`TerminalNotifierHelper.app`) owns the `UNUserNotificationCenter` delegate and is held alive by the extension host for the lifetime of a VS Code window. The extension sends JSON-line requests to the helper's stdin; the helper reports clicks back on stdout. See `design.md` §3-4.

## Build from source

```bash
npm install
npm run build            # builds Swift helper + TypeScript extension
npx vsce package         # produces terminal-notifier-native-0.1.0.vsix
code --install-extension terminal-notifier-native-0.1.0.vsix
```

## First-run: granting notification permission

The helper requests **provisional** authorization (`UNAuthorizationOptions.provisional`), which macOS grants silently to ad-hoc signed apps without a user dialog. Notifications will start arriving on first use.

What this means in practice:

- **Quietly delivered**: notifications appear in Notification Center immediately, but without a banner/alert at the top of the screen. This is the OS-enforced "provisional" delivery mode.
- **Upgrade to banners**: to get banners at the top of the screen, open **System Settings → Notifications → VSCode Terminal Notifier** (it appears after the first notification is delivered) and change the style from **None** to **Banners** or **Alerts**.

### If notifications don't appear at all

macOS caches authorization state per bundle ID — denied state is sticky across reinstalls. Run the **Terminal Notifier Native: Show Helper Log** command to open `/tmp/terminal-notifier-native.log`; it records the exact `authStatus` value (`0`=notDetermined, `1`=denied, `2`=authorized, `3`=provisional) so you can confirm the OS-level state.

If `authStatus=1` (denied):

```bash
# Try to reset notification authorization (often insufficient — UN framework keeps a separate cache)
tccutil reset All dev.yibai.terminal-notifier-native
# Re-register with Launch Services
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f \
    ~/.vscode/extensions/yibai.terminal-notifier-native-*/bin/TerminalNotifierHelper.app
# Reload VS Code
```

If `tccutil` doesn't unstick the denial (a known macOS limitation), the most reliable fix is to bump the bundle ID — see `helper/Info.plist` `CFBundleIdentifier`, change it (e.g. add a suffix), rebuild with `npm run build:helper`, and reinstall. macOS treats it as a fresh app and grants provisional auth.

## Configuration

```jsonc
"terminalNotifier.preferOsNotifications": true,
"terminalNotifier.showVsCodeNotification": false,
"terminalNotifier.ignoreProgressOsc9_4": true,
"terminalNotifier.notificationSound": "default",   // or null for silent
"terminalNotifier.skipWhenActiveTerminal": true
```

## Commands

- `Terminal Notifier Native: Enable` / `Disable`
- `Terminal Notifier Native: Show Helper Log` — opens `/tmp/terminal-notifier-native.log`
- `Terminal Notifier Native: Reset Helper` — kills the helper and respawns
- `Terminal Notifier Native: Send Self-Test Notification` — fires a synthetic notification through the full pipeline; use this after install to confirm delivery before relying on terminal OSC sequences

## Non-macOS

The extension activates as a no-op on Linux/Windows with a one-time info message. Native UN-framework notifications are the macOS-specific hard problem this project solves; other platforms are better served by the existing `wenbopan.vscode-terminal-osc-notifier` + `node-notifier` path.

## Attribution

OSC 9 / OSC 777 parsing semantics derive from [wenbopan/vscode-terminal-osc-notifier](https://github.com/wbopan/vscode-terminal-osc-notifier) (MIT). See `NOTICE`.

## License

MIT — see `LICENSE`.
