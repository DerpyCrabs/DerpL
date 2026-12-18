// One process compares plan attempts, scoped model identity and live session settings.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { summarize } from './ai_collected_parts.mjs'
import { layerReply } from './ai_layer_reply.mjs'

const [dir = 'target/effect-reference/node_modules', googleDir = 'target/effect-google-reference/node_modules',
  wsDir = 'target/effect-ws-reference/node_modules'] = process.argv.slice(2).filter(s => s !== '--miri')
const modules = path => {
  const local = createRequire(resolve(path, '../package.json'))
  return name => import(local.resolve(name))
}
const load = modules(dir)
const google = modules(googleDir)
const { Effect, ExecutionPlan, Layer, Redacted, Schema, Stream } = await load('effect')
const { Chat, LanguageModel, Tool, Toolkit, TranscriptionModel } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const { Socket } = await load('effect/socket')
const { WebSocket, WebSocketServer } = createRequire(resolve(wsDir, '../package.json'))('ws')
const { OpenAiClient, OpenAiTranscriptionModel } = await load('@effect/ai-openai')
const adapters = [
  ['openai', 'OpenAi', 'gpt-4.1', 'gpt-4.1-mini'],
  ['anthropic', 'Anthropic', 'claude-sonnet-4-6', 'claude-haiku-4-5'],
  ['google', 'Google', 'gemini-2.5-flash', 'gemini-2.5-pro'],
]
const captures = () => ({ models: [], attempts: [], audio: [] })
const peers = { effect: captures(), derpl: captures() }
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const data = JSON.parse(Buffer.concat(chunks))
  const [, sdk, ...path] = req.url.split('/')
  const peer = peers[sdk]
  const provider = data.input ? 'openai' : data.messages ? 'anthropic' : 'google'
  const auth = req.headers.authorization ?? req.headers['x-api-key'] ?? req.headers['x-goog-api-key']
  assert.equal(auth, provider === 'openai' ? 'Bearer fixture' : 'fixture')
  const rows = data.input ?? data.messages ?? data.contents
  assert.equal(rows.length, 1, 'a previous attempt leaked into history')
  const first = rows[0]
  const prompt = first.parts?.[0].text ?? first.content?.[0]?.text ?? first.content
  const model = provider === 'google' ? path.at(-1).split(':')[0] : data.model
  if (!['detached', 'persist', 'exhaust', 'handler'].includes(prompt)) {
    const config = data.generationConfig ?? data
    peer.models.push({ provider, model, path: path.join('/'), prompt, temperature: config.temperature,
      topP: config.topP ?? config.top_p, limit: config.maxOutputTokens ?? config.max_tokens ?? config.max_output_tokens })
    return layerReply(res, provider, model, prompt, data, path)
  }
  const attempt = 1 + peer.attempts.filter(x => x.prompt === prompt).length
  const format = data.text?.format ?? data.output_config?.format
  peer.attempts.push({ provider, model, prompt, attempt, tools: data.tools.map(t => t.name), format: format?.type })
  assert.equal(format?.type, prompt === 'handler' ? undefined : 'json_schema')
  const good = attempt === 3 && prompt !== 'exhaust' || attempt === 2 && prompt === 'detached'
  const text = prompt === 'handler' ? 'done' : good ? '{"x":17}' : prompt === 'detached' ? '{"x":false}' : '{"x":0}'
  const usage = { input_tokens: 7, output_tokens: 4 }
  const id = 'call_' + attempt
  res.writeHead(200, { 'content-type': 'application/json' })
  if (provider === 'openai') return res.end(JSON.stringify({
    object: 'response', status: 'completed', created_at: 1700000000, id: 'resp_' + attempt, model,
    output: [
      { type: 'function_call', id: 'fc_one', call_id: id, name: 'lookup', arguments: JSON.stringify({ x: attempt }), status: 'completed' },
      { type: 'message', id: 'msg_0', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', annotations: [], text }] },
    ], usage: { ...usage, total_tokens: 11, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
  }))
  res.end(JSON.stringify({ id: 'msg_3', role: 'assistant', type: 'message', model, usage, stop_reason: 'tool_use',
    stop_sequence: null, content: [{ type: 'tool_use', id, name: 'lookup', input: { x: attempt } }, { type: 'text', text }] }))
})
const sockets = new WebSocketServer({ server })
sockets.on('connection', (ws, req) => {
  const [, sdk, path] = req.url.split('/')
  assert.equal(path, 'realtime?intent=transcription')
  assert.equal(req.headers.authorization, 'Bearer fixture')
  const frames = []
  peers[sdk].audio.push(frames)
  ws.on('message', raw => {
    const frame = JSON.parse(raw)
    frames.push(frame)
    if (frame.type === 'input_audio_buffer.clear') ws.send(JSON.stringify({ type: 'error',
      error: { event_id: 'effect_flush_commit', code: 'input_audio_buffer_commit_empty' } }))
  })
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
const apiUrl = origin + '/effect'
const expected = []

async function comparePlans() {
  const steps = []
  for (const [provider, prefix, model] of adapters.slice(0, 2)) {
    const sdk = await load('@effect/ai-' + provider)
    const client = sdk[prefix + 'Client'].layer({ apiUrl: apiUrl + '/' + provider, apiKey: Redacted.make('fixture') })
      .pipe(Layer.provide(FetchHttpClient.layer))
    const config = provider === 'openai' ? { store: false, max_output_tokens: 4096 } : { max_tokens: 4096 }
    const provide = sdk[prefix + 'LanguageModel'].layer({ model, config }).pipe(Layer.provide(client))
    steps.push({ provide, attempts: provider === 'openai' ? 2 : 1 })
  }
  const plan = ExecutionPlan.make(...steps)
  const record = Schema.Struct({ x: Schema.Number })
  const toolkit = Toolkit.make(Tool.make('lookup', { parameters: record, success: record, failure: record }))
  for (const prompt of ['detached', 'persist', 'exhaust', 'handler']) {
    const calls = []
    const handlers = toolkit.toLayer({ lookup: ({ x }) => Effect.gen(function* () {
      calls.push(x)
      if (prompt === 'handler' && calls.length === 1) return yield* Effect.fail({ x: 0 })
      return { x: x + 2 }
    }) })
    const chat = await Effect.runPromise(Chat.empty)
    const before = await Effect.runPromise(chat.exportJson)
    const options = { prompt, toolkit, objectName: 'Counter', schema: Schema.Struct({ x: Schema.Literal(17) }) }
    const task = prompt === 'handler' ? chat.generateText({ prompt, toolkit }) :
      prompt === 'detached' ? LanguageModel.generateObject(options) : chat.generateObject(options)
    const operation = Effect.withExecutionPlan(task, plan).pipe(Effect.provide(handlers))
    if (prompt === 'exhaust') {
      const error = await Effect.runPromise(Effect.flip(operation))
      assert.equal(error.reason._tag, 'StructuredOutputError')
    } else {
      const answer = await Effect.runPromise(operation)
      if (prompt !== 'handler') assert.deepEqual(answer.value, { x: 17 })
      expected.push(summarize(answer))
    }
    assert.deepEqual(calls, ['persist', 'exhaust'].includes(prompt) ? [1, 2, 3] : [1, 2])
    if (['detached', 'exhaust'].includes(prompt)) assert.equal(await Effect.runPromise(chat.exportJson), before)
  }
}

async function compareModels() {
  for (const [provider, prefix, model, alternate] of adapters) {
    const legacy = provider === 'google'
    const use = legacy ? google : load
    const { Effect: E, Layer: L, Redacted: R, Stream: S } = await use('effect')
    const { LanguageModel: LM, Model } = await use(legacy ? '@effect/ai' : 'effect/ai')
    const { FetchHttpClient: Http } = await use(legacy ? '@effect/platform' : 'effect/http')
    const sdk = await use('@effect/ai-' + provider)
    const Adapter = sdk[prefix + 'LanguageModel']
    const client = sdk[prefix + 'Client'].layer({ apiUrl, apiKey: R.make('fixture') }).pipe(L.provide(Http.layer))
    const config = legacy ? { generationConfig: { maxOutputTokens: 32, temperature: 0.25, topP: 0.75 } } :
      { [provider === 'openai' ? 'max_output_tokens' : 'max_tokens']: 32, temperature: 0.25, top_p: 0.75 }
    const named = Adapter.model(model, config)
    const scope = (effect, name) => legacy ? E.provideService(effect, Adapter.Config, { model: name }) :
      Adapter.withConfigOverride(effect, { model: name })
    const ask = prompt => E.gen(function* () {
      if (!legacy) assert.equal(yield* Model.ModelName, model)
      assert.equal((yield* LM.generateText({ prompt })).text, 'ok')
    })
    await E.runPromise(E.gen(function* () {
      const layer = yield* (legacy ? named : named.captureRequirements)
      const outer = E.gen(function* () {
        yield* ask('outer')
        const inside = E.flatMap(ask('inside'), () => E.fail('stop'))
        assert.equal(yield* E.flip(scope(inside, model)), 'stop')
        const parts = Array.from(yield* S.runCollect(LM.streamText({ prompt: 'stream' })))
        assert.equal(parts.filter(p => p.type === 'text-delta').map(p => p.delta).join(''), 'ok')
      })
      yield* E.provide(E.gen(function* () {
        yield* scope(outer, alternate)
        yield* ask('base')
        const service = E.flatMap(ask('service'), () => E.fail('stop'))
        assert.equal(yield* E.flip(scope(service, alternate)), 'stop')
        yield* ask('restored')
      }), layer)
    }).pipe(E.provide(client)))
    assert.deepEqual(peers.effect.models.slice(-6).map(row => row.model), [alternate, model, alternate, model, alternate, model])
  }
}

async function compareRealtime() {
  const log = 'item.input_audio_transcription.logprobs'
  const realtime = { include: [log, log], noise_reduction: { type: 'far_field' },
    turn_detection: { type: 'semantic_vad', eagerness: 'high' }, flushTimeout: '3 seconds' }
  const client = OpenAiClient.layer({ apiUrl, apiKey: Redacted.make('fixture') }).pipe(Layer.provide(FetchHttpClient.layer))
  const layer = OpenAiTranscriptionModel.layerRealtime({ model: 'gpt-4o-transcribe',
    config: { language: 'en', prompt: 'Names', realtime } }).pipe(Layer.provide(client),
    Layer.provide(Layer.succeed(Socket.WebSocketConstructor, (url, opts) => new WebSocket(url, { headers: opts.headers }))))
  await Effect.runPromise(Effect.gen(function* () {
    for (const override of [undefined, {}, { include: [], noise_reduction: null }, undefined]) {
      const request = TranscriptionModel.transcribeLive({ audio: Stream.make(Uint8Array.of(0, 1)),
        format: { channels: 1, sampleRate: 24000, encoding: 'pcm16' }, language: override && !override.include ? 'de' : undefined,
      }).pipe(Stream.runCollect)
      yield* (override ? OpenAiTranscriptionModel.withConfigOverride(request, { realtime: override }) : request)
    }
  }).pipe(Effect.provide(layer)))
  assert.deepEqual(peers.effect.audio.map(f => f[0].session.include), [[log, log], undefined, [], [log, log]])
}

try {
  await comparePlans()
  await compareModels()
  await compareRealtime()
  const child = spawn(process.env.DERP || 'bin/derp', ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_attempts'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), env: { ...process.env, DERP_AI_ATTEMPTS: origin + '/derpl' },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  for (const test of ['bound', 'model', 'realtime']) assert.ok(output.includes('PASS effect_ai_attempts_' + test), output)
  const actual = output.split('\n').filter(line => line.startsWith('{"collected"')).map(line => JSON.parse(line))
  assert.deepEqual(actual, JSON.parse(JSON.stringify(expected)))
  assert.equal(peers.effect.attempts.length, 10)
  assert.equal(peers.effect.models.length, 18)
  assert.deepEqual(peers.derpl, peers.effect)
  console.log('PASS 10 plan attempts, 18 scoped model calls and 4 realtime sessions per SDK')
} finally {
  for (const socket of sockets.clients) socket.terminate()
  sockets.close()
  server.closeAllConnections()
  server.close()
}
