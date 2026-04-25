// Minimal sanity tests for OscParser. Not wired to a test runner — just run with
//   npx ts-node src/oscParser.test.ts
// (or compile + node out/oscParser.test.js).
//
// Keeps zero runtime dependencies. Each case prints PASS/FAIL.

import { OscParser } from './oscParser';

let pass = 0;
let fail = 0;

function eq<T>(actual: T, expected: T, label: string): void {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a === e) {
        pass++;
        console.log(`  PASS  ${label}`);
    } else {
        fail++;
        console.log(`  FAIL  ${label}\n     expected: ${e}\n     actual:   ${a}`);
    }
}

function run(name: string, fn: () => void): void {
    console.log(name);
    fn();
}

run('OSC 9 with BEL', () => {
    const p = new OscParser();
    const out = p.feed('\x1b]9;Build finished\x07');
    eq(out, [{ code: 9, body: 'Build finished' }], 'single notification');
});

run('OSC 9 with ST terminator', () => {
    const p = new OscParser();
    const out = p.feed('\x1b]9;Hello\x1b\\');
    eq(out, [{ code: 9, body: 'Hello' }], 'ST-terminated');
});

run('OSC 777 notify', () => {
    const p = new OscParser();
    const out = p.feed('\x1b]777;notify;My Title;Body here\x07');
    eq(out, [{ code: 777, title: 'My Title', body: 'Body here' }], 'title + body');
});

run('OSC 777 notify with semicolons in body', () => {
    const p = new OscParser();
    const out = p.feed('\x1b]777;notify;Title;Body; with; semicolons\x07');
    eq(out, [{ code: 777, title: 'Title', body: 'Body; with; semicolons' }], 'semicolon-heavy body');
});

run('OSC 9;4 progress recognized as subcode', () => {
    const p = new OscParser();
    const out = p.feed('\x1b]9;4;3;50\x07');
    eq(out, [{ code: 9, subcode: '4', body: '3;50' }], 'progress');
});

run('Streaming split across feed() calls', () => {
    const p = new OscParser();
    const a = p.feed('\x1b]9;Hello');
    const b = p.feed(' world\x07');
    eq(a, [], 'no completion on partial');
    eq(b, [{ code: 9, body: 'Hello world' }], 'completes on second chunk');
});

run('Multiple OSC in one chunk', () => {
    const p = new OscParser();
    const out = p.feed('\x1b]9;one\x07\x1b]9;two\x07');
    eq(out, [{ code: 9, body: 'one' }, { code: 9, body: 'two' }], 'two notifications');
});

run('Unrelated ANSI/ESC does not confuse parser', () => {
    const p = new OscParser();
    const out = p.feed('normal \x1b[31mred\x1b[0m text \x1b]9;alert\x07 after');
    eq(out, [{ code: 9, body: 'alert' }], 'ignores CSI, picks up OSC');
});

run('tmux DCS passthrough wraps OSC', () => {
    const p = new OscParser();
    // tmux passthrough: ESC P tmux; ESC ESC ] 9 ; msg BEL ESC \
    const wrapped = '\x1bPtmux;\x1b\x1b]9;inside tmux\x07\x1b\\';
    const out = p.feed(wrapped);
    eq(out, [{ code: 9, body: 'inside tmux' }], 'unwrapped tmux passthrough');
});

run('OSC 777 passthrough re-feeds inner', () => {
    const p = new OscParser();
    const out = p.feed('\x1b]777;passthrough;9;from passthrough\x07');
    eq(out, [{ code: 9, body: 'from passthrough' }], 'passthrough forwards inner OSC');
});

run('Empty body OSC 9 still delivered', () => {
    const p = new OscParser();
    const out = p.feed('\x1b]9;\x07');
    eq(out, [{ code: 9, body: '' }], 'empty body ok');
});

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
