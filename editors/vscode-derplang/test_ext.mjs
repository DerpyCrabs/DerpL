// End-to-end verification of the VS Code DerpL extension's JSON configs,
// TextMate regexes, `derp fmt`, and live `derp lsp` JSON-RPC framing.
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DERP = process.env.DERP ? path.resolve(process.env.DERP) : path.resolve(EXT_DIR, '../../bin/derp');

// 1. Validate JSON files and TextMate regex compilation
for (const rel of ['package.json', 'language-configuration.json', 'syntaxes/derp.tmLanguage.json']) {
    const raw = fs.readFileSync(path.join(EXT_DIR, rel), 'utf8');
    const obj = JSON.parse(raw);
    assert.ok(obj && typeof obj === 'object', `valid JSON: ${rel}`);
}
const grammar = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'syntaxes/derp.tmLanguage.json'), 'utf8'));
function checkRegexes(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(checkRegexes); return; }
    for (const k of ['match', 'begin', 'end']) {
        if (typeof node[k] === 'string') {
            new RegExp(node[k]);
        }
    }
    Object.values(node).forEach(checkRegexes);
}
checkRegexes(grammar);
console.log('[PASS] package.json, language-configuration.json, and all TextMate regexes valid');

// 2. Validate `extension.js` syntax via `node --check`
cp.execFileSync(process.execPath, ['--check', path.join(EXT_DIR, 'extension.js')]);
console.log('[PASS] extension.js syntax check clean');

// 3. Validate live `derp fmt` roundtrip (same path used by DocumentFormattingEditProvider)
const dirtySrc = 'pub fn add(a: i32, b: i32) -> i32{\nlet x=a+b;\nreturn x;\n}\n';
const tmpFmt = path.join(os.tmpdir(), `vscode-ext-test-${process.pid}.derp`);
fs.writeFileSync(tmpFmt, dirtySrc, 'utf8');
const formatted = cp.execFileSync(DERP, ['fmt', tmpFmt], { encoding: 'utf8' });
fs.unlinkSync(tmpFmt);
assert.ok(formatted.includes('pub fn add(a: i32, b: i32) -> i32 {'), 'formatted brace spacing');
assert.ok(formatted.includes('    let x'), '4-space indentation');
console.log('[PASS] live derp fmt formatting verified');

// 4. Validate live `derp lsp` stdio JSON-RPC session (same framing as DerpLspClient)
function frame(obj) {
    const b = Buffer.from(JSON.stringify(obj), 'utf8');
    return Buffer.concat([Buffer.from(`Content-Length: ${b.length}\r\n\r\n`, 'ascii'), b]);
}
function parseFrames(buf) {
    const out = [];
    let off = 0;
    while (off < buf.length) {
        const sep = buf.indexOf('\r\n\r\n', off);
        if (sep === -1) break;
        const m = /Content-Length:\s*(\d+)/i.exec(buf.slice(off, sep).toString('ascii'));
        assert.ok(m, 'Content-Length header');
        const len = parseInt(m[1], 10);
        const start = sep + 4;
        out.push(JSON.parse(buf.slice(start, start + len).toString('utf8')));
        off = start + len;
    }
    return out;
}

