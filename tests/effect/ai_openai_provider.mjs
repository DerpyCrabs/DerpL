// The same service operations run against local HTTP executors in each SDK.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const load = name => import(req.resolve(name))
const { Effect, Layer, Redacted, Schema } = await load('effect')
const { EmbeddingModel, LanguageModel, Prompt, Tool, Toolkit } = await load('effect/ai')
const { HttpClient, HttpClientError, HttpClientResponse } = await load('effect/http')
const { OpenAiClient, OpenAiEmbeddingModel, OpenAiLanguageModel } = await load('@effect/ai-openai')
const client = handle => OpenAiClient.layer({ apiKey: Redacted.make('test-key') }).pipe(
  Layer.provide(Layer.succeed(HttpClient.HttpClient, HttpClient.makeWith(
    effect => Effect.flatMap(effect, handle), Effect.succeed))))
const body = request => JSON.parse(new TextDecoder().decode(request.body.body))
const json = (request, value) => Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(value)))

const failures = []
const diagnostics = []
for (const options of [{ cause: new Error('Connection refused') }, {}, {}]) {
  const layer = client(request => {
    const reason = new HttpClientError.TransportError({ request, ...options })
    const failure = new HttpClientError.HttpClientError({ reason })
    failures.push(failure)
    return Effect.fail(failure)
  })
  const error = await Effect.runPromise(Effect.gen(function* () {
    const service = yield* OpenAiClient.OpenAiClient
    return yield* Effect.flip(service.createResponse({ model: 'gpt-4o', input: 'test' }))
  }).pipe(Effect.provide(layer)))
  assert.equal(error.reason.cause, failures.at(-1))
  assert.equal(error.reason.cause.cause, options.cause)
  assert.equal(error.reason.description, undefined)
  const { _tag, module, method, reason } = error
  diagnostics.push({ _tag, module, method, reason: {
    _tag: reason._tag, reason: reason.reason, method: reason.method, url: reason.url,
    description: null, cause: { name: reason.cause.name, message: reason.cause.message }
  } })
}
assert.equal(new Set(failures).size, 3)

const batches = []
const embedding = client(request => {
  const { input, model, dimensions } = body(request)
  batches.push({ input, model, dimensions })
  const data = input.map((_, index) => ({ index, object: 'embedding', embedding: Array(dimensions).fill(1) }))
  return json(request, { data, model, object: 'list', usage: { prompt_tokens: 1, total_tokens: 1 } })
})
const rows = await Effect.runPromise(Effect.gen(function* () {
  const service = yield* EmbeddingModel.EmbeddingModel
  const embed = (text, dimensions) => service.embed(text).pipe(OpenAiEmbeddingModel.withConfigOverride({ dimensions }))
  return yield* Effect.all([embed('a', 2), embed('b', 3), embed('c', 2)], { concurrency: 'unbounded' })
}).pipe(Effect.provide(OpenAiEmbeddingModel.layer({ model: 'text-embedding-3-small' })), Effect.provide(embedding)))
assert.deepEqual(rows.map(row => row.vector), [[1, 1], [1, 1, 1], [1, 1]])
assert.deepEqual(batches.map(row => row.input), [['a', 'c'], ['b']])

const toolkit = Toolkit.make(Tool.make('TestTool', {
  parameters: Schema.Struct({ input: Schema.String }), success: Schema.Struct({ output: Schema.String })
}))
const prompt = Prompt.make([
  { role: 'user', content: 'Question' },
  { role: 'assistant', content: [
    Prompt.textPart({ text: 'Answer', options: { openai: { itemId: 'msg_1' } } }),
    Prompt.reasoningPart({ text: 'Thinking', options: { openai: {
      itemId: 'rs_1', encryptedContent: 'encrypted-reasoning' } } }),
    Prompt.toolCallPart({ id: 'call_1', name: 'TestTool', params: { input: 'value' },
      providerExecuted: false, options: { openai: { itemId: 'fc_1' } } })
  ] },
  { role: 'tool', content: [Prompt.toolResultPart({ id: 'call_1', name: 'TestTool', isFailure: false,
    providerExecuted: false, result: { output: 'result' } })] },
  { role: 'user', content: 'Continue' }
])
const history = []
const replay = client(request => {
  const { model, input, store, useItemReferences } = body(request)
  assert.equal(useItemReferences, undefined)
  history.push({ model, input, store })
  return json(request, { id: 'resp_next', object: 'response', created_at: 1, model, status: 'completed',
    output: [], error: null, incomplete_details: null })
})
for (const config of [{ store: true }, { store: true, useItemReferences: false }]) {
  await Effect.runPromise(LanguageModel.generateText({ prompt, toolkit, disableToolCallResolution: true }).pipe(
    Effect.provide(OpenAiLanguageModel.model('gpt-4o-mini', config)), Effect.provide(replay)))
}

function native(name) {
  const filter = 'upstream_openai_' + name
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-openai-provider-miri' : 'target/ai-openai-provider'
  const run = spawnSync(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', filter]
    : ['test', 'libs/ai', '--filter', filter, '--target-dir', target], {
    encoding: 'utf8', cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_TARGET_DIR: target }
  })
  const output = run.stdout + run.stderr
  assert.equal(run.status, 0, output.slice(-3200))
  assert.ok(output.includes('PASS ' + filter))
  return output.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))
}
assert.deepEqual(native('client_errors'), diagnostics)
assert.deepEqual(native('embedding_batches').map(({ input, model, dimensions }) => ({ input, model, dimensions })), batches)
assert.deepEqual(native('history').map(({ model, input, store }) => ({ model, input, store })), history)
console.log('PASS OpenAI transport causes, ordered concurrent embeddings and stored history in both modes')
