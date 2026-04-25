import * as vscode from 'vscode';
import * as fs from 'fs';
import { randomUUID } from 'crypto';
import { OscParser, OscNotification } from './oscParser';
import { HelperManager, resolveHelperPath } from './helperManager';
import { TerminalTracker } from './terminalTracker';
import { routeClick } from './clickRouter';
import type { ExtensionSettings } from './types';

const CONFIG_SECTION = 'terminalNotifier';
const EXTENSION_ID = 'yibai.terminal-notifier-native';
const VSCODE_INTERNAL_FOCUS_CMD = 'terminalNotification.focusTerminalByTid';

let helper: HelperManager | null = null;
let tracker: TerminalTracker | null = null;
let output: vscode.OutputChannel;
let parsers: WeakMap<vscode.Terminal, OscParser> = new WeakMap();
let disposables: vscode.Disposable[] = [];

export function activate(context: vscode.ExtensionContext): void {
    output = vscode.window.createOutputChannel('Terminal Notifier Native');
    context.subscriptions.push(output);

    if (process.platform !== 'darwin') {
        output.appendLine('[extension] non-macOS platform detected — native helper disabled');
        vscode.window.showInformationMessage(
            'Terminal Notifier Native only delivers native notifications on macOS. Extension disabled.'
        );
        return;
    }

    const helperPath = resolveHelperPath(context.extensionPath);
    if (!fs.existsSync(helperPath)) {
        output.appendLine(`[extension] helper binary missing at ${helperPath}`);
        vscode.window.showErrorMessage(
            `Terminal Notifier Native: helper binary not found. Run \`bash scripts/build-helper.sh\` and reload.`
        );
        return;
    }

    tracker = new TerminalTracker();
    helper = new HelperManager(helperPath, output);
    context.subscriptions.push({ dispose: () => tracker?.dispose() });
    context.subscriptions.push({ dispose: () => { void helper?.dispose(); } });

    wireHelperEvents(helper, tracker);

    // Spawn on activation, not lazily: we want the helper ready before the first notification.
    helper.start();

    // Surface the permission state via an information message if denied —
    // otherwise the user won't know why nothing appears.
    helper.on('ready', (permission) => {
        if (permission === 'denied') {
            void vscode.window.showWarningMessage(
                'Terminal Notifier Native: notification permission denied. Open System Settings → Notifications, find "Terminal Notifier", and enable Allow Notifications.',
                'Open System Settings'
            ).then((choice) => {
                if (choice === 'Open System Settings') {
                    void vscode.env.openExternal(vscode.Uri.parse('x-apple.systempreferences:com.apple.Notifications-Settings.extension'));
                }
            });
        }
    });

    helper.on('disabled', (reason) => {
        void vscode.window.showErrorMessage(`Terminal Notifier Native disabled: ${reason}`);
    });

    registerTerminalListeners(context);
    registerUriHandler(context);
    registerCommands(context);
}

export async function deactivate(): Promise<void> {
    for (const d of disposables) d.dispose();
    disposables = [];
    await helper?.dispose();
    tracker?.dispose();
}

// ──────────────────────────────────────────────────────────────────────────────

function wireHelperEvents(h: HelperManager, t: TerminalTracker): void {
    h.on('clicked', async (_id, userInfo) => {
        const tid = (userInfo.tid as string | undefined) ?? undefined;
        const folder = (userInfo.folder as string | undefined) ?? undefined;
        await routeClick({
            extensionId: EXTENSION_ID,
            tid,
            folder,
            tracker: t,
            output,
        });
    });
}

function registerTerminalListeners(context: vscode.ExtensionContext): void {
    const d1 = vscode.window.onDidStartTerminalShellExecution((e) => {
        const term = e.terminal;
        const parser = getParser(term);
        const reader = e.execution.read();
        void (async () => {
            try {
                for await (const chunk of reader) {
                    const notifications = parser.feed(chunk);
                    for (const n of notifications) {
                        handleOscNotification(term, n);
                    }
                }
            } catch (err) {
                output.appendLine(`[shell-read] error: ${err}`);
            }
        })();
    });

    const d2 = vscode.window.onDidCloseTerminal((term) => {
        parsers.delete(term);
    });

    context.subscriptions.push(d1, d2);
    disposables.push(d1, d2);
}

function getParser(term: vscode.Terminal): OscParser {
    let p = parsers.get(term);
    if (!p) {
        p = new OscParser();
        parsers.set(term, p);
    }
    return p;
}

