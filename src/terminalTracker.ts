import * as vscode from 'vscode';

// Maps a stable opaque `tid` to a VS Code terminal so we can:
//   1. Put the `tid` into the notification's userInfo at show time.
//   2. Look the terminal back up at click time and call `.show()`.
//
// VS Code terminals have no stable public identifier that survives the lifetime of the
// window, so we assign our own. Terminals disposed mid-session are removed; a click on
// a notification for a disposed terminal is a no-op with a warning in the output channel.
export class TerminalTracker {
    private readonly byTid = new Map<string, vscode.Terminal>();
    private readonly byTerminal = new WeakMap<vscode.Terminal, string>();
    private counter = 0;
    private readonly disposables: vscode.Disposable[] = [];

    constructor() {
        this.disposables.push(
            vscode.window.onDidCloseTerminal((term) => {
                const tid = this.byTerminal.get(term);
                if (tid) this.byTid.delete(tid);
            })
        );
    }

    tidFor(term: vscode.Terminal): string {
        let tid = this.byTerminal.get(term);
        if (!tid) {
            this.counter++;
            tid = `t-${Date.now().toString(36)}-${this.counter.toString(36)}`;
            this.byTerminal.set(term, tid);
            this.byTid.set(tid, term);
        }
        return tid;
    }

    get(tid: string): vscode.Terminal | undefined {
        return this.byTid.get(tid);
    }

    dispose(): void {
        for (const d of this.disposables) d.dispose();
        this.byTid.clear();
    }
}
