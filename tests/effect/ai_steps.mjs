// Test the chat step budget with real HTTP, tools and persisted history.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dir = args.find((s) => s !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const load = (name) => import(req.resolve(name))
const { Effect, Layer, Redacted, Stream, Schema } = await load('effect')
const { Chat, Prompt, Tool, Toolkit } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const { AnthropicClient, AnthropicLanguageModel } = await load('@effect/ai-anthropic')
const captures = { effect: [], derpl: [] }
const model = 'claude-sonnet-4-6'
const server = createServer(async (req, res) => {
  const buffers = []
  for await (const chunk of req) buffers.push(chunk)
  const { model, messages, tools, tool_choice } = JSON.parse(Buffer.concat(buffers))
  const [, sdk] = req.url.split('/')
  const prompt = messages[0].content
  const mode = typeof prompt === 'string' ? prompt : prompt[0].text
  const results = messages.flatMap((m) => typeof m.content === 'string' ? [] : m.content.filter((p) => p.type === 'tool_result'))
  captures[sdk].push({ mode, model, names: tools.map((t) => t.name), tool_choice, results })
  const n = results.length
  const tool = mode !== 'stop' && (n === 0 || mode === 'more')
  const call = { type: 'tool_use', name: 'ping', id: 'tc_' + n, input: {} }
  const usage = { input_tokens: 7, output_tokens: 1 }
  const message = { type: 'message', id: 'msg_' + n, role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const send = (e) => res.write('event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n')
  send({ type: 'message_start', message })
  send({ type: 'content_block_start', index: 0, content_block: tool ? call : { type: 'text', text: '' } })
  send({ type: 'content_block_delta', index: 0, delta: tool
    ? { type: 'input_json_delta', partial_json: '{}' } : { type: 'text_delta', text: 'done' } })
  send({ type: 'content_block_stop', index: 0 })
  const reason = mode === 'length' ? 'max_tokens' : tool ? 'tool_use' : 'end_turn'
  send({ type: 'message_delta', delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 3 } })
  send({ type: 'message_stop' })
  res.end()
})
const root = await mkdtemp(join(tmpdir(), 'derpl-chat-steps-'))
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const client = AnthropicClient.layer({ apiUrl: origin + '/effect', apiKey: Redacted.make('fixture') })
    .pipe(Layer.provide(FetchHttpClient.layer))
  const layer = AnthropicLanguageModel.layer({ model, config: { max_tokens: 4096 } }).pipe(Layer.provide(client))
  const expected = []
  for (const mode of ['cap', 'more', 'zero', 'continue', 'approval', 'client', 'length', 'stop', 'cancel']) {
    const maxSteps = ({ cap: 1, more: 2, zero: 0 })[mode] ?? 4
    const toolkit = Toolkit.make(Tool.make('ping', { description: 'Ping service', success: Schema.Int,
      needsApproval: mode === 'approval', execution: mode === 'client' ? 'client' : 'server' }))
    const handlers = toolkit.toLayer(mode === 'client' ? {} : { ping: () => Effect.succeed(42) })
    const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.provide(handlers)))
    const round = async (chat, prompt) => {
      const stream = chat.streamText({ prompt, toolkit, toolChoice: 'required', maxSteps })
      return Array.from(await run(Stream.runCollect(mode === 'cancel'
        ? stream.pipe(Stream.takeUntil((p) => p.type === 'text-delta')) : stream)))
    }
    const chat = await run(Chat.empty)
    const parts = await round(chat, mode)
    const snapshot = await run(chat.exportJson)
    if (mode === 'cancel') assert.ok(snapshot.includes('done'))
    if (mode === 'approval') {
      const { approvalId } = parts.find((p) => p.type === 'tool-approval-request')
      const decision = Prompt.toolApprovalResponsePart({ approvalId, approved: true })
      const restored = await run(Chat.fromJson(snapshot))
      parts.push(...await round(restored, Prompt.fromMessages([Prompt.toolMessage({ content: [decision] })])))
    }
    const events = parts.flatMap((p) => {
      switch (p.type) {
        case 'tool-call': return [p.id]
        case 'tool-result': return [p.isFailure ? 'failed' : String(p.result)]
        case 'tool-approval-request': return ['approve']
        case 'text-delta': return [p.delta]
        case 'finish': return [p.reason]
        default: return []
      }
    })
    expected.push({ mode, events, rounds: parts.filter((p) => p.type === 'finish').length })
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-steps-miri' : 'target/ai-steps-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_steps']
    : ['test', 'libs/ai', '--filter', 'effect_ai_steps', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_STEPS_HTTP: origin + '/derpl/v1/messages', DERP_AI_STEPS_DIR: root, DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  for (const name of ['budget', 'http']) assert.ok(output.includes('PASS effect_ai_steps_' + name), output)
  const actual = output.split('\n').filter((s) => s.startsWith('{"mode"')).map((s) => JSON.parse(s))
  assert.deepEqual(actual, expected)
  assert.deepEqual(captures.derpl, captures.effect)
  assert.equal(captures.effect.length, 13)
  console.log('PASS 9 chat budgets and stop conditions, 13 HTTP exchanges per SDK, persisted approvals and partial output')
} finally {
  server.closeAllConnections()
  server.close()
  await rm(root, { force: true, recursive: true })
}
