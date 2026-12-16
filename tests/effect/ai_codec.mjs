// Derive the provider schema from a wire type, keep conversion inside the
// request attempt, and restore only the original accepted text to history.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dir = args.find((s) => s !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const load = (name) => import(req.resolve(name))
const { Effect, Layer, Redacted, Stream, Schema, Option } = await load('effect')
const { Chat, LanguageModel } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const schema = Schema.Struct({ x: Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: 4294967295 })) })
const logical = Schema.Struct({ x: Schema.Number })
const text = '{"x":"17"}'
const invalid = '{"x":"invalid"}'
let transformed = false
const local = Layer.effect(LanguageModel.LanguageModel, LanguageModel.make({
  codecTransformer(input) {
    assert.equal(input, logical)
    transformed = true
    return LanguageModel.defaultCodecTransformer(schema)
  },
  generateText() { return Effect.succeed([{ type: 'text', text }]) },
  streamText() { return Stream.empty },
}))
const projected = await Effect.runPromise(LanguageModel.generateObject({ prompt: 'read', schema: logical })
  .pipe(Effect.provide(local)))
assert.ok(transformed)
assert.deepEqual(projected.value, { x: 17 })
assert.equal(projected.text, text)

const captures = { effect: [], derpl: [] }
const attempts = { effect: 0, derpl: 0 }
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const { input, messages, model, text: options, output_config } = JSON.parse(Buffer.concat(chunks))
  const [, sdk, provider] = req.url.split('/')
  const history = (input ?? messages).map(({ role, content }) => [role, typeof content === 'string' ? content : content[0].text])
  const prompt = history.at(-1)[1]
  const format = options?.format ?? output_config?.format
  assert.equal(format.type, 'json_schema')
  assert.equal(format.schema.type, 'object')
  assert.equal(format.schema.properties.x.type, 'string')
  assert.deepEqual(format.schema.required, ['x'])
  if (provider === 'openai') assert.equal(format.name, 'Counter')
  captures[sdk].push({ prompt, history, provider, model, type: format.type, fields: Object.keys(format.schema.properties) })
  const retry = prompt === 'retry' && attempts[sdk]++ === 0
  if (prompt === 'next') assert.deepEqual(history, [['user', 'retry'], ['assistant', text], ['user', 'next']])
  const data = prompt === 'empty' ? ' ' : prompt === 'wire' ? '{"x":false}'
    : prompt === 'overflow' ? '{"x":"4294967296"}' : retry || prompt === 'invalid' ? invalid : text
  const usage = { input_tokens: 7, output_tokens: 4 }
  const body = provider === 'anthropic'
    ? { id: 'm', role: 'assistant', type: 'message', content: [{ type: 'text', text: data }],
        model, usage, stop_reason: 'end_turn', stop_sequence: null }
    : { object: 'response', status: 'completed', created_at: 1700000000, id: 'resp', model,
        output: [{ type: 'message', id: 'msg_0', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: data, annotations: [] }] }],
        usage: { ...usage, total_tokens: 11,
          input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
const root = await mkdtemp(join(tmpdir(), 'derpl-codec-'))
try {
  let openai
  for (const [provider, name, model] of [['openai', 'OpenAi', 'gpt-4.1'], ['anthropic', 'Anthropic', 'claude-sonnet-4-6']]) {
    const sdk = await load('@effect/ai-' + provider)
    const client = sdk[name + 'Client'].layer({ apiUrl: origin + '/effect/' + provider, apiKey: Redacted.make('fixture') })
      .pipe(Layer.provide(FetchHttpClient.layer))
    const layer = sdk[name + 'LanguageModel'].layer({ model, config: provider === 'openai' ? { store: false } : {} })
      .pipe(Layer.provide(client))
    const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(layer)))
    if (provider === 'openai') openai = run
    for (const prompt of ['read', 'wire', 'invalid', 'overflow', 'empty']) {
      const job = LanguageModel.generateObject({ prompt, objectName: 'Counter', schema, allowEmpty: true })
      if (['wire', 'invalid', 'overflow'].includes(prompt)) {
        const error = await run(Effect.flip(job))
        assert.equal(error.reason._tag, 'StructuredOutputError')
      } else {
        const output = await run(job)
        assert.equal(output.usage.outputTokens.total, 4)
        if (prompt === 'empty') assert.ok(Option.isNone(output.value))
        else {
          assert.deepEqual(Option.getOrThrow(output.value), projected.value)
          assert.equal(output.text, text)
        }
      }
    }
  }
  const chat = await openai(Chat.empty)
  const make = (prompt) => ({ prompt, schema, objectName: 'Counter' })
  const accepted = await openai(chat.generateObject(make('retry')).pipe(Effect.retry({ times: 1 })))
  assert.deepEqual(accepted.value, projected.value)
  const restored = await openai(Chat.fromJson(await openai(chat.exportJson)))
  assert.deepEqual((await openai(restored.generateObject(make('next')))).value, projected.value)
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-codec-miri' : 'target/ai-codec-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_codec_']
    : ['test', 'libs/ai', '--filter', 'effect_ai_codec_', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_CODEC: origin + '/derpl', DERP_EFFECT_AI_DIR: root, DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output + JSON.stringify(captures.derpl.at(-1)))
  for (const key of ['http', 'owned']) assert.ok(output.includes('PASS effect_ai_codec_' + key), output)
  assert.equal(captures.effect.length, 13)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS custom codec, 13 HTTP exchanges per SDK, validated projection, retry, rollback and restored chat')
} finally {
  server.closeAllConnections()
  server.close()
  await rm(root, { force: true, recursive: true })
}
