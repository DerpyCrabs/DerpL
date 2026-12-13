'use strict';

const vscode = require('vscode');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * Resolve the path to the `derp` binary from settings or PATH.
 */
function resolveDerpcPath() {
    const cfg = vscode.workspace.getConfiguration('derplang');
    const configured = (cfg.get('derpPath') || '').trim();
    if (configured && fs.existsSync(configured)) {
        return configured;
    }
    return 'derp';
}

function buildDerpcEnv() {
    const cfg = vscode.workspace.getConfiguration('derplang');
    const stdPath = (cfg.get('stdPath') || '').trim();
    const env = Object.assign({}, process.env);
    if (stdPath && fs.existsSync(stdPath) && !env.DERP_STD_DIR) {
        env.DERP_STD_DIR = stdPath;
    }
    return env;
}

/**
 * Zero-dependency stdio JSON-RPC 2.0 LSP client for `derp lsp`.
 */
class DerpLspClient {
    constructor(output, diagnostics, statusBar) {
        this.output = output;
        this.diagnostics = diagnostics;
        this.statusBar = statusBar;
        this.proc = null;
        this.nextId = 1;
        this.pending = new Map();
        this.buffer = Buffer.alloc(0);
        this.ready = false;
        this.stopping = false;
    }

    log(msg) {
        this.output.appendLine(`[derp-lsp] ${msg}`);
    }

    trace(direction, payload) {
        const cfg = vscode.workspace.getConfiguration('derplang');
        if (cfg.get('traceLsp')) {
            this.output.appendLine(`[trace ${direction}] ${payload}`);
        }
    }

    async start() {
        this.stopping = false;
        const bin = resolveDerpcPath();
        this.log(`Starting: ${bin} lsp`);
        this.statusBar.text = '$(sync~spin) DerpL LSP';
        this.statusBar.show();

        try {
            this.proc = cp.spawn(bin, ['lsp'], {
                stdio: ['pipe', 'pipe', 'pipe'],
                env: buildDerpcEnv(),
            });
        } catch (err) {
            this.log(`Failed to spawn ${bin}: ${err.message}`);
            this.statusBar.text = '$(error) DerpL LSP';
            return;
        }

        this.proc.stdout.on('data', (chunk) => this._onStdout(chunk));
        this.proc.stderr.on('data', (chunk) => {
            const text = chunk.toString('utf8').trim();
            if (text) this.log(`stderr: ${text}`);
        });
        this.proc.on('error', (err) => {
            this.log(`process error: ${err.message}`);
            this.ready = false;
            this.statusBar.text = '$(error) DerpL LSP';
            this._rejectAll(err);
        });
        this.proc.on('exit', (code, signal) => {
            this.log(`exited (code=${code}, signal=${signal})`);
            this.ready = false;
            this.proc = null;
            this._rejectAll(new Error(`derp lsp exited (${code})`));
            if (!this.stopping) {
                this.statusBar.text = '$(warning) DerpL LSP stopped';
            }
        });

        try {
            const rootUri = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0
                ? vscode.workspace.workspaceFolders[0].uri.toString()
                : null;
            const res = await this.sendRequest('initialize', {
                processId: process.pid,
                rootUri,
                capabilities: {
                    textDocument: {
                        hover: { contentFormat: ['markdown', 'plaintext'] },
                        publishDiagnostics: {},
                        definition: {},
                        references: {},
                        documentSymbol: {},
                        completion: { completionItem: { snippetSupport: false } },
                        signatureHelp: {},
                        codeAction: {},
                        formatting: {},
                    },
                },
            });
            this.sendNotification('initialized', {});
            this.ready = true;
            const name = res && res.serverInfo ? `${res.serverInfo.name} ${res.serverInfo.version || ''}`.trim() : 'derp-lsp';
            this.log(`Initialized (${name})`);
            this.statusBar.text = '$(check) DerpL';
            this.statusBar.tooltip = `DerpL LSP active (${name}) — click to restart`;

            // Sync already-open .derp documents
            for (const doc of vscode.workspace.textDocuments) {
                if (doc.languageId === 'derp') {
                    this.didOpen(doc);
                }
            }
        } catch (err) {
            this.log(`Initialize failed: ${err.message}`);
            this.statusBar.text = '$(error) DerpL LSP';
        }
    }

