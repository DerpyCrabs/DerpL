// Structured-output codecs, including tuple wire objects and nullable fields.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dir = args.find((s) => s !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const load = (name) => import(req.resolve(name))
const { Effect, Layer, Redacted, Schema } = await load('effect')
const { LanguageModel } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const providers = [
  ['openai', 'OpenAi', 'gpt-4.1', { store: false, max_output_tokens: 4096 }],
  ['anthropic', 'Anthropic', 'claude-sonnet-4-6', { max_tokens: 4096 }],
  ['anthropic', 'Anthropic', 'claude-3-5-haiku-20241022', { max_tokens: 4096 }],
]
const captures = { effect: [], derpl: [] }
const { toCodecOpenAI } = await load('effect/ai/OpenAiStructuredOutput')
const { toCodecAnthropic } = await load('effect/ai/AnthropicStructuredOutput')
const choice = Schema.Union([Schema.Literal('Idle'), Schema.Struct({ Pair: Schema.Tuple([Schema.Boolean, Schema.Boolean]) })])
const schema = Schema.Struct({ reply: choice, maybe: Schema.optionalKey(Schema.Boolean), maximum: Schema.optionalKey(Schema.Boolean) })
const filtered = Schema.Struct({
  value: Schema.String.check(Schema.makeFilter(s => s.startsWith('a') && s.length >= 2, {
    representation: { id: 'ai/structured/filter', payload: null, schemas: [Schema.Finite.ast] },
    toJsonSchema: ({ type, schemas }) => {
      assert.equal(type, 'string')
      assert.deepEqual(schemas.map(dep => dep.type), ['number'])
      return { pattern: '^a', minLength: 2 }
    }
  }))
})
const isFilter = prompt => prompt === 'filter' || prompt === 'short'
const answer = prompt => isFilter(prompt) ? { value: prompt === 'short' ? 'a' : 'apple' } : ({
  reply: prompt === 'idle' ? 'Idle' : { Pair: prompt === 'bad' ? { 0: true } : { 0: true, 1: false } },
  maximum: null, maybe: null
})
assert.throws(() => toCodecOpenAI(choice))
assert.deepEqual(Schema.decodeUnknownSync(toCodecAnthropic(choice).codec)(answer('pair').reply), { Pair: [true, false] })
for (const compile of [toCodecOpenAI, toCodecAnthropic]) {
  const { codec } = compile(schema)
  const decoded = Schema.decodeUnknownSync(codec)(answer('pair'))
  assert.deepEqual(decoded, { reply: { Pair: [true, false] } })
  assert.deepEqual(Schema.encodeSync(codec)(decoded), answer('pair'))
  assert.throws(() => Schema.decodeUnknownSync(codec)(answer('bad')))
}
const unchanged = Schema.Struct({ value: Schema.String })
assert.strictEqual(toCodecOpenAI(unchanged).codec, unchanged)
assert.strictEqual(toCodecAnthropic(Schema.String).codec, Schema.String)
class Opaque { _tag = 'Opaque' }
const declaration = Schema.declare(input => input instanceof Opaque, { expected: 'Opaque' })
const fallback = toCodecOpenAI(Schema.Struct({ value: declaration }))
assert.deepEqual(fallback.jsonSchema.properties.value, { description: 'JSON value' })
for (const value of [{}, { _tag: 'Opaque' }, { id: 7 }]) {
  assert.throws(() => Schema.decodeUnknownSync(fallback.codec)({ value }), /Expected Opaque/)
}
assert.throws(() => Schema.decodeUnknownSync(fallback.codec)({ value: new Opaque() }), /Expected JSON value/)
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const [, sdk, provider] = req.url.split('/')
  const { model, input, messages, text, output_config, tools } = JSON.parse(Buffer.concat(chunks))
  const content = (input ?? messages)[0].content
  const prompt = typeof content === 'string' ? content : content[0].text
  const legacy = model.includes('haiku')
  const format = legacy ? tools[0].input_schema : (text ?? output_config).format.schema
  captures[sdk].push({ prompt, model, provider, format })
  const value = answer(prompt)
  const usage = { input_tokens: 7, output_tokens: 4 }
  res.writeHead(200, { 'content-type': 'application/json' })
  if (provider === 'openai') return res.end(JSON.stringify({
    object: 'response', status: 'completed', created_at: 1700000000, id: 'resp_1', model,
    output: [{ type: 'message', id: 'msg_0', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', annotations: [], text: JSON.stringify(value) }] }],
    usage: { ...usage, total_tokens: 11, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } }
  }))
  const item = legacy ? { type: 'tool_use', name: 'Decision', id: 'tc', input: value } : { type: 'text', text: JSON.stringify(value) }
  res.end(JSON.stringify({ id: 'msg_1', role: 'assistant', type: 'message', content: [item], model, usage,
    stop_reason: legacy ? 'tool_use' : 'end_turn', stop_sequence: null }))
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  for (const [provider, name, model, config] of providers) {
    const sdk = await load('@effect/ai-' + provider)
    const client = sdk[name + 'Client'].layer({ apiUrl: origin + '/effect/' + provider, apiKey: Redacted.make('fixture') })
      .pipe(Layer.provide(FetchHttpClient.layer))
    const layer = sdk[name + 'LanguageModel'].layer({ model, config }).pipe(Layer.provide(client))
    for (const prompt of ['filter', 'short', 'pair', 'idle', 'bad']) {
      const output = isFilter(prompt) ? filtered : schema
      const job = LanguageModel.generateObject({ prompt, schema: output, objectName: 'Decision' })
      const run = effect => Effect.runPromise(effect.pipe(Effect.provide(layer)))
      if (prompt === 'bad' || prompt === 'short') {
        const error = await run(Effect.flip(job))
        assert.equal(error.reason._tag, 'StructuredOutputError')
      } else {
        const result = await run(job)
        assert.deepEqual(result.value, isFilter(prompt) ? { value: 'apple' } : { reply: prompt === 'idle' ? 'Idle' : { Pair: [true, false] } })
        assert.equal(result.usage.outputTokens.total, 4)
      }
      const reference = (provider === 'openai' ? toCodecOpenAI : toCodecAnthropic)(output).jsonSchema
      assert.deepEqual(captures.effect.at(-1).format, reference)
    }
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-structure-miri' : 'target/ai-structure-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_structure']
    : ['test', 'libs/ai', '--filter', 'effect_ai_structure', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_STRUCTURED: origin + '/derpl', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output + JSON.stringify(captures.derpl.at(-1)))
  assert.ok(output.includes('PASS effect_ai_structure_http'), output)
  assert.ok(output.includes('PASS effect_ai_structure_codec'), output)
  assert.equal(captures.effect.length, 15)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS 15 HTTP exchanges per SDK, filter compilers, paired tuple codecs, typed object decoding and legacy forced tool')
} finally {
  server.closeAllConnections()
  server.close()
}