function handleOscNotification(term: vscode.Terminal, n: OscNotification): void {
    const settings = readSettings();
    if (!settings.preferOsNotifications && !settings.showVsCodeNotification) return;

    // Filter OSC 9;4 (progress) unless the user opts in.
    if (n.code === 9 && n.subcode === '4' && settings.ignoreProgressOsc9_4) return;
    // OSC 9;9 is a CWD hint, not a notification.
    if (n.code === 9 && n.subcode === '9') return;

    // Skip if the user is already watching this terminal in a focused window.
    if (
        settings.skipWhenActiveTerminal &&
        vscode.window.state.focused &&
        vscode.window.activeTerminal === term
    ) {
        output.appendLine('[filter] skipping — user is watching this terminal');
        return;
    }

    if (!n.body || !n.body.trim()) return;

    const title = n.title || term.name || 'Terminal';
    const body = n.body;
    const id = randomUUID();
    const tid = tracker!.tidFor(term);
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

    if (settings.preferOsNotifications && helper) {
        if (helper.isDisabled) {
            output.appendLine('[notify] helper disabled; skipping OS notification');
        } else {
            helper.show({
                id,
                title,
                body,
                sound: settings.notificationSound,
                userInfo: { tid, folder, extId: EXTENSION_ID },
            });
        }
    }

    if (settings.showVsCodeNotification) {
        void showVsCodeNotification(title, body, term);
    }
}

async function showVsCodeNotification(title: string, body: string, term: vscode.Terminal): Promise<void> {
    const choice = await vscode.window.showInformationMessage(`${title}\n${body}`, 'Focus Terminal');
    if (choice === 'Focus Terminal') term.show();
}

function registerUriHandler(context: vscode.ExtensionContext): void {
    const handler = vscode.window.registerUriHandler({
        handleUri: (uri: vscode.Uri) => {
            // vscode://<extId>/focus?tid=...
            if (uri.path !== '/focus' && uri.path !== 'focus') return;
            const query = new URLSearchParams(uri.query);
            const tid = query.get('tid');
            if (!tid || !tracker) return;
            const term = tracker.get(tid);
            if (term) {
                term.show();
            } else {
                output.appendLine(`[uri] no terminal for tid=${tid}`);
            }
        },
    });
    context.subscriptions.push(handler);
}

function registerCommands(context: vscode.ExtensionContext): void {
    // Namespaced under `terminalNotifierNative.` so we can coexist with
    // `wenbopan.vscode-terminal-osc-notifier` (which owns `terminalNotification.*`)
    // without colliding on command IDs — registerCommand throws on duplicates.
    safeRegister(context, 'terminalNotifierNative.enable', async () => {
        await vscode.workspace.getConfiguration(CONFIG_SECTION).update('preferOsNotifications', true, true);
        vscode.window.showInformationMessage('Terminal Notifier Native: enabled');
    });
    safeRegister(context, 'terminalNotifierNative.disable', async () => {
        await vscode.workspace.getConfiguration(CONFIG_SECTION).update('preferOsNotifications', false, true);
        vscode.window.showInformationMessage('Terminal Notifier Native: disabled');
    });
    safeRegister(context, 'terminalNotifierNative.showHelperLog', async () => {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file('/tmp/terminal-notifier-native.log'));
        await vscode.window.showTextDocument(doc);
    });
    safeRegister(context, 'terminalNotifierNative.reset', () => {
        helper?.reset();
        vscode.window.showInformationMessage('Terminal Notifier Native: helper reset');
    });
    safeRegister(context, VSCODE_INTERNAL_FOCUS_CMD, (tid) => {
        const term = tracker?.get(String(tid));
        if (term) term.show();
    });
    safeRegister(context, 'terminalNotifierNative.selfTest', () => {
        if (!helper) {
            vscode.window.showErrorMessage('Terminal Notifier Native: helper is not initialized');
            return;
        }
        const id = randomUUID();
        const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        const term = vscode.window.activeTerminal;
        const tid = term ? tracker!.tidFor(term) : 'self-test-no-terminal';
        helper.show({
            id,
            title: 'Terminal Notifier Native — Self Test',
            body: 'If you see this banner/NC entry, the native delivery pipeline works end to end.',
            sound: 'default',
            userInfo: { tid, folder, extId: EXTENSION_ID },
        });
        output.appendLine(`[selfTest] sent id=${id} tid=${tid}`);
    });
}

function safeRegister(
    context: vscode.ExtensionContext,
    commandId: string,
    handler: (...args: unknown[]) => unknown
): void {
    try {
        const d = vscode.commands.registerCommand(commandId, handler);
        context.subscriptions.push(d);
    } catch (err) {
        // Another extension owns the same command id. Log but keep activating — command
        // collisions must never prevent the notification pipeline from coming online.
        output.appendLine(`[activate] command ${commandId} already registered: ${err}`);
    }
}

function readSettings(): ExtensionSettings {
    const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
    return {
        preferOsNotifications: cfg.get<boolean>('preferOsNotifications', true),
        showVsCodeNotification: cfg.get<boolean>('showVsCodeNotification', false),
        ignoreProgressOsc9_4: cfg.get<boolean>('ignoreProgressOsc9_4', true),
        notificationSound: cfg.get<string | null>('notificationSound', 'default'),
        skipWhenActiveTerminal: cfg.get<boolean>('skipWhenActiveTerminal', true),
    };
}