const sampleUri = 'file:///tmp/vscode_sample.derp';
const sampleText = 'pub fn compute_sum(a: u64, b: u64) -> u64 {\n    return a + b;\n}\npub fn caller() -> u64 {\n    return compute_sum(1u64, 2u64);\n}\n' + `struct Counter { v: u32 }
impl Counter {
    fn add(inout self, n: u32) { self.v += n; }
    fn finish(own self) -> u32 { return self.v; }
}
fn consume() -> u32 {
    var c = Counter { v: 0u32 };
    c.add(1u32);
    return (move c).finish();
}
`;
function signatureAt(id, call) {
    const lines = sampleText.split('\n');
    const line = lines.findIndex(text => text.includes(call));
    const character = lines[line].indexOf(call) + call.length;
    return frame({ jsonrpc: '2.0', id, method: 'textDocument/signatureHelp',
        params: { textDocument: { uri: sampleUri }, position: { line, character } } });
}
const input = Buffer.concat([
    frame({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { processId: process.pid, rootUri: null, capabilities: {} } }),
    frame({ jsonrpc: '2.0', method: 'initialized', params: {} }),
    frame({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: { textDocument: { uri: sampleUri, languageId: 'derp', version: 1, text: sampleText } } }),
    frame({ jsonrpc: '2.0', id: 2, method: 'textDocument/hover', params: { textDocument: { uri: sampleUri }, position: { line: 0, character: 10 } } }),
    frame({ jsonrpc: '2.0', id: 3, method: 'textDocument/definition', params: { textDocument: { uri: sampleUri }, position: { line: 4, character: 14 } } }),
    frame({ jsonrpc: '2.0', id: 4, method: 'textDocument/documentSymbol', params: { textDocument: { uri: sampleUri } } }),
    frame({ jsonrpc: '2.0', id: 5, method: 'textDocument/references', params: { textDocument: { uri: sampleUri }, position: { line: 0, character: 10 }, context: { includeDeclaration: true } } }),
    frame({ jsonrpc: '2.0', id: 6, method: 'textDocument/completion', params: { textDocument: { uri: sampleUri }, position: { line: 4, character: 14 } } }),
    frame({ jsonrpc: '2.0', id: 7, method: 'textDocument/signatureHelp', params: { textDocument: { uri: sampleUri }, position: { line: 4, character: 26 } } }),
    frame({ jsonrpc: '2.0', id: 8, method: 'textDocument/formatting', params: { textDocument: { uri: sampleUri }, options: { tabSize: 4, insertSpaces: true } } }),
    signatureAt(9, 'c.add('),
    signatureAt(10, '(move c).finish('),
    frame({ jsonrpc: '2.0', id: 11, method: 'shutdown', params: null }),
    frame({ jsonrpc: '2.0', method: 'exit', params: null }),
]);
const res = cp.spawnSync(DERP, ['lsp'], { input });
assert.equal(res.status, 0, `derp lsp exit 0 (stderr: ${res.stderr.toString()})`);
const frames = parseFrames(res.stdout);
assert.equal(frames.length, 12, `expected 12 frames, got ${frames.length}`);
assert.equal(frames[0].result.serverInfo.name, 'derp-lsp');
assert.equal(frames[0].result.capabilities.documentSymbolProvider, true);
assert.equal(frames[0].result.capabilities.referencesProvider, true);
assert.equal(frames[0].result.capabilities.documentFormattingProvider, true);
assert.deepEqual(frames[1].params.diagnostics, []);
assert.ok(frames[2].result.contents.value.includes('pub fn compute_sum(a: u64, b: u64) -> u64'));
assert.equal(frames[3].result.range.start.line, 0);
assert.equal(frames[3].result.range.start.character, 7);
assert.ok(Array.isArray(frames[4].result) && frames[4].result.some((s) => s.name === 'compute_sum'));
assert.ok(Array.isArray(frames[5].result) && frames[5].result.length >= 2);
assert.ok(Array.isArray(frames[6].result) && frames[6].result.some((c) => c.label === 'compute_sum'));
assert.ok(frames[7].result && frames[7].result.signatures[0].label.includes('compute_sum'));
assert.ok(Array.isArray(frames[8].result));
// The receiver mode belongs in the label, but self is never a call argument.
assert.deepEqual(frames[9].result.signatures[0], {
    label: 'fn add(inout self: Counter, n: u32) -> ()', parameters: [{ label: 'n: u32' }],
});
assert.deepEqual(frames[10].result.signatures[0], {
    label: 'fn finish(own self: Counter) -> u32', parameters: [],
});
assert.equal(frames[11].result, null);
console.log('[PASS] live derp lsp JSON-RPC roundtrip verified (initialize, diagnostics, hover, definition, documentSymbol, references, completion, signatureHelp, formatting, shutdown)');
