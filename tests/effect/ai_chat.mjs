// Persisted Effect.Chat and DerpL sessions. Every generation re-opens the
// session so the next wire request observes only committed history.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, readdir, stat } from 'node:fs/promises'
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
const { Chat } = await load('effect/ai')
const { Persistence } = await load('effect/persistence')
const { FetchHttpClient } = await load('effect/http')
const { OpenAiClient, OpenAiLanguageModel } = await load('@effect/ai-openai')
const model = 'gpt-4.1'
const turns = [
  ['first', 'hello'], ['invalid', '{"key":42}'], ['object', '{"key":"typed"}'],
  ['interrupted', 'partial'], ['again', 'done'],
]
const captures = { effect: [], derpl: [] }
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const { input, model: requested, stream, text } = JSON.parse(Buffer.concat(chunks))
  const [, sdk, path] = req.url.split('/')
  assert.equal(path, 'responses')
  assert.equal(req.method, 'POST')
  assert.equal(requested, model)
  const index = captures[sdk].length
  const [prompt, answer] = turns[index]
  const records = input.map((item) => {
    assert.ok(item.role === 'assistant' || item.role === 'user', JSON.stringify(item))
    return [item.role, typeof item.content === 'string' ? item.content : item.content.map((p) => p.text).join('')]
  })
  assert.deepEqual(records.at(-1), ['user', prompt])
  assert.equal(!!stream, index > 2)
  if (index === 1 || index === 2) assert.equal(text.format.type, 'json_schema')
  captures[sdk].push(records)
  const item = { type: 'message', id: 'msg_' + index, role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: answer, annotations: [] }] }
  const response = { object: 'response', status: 'completed', created_at: 1700000000, id: 'resp_' + index, model,
    output: [item], usage: { input_tokens: 7, output_tokens: 4, total_tokens: 11,
      input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } }
  if (!stream) {
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify(response))
  }
  const events = [
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
    { type: 'response.output_text.delta', item_id: item.id, content_index: 0, output_index: 0, delta: answer },
  ]
  if (prompt === 'interrupted') {
    events.push({ type: 'response.failed', response: {
      ...response, output: [], status: 'failed', error: { code: 'server_error', message: 'interrupted' },
    } })
  } else {
    events.push({ type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response })
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const [sequence_number, event] of events.entries()) {
    res.write('data: ' + JSON.stringify({ ...event, sequence_number }) + '\n\n')
  }
  res.end()
})

const root = await mkdtemp(join(tmpdir(), 'derpl-chat-'))
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const client = OpenAiClient.layer({ apiUrl: origin + '/effect', apiKey: Redacted.make('fixture') })
    .pipe(Layer.provide(FetchHttpClient.layer))
  const layer = OpenAiLanguageModel.layer({ model, config: { store: false, max_output_tokens: 4096 } })
    .pipe(Layer.provide(client))
  const id = 'shared'
  await Effect.runPromise(Effect.gen(function*() {
    const sessions = yield* Chat.makePersisted({ storeId: 'http' })
    const other = yield* Chat.Persistence
    const missing = yield* Effect.flip(sessions.get(id))
    assert.ok(missing instanceof Chat.ChatNotFoundError)
    assert.equal(missing.chatId, id)
    const chat = yield* sessions.getOrCreate(id)
    assert.equal(chat.id, id)
    assert.ok((yield* Effect.flip(other.get(id))) instanceof Chat.ChatNotFoundError)
    assert.equal((yield* chat.generateText({ prompt: 'first' })).text, 'hello')
    const schema = Schema.Struct({ key: Schema.String })
    yield* Effect.flip((yield* sessions.get(id)).generateObject({ prompt: 'invalid', schema }))
    const obj = yield* (yield* sessions.get(id)).generateObject({ prompt: 'object', schema })
    assert.equal(obj.value.key, 'typed')
    const partial = yield* Stream.runCollect((yield* sessions.get(id)).streamText({ prompt: 'interrupted' }))
    assert.ok(Array.from(partial).some((part) => part.type === 'text-delta' && part.delta === 'partial'))
    const last = yield* sessions.getOrCreate(id)
    yield* Stream.runDrain(last.streamText({ prompt: 'again' }))
    yield* last.save
    const saved = yield* (yield* sessions.get(id)).export
    assert.deepEqual(saved.content.at(-1).content.map((p) => p.text), ['done'])
    yield* sessions.getOrCreate('expires', { timeToLive: 0 })
    assert.ok((yield* Effect.flip(sessions.get('expires'))) instanceof Chat.ChatNotFoundError)
  }).pipe(Effect.provide(layer), Effect.provide(Chat.layerPersisted({ storeId: 'another' })),
    Effect.provide(Persistence.layerBackingMemory)))
  const expected = []
  for (const [index, [prompt, answer]] of turns.entries()) {
    expected.push(['user', prompt])
    assert.deepEqual(captures.effect[index], expected)
    if (prompt === 'invalid') expected.pop()
    else expected.push(['assistant', answer])
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-chat-miri' : 'target/ai-chat-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_chat']
    : ['test', 'libs/ai', '--filter', 'effect_ai_chat', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_EFFECT_AI_CHAT: origin + '/derpl/responses',
      DERP_EFFECT_AI_DIR: root, DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  for (const test of ['storage', 'http', 'agent', 'rollback']) assert.ok(output.includes('PASS effect_ai_chat_' + test), output)
  assert.deepEqual(captures.derpl, captures.effect)
  const files = await readdir(root, { recursive: true })
  assert.ok(files.some((name) => name.endsWith('.chat')))
  for (const file of files) {
    const entry = await stat(join(root, file))
    assert.equal(entry.mode & 0o777, entry.isDirectory() ? 0o700 : 0o600)
  }
  console.log('PASS 5 HTTP exchanges per SDK, persisted chat, typed generation, schema rollback, interrupted stream, TTL and stale writer')
} finally {
  server.closeAllConnections()
  server.close()
  await rm(root, { recursive: true, force: true })
}
