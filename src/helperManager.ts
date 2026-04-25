import * as vscode from 'vscode';
import { ChildProcess, spawn } from 'child_process';
import * as path from 'path';
import { EventEmitter } from 'events';
import type { HelperInbound, HelperOutbound, ShowNotificationRequest } from './types';

interface HelperEvents {
    ready: (permission: 'granted' | 'denied') => void;
    delivered: (id: string) => void;
    failed: (id: string, error: string) => void;
    clicked: (id: string, userInfo: Record<string, unknown>) => void;
    dismissed: (id: string, userInfo: Record<string, unknown>) => void;
    action: (id: string, actionId: string, userInfo: Record<string, unknown>) => void;
    reply: (id: string, actionId: string, text: string, userInfo: Record<string, unknown>) => void;
    error: (error: string) => void;
    exited: (code: number | null, signal: NodeJS.Signals | null) => void;
    disabled: (reason: string) => void;
}

/**
 * Owns the lifetime of the Swift helper process.
 *
 * Responsibilities:
 *   - Spawn the helper (one per VS Code window — one HelperManager per extension host).
 *   - Parse its JSON-lines stdout into typed events.
 *   - Restart on unexpected exit with exponential backoff; disable after `maxRestarts`.
 *   - Flush inbound requests (show / dismiss) as JSON lines to stdin.
 *   - Tear down cleanly on deactivate().
 */
export class HelperManager {
    private proc: ChildProcess | null = null;
    private stdoutBuffer = '';
    private readonly emitter = new EventEmitter();
    private restartAttempts = 0;
    private readonly maxRestarts = 3;
    private restartTimer: NodeJS.Timeout | null = null;
    private disabled = false;
    private readonly outputChannel: vscode.OutputChannel;
    private _permission: 'unknown' | 'granted' | 'denied' = 'unknown';
    private ready = false;
    private readonly queue: HelperInbound[] = [];

    constructor(
        private readonly helperExecutablePath: string,
        outputChannel: vscode.OutputChannel
    ) {
        this.outputChannel = outputChannel;
        // Node's EventEmitter treats emit('error', …) as an unhandled exception if no
        // listener is registered. A permission-denied or parse error from the helper
        // must never crash the extension host — attach a no-op floor listener.
        this.emitter.on('error', (err) => {
            this.outputChannel.appendLine(`[helper error-event] ${err}`);
        });
    }

    get permission(): 'unknown' | 'granted' | 'denied' {
        return this._permission;
    }

    get isRunning(): boolean {
        return this.proc !== null && this.proc.exitCode === null;
    }

    get isDisabled(): boolean {
        return this.disabled;
    }

    on<K extends keyof HelperEvents>(event: K, listener: HelperEvents[K]): this {
        this.emitter.on(event as string, listener as (...args: unknown[]) => void);
        return this;
    }

    start(): void {
        if (this.isRunning || this.disabled) return;

        this.outputChannel.appendLine(`[helper] spawning ${this.helperExecutablePath}`);
        const proc = spawn(this.helperExecutablePath, [], {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: {
                ...process.env,
                TERMINAL_NOTIFIER_HELPER_PARENT_PID: String(process.pid),
            },
        });

        proc.stdout?.setEncoding('utf8');
        proc.stderr?.setEncoding('utf8');

        proc.stdout?.on('data', (chunk: string) => this.onStdout(chunk));
        proc.stderr?.on('data', (chunk: string) => {
            this.outputChannel.appendLine(`[helper stderr] ${chunk.trimEnd()}`);
        });

        proc.on('exit', (code, signal) => {
            this.outputChannel.appendLine(`[helper] exited code=${code} signal=${signal}`);
            this.proc = null;
            this.ready = false;
            this.emitter.emit('exited', code, signal);

            // Intentional shutdowns (we sent 'quit' or SIGTERM during deactivate) should not restart.
            if (!this.disabled && this.restartAttempts < this.maxRestarts) {
                this.scheduleRestart();
            } else if (this.restartAttempts >= this.maxRestarts) {
                this.disable('helper crashed repeatedly — disabling OS notifications for this session');
            }
        });

        this.proc = proc;
    }

    /**
     * Send a show-notification request. Queued until the helper is `ready`.
     */
    show(request: Omit<ShowNotificationRequest, 'type'>): void {
        this.enqueue({ type: 'show', ...request });
    }

    dismiss(id: string): void {
        this.enqueue({ type: 'dismiss', id });
    }

    dismissAll(): void {
        this.enqueue({ type: 'dismissAll' });
    }

