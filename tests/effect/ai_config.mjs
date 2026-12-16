// Compare client layers, model listing and caller-supplied SSE codecs.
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
const captures = { effect: [], derpl: [] }
const server = createServer(async (req, res) => {
  const [, sdk, provider, ...parts] = req.url.split('/')
  let text = ''
  for await (const chunk of req) text += chunk
  const path = '/' + parts.join('/')
  const headers = {}
  for (const key of ['authorization', 'x-goog-api-key', 'x-api-key', 'anthropic-version',
    'openai-organization', 'openai-project', 'x-probe']) headers[key] = req.headers[key]
  const entry = { provider, method: req.method, path, headers, body: text && JSON.parse(text) }
  captures[sdk].push(entry)
  if (path.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    const model = { id: 'fixture-model', display_name: 'example', created_at: '2024-01-01T00:00:00Z', type: 'model' }
    return res.end(JSON.stringify(provider === 'google'
      ? { models: [{ version: '1', name: 'models/m', baseModelId: 'm' }], nextPageToken: 'next' }
      : provider === 'anthropic'
        ? { data: [model], has_more: false, first_id: model.id, last_id: model.id }
        : { object: 'list', data: [{ id: 'm', object: 'model' }] }))
  }
  if (path === '/reject') {
    res.writeHead(429, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ error: { type: 'rate_limit_error', message: 'slow down', code: 'rate_limit_exceeded' } }))
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  if (path === '/invalid') return res.end('data: {"x":false}\n\n')
  if (path === '/retry') return res.end('id: 42\nretry: 42\n\n')
  res.write('id: 42\nevent: probe\ndata: {\n')
  res.end('data: "x":1}\n\ndata: {"x":2}\n\n')
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  for (const [provider, prefix] of [['openai', 'OpenAi'], ['anthropic', 'Anthropic'], ['google', 'Google']]) {
    const google = provider === 'google'
    const openai = provider === 'openai'
    const load = google ? v3 : v4
    const { Effect, Config, Stream, Redacted, Schema } = await load('effect')
    const { HttpClient, HttpClientRequest, FetchHttpClient } = await load(google ? '@effect/platform' : 'effect/http')
    const sdk = await load('@effect/ai-' + provider)
    const Client = sdk[prefix + 'Client']
    const Service = Client[prefix + 'Client']
    const Settings = sdk[prefix + 'Config']
    const current = Settings[prefix + 'Config'].getOrUndefined
    const secret = (value) => Config.succeed(Redacted.make(value))
    const layer = Client.layerConfig({ apiUrl: Config.succeed(origin + '/effect/' + provider), apiKey: secret('fixture'),
      ...(openai ? { organizationId: secret('organization'), projectId: secret('project') } : {}),
      ...(provider === 'anthropic' ? { apiVersion: Config.succeed('2023-10-12') } : {}) })
    const run = (effect, client = layer) => Effect.runPromise(effect.pipe(Effect.provide(client), Effect.provide(FetchHttpClient.layer)))
    const missing = Client.layerConfig({ apiUrl: (google ? Config.string : Config.String)('DERP_AI_ABSENT_CONFIG') })
    await assert.rejects(run(Effect.asVoid(Service), missing))
    const header = (client) => HttpClient.mapRequest(client, HttpClientRequest.setHeader('x-probe', 'scoped'))
    const listing = Effect.gen(function*() {
      const c = yield* Service
      const config = yield* current
      assert.equal(config.transformClient, header)
      if (google) return (yield* c.client.ListModels()).nextPageToken
      if (!openai) return (yield* c.client.modelsList()).first_id
      const response = yield* config.transformClient(c.client).execute(HttpClientRequest.get('/models'))
      return (yield* response.json).object
    })
    await run(Effect.gen(function*() {
      assert.equal(yield* current, undefined)
      const actual = yield* listing.pipe(Settings.withClientTransform(header))
      assert.equal(actual, google ? 'next' : openai ? 'list' : 'fixture-model')
      assert.equal(yield* current, undefined)
    }))
    if (openai) continue
    const body = Schema.Struct({ x: Schema.Int })
    const codec = google ? body : Schema.Struct({ event: Schema.String, id: Schema.optional(Schema.String), data: Schema.fromJsonString(body) })
    for (const path of ['/read', '/take', '/invalid', '/reject', '/retry', '/limit']) {
      if (google && path === '/retry') continue
      const read = Effect.gen(function*() {
        const c = yield* Service
        const base = HttpClientRequest.post(path)
        const req = (google ? HttpClientRequest.bodyUnsafeJson : HttpClientRequest.bodyJsonUnsafe)(base, { input: 1 })
        const stream = google ? c.streamRequest(req, codec) : c.streamRequest(codec)(req)
        return Array.from(yield* Stream.runCollect(path === '/take' ? Stream.take(stream, 1) : stream))
      })
      if (['/reject', '/invalid', '/retry'].includes(path)) {
        const failure = await run(Effect.flip(read))
        if (path === '/retry') assert.equal(failure._tag, 'Retry')
        if (path === '/invalid') assert.equal(failure._tag, google ? 'MalformedOutput' : 'SchemaError')
        continue
      }
      const result = await run(read)
      // The public streams use the default size limit. DerpL also exercises
      // its smaller explicit per-request limit on the same pair of events.
      const expected = path === '/take' ? [1] : [1, 2]
      assert.deepEqual(result.map((x) => google ? x.x : x.data.x), expected)
      if (!google) assert.deepEqual(result.map((x) => [x.event, x.id]), expected.map((x) => [x === 1 ? 'probe' : 'message', '42']))
    }
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-config-miri' : 'target/ai-config-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_config']
    : ['test', 'libs/ai', '--filter', 'effect_ai_config', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_CONFIG: origin + '/derpl', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output + JSON.stringify(captures.derpl.at(-1)))
  for (const test of ['http', 'validation']) assert.ok(output.includes('PASS effect_ai_config_' + test), output)
  assert.equal(captures.effect.length, 14)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS 14 HTTP exchanges per SDK, configured clients, 3 model lists, scoped transforms, typed SSE, schema failure, retry and early stop')
} finally {
  server.closeAllConnections()
  server.close()
}