    async stop() {
        this.stopping = true;
        this.ready = false;
        if (!this.proc) return;
        const p = this.proc;
        try {
            await Promise.race([
                this.sendRequest('shutdown', null),
                new Promise((resolve) => setTimeout(resolve, 1000)),
            ]);
            this.sendNotification('exit', null);
        } catch (_) {
            // ignore shutdown errors
        }
        try {
            p.kill();
        } catch (_) {
            // ignore
        }
        this.proc = null;
        this._rejectAll(new Error('LSP stopped'));
    }

    _rejectAll(err) {
        for (const [, entry] of this.pending) {
            clearTimeout(entry.timer);
            entry.reject(err);
        }
        this.pending.clear();
    }

    _writeMessage(obj) {
        if (!this.proc || !this.proc.stdin.writable) return false;
        const body = JSON.stringify(obj);
        this.trace('->', body);
        const bodyBuf = Buffer.from(body, 'utf8');
        const header = Buffer.from(`Content-Length: ${bodyBuf.length}\r\n\r\n`, 'ascii');
        this.proc.stdin.write(Buffer.concat([header, bodyBuf]));
        return true;
    }

    sendRequest(method, params) {
        return new Promise((resolve, reject) => {
            if (!this.proc) {
                reject(new Error('derp lsp is not running'));
                return;
            }
            const id = this.nextId++;
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`LSP request ${method} timed out`));
            }, 5000);
            this.pending.set(id, { resolve, reject, timer });
            if (!this._writeMessage({ jsonrpc: '2.0', id, method, params })) {
                clearTimeout(timer);
                this.pending.delete(id);
                reject(new Error('LSP stdin not writable'));
            }
        });
    }

    sendNotification(method, params) {
        if (!this.proc) return;
        this._writeMessage({ jsonrpc: '2.0', method, params });
    }

    _onStdout(chunk) {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        while (true) {
            const sepIdx = this.buffer.indexOf('\r\n\r\n');
            if (sepIdx === -1) break;
            const headerStr = this.buffer.slice(0, sepIdx).toString('ascii');
            const m = /Content-Length:\s*(\d+)/i.exec(headerStr);
            if (!m) {
                this.buffer = this.buffer.slice(sepIdx + 4);
                continue;
            }
            const contentLen = parseInt(m[1], 10);
            const totalLen = sepIdx + 4 + contentLen;
            if (this.buffer.length < totalLen) break;
            const bodyStr = this.buffer.slice(sepIdx + 4, totalLen).toString('utf8');
            this.buffer = this.buffer.slice(totalLen);
            this.trace('<-', bodyStr);
            try {
                const msg = JSON.parse(bodyStr);
                this._handleMessage(msg);
            } catch (err) {
                this.log(`JSON parse error: ${err.message}`);
            }
        }
    }

    _handleMessage(msg) {
        if (Object.prototype.hasOwnProperty.call(msg, 'id') && this.pending.has(msg.id)) {
            const entry = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            clearTimeout(entry.timer);
            if (msg.error) {
                entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            } else {
                entry.resolve(msg.result);
            }
            return;
        }
        if (msg.method === 'textDocument/publishDiagnostics' && msg.params) {
            this._applyDiagnostics(msg.params);
        }
    }

    _applyDiagnostics(params) {
        if (!params.uri) return;
        let uri;
        try {
            uri = vscode.Uri.parse(params.uri);
        } catch (_) {
            return;
        }
        const diags = (params.diagnostics || []).map((d) => {
            const s = (d.range && d.range.start) || { line: 0, character: 0 };
            const e = (d.range && d.range.end) || { line: s.line, character: s.character + 1 };
            const range = new vscode.Range(s.line, s.character, e.line, e.character);
            let sev = vscode.DiagnosticSeverity.Error;
            if (d.severity === 2) sev = vscode.DiagnosticSeverity.Warning;
            else if (d.severity === 3) sev = vscode.DiagnosticSeverity.Information;
            else if (d.severity === 4) sev = vscode.DiagnosticSeverity.Hint;
            const diag = new vscode.Diagnostic(range, d.message || 'DerpL error', sev);
            diag.source = d.source || 'derp';
            return diag;
        });
        this.diagnostics.set(uri, diags);
    }

    didOpen(doc) {
        if (!this.ready) return;
        this.sendNotification('textDocument/didOpen', {
            textDocument: {
                uri: doc.uri.toString(),
                languageId: 'derp',
                version: doc.version,
                text: doc.getText(),
            },
        });
    }

    didChange(doc) {
        if (!this.ready) return;
        this.sendNotification('textDocument/didChange', {
            textDocument: {
                uri: doc.uri.toString(),
                version: doc.version,
            },
            contentChanges: [{ text: doc.getText() }],
        });
    }

    didSave(doc) {
        if (!this.ready) return;
        this.sendNotification('textDocument/didSave', {
            textDocument: { uri: doc.uri.toString() },
            text: doc.getText(),
        });
    }

    didClose(doc) {
        if (!this.ready) return;
        this.sendNotification('textDocument/didClose', {
            textDocument: { uri: doc.uri.toString() },
        });
        this.diagnostics.delete(doc.uri);
    }

    async hover(doc, position) {
        if (!this.ready) return null;
        try {
            const res = await this.sendRequest('textDocument/hover', {
                textDocument: { uri: doc.uri.toString() },
                position: { line: position.line, character: position.character },
            });
            if (!res || !res.contents) return null;
            const val = typeof res.contents === 'string'
                ? res.contents
                : (res.contents.value || '');
            if (!val) return null;
            const md = new vscode.MarkdownString(val);
            md.isTrusted = false;
            return new vscode.Hover(md);
        } catch (_) {
            return null;
        }
    }

    async definition(doc, position) {
        if (!this.ready) return null;
        try {
            const res = await this.sendRequest('textDocument/definition', {
                textDocument: { uri: doc.uri.toString() },
                position: { line: position.line, character: position.character },
            });
            if (!res) return null;
            const items = Array.isArray(res) ? res : [res];
            const locs = [];
            for (const item of items) {
                if (!item || !item.uri || !item.range) continue;
                const u = vscode.Uri.parse(item.uri);
                const r = new vscode.Range(
                    item.range.start.line,
                    item.range.start.character,
                    item.range.end.line,
                    item.range.end.character,
                );
                locs.push(new vscode.Location(u, r));
            }
            return locs.length === 1 ? locs[0] : (locs.length > 1 ? locs : null);
        } catch (_) {
            return null;
        }
    }

    async references(doc, position, includeDeclaration) {
        if (!this.ready) return null;
        try {
            const res = await this.sendRequest('textDocument/references', {
                textDocument: { uri: doc.uri.toString() },
                position: { line: position.line, character: position.character },
                context: { includeDeclaration: !!includeDeclaration },
            });
            if (!Array.isArray(res)) return null;
            return res.filter((item) => item && item.uri && item.range).map((item) => new vscode.Location(
                vscode.Uri.parse(item.uri),
                new vscode.Range(item.range.start.line, item.range.start.character, item.range.end.line, item.range.end.character),
            ));
        } catch (_) {
            return null;
        }
    }

    async documentSymbols(doc) {
        if (!this.ready) return null;
        try {
            const res = await this.sendRequest('textDocument/documentSymbol', {
                textDocument: { uri: doc.uri.toString() },
            });
            if (!Array.isArray(res)) return null;
            return res.filter((s) => s && s.name && s.range && s.selectionRange).map((s) => new vscode.DocumentSymbol(
                s.name,
                s.detail || '',
                Math.max(0, (s.kind || 1) - 1),
                new vscode.Range(s.range.start.line, s.range.start.character, s.range.end.line, s.range.end.character),
                new vscode.Range(s.selectionRange.start.line, s.selectionRange.start.character, s.selectionRange.end.line, s.selectionRange.end.character),
            ));
        } catch (_) {
            return null;
        }
    }

    async completion(doc, position) {
        if (!this.ready) return null;
        try {
            const res = await this.sendRequest('textDocument/completion', {
                textDocument: { uri: doc.uri.toString() },
                position: { line: position.line, character: position.character },
            });
            const items = Array.isArray(res) ? res : (res && Array.isArray(res.items) ? res.items : []);
            return items.map((it) => {
                const ci = new vscode.CompletionItem(it.label, it.kind ? Math.max(0, it.kind - 1) : vscode.CompletionItemKind.Text);
                if (it.detail) ci.detail = it.detail;
                return ci;
            });
        } catch (_) {
            return null;
        }
    }

    async signatureHelp(doc, position) {
        if (!this.ready) return null;
        try {
            const res = await this.sendRequest('textDocument/signatureHelp', {
                textDocument: { uri: doc.uri.toString() },
                position: { line: position.line, character: position.character },
            });
            if (!res || !Array.isArray(res.signatures) || res.signatures.length === 0) return null;
            const sh = new vscode.SignatureHelp();
            sh.activeSignature = res.activeSignature || 0;
            sh.activeParameter = res.activeParameter || 0;
            sh.signatures = res.signatures.map((s) => {
                const info = new vscode.SignatureInformation(s.label);
                if (Array.isArray(s.parameters)) {
                    info.parameters = s.parameters.map((p) => new vscode.ParameterInformation(p.label));
                }
                return info;
            });
            return sh;
        } catch (_) {
            return null;
        }
    }

    async codeActions(doc, range) {
        if (!this.ready) return null;
        try {
            const res = await this.sendRequest('textDocument/codeAction', {
                textDocument: { uri: doc.uri.toString() },
                range: {
                    start: { line: range.start.line, character: range.start.character },
                    end: { line: range.end.line, character: range.end.character },
                },
                context: { diagnostics: [] },
            });
            if (!Array.isArray(res)) return null;
            const actions = [];
            for (const act of res) {
                if (!act || !act.title) continue;
                const ca = new vscode.CodeAction(act.title, vscode.CodeActionKind.QuickFix);
                if (act.edit && act.edit.changes) {
                    const ws = new vscode.WorkspaceEdit();
                    for (const [uri, edits] of Object.entries(act.edit.changes)) {
                        const target = vscode.Uri.parse(uri);
                        for (const e of edits) {
                            ws.replace(target, new vscode.Range(e.range.start.line, e.range.start.character, e.range.end.line, e.range.end.character), e.newText);
                        }
                    }
                    ca.edit = ws;
                }
                actions.push(ca);
            }
            return actions;
        } catch (_) {
            return null;
        }
    }
}

