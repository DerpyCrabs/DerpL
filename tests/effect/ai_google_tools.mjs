// The installed Google 0.16 adapter runs on Effect 3. Decode exported
// portable hosted parts against the independent Effect 4.2.1 response codec.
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
const { Effect, Layer, Redacted, Stream } = await v3('effect')
const { LanguageModel, Toolkit } = await v3('@effect/ai')
const { FetchHttpClient } = await v3('@effect/platform')
const { GoogleClient, GoogleLanguageModel, GoogleTool } = await v3('@effect/ai-google')
const { Prompt, Response } = await v4('effect/ai')
const { Schema } = await v4('effect')
const captures = { effect: [], derpl: [] }
const code = [
  { executableCode: { language: 'PYTHON', code: 'print(42)' }, thoughtSignature: 'sig-call' },
  { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '42' }, thoughtSignature: 'sig-result' },
  { executableCode: { language: 'PYTHON', code: 'print(5)' } },
  { codeExecutionResult: { outcome: 'OUTCOME_DEADLINE_EXCEEDED' } },
]
const replies = {
  hosted: [...code, { text: 'done' }],
  legacy: [{ text: 'done' }],
  orphan: [code[1]],
  unanswered: [code[0]],
  adjacent: [code[2], code[0], code[1]],
  excess: [code[2], code[0], code[1], code[3]],
}
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const { contents, tools, generationConfig } = JSON.parse(Buffer.concat(chunks))
  const [, sdk, ...path] = req.url.split('/')
  const prompt = contents[0].parts[0].text
  const stream = req.url.includes(':streamGenerateContent?alt=sse')
  const model = prompt === 'legacy' ? 'gemini-1.5-flash' : 'gemini-2.5-flash'
  assert.equal(req.headers['x-goog-api-key'], 'fixture')
  assert.equal(generationConfig.maxOutputTokens, 4096)
  const declared = sdk === 'effect' ? tools : Object.assign({}, ...tools)
  captures[sdk].push({ prompt, path: path.join('/'), declared })
  const parts = replies[prompt]
  const metadata = prompt === 'legacy'
    ? { groundingMetadata: { groundingChunks: [{ web: { uri: 'https://example.test/a', title: 'Source' } }] } }
    : { urlContextMetadata: { urlMetadata: [{ retrievedUrl: 'https://example.test/a', urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_SUCCESS' }] } }
  const reply = (rows, end) => ({ modelVersion: model, candidates: [{ index: 0, content: { role: 'model', parts: rows },
    ...(end ? { finishReason: 'STOP', ...metadata } : {}) }],
    usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 4, totalTokenCount: 9 } })
  if (!stream) {
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify(reply(parts, true)))
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const [i, part] of parts.entries()) res.write('data: ' + JSON.stringify(reply([part], i === parts.length - 1)) + '\n\n')
  res.end()
})

function checkPairs(parts, prompt) {
  const ids = new Set()
  let previous
  const pairs = parts.filter((p) => p.type === 'tool-call' || p.type === 'tool-result').map((p) => {
    assert.equal(p.name, 'GoogleCodeExecution')
    assert.equal(p.providerExecuted, true)
    if (p.type === 'tool-call') {
      assert.ok(p.id && !ids.has(p.id))
      previous = p.id
      ids.add(p.id)
    } else {
      assert.ok(previous)
      assert.equal(p.id, previous)
      assert.equal(p.isFailure, false)
      previous = undefined
    }
    return [p.type, p.name, { ...(p.params ?? p.result) }]
  })
  assert.equal(previous !== undefined, prompt === 'unanswered')
  assert.equal(pairs.length, replies[prompt].filter((part) => !part.text).length)
  return pairs
}

