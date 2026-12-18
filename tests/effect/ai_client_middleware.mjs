// Wrap, repeat and replace the HTTP client on the same live service.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const dirs = process.argv.slice(2).filter(s => s !== '--miri')
const modules = dir => {
  const req = createRequire(resolve(dir, '../package.json'))
  return name => import(req.resolve(name))
}
const v4 = modules(dirs[0] ?? 'target/effect-reference/node_modules')
const v3 = modules(dirs[1] ?? 'target/effect-google-reference/node_modules')
const captures = { effect: [], derpl: [] }
const expected = []
const server = createServer(async (req, res) => {
  let text = ''
  for await (const chunk of req) text += chunk
  const body = JSON.parse(text)
  const [, sdk, base, ...parts] = req.url.split('/')
  const headers = {}
  for (const key of ['authorization', 'x-api-key', 'x-goog-api-key', 'x-wire', 'x-base', 'anthropic-version']) {
    headers[key] = req.headers[key]
  }
  captures[sdk].push({ base, path: parts.join('/'), headers, body })
  const id = 'reply-' + captures[sdk].length
  const stream = body.stream || req.url.includes('streamGenerateContent')
  const reply = body.contents ? { responseId: id, candidates: [{ finishReason: 'STOP' }] }
    : body.messages ? stream ? { type: 'message_stop' } : { type: 'message', id, role: 'assistant', model: 'm', content: [],
      usage: { input_tokens: 1, output_tokens: 1 }, stop_sequence: null, stop_reason: 'end_turn' }
    : stream ? { type: 'response.future', id } : { id, model: 'm', output: [], created_at: 20 }
  res.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json', 'x-repeat': 'yes' })
  res.end(stream ? 'data: ' + JSON.stringify(reply) + '\n\n' : JSON.stringify(reply))
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  for (const [provider, prefix] of [['openai', 'OpenAi'], ['anthropic', 'Anthropic'], ['google', 'Google']]) {
    const google = provider === 'google'
    const openai = provider === 'openai'
    const load = google ? v3 : v4
    const { Effect, Stream, Redacted } = await load('effect')
    const { HttpClient, HttpClientRequest: Request, FetchHttpClient } = await load(google ? '@effect/platform' : 'effect/http')
    const sdk = await load('@effect/ai-' + provider)
    const Client = sdk[prefix + 'Client']
    const Settings = sdk[prefix + 'Config']
    const base = client => HttpClient.mapRequest(client, Request.setHeader('x-base', 'yes'))
    const repeat = client => HttpClient.transformResponse(client, send =>
      Effect.flatMap(send, response => response.headers['x-repeat'] === 'yes'
        ? Effect.flatMap(response.text, () => send)
        : Effect.succeed(response)))
    const program = Effect.gen(function*() {
      const http = yield* HttpClient.HttpClient
      const injected = HttpClient.mapRequest(http, Request.setHeader('x-wire', 'injected'))
      const replace = () => HttpClient.mapRequest(http, Request.prependUrl(origin + '/effect/replacement'))
      const client = yield* Client.make({ apiUrl: origin + '/effect/service', apiKey: Redacted.make('fixture'),
        transformClient: base }).pipe(Effect.provideService(HttpClient.HttpClient, injected))
      const payload = openai ? { model: 'm', input: 'check' } : google ? { model: 'm', contents: [] }
        : { model: 'm', messages: [], max_tokens: 1 }
      const inspect = buffered => Effect.gen(function*() {
        if (buffered) {
          const result = yield* (openai ? client.createResponse(payload)
            : google ? client.generateContent(payload) : client.createMessage({ payload }))
          expected.push(google ? result : result[0])
        } else {
          const stream = google ? client.generateContentStream(payload)
            : (yield* (openai ? client.createResponseStream(payload) : client.createMessageStream({ payload })))[1]
          expected.push(...Array.from(yield* Stream.runCollect(stream)))
        }
      })
      yield* Effect.gen(function*() {
        yield* inspect(true)
        yield* inspect(false)
        yield* Effect.gen(function*() {
          yield* inspect(true)
          yield* inspect(false)
        }).pipe(Settings.withClientTransform(replace))
        yield* inspect(true)
      }).pipe(Settings.withClientTransform(repeat))
      yield* inspect(true)
    })
    await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)))
  }
  assert.equal(expected.length, 18)
  assert.equal(captures.effect.length, 25)
  const alternate = captures.effect.filter(r => r.base === 'replacement')
  assert.equal(alternate.length, 4)
  assert.ok(alternate.every(r => Object.values(r.headers).every(value => value === undefined)))
  const miri = process.argv.includes('--miri')
  const target = miri ? 'target/ai-client-middleware-miri' : 'target/ai-client-middleware'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_client_middleware']
    : ['test', 'libs/ai', '--filter', 'effect_ai_client_middleware', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_CLIENT_MIDDLEWARE: origin + '/derpl/service', DERP_TARGET_DIR: target }
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  assert.ok(output.includes('PASS effect_ai_client_middleware'), output)
  assert.deepEqual(captures.derpl, captures.effect)
  const actual = output.split('\n').filter(line => line.startsWith('{"document"')).map(line => JSON.parse(line).document)
  assert.deepEqual(actual, JSON.parse(JSON.stringify(expected)))
  console.log('PASS 25 HTTP exchanges per SDK, 18 documents, nested replacement and response-driven replay')
} finally {
  server.closeAllConnections()
  server.close()
}
