// Retry and complete events in the same SSE chunk. Compare upstream
// delivery and retry identity without reconnecting to the HTTP peer.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const dirs = process.argv.slice(2).filter(x => x !== '--miri')
const captures = { effect: [], derpl: [] }
const server = createServer((req, res) => {
  const [, sdk, path] = req.url.split('/')
  const h = req.headers
  captures[sdk].push([req.method, path, h['x-api-key'], h['anthropic-version'], h['x-goog-api-key'], h['x-scope']])
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  if (path === 'invalid') return res.end('data: {"x":false}\n\n')
  const retry = path === 'read' ? '' : 'id: before\nretry: 1\nretry: 7\n'
  res.end(retry + 'id: after\nevent: probe\ndata: {\ndata: "x":1}\n\ndata: {"x":2}\n\n')
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  for (const [provider, prefix] of [['anthropic', 'Anthropic'], ['google', 'Google']]) {
    const google = provider === 'google'
    const dir = google ? dirs[1] ?? 'target/effect-google-reference/node_modules' : dirs[0] ?? 'target/effect-reference/node_modules'
    const require = createRequire(resolve(dir, '../package.json'))
    const load = name => import(require.resolve(name))
    const { Effect, Stream, Schema, Duration, Redacted } = await load('effect')
    const { HttpClient, HttpClientRequest: Request, FetchHttpClient } = await load(google ? '@effect/platform' : 'effect/http')
    const sdk = await load('@effect/ai-' + provider)
    const Client = sdk[prefix + 'Client']
    const config = { apiUrl: origin + '/effect', apiKey: Redacted.make('fixture') }
    const scoped = client => HttpClient.mapRequest(client, Request.setHeader('x-scope', 'yes'))
    const data = Schema.Struct({ x: Schema.Int })
    const codec = google ? data : Schema.Struct({ id: Schema.optional(Schema.String), event: Schema.String, data: Schema.fromJsonString(data) })
    const program = Effect.gen(function*() {
      const client = yield* Client[prefix + 'Client']
      for (const path of ['/read', '/take', '/invalid', '/retry']) {
        const req = Request.get(path)
        const events = google ? client.streamRequest(req, codec) : client.streamRequest(codec)(req)
        const seen = []
        const read = Stream.runForEach(path === '/take' ? Stream.take(events, 1) : events,
          event => Effect.sync(() => { seen.push(event) }))
        if (path === '/invalid' || (!google && path === '/retry')) {
          const err = yield* Effect.flip(read)
          if (path === '/invalid') assert.equal(err._tag, google ? 'MalformedOutput' : 'SchemaError')
          else {
            assert.equal(err._tag, 'Retry')
            assert.equal(err.lastEventId, 'before')
            assert.equal(Duration.toMillis(err.duration), 7)
          }
        } else yield* read
        const expected = path === '/invalid' ? [] : path === '/take' ? [1] : [1, 2]
        assert.deepEqual(seen, expected.map(x => google ? { x } : { id: 'after', event: x === 1 ? 'probe' : 'message', data: { x } }))
      }
    })
    await Effect.runPromise(program.pipe(sdk[prefix + 'Config'].withClientTransform(scoped),
      Effect.provide(Client.layer(config)), Effect.provide(FetchHttpClient.layer), Effect.timeout('5 seconds')))
  }
  assert.equal(captures.effect.length, 8)
  const child = spawn(process.env.DERP || 'bin/derp', ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_stream_request'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_STREAM_REQUEST: origin + '/derpl', DERP_TARGET_DIR: 'target/ai-stream-request-miri' }
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output + JSON.stringify(captures.derpl))
  assert.ok(output.includes('PASS effect_ai_stream_request'), output)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS 8 HTTP exchanges per SDK, Anthropic retry ID and duration, Google resume, typed events, early stop and schema failure')
} finally {
  server.closeAllConnections()
  server.close()
}
