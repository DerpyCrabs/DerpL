import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Context, Effect, Exit, Fiber, Schema, Layer, Redacted } = await import(req.resolve('effect'))
const { EmbeddingModel } = await import(req.resolve('effect/ai'))
const many = (vectors, usage = {}) => ({ embeddings: vectors.map(vector => ({ vector })), usage })
const schemaCases = [
  many([]), many([[], [], []]), many([[1.25], [2], [], [4, -2.5]], { inputTokens: -0.75 }),
  many([[1], [2]], { inputTokens: 0 }), many([[], [5], []]), many([[2, 0.00025]]),
  { embeddings: [{ vector: [1], ignored: 1 }], usage: { other: true }, extra: false },
  null, {}, { embeddings: [] }, many([], null), many([], { inputTokens: null }),
  many([], { inputTokens: "4" }), many([true]), many([[null]]), many([["3"]]),
  { embeddings: [{}], usage: {} }, { embeddings: null, usage: {} }
]
const convert = Schema.decodeUnknownSync(EmbeddingModel.EmbedManyResponse)
const expected = schemaCases.map(raw => {
  try {
    const value = Schema.encodeSync(EmbeddingModel.EmbedManyResponse)(convert(raw))
    return [value, value.usage, ...value.embeddings]
  } catch { return null }
})
assert.equal(expected.filter(Boolean).length, 7)
const tenant = Context.Service('tenant')
const reference = []
const reply = (name, inputs) => name === 'bad' ? [] : inputs.map((_, i) => [name === 'one' ? 1 : 2, i])
const model = await Effect.runPromise(EmbeddingModel.make({
  batchKey: context => Context.get(context, tenant),
  embedMany: ({ inputs }) => Effect.gen(function* () {
    const name = yield* tenant
    reference.push([name, inputs])
    return { results: reply(name, inputs) }
  })
}))
const request = (name, value) => model.embed(value).pipe(Effect.provideService(tenant, name))
const rows = await Effect.runPromise(Effect.all([
  request('one', 'a'), request('two', 'b'), request('one', 'a')
], { concurrency: 'unbounded' }))
assert.deepEqual(rows.map(row => row.vector), [[1, 0], [2, 0], [1, 1]])
const failure = await Effect.runPromise(Effect.flip(request('bad', 'bad')))
assert.equal(failure.reason._tag, 'InvalidOutputError')
let calls = 0
const custom = await Effect.runPromise(EmbeddingModel.make({
  embedMany: () => Effect.sync(() => {
    calls++
    return { results: [[1.25, 2.5], [], [4]], usage: { inputTokens: 2.75 } }
  })
}))
const empty = await Effect.runPromise(custom.embedMany([]))
assert.equal(empty.embeddings.length, 0)
assert.equal(empty.usage.inputTokens, undefined)
assert.equal(calls, 0)
const vectors = await Effect.runPromise(custom.embedMany(['x', 'y', 'z']))
const mismatch = await Effect.runPromise(Effect.flip(custom.embedMany(['x'])))
assert.equal(mismatch.reason._tag, 'InvalidOutputError')
assert.equal(calls, 2)
let resolverSpan
const traced = await Effect.runPromise(EmbeddingModel.make({
  embedMany: ({ inputs }) => Effect.gen(function* () {
    resolverSpan = yield* Effect.currentSpan
    return { results: inputs.map(() => [7]), usage: {} }
  })
}))
await Effect.runPromise(Effect.all([traced.embed(''), traced.embed('')], { concurrency: 'unbounded' }))
assert.equal(resolverSpan.name, 'EmbeddingModel.resolver')
assert.equal(resolverSpan.attributes.get('batchSize'), 2)
assert.deepEqual(resolverSpan.links.map(link => link.span.name), ['EmbeddingModel.embed', 'EmbeddingModel.embed'])
assert.equal(new Set(resolverSpan.links.map(link => link.span.spanId)).size, 2)
const observed = []
const automatic = { effect: [], derpl: [] }
const gates = () => ({
  started: Promise.withResolvers(), release: Promise.withResolvers(),
  reading: Promise.withResolvers(), closed: Promise.withResolvers()
})
const windows = { effect: gates(), derpl: gates() }
async function windowResponse(side, body, res) {
  const { input, model } = body
  const { started, release, reading, closed } = windows[side]
  const data = input.map((text, index) => ({
    object: 'embedding', index, embedding: text === 'keep' ? [17, 23] : [3, 5]
  })).reverse()
  if (input.includes('keep') || input.includes('leave')) {
    assert.deepEqual([...input].sort(), ['keep', 'leave'])
    started.resolve()
    await release.promise
    assert.equal(res.destroyed, false)
  } else {
    switch (input[0]) {
      case 'started': await started.promise; break
      case 'release': release.resolve(); break
      case 'abort':
        res.once('close', () => closed.resolve())
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.write('{"object":"list","data":[')
        reading.resolve()
        return
      case 'reading': await reading.promise; break
      case 'closed': await closed.promise; break
      case 'short': data.pop(); break
      case 'duplicate': data[1].index = 1; break
      case 'negative': data[1].index = -7; break
      case 'excess': data[1].index = 2; break
      case 'binary-first':
        data[0].embedding = 'AA=='
        data[1].index = 1
        break
      case 'binary-last': data[1].embedding = 'AA=='; break
      default: assert.fail(input)
    }
  }
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ object: 'list', model, data,
    usage: { prompt_tokens: input.length, total_tokens: input.length } }))
}
const server = createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  const body = JSON.parse(raw)
  const { user, input } = body
  const side = req.url.split('/')[1]
  if (Object.hasOwn(automatic, side)) {
    if (body.model === 'windows') {
      assert.equal(req.method, 'POST')
      assert.equal(req.url, '/' + side + '/embeddings')
      // The two DerpL callers may be admitted in either order. The server
      // uses the original positions to encode its reversed response.
      automatic[side].push({ ...body, input: [...input].sort() })
      return windowResponse(side, body, res)
    }
    automatic[side].push(body)
    const data = user === 'bad' ? [] : input.map((_, index) => ({
      object: 'embedding', index,
      embedding: body.encoding_format === 'base64' ? 'AA=='
        : user === 'mixed' ? [[], [1, 2, 3], [-0.5]][index]
        : user === 'one' ? [1, index] : [2, index, 42]
    })).reverse()
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ object: 'list', model: body.model, data,
      usage: { prompt_tokens: user === 'mixed' ? -1 : input.length, total_tokens: input.length } }))
    return
  }
  observed.push([user, input])
  const data = reply(user, input).map((embedding, index) => ({ index, embedding })).reverse()
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ data, usage: { prompt_tokens: input.length, total_tokens: input.length } }))
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  const { FetchHttpClient } = await import(req.resolve('effect/http'))
  const { OpenAiClient, OpenAiEmbeddingModel } = await import(req.resolve('@effect/ai-openai'))
  const base = 'http://127.0.0.1:' + server.address().port
  const client = OpenAiClient.layer({ apiUrl: base + '/effect', apiKey: Redacted.make('fixture') })
    .pipe(Layer.provide(FetchHttpClient.layer))
  const layer = OpenAiEmbeddingModel.model('text-embedding-3-small', {
    dimensions: 2, config: { encoding_format: 'float', user: 'one' }
  }).pipe(Layer.provide(client))
  await Effect.runPromise(Effect.gen(function* () {
    const service = yield* EmbeddingModel.EmbeddingModel
    assert.equal(yield* EmbeddingModel.Dimensions, 2)
    assert.equal((yield* service.embedMany([])).usage.inputTokens, undefined)
    const duplicate = 'left - repeated, longer than the old inline buffer'
    const override = OpenAiEmbeddingModel.withConfigOverride
    const values = yield* Effect.all([
      service.embed(duplicate),
      service.embed('right').pipe(override({ dimensions: 3 }), override({ user: 'two' })),
      service.embed(duplicate)
    ], { concurrency: 'unbounded', batching: true })
    assert.deepEqual(values.map(row => row.vector), [[1, 0], [2, 0, 42], [1, 1]])
    assert.equal((yield* service.embedMany(['explicit'])).usage.inputTokens, 1)
    const failure = yield* Effect.flip(service.embed('mismatch').pipe(override({ user: 'bad' })))
    assert.equal(failure.reason._tag, 'InvalidOutputError')
  }).pipe(Effect.provide(layer)))
  assert.equal(automatic.effect.length, 4)
  const capturedLayer = OpenAiEmbeddingModel.model('original', {
    dimensions: 2, config: { user: 'mixed' }
  }).pipe(Layer.provide(client))
  for (let turn = 0; turn < 2; turn++) {
    await Effect.runPromise(Effect.gen(function* () {
      const service = yield* EmbeddingModel.EmbeddingModel
      assert.equal(yield* EmbeddingModel.Dimensions, 2)
      const rows = yield* service.embedMany(['', 'wide', 'small'])
      assert.deepEqual(rows.embeddings.map(row => row.vector), [[], [1, 2, 3], [-0.5]])
      assert.equal(rows.usage.inputTokens, -1)
      if (turn === 0) {
        const one = yield* service.embed('fresh').pipe(OpenAiEmbeddingModel.withConfigOverride({
          model: 'alternate', user: 'one', encoding_format: 'float'
        }))
        assert.deepEqual(one.vector, [1, 0])
        const failure = yield* Effect.flip(service.embedMany(['binary']).pipe(
          OpenAiEmbeddingModel.withConfigOverride({ encoding_format: 'base64' })
        ))
        assert.equal(failure.reason._tag, 'InvalidOutputError')
      }
    }).pipe(Effect.provide(capturedLayer)))
  }
  assert.equal(automatic.effect.length, 8)
  const failures = []
  const windowLayer = OpenAiEmbeddingModel.model('windows', { dimensions: 2 }).pipe(Layer.provide(client))
  await Effect.runPromise(Effect.gen(function* () {
    const service = yield* EmbeddingModel.EmbeddingModel
    const start = task => Effect.forkChild(task, { startImmediately: true })
    const leaving = yield* start(service.embed('leave'))
    const kept = yield* start(Effect.request(new EmbeddingModel.EmbeddingRequest({ input: 'keep' }), service.resolver))
    assert.equal((yield* service.embedMany(['started'])).usage.inputTokens, 1)
    yield* Fiber.interrupt(leaving)
    assert.ok(Exit.hasInterrupts(yield* Fiber.await(leaving)))
    assert.equal((yield* service.embedMany(['release'])).usage.inputTokens, 1)
    assert.deepEqual((yield* Fiber.join(kept)).vector, [17, 23])
    const direct = yield* start(service.embedMany(['abort', 'unfinished']))
    yield* service.embedMany(['reading'])
    yield* Fiber.interrupt(direct)
    assert.ok(Exit.hasInterrupts(yield* Fiber.await(direct)))
    yield* service.embedMany(['closed'])
    for (const text of ['short', 'duplicate', 'negative', 'excess', 'binary-first', 'binary-last']) {
      const [a, b] = yield* Effect.all([Effect.flip(service.embed(text)), Effect.flip(service.embed(text))],
        { concurrency: 'unbounded' })
      assert.equal(a.reason._tag, 'InvalidOutputError')
      assert.deepEqual(a.reason, b.reason)
      const { _tag: tag, isRetryable: retryable, description } = a.reason
      failures.push({ tag, retryable, description })
    }
  }).pipe(Effect.provide(windowLayer), Effect.timeout('10 seconds')))
  assert.equal(automatic.effect.length, 20)
  const miri = args.includes('--miri')
  const target = 'target/embedding-dispatch-' + (miri ? 'miri' : 'asan')
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri','--test','libs/ai/tests/embedding_dispatch.derp',
       ...['ai','http_client','websocket','tls','compress','persistence'].flatMap(lib => ['-I','libs/' + lib]),
       '--filter','effect_embedding_dispatch']
    : ['test','libs/ai','--filter','effect_embedding_dispatch','--sanitize','--target-dir',target], {
    env: { ...process.env, DERP_TARGET_DIR: target, DERP_VECTOR_SCHEMA: JSON.stringify(schemaCases), DERP_EMBED_LAYER: base + '/derpl', DERP_EMBED_AUTOMATIC: base + '/derpl/embeddings', DERP_EMBED_DISPATCH: 'http://127.0.0.1:' + server.address().port + '/embeddings' }
  })
  let log = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, log.slice(-1600))
  assert.match(log, /^PASS effect_embedding_dispatch$/m)
  assert.match(log, /^PASS effect_embedding_dispatch_custom$/m)
  const output = JSON.parse(log.split('\n').find(line => line.startsWith('{"vectors"')))
  assert.deepEqual(output, { vectors: vectors.embeddings.map(row => row.vector), usage: vectors.usage.inputTokens })
  assert.match(log, /^PASS effect_embedding_dispatch_spans$/m)
  assert.match(log, /^PASS effect_embedding_dispatch_schema$/m)
  const { converted } = JSON.parse(log.split('\n').find(line => line.startsWith('{"converted"')))
  assert.deepEqual(converted, expected)
  assert.match(log, /^PASS effect_embedding_dispatch_automatic$/m)
  assert.match(log, /^PASS effect_embedding_dispatch_isolation$/m)
  assert.match(log, /^PASS effect_embedding_dispatch_layer$/m)
  assert.match(log, /^PASS effect_embedding_dispatch_windows$/m)
  const report = JSON.parse(log.split('\n').find(line => line.startsWith('{"failures"')))
  assert.deepEqual(report.failures, failures)
  const byInput = (a, b) => a.input[0].localeCompare(b.input[0])
  assert.deepEqual(automatic.derpl.sort(byInput), automatic.effect.sort(byInput))
  const order = ([a], [b]) => a.localeCompare(b)
  assert.deepEqual(observed.sort(order), reference.sort(order))
  console.log('PASS 20 client/model HTTP requests per SDK, interrupted caller, surviving row, cancelled HTTP body, 6 shared failures, grouped dispatch, span links and 18 portable schemas')
} finally {
  server.closeAllConnections()
  server.close()
}
