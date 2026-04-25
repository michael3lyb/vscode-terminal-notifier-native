import * as vscode from 'vscode';
import { spawn } from 'child_process';
import type { TerminalTracker } from './terminalTracker';

/**
 * Routes a notification click to the right VS Code window + terminal tab.
 *
 * Why it's three steps:
 *   1. `open -a "Visual Studio Code" <folder>` — VS Code's Apple Event handler focuses the
 *      specific window that owns <folder> (switching Spaces if needed). Without this step,
 *      step 3 dispatches to whichever window is currently frontmost — wrong one, wrong Space.
 *   2. Short settle delay (~200ms) for activation to complete.
 *   3. `vscode://<extId>/focus?tid=<tid>` — the URI handler registered by our own extension
 *      fires in the newly-frontmost window and focuses the exact terminal tab by tid.
 *
 * If folder is missing (e.g. user opened VS Code with no folder), step 1 is skipped and
 * the URI dispatches into the current frontmost window. That's the best we can do without
 * a folder-shaped anchor.
 */
export async function routeClick(params: {
    extensionId: string;
    tid: string | undefined;
    folder: string | undefined;
    tracker: TerminalTracker;
    output: vscode.OutputChannel;
}): Promise<void> {
    const { extensionId, tid, folder, tracker, output } = params;

    // Fast path: if the click targets a terminal owned by *this* extension host and
    // VS Code is already frontmost with the correct window, we can focus directly.
    const localTerm = tid ? tracker.get(tid) : undefined;
    if (localTerm && isThisWindowFrontmostFolder(folder)) {
        localTerm.show();
        return;
    }

    // Otherwise follow the full 3-step dance.
    if (folder) {
        output.appendLine(`[click] focusing window for folder ${folder}`);
        try {
            await new Promise<void>((resolve) => {
                const child = spawn('open', ['-a', 'Visual Studio Code', folder], { stdio: 'ignore', detached: false });
                child.once('exit', () => resolve());
                child.once('error', () => resolve());
            });
        } catch {
            // fall through to URI — better something than nothing
        }
        await sleep(200);
    }

    if (tid) {
        const uri = vscode.Uri.parse(`vscode://${extensionId}/focus?tid=${encodeURIComponent(tid)}`);
        output.appendLine(`[click] dispatching URI ${uri.toString()}`);
        try {
            await vscode.env.openExternal(uri);
        } catch (err) {
            output.appendLine(`[click] openExternal failed: ${err}`);
        }
    }
}

function isThisWindowFrontmostFolder(folder: string | undefined): boolean {
    if (!folder) return false;
    const local = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!local) return false;
    // We can't check "frontmost" from the extension host reliably, but if the folders match
    // and the window is focused, we're almost certainly the right one.
    return local === folder && vscode.window.state.focused;
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
