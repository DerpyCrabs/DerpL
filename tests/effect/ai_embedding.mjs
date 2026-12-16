// Compare the real OpenAI v4 client, v4 embedding model and Google v3
// resolver with the bounded DerpL transport over the same HTTP fixture.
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
const model = 'text-embedding-3-small'
const googleModel = 'gemini-embedding-001'
const captured = { derpl: [], effect: [] }
const malformed = new Set()
const flaky = new Set()
const server = createServer(async (req, res) => {
  const data = []
  for await (const chunk of req) data.push(chunk)
  const body = JSON.parse(Buffer.concat(data))
  const [, sdk, name] = req.url.split('/')
  const google = name === 'google'
  const project = req.headers['openai-project']
  const organization = req.headers['openai-organization']
  assert.equal(req.method, 'POST')
  assert.equal(google ? req.headers['x-goog-api-key'] : req.headers.authorization,
    google ? 'fixture' : 'Bearer fixture')
  assert.equal(organization, google ? undefined : 'org-a')
  assert.ok(google ? project === undefined : ['a', 'b'].includes(project))
  const path = req.url.slice(sdk.length + 1)
  captured[sdk].push({ path, project, organization, body })
  const inputs = google ? body.requests.map((r) => r.content.parts[0].text) : body.input
  const tokens = Array.isArray(inputs[0])
  const cost = tokens ? inputs.flat().length : inputs.length * 3
  const width = inputs[0] === 'drift' ? 3 : 2
  const vectors = inputs.map((row) => {
    const value = (tokens ? row.reduce((sum, n) => sum + n, 0) : row.length) + (project === 'b' ? 100 : 0)
    return Array.from({ length: width }, (_, index) => value + index * 0.5)
  })
  const response = google
    ? { embeddings: vectors.map((values) => ({ values })) }
    : {
        object: 'list',
        model,
        data: vectors.map((embedding, index) => ({ object: 'embedding', index, embedding })).reverse(),
        usage: { prompt_tokens: cost, total_tokens: cost },
      }
  if (inputs[0] === 'silent') delete response.usage
  if (inputs[0] === 'flaky' && !flaky.has(sdk)) {
    flaky.add(sdk)
    response.data[0].index = 0
  }
  if (inputs[0] === 'short' && !malformed.has(sdk)) {
    malformed.add(sdk)
    response.data.pop()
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
    const { Effect, Redacted } = await v4('effect')
    const { FetchHttpClient } = await v4('effect/http')
    const { OpenAiClient, OpenAiEmbeddingModel } = await v4('@effect/ai-openai')
    const client = (project) => OpenAiClient.make({
      apiUrl: origin + '/effect/openai',
      apiKey: Redacted.make('fixture'),
      organizationId: Redacted.make('org-a'),
      projectId: Redacted.make(project),
    })
    await Effect.runPromise(Effect.gen(function* () {
      const first = yield* client('a')
      const second = yield* client('b')
      const config = { dimensions: 2, encoding_format: 'float', user: 'main' }
      const make = (provider, settings = config) => OpenAiEmbeddingModel.make({ model, config: settings })
        .pipe(Effect.provideService(OpenAiClient.OpenAiClient, provider))
      const main = yield* make(first)
      const other = yield* make(second)
      const inferred = yield* make(first, { encoding_format: 'float', user: 'main' })
      const rows = (batch) => batch.embeddings.map((v) => v.vector)
      // v4 does not split a single embedMany call. Supply the intended cuts
      // independently and compare both the wire bodies and final row order.
      const alternate = OpenAiEmbeddingModel.withConfigOverride({ user: 'alternate' })
      expected.split = { rows: [], usage: 0 }
      for (const texts of [['red', 'cat'], ['green'], ['blue', 'ox']]) {
        const batch = yield* alternate(main.embedMany(texts))
        expected.split.rows.push(...rows(batch))
        expected.split.usage += batch.usage.inputTokens
      }
      expected.tokens = []
      expected.tokenUsage = 0
      for (const input of [[[1, 2], [9]], [[0, 2, 3]], [[6]]]) {
        const result = yield* first.createEmbedding({ model, input, ...config })
        expected.tokens.push(...[...result.data].sort((a, b) => a.index - b.index).map((v) => v.embedding))
        expected.tokenUsage += result.usage.prompt_tokens
      }
      expected.knownUsage = (yield* main.embedMany(['soft', 'x'])).usage.inputTokens
      assert.equal((yield* main.embedMany(['silent'])).usage.inputTokens, undefined)
      // The reference accepts changing widths on independent responses.
      // DerpL enforces one width across the whole logical operation.
      assert.equal(rows(yield* inferred.embedMany(['base']))[0].length, 2)
      assert.equal(rows(yield* inferred.embedMany(['drift']))[0].length, 3)
      const logical = Effect.gen(function* () {
        const a = yield* main.embedMany(['first'])
        const b = yield* main.embedMany(['flaky', 'a'])
        return { rows: [...rows(a), ...rows(b)], usage: a.usage.inputTokens + b.usage.inputTokens }
      })
      expected.retriedPlan = yield* logical.pipe(Effect.retry({ times: 1, while: (e) => e.reason.isRetryable }))
      expected.pinned = rows(yield* inferred.embedMany(['base']))
      assert.equal(rows(yield* inferred.embedMany(['drift']))[0].length, 3)
      yield* main.embedMany(['axe', 'bee'])
      const error = yield* Effect.flip(main.embedMany(['short', 'z']))
      assert.equal(error.reason._tag, 'InvalidOutputError')
      assert.match(error.reason.message, /1 embeddings but expected 2/)
      expected.retryable = error.reason.isRetryable
      const [axe, bee] = rows(yield* main.embedMany(['axe', 'bee']))
      expected.retry = [axe, bee, axe, ...rows(yield* main.embedMany(['short', 'z']))]
      expected.isolated = [axe, ...rows(yield* main.embedMany(['axe'])), ...rows(yield* other.embedMany(['axe'])), bee]
    }).pipe(Effect.provide(FetchHttpClient.layer)))
  }
  {
    const { Effect, Layer, Redacted } = await v3('effect')
    const { FetchHttpClient } = await v3('@effect/platform')
    const { GoogleClient } = await v3('@effect/ai-google')
    const { EmbeddingModel } = await v3('@effect/ai')
    const layer = GoogleClient.layer({ apiUrl: origin + '/effect/google', apiKey: Redacted.make('fixture') })
      .pipe(Layer.provide(FetchHttpClient.layer))
    await Effect.runPromise(Effect.gen(function* () {
      const google = yield* GoogleClient.GoogleClient
      const service = yield* EmbeddingModel.make({
        maxBatchSize: 100,
        embedMany: (texts) => google.client.BatchEmbedContents(googleModel, {
          requests: texts.map((text) => ({
            model: 'models/' + googleModel,
            content: { parts: [{ text }] },
            outputDimensionality: 2,
            taskType: 'RETRIEVAL_QUERY',
          })),
        }).pipe(Effect.map((response) =>
          response.embeddings.map((row, index) => ({ index, embeddings: row.values })))),
      })
      const prefix = 'abcdefghijklmnopqrstuvwxyz'.repeat(4)
      const inputs = Array.from({ length: 101 }, (_, index) => prefix.slice(0, index + 1))
      expected.google = { rows: Array.from(yield* service.embedMany(inputs)), usage: null }
    }).pipe(Effect.provide(layer)))
  }
  const miri = args.includes('--miri')
  const target = 'target/ai-embedding-' + (miri ? 'miri' : 'asan')
  const child = spawn(
    process.env.DERP || 'bin/derp',
    miri
      ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_embedding']
      : ['test', 'libs/ai', '--filter', 'effect_ai_embedding', '--sanitize', '--target-dir', target],
    {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      env: { ...process.env, DERP_EFFECT_AI_EMBEDDING: origin + '/derpl', DERP_TARGET_DIR: target },
    },
  )
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  for (const name of ['effect_ai_embedding_preflight', 'effect_ai_embedding_http']) {
    assert.match(output, new RegExp('^PASS ' + name + '$', 'm'))
  }
  const result = output.split('\n').find((line) => line.startsWith('{"split"'))
  assert.ok(result, output)
  assert.deepEqual(JSON.parse(result), expected)
  assert.equal(captured.effect.length, 24)
  assert.deepEqual(captured.derpl, captured.effect)
  console.log('PASS 24 embedding requests per SDK, token and text limits, scoped headers, atomic retry, 101 Google rows')
} finally {
  server.closeAllConnections()
  server.close()
}
