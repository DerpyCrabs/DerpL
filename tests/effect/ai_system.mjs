// Compare the native Claude request and the collected response on loopback.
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
const { Prompt, LanguageModel, Toolkit } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const captures = { effect: [], derpl: [] }


const { AnthropicClient, AnthropicLanguageModel, AnthropicTool } = await load('@effect/ai-anthropic')
const control = (ttl) => ({ anthropic: { cacheControl: { type: 'ephemeral', ...(ttl ? { ttl } : {}) } } })
const system = (content, options) => ({ role: 'system', content, options })
const text = (text, options) => ({ type: 'text', text, options })
const user = (...content) => ({ role: 'user', content })
const assistant = (...content) => ({ role: 'assistant', content })
const content = [
  system('base', control('1h')), system('instructions'), user(text('first')),
  system('update'), system('second', control('5m')), user(text('more')),
  { ...assistant(text('ok', control('1h')), { type: 'reasoning', text: 'plan',
    options: { anthropic: { info: { type: 'thinking', signature: 'sig' } } } }), options: control('5m') },
  system('before user'), { ...user(text('request')), options: control() }, system('tail'),
]
const afterAssistant = [...content.slice(0, 7), system('misplaced'), assistant(text('  answer  '))]
const toolCall = { type: 'tool-call', id: 'tc', name: 'read', params: {}, providerExecuted: false }
const tool = [
  user(text('find')), assistant(toolCall), system('before result'),
  { role: 'tool', content: [{ type: 'tool-result', id: 'tc', name: 'read', result: 'ok', isFailure: false, providerExecuted: false,
    modelOutput: [text('done', control('5m'))] }], options: control('1h') },
  system('after result'),
]
const media = [system('top'), { ...user(text('image', control()), { type: 'file', mediaType: 'image/png',
  data: new Uint8Array([0, 1, 2]) }), options: control('1h') }, system('guide'), assistant(text('  end  '))]
const hosted = [
  user(text('search')), system('before search'),
  { ...assistant(
    { type: 'tool-call', id: 'ws', name: 'AnthropicWebSearch', params: { query: 'example' }, providerExecuted: true, options: control('1h') },
    { type: 'tool-result', id: 'ws', name: 'AnthropicWebSearch', result: [], isFailure: false, providerExecuted: true },
  ), options: control('5m') }, user(text('continue')),
]
const cases = [
  ['claude-future', content], ['claude-sonnet-4-6', content], ['claude-sonnet-4-6', content, true],
  ['claude-future', content, false], ['claude-future', afterAssistant], ['claude-future', tool],
  ['claude-opus-4-7', media], ['claude-sonnet-5', media], ['claude-sonnet-5-5', media],
  ['claude-3-7-sonnet', content], ['claude-sonnet-5-20260501', content], ['claude-opus-4-1', content],
  ['claude-future', hosted], ['claude-future', hosted, false, false], ['claude-future', hosted, true, true],
  ['claude-future', [user(text('question')), assistant(text('reply')), system('no later user')]],
]
const server = createServer(async (req, res) => {
  const buffers = []
  for await (const chunk of req) buffers.push(chunk)
  const body = JSON.parse(Buffer.concat(buffers))
  const { model } = body
  const [, sdk] = req.url.split('/')
  const n = captures[sdk].length
  captures[sdk].push(body)
  const reasoning = n % 3 === 0 ? [] : n % 3 === 1 ? [{ type: 'redacted_thinking', data: 'sealed' }] : [
    { type: 'thinking', thinking: 'a', signature: 's1' }, { type: 'thinking', thinking: 'bc', signature: 's2' },
  ]
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ type: 'message', id: 'msg_' + n, role: 'assistant', model,
    content: [...reasoning, { type: 'text', text: 'ok', citations: null }, { type: 'text', text: '!', citations: null }],
    stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 7, output_tokens: 3 } }))
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const client = AnthropicClient.layer({ apiUrl: origin + '/effect', apiKey: Redacted.make('fixture') })
    .pipe(Layer.provide(FetchHttpClient.layer))
  const expected = []
  const fixtures = []
  for (const [model, content, override, parallel] of cases) {
    const toolkit = content === hosted ? Toolkit.make(AnthropicTool.WebSearch_20250305({})) : Toolkit.make()
    const prompt = Prompt.make(content)
    fixtures.push({ model, override, parallel, search: content === hosted, prompt: JSON.stringify(Schema.encodeSync(Prompt.Prompt)(prompt)) })
    const config = { max_tokens: 4096, midConversationSystemMessages: override,
      disableParallelToolCalls: parallel === undefined ? undefined : !parallel }
    const layer = AnthropicLanguageModel.layer({ model, config }).pipe(Layer.provide(client))
    const result = await Effect.runPromise(Effect.gen(function*() {
      const language = yield* LanguageModel.LanguageModel
      const supports = yield* language.supportsSystemMessagesInHistory
      const answer = yield* LanguageModel.generateText({ prompt, toolkit })
      const parts = answer.content.filter((p) => p.type === 'text' || p.type === 'reasoning').map((p) => p.text)
      assert.equal(answer.reasoning.length, parts.length - 2)
      return { supports, text: answer.text, ...(answer.reasoningText === undefined ? {} : { reasoningText: answer.reasoningText }),
        input: answer.usage.inputTokens.total, output: answer.usage.outputTokens.total, parts }
    }).pipe(Effect.provide(layer), Effect.provide(toolkit.toLayer({}))))
    expected.push(result)
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-system-miri' : 'target/ai-system-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_system']
    : ['test', 'libs/ai', '--filter', 'effect_ai_system', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_SYSTEM_CASES: JSON.stringify(fixtures), DERP_AI_SYSTEM_HTTP: origin + '/derpl/v1/messages', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  for (const name of ['history', 'limits']) assert.ok(output.includes('PASS effect_ai_system_' + name), output)
  const actual = output.split('\n').filter((s) => s.startsWith('{"supports"')).map((s) => JSON.parse(s))
  assert.deepEqual(actual, expected)
  assert.equal(captures.effect.length, cases.length)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS', cases.length, 'Claude requests per SDK, system placement, cache controls, reasoning and usage')
} finally {
  server.closeAllConnections()
  server.close()
}
