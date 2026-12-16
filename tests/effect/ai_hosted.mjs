// Real OpenAI Responses adapter, mixed hosted and local calls, restored prompt.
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
const { Effect, Layer, Redacted, Stream, Schema } = await load('effect')
const { LanguageModel, Prompt, Tool, Toolkit } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const { OpenAiClient, OpenAiLanguageModel, OpenAiTool } = await load('@effect/ai-openai')
const captures = { effect: [], derpl: [] }
const model = 'gpt-4.1'
const files = { type: 'file_search_call', id: 'fs_1', queries: ['source'], status: 'failed',
  results: [{ file_id: 'file-1', text: 'partial', score: 0.75 }] }
const code = { type: 'code_interpreter_call', id: 'ci_1', container_id: 'box_1',
  code: 'print("ok")\n', status: 'completed', outputs: [{ type: 'logs', logs: 'ok\n' }] }
const local = { type: 'function_call', id: 'fc_1', call_id: 'tc_1',
  name: 'increment', arguments: '{"x":3}', status: 'completed' }
const web = { type: 'web_search_call', id: 'ws_1', status: 'completed',
  action: { type: 'search', query: 'published', sources: [{ type: 'url', url: 'https://example.org' }] } }
const final = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', text: 'ok', annotations: [] }] }

function frames(first) {
  const output = first ? [code, local, files, web] : [final]
  const added = (output_index, item) => ({ type: 'response.output_item.added', output_index,
    item: { ...item, status: 'in_progress' } })
  const done = (output_index) => ({ type: 'response.output_item.done', output_index, item: output[output_index] })
  const delta = (output_index, value) => ({ type: output_index === 0
    ? 'response.code_interpreter_call_code.delta' : 'response.function_call_arguments.delta',
    output_index, item_id: output[output_index].id, delta: value })
  const response = { object: 'response', status: 'completed', created_at: 1700000000, id: 'resp_1', model,
    output, usage: { input_tokens: 11, output_tokens: 8, total_tokens: 19,
      input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 3 } } }
  return [
    ...(first ? [
      added(0, { ...code, code: null, outputs: null }),
      added(1, { ...local, arguments: '' }),
      delta(1, '{"x":'), delta(0, 'print("'),
      added(2, { ...files, results: null }),
      delta(0, 'ok")\n'), delta(1, '3}'),
      { type: 'response.function_call_arguments.done', item_id: local.id, output_index: 1, arguments: local.arguments },
      { type: 'response.code_interpreter_call_code.done', item_id: code.id, output_index: 0, code: code.code },
      done(2), done(1), done(0), added(3, web), done(3),
    ] : [
      added(0, { ...final, content: [] }),
      { type: 'response.output_text.delta', item_id: final.id, content_index: 0, output_index: 0, delta: 'ok' },
      done(0),
    ]),
    { type: 'response.completed', response },
  ].map((e, sequence_number) => ({ ...e, sequence_number }))
}

