// Compare the installed OpenAI adapter and the Google generated batch client
// with DerpL over loopback HTTP. See libs/ai/README.md for the two dependency trees.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = (dir) => {
  const req = createRequire(resolve(dir, '../package.json'))
  return (name) => import(req.resolve(name))
}
const args = process.argv.slice(2)
const [modern, legacy] = args.filter((arg) => arg !== '--miri')
const v4 = modules(modern ?? 'target/effect-reference/node_modules')
const v3 = modules(legacy ?? 'target/effect-google-reference/node_modules')
const openModel = 'text-embedding-3-small'
const googleModel = 'gemini-embedding-001'
const captured = { derpl: [], effect: [] }
const server = createServer(async (req, res) => {
  const data = []
  for await (const chunk of req) data.push(chunk)
  const body = JSON.parse(Buffer.concat(data))
  const [, sdk, name] = req.url.split('/')
  const google = name === 'google'
  assert.equal(req.method, 'POST')
  assert.equal(
    google ? req.headers['x-goog-api-key'] : req.headers.authorization,
    google ? 'fixture' : 'Bearer fixture',
  )
  const path = req.url.slice(sdk.length + 1)
  captured[sdk].push({ path, body })
  const texts = google ? body.requests.map((r) => r.content.parts[0].text) : body.input
  const dims = google ? body.requests[0].outputDimensionality : body.dimensions
  const offset = google
    ? body.requests[0].taskType === 'RETRIEVAL_QUERY'
      ? 20
      : 10
    : body.user === 'other'
      ? 30
      : 0
  const vectors = texts.map((text) => Array.from({ length: dims }, (_, j) => text.length + offset + j / 2))
  const response = google
    ? { embeddings: vectors.map((values) => ({ values })) }
    : {
        object: 'list',
        model: body.model,
        data: vectors.map((embedding, index) => ({ object: 'embedding', index, embedding })).reverse(),
        usage: { prompt_tokens: texts.length * 5, total_tokens: texts.length * 5 },
      }
  switch (texts[0]) {
    case 'missing':
      response.data.pop()
      break
    case 'duplicate':
      response.data[0].index = 0
      break
    case 'range':
      response.data[0].index = 2
      break
    case 'base64':
      response.data[0].embedding = 'AAABAQ=='
      break
    case 'silent':
      delete response.usage
      break
    case 'rate':
      res.writeHead(429, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({ error: { code: 'rate_limit_exceeded', type: 'rate_limit_error', message: 'slow down' } }),
      )
      return
  }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(response))
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
const expected = {}
try {
  {
    const { Context, Effect, Layer, Redacted } = await v4('effect')
    const { EmbeddingModel } = await v4('effect/ai')
    const { FetchHttpClient } = await v4('effect/http')
    const { OpenAiClient, OpenAiEmbeddingModel } = await v4('@effect/ai-openai')
    // Exercise the standalone resolver contract as well as the HTTP adapter.
    const source = Context.Service('source')
    const batches = []
    const resolver = await Effect.runPromise(
      EmbeddingModel.make({
        batchKey: (context) => Context.get(context, source),
        embedMany: ({ inputs }) =>
          Effect.gen(function* () {
            const key = yield* source
            batches.push([key, inputs])
            const results = key === 3 ? [[1, 2]] : inputs.map((_, i) => [key, i])
            return { results, usage: { inputTokens: inputs.length } }
          }),
      }),
    )
    const scoped = (job, key) => job.pipe(Effect.provideService(source, key))
    const entry = (key, input) =>
      scoped(Effect.request(new EmbeddingModel.EmbeddingRequest({ input }), resolver.resolver), key)
    const all = (jobs) => Effect.runPromise(Effect.all(jobs, { concurrency: 'unbounded' }))
    assert.deepEqual(
      (await all([entry(1, 'a'), entry(2, 'b'), entry(1, 'a')])).map((v) => v.vector),
      [
        [1, 0],
        [2, 0],
        [1, 1],
      ],
    )
    assert.deepEqual(
      batches.sort(([a], [b]) => a - b),
      [
        [1, ['a', 'a']],
        [2, ['b']],
      ],
    )
    const empty = await Effect.runPromise(resolver.embedMany([]))
    assert.equal(empty.usage.inputTokens, undefined)
    assert.equal(batches.length, 2)
    const errors = await all(['wrong', 'size'].map((input) => Effect.flip(entry(3, input))))
    assert.deepEqual(
      errors.map((e) => e.reason._tag),
      ['InvalidOutputError', 'InvalidOutputError'],
    )
    assert.equal(batches.length, 3)
    const rejected = await Effect.runPromise(Effect.flip(scoped(resolver.embedMany(['wrong', 'size']), 3)))
    assert.equal(rejected.reason._tag, 'InvalidOutputError')
    const client = OpenAiClient.layer({ apiUrl: origin + '/effect/openai', apiKey: Redacted.make('fixture') }).pipe(
      Layer.provide(FetchHttpClient.layer),
    )
    const layer = OpenAiEmbeddingModel.model(openModel, {
      dimensions: 2,
      config: { encoding_format: 'float', user: 'default' },
    }).pipe(Layer.provide(client))
    await Effect.runPromise(
      Effect.gen(function* () {
        const model = yield* EmbeddingModel.EmbeddingModel
        expected.dimensions = yield* EmbeddingModel.Dimensions
        for (const [name, texts] of [
          ['empty', []],
          ['order', ['alpha', 'beta', 'alpha']],
          ['silent', ['silent']],
        ]) {
          const batch = yield* model.embedMany(texts)
          expected[name] = { rows: batch.embeddings.map((v) => v.vector), usage: batch.usage.inputTokens ?? null }
        }
        for (const key of ['duplicate', 'range', 'missing', 'base64', 'rate']) {
          const err = yield* Effect.flip(model.embedMany([key, 'beta']))
          assert.equal(err.reason._tag, key === 'rate' ? 'RateLimitError' : 'InvalidOutputError')
          expected[key] = key === 'rate' ? 429 : 'invalid'
        }
        const other = OpenAiEmbeddingModel.withConfigOverride({ dimensions: 3, user: 'other' })
        const requests = [
          model.embed('left'),
          other(model.embed('right')),
          model.embed('left'),
          model.embed('third'),
        ]
        const vectors = yield* Effect.all(requests, { concurrency: 'unbounded', batching: true })
        expected.grouped = vectors.map((v) => v.vector)
      }).pipe(Effect.provide(layer)),
    )
  }
  {
    const { Effect, Layer, Redacted } = await v3('effect')
    const { FetchHttpClient } = await v3('@effect/platform')
    const { GoogleClient } = await v3('@effect/ai-google')
    const { EmbeddingModel } = await v3('@effect/ai')
    const layer = GoogleClient.layer({ apiUrl: origin + '/effect/google', apiKey: Redacted.make('fixture') }).pipe(
      Layer.provide(FetchHttpClient.layer),
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        const google = yield* GoogleClient.GoogleClient
        const make = (config) =>
          EmbeddingModel.make({
            maxBatchSize: 2,
            cache: { capacity: 8, timeToLive: '1 hour' },
            embedMany: (texts) =>
              google.client
                .BatchEmbedContents(googleModel, {
                  requests: texts.map((text) => ({
                    model: 'models/' + googleModel,
                    content: { parts: [{ text }] },
                    outputDimensionality: 2,
                    ...config,
                  })),
                })
                .pipe(
                  Effect.map((response) =>
                    response.embeddings.map((row, index) => ({ index, embeddings: row.values })),
                  ),
                ),
          })
        const docs = yield* make({ taskType: 'RETRIEVAL_DOCUMENT', title: 'Handbook' })
        const query = yield* make({ taskType: 'RETRIEVAL_QUERY' })
        expected.docs = Array.from(yield* docs.embedMany(['red', 'blue', 'red']))
        expected.hit = [yield* docs.embed('red')]
        expected.more = Array.from(yield* docs.embedMany(['red', 'green', 'yellow', 'white', 'blue']))
        expected.query = [yield* query.embed('red')]
      }).pipe(Effect.provide(layer)),
    )
  }
  const child = spawn(
    process.env.DERP || 'bin/derp',
    args.includes('--miri')
      ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'embedding']
      : ['test', 'libs/ai', '--filter', 'embedding', '--sanitize', '--target-dir', 'target/ai-embeddings-diff'],
    {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      env: {
        ...process.env,
        DERP_EFFECT_EMBEDDINGS: origin + '/derpl',
        DERP_TARGET_DIR: 'target/ai-embeddings-diff',
      },
    },
  )
  let output = ''
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => {
      output += chunk
    })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  for (const name of [
    'embedding_order',
    'loopback_fallback_and_embeddings',
    'grouped_embeddings',
    'embedding_pool_failures',
    'effect_embeddings',
    'embedding_cache_http',
  ]) {
    assert.match(output, new RegExp('^PASS ' + name + '$', 'm'))
  }
  const result = output.split('\n').find((line) => line.startsWith('{"empty"'))
  assert.ok(result, output)
  assert.deepEqual(JSON.parse(result), expected)
  const sort = (a, b) =>
    JSON.stringify(a.body.input ?? a.body.requests.map((r) => r.content.parts[0].text)).localeCompare(
      JSON.stringify(b.body.input ?? b.body.requests.map((r) => r.content.parts[0].text)),
    )
  assert.equal(captured.effect.length, 13)
  assert.deepEqual(captured.derpl.sort(sort), captured.effect.sort(sort))
  console.log(
    'PASS 13 embedding requests per SDK, including provider config, grouped calls, cache hits, ordering, usage and errors',
  )
} finally {
  server.closeAllConnections()
  server.close()
}