/**
 * Format a DerpL document via `derp fmt <tmpfile>`.
 */
function formatWithDerpc(text, output) {
    return new Promise((resolve, reject) => {
        const bin = resolveDerpcPath();
        const tmpFile = path.join(
            os.tmpdir(),
            `vscode-derp-fmt-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.derp`,
        );
        fs.writeFile(tmpFile, text, 'utf8', (werr) => {
            if (werr) {
                reject(werr);
                return;
            }
            cp.execFile(
                bin,
                ['fmt', tmpFile],
                { env: buildDerpcEnv(), maxBuffer: 16 * 1024 * 1024, timeout: 10000 },
                (err, stdout, stderr) => {
                    fs.unlink(tmpFile, () => {});
                    if (err) {
                        output.appendLine(`[derp-fmt] error: ${stderr || err.message}`);
                        reject(err);
                        return;
                    }
                    resolve(stdout);
                },
            );
        });
    });
}

let lspClient = null;

async function activate(context) {
    const output = vscode.window.createOutputChannel('DerpL');
    const diagnostics = vscode.languages.createDiagnosticCollection('derp');
    const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusBar.command = 'derplang.restartServer';
    context.subscriptions.push(output, diagnostics, statusBar);

    const cfg = vscode.workspace.getConfiguration('derplang');
    if (cfg.get('enableLsp', true)) {
        lspClient = new DerpLspClient(output, diagnostics, statusBar);
        await lspClient.start();
    }

    // Document lifecycle sync (debounced on typing for smooth UX)
    const timers = new Map();
    context.subscriptions.push(
        vscode.workspace.onDidOpenTextDocument((doc) => {
            if (doc.languageId === 'derp' && lspClient) lspClient.didOpen(doc);
        }),
        vscode.workspace.onDidChangeTextDocument((ev) => {
            const doc = ev.document;
            if (doc.languageId !== 'derp' || !lspClient) return;
            const key = doc.uri.toString();
            if (timers.has(key)) clearTimeout(timers.get(key));
            timers.set(key, setTimeout(() => {
                timers.delete(key);
                if (lspClient) lspClient.didChange(doc);
            }, 150));
        }),
        vscode.workspace.onDidSaveTextDocument((doc) => {
            if (doc.languageId === 'derp' && lspClient) lspClient.didSave(doc);
        }),
        vscode.workspace.onDidCloseTextDocument((doc) => {
            if (doc.languageId === 'derp' && lspClient) lspClient.didClose(doc);
        }),
    );

    // Hover, Definition, References, Symbols, Completion, SignatureHelp & CodeAction providers backed by `derp lsp`
    const selector = { scheme: 'file', language: 'derp' };
    context.subscriptions.push(
        vscode.languages.registerHoverProvider(selector, {
            provideHover(doc, pos) {
                return lspClient ? lspClient.hover(doc, pos) : null;
            },
        }),
        vscode.languages.registerDefinitionProvider(selector, {
            provideDefinition(doc, pos) {
                return lspClient ? lspClient.definition(doc, pos) : null;
            },
        }),
        vscode.languages.registerReferenceProvider(selector, {
            provideReferences(doc, pos, ctx) {
                return lspClient ? lspClient.references(doc, pos, ctx && ctx.includeDeclaration) : null;
            },
        }),
        vscode.languages.registerDocumentSymbolProvider(selector, {
            provideDocumentSymbols(doc) {
                return lspClient ? lspClient.documentSymbols(doc) : null;
            },
        }),
        vscode.languages.registerCompletionItemProvider(selector, {
            provideCompletionItems(doc, pos) {
                return lspClient ? lspClient.completion(doc, pos) : null;
            },
        }, '.'),
        vscode.languages.registerSignatureHelpProvider(selector, {
            provideSignatureHelp(doc, pos) {
                return lspClient ? lspClient.signatureHelp(doc, pos) : null;
            },
        }, '(', ','),
        vscode.languages.registerCodeActionsProvider(selector, {
            provideCodeActions(doc, range) {
                return lspClient ? lspClient.codeActions(doc, range) : null;
            },
        }),
    );

    // Formatting provider backed by `derp fmt`
    context.subscriptions.push(
        vscode.languages.registerDocumentFormattingEditProvider(
            [{ language: 'derp' }],
            {
                async provideDocumentFormattingEdits(doc) {
                    const original = doc.getText();
                    try {
                        const formatted = await formatWithDerpc(original, output);
                        if (formatted === original) return [];
                        const fullRange = new vscode.Range(
                            doc.positionAt(0),
                            doc.positionAt(original.length),
                        );
                        return [vscode.TextEdit.replace(fullRange, formatted)];
                    } catch (err) {
                        vscode.window.showErrorMessage(`DerpL format failed: ${err.message}`);
                        return [];
                    }
                },
            },
        ),
    );

    // Commands
    context.subscriptions.push(
        vscode.commands.registerCommand('derplang.formatDocument', async () => {
            await vscode.commands.executeCommand('editor.action.formatDocument');
        }),
        vscode.commands.registerCommand('derplang.restartServer', async () => {
            if (lspClient) {
                await lspClient.stop();
                await lspClient.start();
                vscode.window.showInformationMessage('DerpL LSP restarted.');
            } else {
                lspClient = new DerpLspClient(output, diagnostics, statusBar);
                await lspClient.start();
            }
        }),
        vscode.commands.registerCommand('derplang.checkFile', () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor || editor.document.languageId !== 'derp') return;
            const bin = resolveDerpcPath();
            const term = vscode.window.createTerminal('DerpL Check');
            term.show();
            term.sendText(`"${bin}" check "${editor.document.fileName}"`);
        }),
        vscode.commands.registerCommand('derplang.testFile', () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor || editor.document.languageId !== 'derp') return;
            const bin = resolveDerpcPath();
            const term = vscode.window.createTerminal('DerpL Test');
            term.show();
            term.sendText(`ASAN_OPTIONS=detect_leaks=1 "${bin}" test "${editor.document.fileName}" --sanitize`);
        }),
    );
}

async function deactivate() {
    if (lspClient) {
        await lspClient.stop();
        lspClient = null;
    }
}

module.exports = { activate, deactivate };
