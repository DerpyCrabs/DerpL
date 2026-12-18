import { layerReply } from './ai_layer_reply.mjs'
// Dependency capture, provider and model identities, scoped request overrides.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dirs = args.filter((s) => s !== '--miri')
const modules = (dir) => {
  const req = createRequire(resolve(dir, '../package.json'))
  return (name) => import(req.resolve(name))
}
const v4 = modules(dirs[0] ?? 'target/effect-reference/node_modules')
const v3 = modules(dirs[1] ?? 'target/effect-google-reference/node_modules')
const models = { openai: 'gpt-4.1', anthropic: 'claude-sonnet-4-6', google: 'gemini-2.5-flash' }
const captures = { effect: [], derpl: [] }
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const data = JSON.parse(Buffer.concat(chunks))
  const [, sdk, provider, ...path] = req.url.split('/')
  const model = models[provider]
  const first = (data.input ?? data.messages ?? data.contents)[0]
  const prompt = first.parts?.[0].text ?? first.content?.[0]?.text ?? first.content
  const config = data.generationConfig ?? data
  const auth = req.headers.authorization ?? req.headers['x-api-key'] ?? req.headers['x-goog-api-key']
  assert.equal(auth, provider === 'openai' ? 'Bearer fixture' : 'fixture')
  captures[sdk].push({ base: req.headers['x-client'], scope: req.headers['x-scope'], path: path.join('/'), provider, model: data.model ?? model, prompt, temperature: config.temperature,
    seed: config.seed, topP: config.top_p ?? config.topP, limit: config.max_tokens ?? config.max_output_tokens ?? config.maxOutputTokens })
  return layerReply(res, provider, model, prompt, data, path)
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  for (const [provider, prefix] of [['openai', 'OpenAi'], ['anthropic', 'Anthropic'], ['google', 'Google']]) {
    const google = provider === 'google'
    const load = google ? v3 : v4
    const { Effect, Config, Layer, Redacted, Stream } = await load('effect')
    const { Model, LanguageModel } = await load(google ? '@effect/ai' : 'effect/ai')
    const { FetchHttpClient, HttpClient, HttpClientRequest } = await load(google ? '@effect/platform' : 'effect/http')
    const sdk = await load('@effect/ai-' + provider)
    const Client = sdk[prefix + 'Client']
    const Adapter = sdk[prefix + 'LanguageModel']
    const client = Client.layer({ apiUrl: origin + '/effect/' + provider, apiKey: Redacted.make('fixture') })
      .pipe(Layer.provide(FetchHttpClient.layer))
    const name = models[provider]
    const key = provider === 'openai' ? 'max_output_tokens' : 'max_tokens'
    const generation = (temperature, maxOutputTokens) => ({ generationConfig: { temperature, maxOutputTokens, topP: 0.75 } })
    const config = google ? generation(0.25, 32) : { temperature: 0.25, top_p: 0.75, [key]: 32, ...(provider === 'openai' ? { seed: 42 } : {}) }
    const model = Adapter.model(name, config)
    assert.equal(model.provider, provider)
    const program = Effect.gen(function* () {
      if (google) assert.equal(yield* Adapter.Config.getOrUndefined, undefined)
      const bound = yield* (google ? model : model.captureRequirements)
      const ask = prompt => Effect.gen(function* () {
        assert.equal(yield* Model.ProviderName, provider)
        if (!google) assert.equal(yield* Model.ModelName, name)
        const answer = yield* LanguageModel.generateText({ prompt })
        assert.equal(answer.text, 'ok')
      })
      const outer = Effect.gen(function* () {
        if (google) assert.equal((yield* Adapter.Config.getOrUndefined).generationConfig.temperature, 0.5)
        yield* ask('outer')
        const nested = ask('nested')
        yield* (google ? Effect.provideService(nested, Adapter.Config, { generationConfig: { temperature: 0.5, maxOutputTokens: 8 } })
          : Adapter.withConfigOverride(nested, { [key]: 8 }))
        yield* ask('restored')
      })
      const run = Effect.gen(function* () {
        yield* ask('base')
        yield* (google ? Effect.provideService(outer, Adapter.Config, generation(0.5, 32))
          : outer.pipe(Adapter.withConfigOverride({ temperature: 0.5 })))
        yield* ask('last')
      })
      yield* Effect.provide(run, bound)
      const made = yield* Adapter.make({ model: name, config })
      const result = yield* made.generateText({ prompt: 'captured' })
      assert.equal(result.text, 'ok')
    })
    await Effect.runPromise(program.pipe(Effect.provide(client)))
    assert.deepEqual(captures.effect.slice(-6).map(s => [s.temperature, s.topP, s.limit]),
      [[0.25, 0.75, 32], [0.5, 0.75, 32], [0.5, google ? undefined : 0.75, 8], [0.5, 0.75, 32], [0.25, 0.75, 32], [0.25, 0.75, 32]])
    const Settings = sdk[prefix + 'Config']
    const current = Settings[prefix + 'Config'].getOrUndefined
    const header = (key, value) => (http) => HttpClient.mapRequest(http, HttpClientRequest.setHeader(key, value))
    const base = Client.layerConfig({ apiUrl: Config.succeed(origin + '/effect/' + provider),
      apiKey: Config.succeed(Redacted.make('fixture')), transformClient: header('x-client', 'base') })
    const outer = header('x-scope', 'outer')
    const inner = header('x-scope', 'inner')
    const layer = Adapter.layer({ model: name, config })
    const ask = prompt => Effect.gen(function* () {
      const result = yield* LanguageModel.generateText({ prompt })
      assert.equal(result.text, 'ok')
    })
    const scoped = Effect.gen(function* () {
      assert.equal((yield* current).transformClient, outer)
      yield* ask('scoped')
      const fail = Effect.gen(function* () {
        assert.equal((yield* current).transformClient, inner)
        yield* ask('inner')
        return yield* Effect.fail('stop')
      })
      assert.equal(yield* Effect.flip(Settings.withClientTransform(fail, inner)), 'stop')
      assert.equal((yield* current).transformClient, outer)
      yield* ask('resume')
      const parts = Array.from(yield* Stream.runCollect(LanguageModel.streamText({ prompt: 'stream' })))
      assert.equal(parts.filter(p => p.type === 'text-delta').map(p => p.delta).join(''), 'ok')
    })
    const use = Effect.gen(function* () {
      assert.equal(yield* current, undefined)
      yield* Effect.provide(scoped.pipe(Settings.withClientTransform(outer)), layer)
      assert.equal(yield* current, undefined)
      const bound = yield* (google ? model : model.captureRequirements)
      yield* Effect.provide(ask('layer'), bound)
      yield* Effect.provide(ask('layer'), bound)
    })
    await Effect.runPromise(use.pipe(Effect.provide(base), Effect.provide(FetchHttpClient.layer)))
    const rows = captures.effect.slice(-6)
    assert.ok(rows.every(row => row.base === 'base'))
    assert.deepEqual(rows.map(row => row.scope),
      ['outer', 'inner', 'outer', provider === 'openai' ? 'outer' : undefined, undefined, undefined])
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-layer-miri' : 'target/ai-layer-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_layer']
    : ['test', 'libs/ai', '--filter', 'effect_ai_layer', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_LAYER: origin + '/derpl', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output + JSON.stringify(captures.derpl.at(-1)))
  for (const test of ['http']) assert.ok(output.includes('PASS effect_ai_layer_' + test), output)
  assert.equal(captures.effect.length, 36)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS 36 HTTP exchanges per SDK, model layers, buffered and SSE routing, nested client and model configuration')
} finally {
  server.closeAllConnections()
  server.close()
}
