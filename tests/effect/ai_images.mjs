// Compare provider-defined image generation and replay on a loopback Responses endpoint.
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
const { Effect, Layer, Redacted, Stream } = await load('effect')
const { LanguageModel, Prompt, Toolkit } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const { OpenAiClient, OpenAiLanguageModel, OpenAiTool } = await load('@effect/ai-openai')
const captures = { effect: [], derpl: [] }
const model = 'gpt-4.1'
const output = [
  { type: 'image_generation_call', id: 'im1', status: 'completed', result: 'YWJj' },
  { type: 'image_generation_call', id: 'im2', status: 'failed', result: null },
]
const payload = { object: 'response', status: 'completed', created_at: 1700000000, id: 'resp_1', model, output,
  usage: { input_tokens: 11, output_tokens: 8, total_tokens: 19, input_tokens_details: { cached_tokens: 4 },
    output_tokens_details: { reasoning_tokens: 3 } } }
const begin = (output_index) => ({ type: 'response.output_item.added', output_index,
  item: { ...output[output_index], status: 'in_progress', result: null } })
const preview = (output_index, partial_image_index, partial_image_b64) => ({
  type: 'response.image_generation_call.partial_image', output_index, item_id: output[output_index].id,
  partial_image_index, partial_image_b64,
})
const end = (output_index) => ({ type: 'response.output_item.done', output_index, item: output[output_index] })
const events = [
  begin(0), preview(0, 0, 'YWI='), begin(1), preview(1, 0, 'YmFk'), preview(0, 1, 'YmM='), end(1), end(0),
  { type: 'response.completed', response: payload },
].map((e, sequence_number) => ({ ...e, sequence_number }))
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const { input, model: requested, stream, tools, include, store } = JSON.parse(Buffer.concat(chunks))
  const [, sdk, path] = req.url.split('/')
  assert.equal(path, 'responses')
  assert.equal(req.method, 'POST')
  assert.equal(requested, model)
  assert.equal(Boolean(stream), captures[sdk].length % 2 === 0)
  const history = input.map((item) => {
    if (item.type === 'item_reference') return [item.type, item.id]
    assert.equal(item.role, 'user')
    return [item.role, typeof item.content === 'string' ? item.content : item.content.map((p) => p.text).join('')]
  })
  captures[sdk].push({ history, store, tools, include: include ?? [] })
  if (!stream) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(payload))
    return
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const event of events) res.write('data: ' + JSON.stringify(event) + '\n\n')
  res.end()
})

function parts(content) {
  return content.filter((p) => p.type === 'tool-call' || p.type === 'tool-result').map((p) => {
    assert.equal(p.name, 'OpenAiImageGeneration')
    return [p.type, p.id, p.encodedResult ?? p.result ?? p.params ?? {}, p.isFailure ?? false, p.providerExecuted, p.preliminary ?? false]
  })
}
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const client = OpenAiClient.layer({ apiUrl: origin + '/effect', apiKey: Redacted.make('fixture') })
    .pipe(Layer.provide(FetchHttpClient.layer))
  const expected = []
  for (const stored of [false, true]) {
    const toolkit = Toolkit.make(OpenAiTool.ImageGeneration({
      model: 'gpt-image-1', quality: 'high', size: '1024x1536', output_format: 'webp', output_compression: 84,
      background: 'transparent', moderation: 'auto', input_fidelity: 'high', partial_images: 2,
      input_image_mask: stored ? { file_id: 'file-1' } : { image_url: 'data:image/png;base64,YQ==' },
    }))
    const layer = OpenAiLanguageModel.layer({ model, config: { store: stored, max_output_tokens: 4096 } })
      .pipe(Layer.provide(client))
    const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(layer)))
    const config = { toolkit, disableToolCallResolution: true }
    const first = Array.from(await run(Stream.runCollect(LanguageModel.streamText({ prompt: 'start', ...config }))))
    const reply = Prompt.fromResponseParts(first)
    const prompt = Prompt.concat(Prompt.concat(Prompt.make('start'), reply), 'again')
    const follow = await run(LanguageModel.generateText({ prompt, ...config }))
    const history = parts(reply.content[0].content)
    assert.equal(history.length, 4)
    assert.equal(parts(first).filter((row) => row.at(-1)).length, 3)
    expected.push({ stored, events: parts(first), history, buffered: parts(follow.content) })
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-images-miri' : 'target/ai-images-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_images']
    : ['test', 'libs/ai', '--filter', 'effect_ai_images', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_EFFECT_AI_IMAGES: origin + '/derpl/responses', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  assert.match(output, /^PASS effect_ai_images_http$/m)
  assert.match(output, /^PASS effect_ai_images_validation$/m)
  const actual = output.split('\n').filter((s) => s.startsWith('{"stored"')).map((s) => JSON.parse(s))
  assert.deepEqual(actual, expected)
  assert.equal(captures.effect.length, 4)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS 4 HTTP exchanges per SDK, image configuration, interleaved previews, failed and successful results, buffered calls and replay')
} finally {
  server.closeAllConnections()
  server.close()
}