server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const expected = []
  const client = GoogleClient.layer({ apiUrl: origin + '/effect', apiKey: Redacted.make('fixture') })
    .pipe(Layer.provide(FetchHttpClient.layer))
  for (const buffered of [true, false]) for (const prompt of Object.keys(replies)) {
    const legacy = prompt === 'legacy'
    const model = legacy ? 'gemini-1.5-flash' : 'gemini-2.5-flash'
    const layer = GoogleLanguageModel.layer({ model, config: { generationConfig: { maxOutputTokens: 4096 } } })
      .pipe(Layer.provide(client))
    const toolkit = legacy ? Toolkit.make(GoogleTool.GoogleSearchRetrieval({ mode: 'MODE_DYNAMIC', dynamicThreshold: 0.75 }))
      : Toolkit.make(GoogleTool.GoogleSearch({}), GoogleTool.CodeExecution({}), GoogleTool.UrlContext({}))
    const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.provide(toolkit.toLayer({}))))
    const opts = { prompt, toolkit, disableToolCallResolution: true }
    const job = buffered ? LanguageModel.generateText(opts) : Stream.runCollect(LanguageModel.streamText(opts))
    if (prompt === 'orphan' || prompt === 'excess') {
      const error = await run(Effect.flip(job))
      assert.equal(error._tag, 'MalformedOutput')
      continue
    }
    const output = await run(job)
    const parts = buffered ? output.content : Array.from(output)
    assert.equal(parts.find((p) => p.type === 'finish')?.reason, 'stop')
    expected.push([prompt, buffered, checkPairs(parts, prompt)])
  }
  const older = GoogleLanguageModel.layer({ model: 'gemini-1.5-flash' }).pipe(Layer.provide(client))
  for (const tool of [GoogleTool.CodeExecution({}), GoogleTool.UrlContext({})]) {
    const toolkit = Toolkit.make(tool)
    const error = await Effect.runPromise(Effect.flip(LanguageModel.generateText({ prompt: 'unsupported', toolkit })).pipe(
      Effect.provide(older), Effect.provide(toolkit.toLayer({}))))
    assert.equal(error._tag, 'MalformedInput')
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-google-tools-miri' : 'target/ai-google-tools-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_google_tools']
    : ['test', 'libs/ai', '--filter', 'effect_ai_google_tools', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_GOOGLE_TOOLS: origin + '/derpl', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output + JSON.stringify(captures.derpl.at(-1)))
  for (const name of ['http', 'validation', 'interrupted', 'prompt']) assert.ok(output.includes('PASS effect_ai_google_tools_' + name), output)
  assert.equal(captures.effect.length, 12)
  assert.deepEqual(captures.derpl, captures.effect)
  const actual = output.split('\n').filter((s) => s.startsWith('{"google"')).map((line) => {
    const row = JSON.parse(line)
    const decoded = row.parts.map((part) => Schema.decodeUnknownSync(Response.Part())(part))
    assert.deepEqual(row.replay.contents[1].parts, replies[row.google])
    if (row.google !== 'legacy') assert.deepEqual(row.folded.contents.at(-1).parts, replies[row.google].filter((part) => !part.text))
    return [row.google, row.buffered, checkPairs(decoded, row.google)]
  })
  assert.deepEqual(actual, expected)
  const partial = output.split('\n').filter((s) => s.startsWith('{"interrupted"')).map((line) => JSON.parse(line))
  assert.equal(partial.length, 1)
  const [{ interrupted, restored }] = partial
  const calls = interrupted.map(Schema.decodeUnknownSync(Response.Part()))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].type, 'tool-call')
  assert.equal(calls[0].name, 'GoogleCodeExecution')
  assert.equal(calls[0].providerExecuted, true)
  assert.deepEqual(restored, Schema.encodeSync(Prompt.Prompt)(Prompt.fromResponseParts(calls)))
  console.log('PASS 12 HTTP exchanges per SDK, Google 0.16 native tools, 4.2.1 part codec, completed and interrupted call recovery, latest-call replay and orphan rejection')
} finally {
  server.closeAllConnections()
  server.close()
}