const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const { input, model: requested, stream, tools, include, store } = JSON.parse(Buffer.concat(chunks))
  const [, sdk, path] = req.url.split('/')
  assert.equal(path, 'responses')
  assert.equal(req.method, 'POST')
  assert.equal(req.headers.authorization, 'Bearer fixture')
  assert.equal(requested, model)
  assert.equal(stream, true)
  const first = captures[sdk].length % 2 === 0
  const records = input.map((item) => {
    if (item.type === 'item_reference') return [item.type, item.id]
    if (item.type === 'function_call') return [item.type, item.call_id, item.name, JSON.parse(item.arguments)]
    if (item.type === 'function_call_output') return [item.type, item.call_id, JSON.parse(item.output)]
    assert.equal(item.role, 'user')
    return [item.role, typeof item.content === 'string' ? item.content : item.content.map((p) => p.text).join('')]
  })
  assert.equal(records.length, first ? 1 : store ? 7 : 4)
  captures[sdk].push({ records, store, include: include.sort(), tools: tools.filter((t) => t.type !== 'function') })
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const event of frames(first)) {
    const frame = 'data: ' + JSON.stringify(event) + '\n\n'
    res.write(frame.slice(0, 29))
    res.write(frame.slice(29))
  }
  res.end()
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const client = OpenAiClient.layer({ apiUrl: origin + '/effect', apiKey: Redacted.make('fixture') })
    .pipe(Layer.provide(FetchHttpClient.layer))
  const tools = (stored) => Toolkit.make(
    stored ? OpenAiTool.WebSearchPreview({ search_context_size: 'low',
      user_location: { type: 'approximate', country: 'GB', city: 'London' } }) : OpenAiTool.WebSearch({ filters: { allowed_domains: ['example.org', 'example.com'] },
      search_context_size: 'low', user_location: { type: 'approximate', country: 'GB', city: 'London' } }),
    OpenAiTool.CodeInterpreter({ container: stored ? 'box_1' : { type: 'auto', file_ids: ['file-1'], memory_limit: '4g' } }),
    OpenAiTool.FileSearch({ vector_store_ids: ['vs_1', 'vs_2'], max_num_results: 4,
      filters: { type: 'and', filters: [
        { type: 'gte', key: 'year', value: 2024 }, { type: 'in', key: 'tag', value: ['a', 'b'] },
      ] },
      ranking_options: { score_threshold: 0.5, ranker: 'auto', hybrid_search: { embedding_weight: 0.25, text_weight: 0.75 } } }),
    Tool.make(local.name, { description: 'Add one', parameters: Schema.Struct({ x: Schema.Int }), success: Schema.Int }),
  )
  const names = { OpenAiCodeInterpreter: code.type, OpenAiFileSearch: files.type, OpenAiWebSearch: web.type, OpenAiWebSearchPreview: web.type }
  // The file search parameter schema maps its empty payload to JS undefined.
  // DerpL parameter records are JSON objects, so the same empty payload is {}.
  const params = (part) => {
    if (part.type === 'tool-call' && ['OpenAiFileSearch', 'OpenAiWebSearchPreview'].includes(part.name)) {
      assert.equal(part.params, undefined)
      return {}
    }
    return part.params
  }
  const expected = []
  for (const stored of [false, true]) {
    const toolkit = tools(stored)
    const handlers = toolkit.toLayer({ increment: ({ x }) => Effect.succeed(x + 1) })
    const layer = OpenAiLanguageModel.layer({ model, config: { store: stored,
      include: ['file_search_call.results'], max_output_tokens: 4096 } }).pipe(Layer.provide(client))
    const run = (prompt) => Effect.runPromise(Stream.runCollect(LanguageModel.streamText({
      prompt, toolkit, disableToolCallResolution: true,
    })).pipe(Effect.provide(layer), Effect.provide(handlers)))
    const parts = Array.from(await run('start'))
    const events = []
    const finish = parts.find((p) => p.type === 'finish')
    assert.equal(finish.reason, 'tool-calls')
    for (const part of parts) {
      const name = names[part.name] ?? part.name
      switch (part.type) {
        case 'tool-params-start': events.push(['start', part.id, name, part.providerExecuted ?? false]); break
        case 'tool-params-delta': events.push(['delta', part.id, part.delta]); break
        case 'tool-params-end': events.push(['end', part.id]); break
        case 'tool-call':
          events.push(part.providerExecuted
            ? ['hosted', part.id, name, params(part), false]
            : ['call', part.id, name, part.params, part.metadata.openai.itemId])
          break
        case 'tool-result': events.push(['result', part.id, name, part.encodedResult, part.isFailure]); break
      }
    }
    const reply = Prompt.fromResponseParts(parts)
    const history = reply.content[0].content.map((p) => [p.id, params(p) ?? p.result, p.isFailure ?? false])
    assert.equal(history.length, 7)
    const result = Prompt.fromMessages([Prompt.toolMessage({ content: [
      Prompt.toolResultPart({ id: local.call_id, name: local.name, result: 4, isFailure: false, providerExecuted: false }),
    ] })])
    const prompt = Prompt.concat(Prompt.concat(Prompt.concat(Prompt.make('start'), reply), result), 'again')
    const follow = Array.from(await run(prompt))
    assert.equal(follow.find((p) => p.type === 'finish').reason, 'stop')
    const u = finish.usage
    expected.push({ stored, events, history, input: u.inputTokens.total, output: u.outputTokens.total,
      cached: u.inputTokens.cacheRead, reasoning: u.outputTokens.reasoning })
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-hosted-miri' : 'target/ai-hosted-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_hosted']
    : ['test', 'libs/ai', '--filter', 'effect_ai_hosted', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_EFFECT_AI_HOSTED: origin + '/derpl/responses', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  assert.match(output, /^PASS effect_ai_hosted_http$/m)
  assert.match(output, /^PASS effect_ai_hosted_validation$/m)
  const actual = output.split('\n').filter((s) => s.startsWith('{"stored"')).map((s) => JSON.parse(s))
  assert.deepEqual(actual, expected)
  assert.equal(captures.effect.length, 4)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS 4 HTTP exchanges per SDK, hosted options, interleaved calls, failures, streamed arguments and stored item references')
} finally {
  server.closeAllConnections()
  server.close()
}
