// OSC (Operating System Command) parser for terminal shell execution streams.
//
// Recognises:
//   OSC 9 ; <body>                 ST            — iTerm2-style quick notification
//   OSC 777 ; notify ; <title> ; <body>    ST    — XTerm-style structured notification
//   OSC 777 ; passthrough ; <forwarded-OSC>   — alternative form
//   DCS tmux;... ST                            — tmux passthrough prefix; recurse on inner
//
// Terminator ST may be BEL (0x07) or ESC \ (0x1b 0x5c).
//
// Derived from the approach used by `wenbopan.vscode-terminal-osc-notifier` — same intent,
// same input shape, independent implementation.

export interface OscNotification {
    /** Notification body (required). */
    body: string;
    /** Optional explicit title from OSC 777; callers layer their own fallback (terminal name). */
    title?: string;
    /** Raw OSC code (9, 777) — surfaced mainly for progress/subcode filtering. */
    code: number;
    /** For OSC 9 subcodes: e.g. "4" in `OSC 9;4;state;value`. */
    subcode?: string;
}

const ESC = 0x1b;
const BEL = 0x07;
const ST_CLOSE = 0x5c; // '\'

export class OscParser {
    private buffer = '';
    private static readonly MAX_BUFFER = 1024 * 64; // hard cap, a single OSC never approaches this

    reset(): void {
        this.buffer = '';
    }

    /**
     * Feed a chunk of terminal bytes; returns any completed OSC notifications extracted
     * from the stream. Partial sequences are retained in the buffer until the next feed().
     */
    feed(chunk: string): OscNotification[] {
        this.buffer += chunk;

        // Bound the buffer in case something floods garbage without terminators.
        if (this.buffer.length > OscParser.MAX_BUFFER) {
            this.buffer = this.buffer.slice(-OscParser.MAX_BUFFER);
        }

        const out: OscNotification[] = [];
        let i = 0;
        let lastConsumed = 0;

        while (i < this.buffer.length) {
            const c = this.buffer.charCodeAt(i);

            if (c !== ESC) {
                i++;
                continue;
            }

            const next = this.buffer.charCodeAt(i + 1);

            // ESC ] — OSC
            if (next === 0x5d) {
                const parsed = this.parseOsc(i + 2);
                if (!parsed) break; // incomplete — wait for more input
                const n = this.interpretOsc(parsed.payload);
                if (n) out.push(...n);
                i = parsed.end;
                lastConsumed = i;
                continue;
            }

            // ESC P — DCS (used by tmux passthrough: ESC P tmux; <inner> ESC \)
            if (next === 0x50) {
                const parsed = this.parseDcs(i + 2);
                if (!parsed) break;
                const inner = this.extractTmuxInner(parsed.payload);
                if (inner) {
                    const sub = new OscParser();
                    out.push(...sub.feed(inner));
                }
                i = parsed.end;
                lastConsumed = i;
                continue;
            }

            // Any other ESC sequence — skip the ESC and continue.
            i++;
        }

        this.buffer = this.buffer.slice(lastConsumed);
        return out;
    }

    /** Find OSC payload bounded by BEL or ESC \. Returns null if terminator not yet present. */
    private parseOsc(start: number): { payload: string; end: number } | null {
        let i = start;
        while (i < this.buffer.length) {
            const c = this.buffer.charCodeAt(i);
            if (c === BEL) {
                return { payload: this.buffer.slice(start, i), end: i + 1 };
            }
            if (c === ESC && this.buffer.charCodeAt(i + 1) === ST_CLOSE) {
                return { payload: this.buffer.slice(start, i), end: i + 2 };
            }
            i++;
        }
        return null;
    }

    /** DCS payload bounded by ESC \ (BEL is NOT a DCS terminator). */
    private parseDcs(start: number): { payload: string; end: number } | null {
        let i = start;
        while (i < this.buffer.length) {
            const c = this.buffer.charCodeAt(i);
            if (c === ESC && this.buffer.charCodeAt(i + 1) === ST_CLOSE) {
                return { payload: this.buffer.slice(start, i), end: i + 2 };
            }
            i++;
        }
        return null;
    }

    /** tmux passthrough payloads look like `tmux;<escaped-inner>` where ESC is doubled. */
    private extractTmuxInner(dcsPayload: string): string | null {
        if (!dcsPayload.startsWith('tmux;')) return null;
        const inner = dcsPayload.slice('tmux;'.length);
        // Un-double ESC bytes per tmux DCS passthrough spec.
        return inner.replace(/\x1b\x1b/g, '\x1b');
    }

    /** Interpret one OSC payload string (text between `ESC ]` and terminator). */
    private interpretOsc(payload: string): OscNotification[] | null {
        const semi = payload.indexOf(';');
        if (semi < 0) return null;

        const codeStr = payload.slice(0, semi);
        const code = parseInt(codeStr, 10);
        const rest = payload.slice(semi + 1);

        if (code === 9) {
            // OSC 9 can be:
            //   OSC 9 ; <body>                        — notification
            //   OSC 9 ; 4 ; <state> ; <value>          — progress (ConEmu protocol)
            //   OSC 9 ; 9 ; <cwd>                      — current working directory hint
            const parts = rest.split(';');
            const maybeSub = parts[0];
            if (/^\d+$/.test(maybeSub) && parts.length > 1) {
                return [{ code: 9, subcode: maybeSub, body: parts.slice(1).join(';') }];
            }
            return [{ code: 9, body: rest }];
        }

        if (code === 777) {
            // OSC 777 ; notify ; <title> ; <body>
            // OSC 777 ; passthrough ; <forwarded-OSC> — re-feed the inner
            const parts = rest.split(';');
            const kind = parts[0];
            if (kind === 'notify') {
                const title = parts[1] ?? '';
                const body = parts.slice(2).join(';');
                return [{ code: 777, title, body }];
            }
            if (kind === 'passthrough') {
                const inner = parts.slice(1).join(';');
                const sub = new OscParser();
                return sub.feed(`\x1b]${inner}\x07`);
            }
            return null;
        }

        return null;
    }
}