    reset(): void {
        this.outputChannel.appendLine('[helper] reset requested — killing and respawning');
        this.restartAttempts = 0;
        this.disabled = false;
        this.queue.length = 0;
        if (this.proc) {
            try { this.proc.kill('SIGTERM'); } catch { /* already dead */ }
        }
        // onExit handler will schedule a restart.
    }

    async dispose(): Promise<void> {
        this.disabled = true;
        if (this.restartTimer) {
            clearTimeout(this.restartTimer);
            this.restartTimer = null;
        }
        const proc = this.proc;
        if (!proc) return;

        try { proc.stdin?.end(); } catch { /* noop */ }
        try { proc.kill('SIGTERM'); } catch { /* noop */ }

        await new Promise<void>((resolve) => {
            const t = setTimeout(() => {
                try { proc.kill('SIGKILL'); } catch { /* noop */ }
                resolve();
            }, 500);
            proc.once('exit', () => { clearTimeout(t); resolve(); });
        });
        this.proc = null;
    }

    private enqueue(msg: HelperInbound): void {
        if (this.disabled) return;
        this.queue.push(msg);
        this.flush();
    }

    private flush(): void {
        if (!this.isRunning || !this.ready) return;
        while (this.queue.length > 0 && this.proc?.stdin?.writable) {
            const msg = this.queue.shift()!;
            try {
                this.proc.stdin.write(JSON.stringify(msg) + '\n');
            } catch (err) {
                this.outputChannel.appendLine(`[helper] write failed: ${err}`);
                this.queue.unshift(msg);
                break;
            }
        }
    }

    private onStdout(chunk: string): void {
        this.stdoutBuffer += chunk;
        let nl: number;
        while ((nl = this.stdoutBuffer.indexOf('\n')) >= 0) {
            const line = this.stdoutBuffer.slice(0, nl);
            this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1);
            const trimmed = line.trim();
            if (!trimmed) continue;

            let msg: HelperOutbound;
            try {
                msg = JSON.parse(trimmed);
            } catch {
                this.outputChannel.appendLine(`[helper] non-JSON: ${trimmed}`);
                continue;
            }
            this.dispatch(msg);
        }
    }

    private dispatch(msg: HelperOutbound): void {
        this.outputChannel.appendLine(`[helper <-] ${JSON.stringify(msg)}`);
        switch (msg.type) {
            case 'ready':
                this.ready = true;
                this._permission = msg.permission;
                this.restartAttempts = 0;
                this.emitter.emit('ready', msg.permission);
                this.flush();
                break;
            case 'delivered':
                this.emitter.emit('delivered', msg.id);
                break;
            case 'failed':
                this.emitter.emit('failed', msg.id, msg.error);
                break;
            case 'clicked':
                this.emitter.emit('clicked', msg.id, msg.userInfo);
                break;
            case 'dismissed':
                this.emitter.emit('dismissed', msg.id, msg.userInfo);
                break;
            case 'action':
                this.emitter.emit('action', msg.id, msg.actionId, msg.userInfo);
                break;
            case 'reply':
                this.emitter.emit('reply', msg.id, msg.actionId, msg.text, msg.userInfo);
                break;
            case 'error':
                this.outputChannel.appendLine(`[helper error] ${msg.error}${msg.stage ? ` (stage=${msg.stage})` : ''}`);
                this.emitter.emit('error', msg.error);
                break;
            case 'shutdown':
                this.outputChannel.appendLine(`[helper shutdown] ${msg.reason}`);
                break;
            case 'pong':
                break;
        }
    }

    private scheduleRestart(): void {
        this.restartAttempts++;
        const delay = Math.min(500 * Math.pow(2, this.restartAttempts - 1), 5000);
        this.outputChannel.appendLine(`[helper] restart attempt ${this.restartAttempts}/${this.maxRestarts} in ${delay}ms`);
        this.restartTimer = setTimeout(() => {
            this.restartTimer = null;
            this.start();
        }, delay);
    }

    private disable(reason: string): void {
        this.disabled = true;
        this.outputChannel.appendLine(`[helper] disabled: ${reason}`);
        this.emitter.emit('disabled', reason);
    }
}

export function resolveHelperPath(extensionPath: string): string {
    // Bundle layout when packaged: <ext>/bin/TerminalNotifierHelper.app/Contents/MacOS/TerminalNotifierHelper
    return path.join(
        extensionPath,
        'bin',
        'TerminalNotifierHelper.app',
        'Contents',
        'MacOS',
        'TerminalNotifierHelper'
    );
}
