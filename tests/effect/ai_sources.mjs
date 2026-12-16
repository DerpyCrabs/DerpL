// Exercise the provider packages on HTTP. No external service is contacted.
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
const specs = [
  ['openai', 'gpt-4.1', v4, 'OpenAi', { store: false, max_output_tokens: 4096 }],
  ['anthropic', 'claude-sonnet-4-6', v4, 'Anthropic', { max_tokens: 4096 }],
  ['google', 'gemini-2.5-flash', v3, 'Google', { generationConfig: { maxOutputTokens: 4096 } }],
]
const captures = { effect: [], derpl: [] }
function frames(provider, model, first) {
  const text = first ? 'answer' : 'done'
  const usage = { input_tokens: 5, output_tokens: 4 }
  if (provider === 'openai') {
    const annotations = first ? [
      { type: 'url_citation', url: 'https://example.org/ref', title: 'Link', start_index: 0, end_index: 6 },
      { type: 'file_citation', file_id: 'file-1', filename: 'report.txt', index: 4 },
      { type: 'file_path', file_id: 'file-2', index: 6 },
      { type: 'container_file_citation', file_id: 'file-3', container_id: 'box-1', filename: 'log.txt',
        start_index: 1, end_index: 5 },
    ] : []
    const item = { type: 'message', id: 'm1', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text, annotations }] }
    if (!first) item.content.push({ type: 'refusal', refusal: 'unavailable' }, { type: 'refusal', refusal: 'try later' })
    const response = {
      id: 'r1', object: 'response', created_at: 1700000000, status: 'completed', model, output: [item],
      usage: { ...usage, total_tokens: 9, input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 } },
    }
    const pos = { item_id: item.id, output_index: 0, content_index: 0 }
    return [
      { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
      { type: 'response.output_text.delta', ...pos, delta: text },
      ...(first ? [] : ['un', 'available'].map((delta) => ({ type: 'response.refusal.delta',
        ...pos, content_index: 1, delta }))),
      ...annotations.map((annotation, annotation_index) => ({
        type: 'response.output_text.annotation.added', ...pos, annotation, annotation_index,
      })),
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response },
    ].map((event, sequence_number) => ({ ...event, sequence_number }))
  }
  if (provider === 'anthropic') {
    const citations = first ? [
      { type: 'char_location', document_index: 0, document_title: null,
        start_char_index: 0, end_char_index: 5, cited_text: 'first' },
      { type: 'page_location', document_index: 1, document_title: 'Plan',
        start_page_number: 2, end_page_number: 3, cited_text: 'plan' },
      { type: 'web_search_result_location', title: null, cited_text: 'web excerpt',
        url: 'https://example.org/post', encrypted_index: 'opaque' },
    ] : []
    return [
      { type: 'message_start', message: { id: 'a1', type: 'message', model, role: 'assistant', content: [],
        usage, stop_sequence: null, stop_reason: null } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
      ...citations.map((citation) => ({ type: 'content_block_delta', index: 0, delta: { type: 'citations_delta', citation } })),
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } },
      { type: 'message_stop' },
    ]
  }
  const web = (key) => ({ web: { uri: 'https://example.org/' + key, title: 'Page ' + key } })
  return (first ? ['ans', 'wer'] : ['done']).map((part, i, all) => ({
    modelVersion: model, candidates: [{ index: 0, content: { role: 'model', parts: [{ text: part }] },
      ...(first ? { groundingMetadata: { groundingChunks: i === 0 ? [web('a')] : [web('a'), web('b')] } } : {}),
      ...(i === all.length - 1 ? { finishReason: 'STOP' } : {}) }],
    usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 4, totalTokenCount: 9 },
  }))
}

const server = createServer(async (req, res) => {
  const bytes = []
  for await (const chunk of req) bytes.push(chunk)
  const body = JSON.parse(Buffer.concat(bytes))
  const [, sdk, provider] = req.url.split('/')
  const model = specs.find(([name]) => name === provider)[1]
  assert.equal(req.method, 'POST')
  const history = (body.input ?? body.messages ?? body.contents).map((message) => {
    const input = message.content ?? message.parts
    const parts = typeof input === 'string' ? [input] : input.map((part) => {
      if (part.type !== 'document') return part.text
      const { source, title, citations, context } = part
      return { source, title, citations, context }
    })
    return [message.role, ...parts]
  })
  const first = history.length === 1
  assert.ok(first || history.length === 3, JSON.stringify(history))
  assert.equal(history[0][1], 'read')
  if (!first) {
    assert.equal(history[1][1], 'answer')
    assert.deepEqual(history[2], ['user', 'again'])
    assert.ok(!JSON.stringify(body).includes('web excerpt'))
  }
  if (provider === 'anthropic') {
    assert.ok(req.headers['anthropic-beta']?.includes('pdfs-2024-09-25'))
    assert.equal(history[0][2].source.data, 'first line\nsecond')
    assert.equal(history[0][2].context, 'draft')
    assert.equal(history[0][3].citations.enabled, true)
  }
  const annotated = provider === 'openai' && !first ? body.input[1] : null
  if (sdk === 'effect' && annotated) assert.equal(annotated.content[0].annotations.length, 4)
  captures[sdk].push([provider, history, annotated])
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const event of frames(provider, model, first)) {
    if (provider === 'anthropic') res.write('event: ' + event.type + '\n')
    res.write('data: ' + JSON.stringify(event) + '\n\n')
  }
  res.end()
})

function normalize(source, index) {
  assert.ok(source.id)
  const row = [index + 1, source.title, source.sourceType]
  if (source.sourceType === 'url') row.push(String(source.url))
  else row.push(source.mediaType, source.fileName ?? '')
  const oa = source.metadata?.openai
  const an = source.metadata?.anthropic
  if (oa) {
    row.push(oa.type)
    if (oa.type === 'url_citation') row.push(oa.startIndex, oa.endIndex)
    else row.push(oa.fileId, oa.containerId ?? oa.index)
  } else if (an) {
    row.push(an.type ?? an.source, an.citedText)
    if (an.source === 'url') row.push(an.encryptedIndex)
    else row.push(an.startCharIndex ?? an.startPageNumber, an.endCharIndex ?? an.endPageNumber)
  } else row.push('web')
  return row
}

server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const expected = []
  let openaiNotes
  for (const [provider, model, load, name, config] of specs) {
    const { Effect, Layer, Redacted, Stream } = await load('effect')
    const { LanguageModel, Prompt } = await load(load === v4 ? 'effect/ai' : '@effect/ai')
    const { FetchHttpClient } = await load(load === v4 ? 'effect/http' : '@effect/platform')
    const sdk = await load('@effect/ai-' + provider)
    const client = sdk[name + 'Client'].layer({ apiUrl: origin + '/effect/' + provider, apiKey: Redacted.make('fixture') })
      .pipe(Layer.provide(FetchHttpClient.layer))
    const layer = sdk[name + 'LanguageModel'].layer({ model, config }).pipe(Layer.provide(client))
    const run = (prompt) => Effect.runPromise(Stream.runCollect(LanguageModel.streamText({ prompt })).pipe(Effect.provide(layer)))
    const prompt = provider === 'anthropic' ? Prompt.fromMessages([Prompt.userMessage({ content: [
      Prompt.textPart({ text: 'read' }),
      Prompt.filePart({ mediaType: 'text/plain', fileName: 'note.txt', data: new TextEncoder().encode('first line\nsecond'),
        options: { anthropic: { documentTitle: 'Note', documentContext: 'draft', citations: { enabled: true } } } }),
      Prompt.filePart({ mediaType: 'application/pdf', fileName: 'plan.pdf', data: new URL('https://example.org/plan.pdf'),
        options: { anthropic: { citations: { enabled: true } } } }),
    ] })]) : Prompt.make('read')
    const parts = Array.from(await run(prompt))
    if (provider === 'openai') openaiNotes = parts.find((p) => p.type === 'text-end').metadata.openai.annotations
    const sources = parts.filter((p) => p.type === 'source').map(normalize)
    assert.equal(sources.length, { openai: 4, anthropic: 3, google: 2 }[provider])
    expected.push({ provider, live: sources, collected: sources, restored: sources })
    const reply = Prompt.fromResponseParts(parts)
    const next = Array.from(await run(Prompt.fromMessages([...prompt.content, ...reply.content, ...Prompt.make('again').content])))
    if (provider === 'openai') {
      const completed = next.find((p) => p.type === 'text-end')
      assert.equal(completed.metadata.openai.refusal, 'unavailable\n\ntry later')
      expected.at(-1).refused = [{ type: completed.type, id: completed.id, metadata: completed.metadata }]
    }
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-sources-miri' : 'target/ai-sources-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_sources']
    : ['test', 'libs/ai', '--filter', 'effect_ai_sources', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_EFFECT_AI_SOURCES: origin + '/derpl', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  for (const test of ['http', 'tool', 'validation', 'agent', 'interleaved']) assert.ok(output.includes('PASS effect_ai_sources_' + test), output)
  const actual = output.split('\n').filter((s) => s.startsWith('{"provider"')).map((s) => JSON.parse(s))
  const { Schema } = await v4('effect')
  const { Response } = await v4('effect/ai')
  for (const row of actual) {
    for (const [field, codec] of [['streamWire', Response.StreamPart()], ['partWire', Response.Part()]]) {
      const decoded = row[field].map((p) => Schema.decodeUnknownSync(codec)(p))
      assert.ok(decoded.every(Response.isPart))
      assert.deepEqual(decoded.filter((p) => p.type === 'source').map(normalize), row.live)
      assert.equal(decoded.at(-1).type, 'finish')
      assert.equal(decoded.at(-1).response.status, 200)
      assert.equal(decoded.at(-1).usage.outputTokens.total, 4)
      if (row.provider === 'openai') {
        const first = decoded.find((p) => p.type === 'text-start' || p.type === 'text')
        assert.equal(first.metadata.openai.itemId, 'm1')
        const end = decoded.find((p) => p.type === 'text-end' || p.type === 'text')
        assert.deepEqual(end.metadata.openai.annotations, openaiNotes)
      }
      delete row[field]
    }
  }
  assert.deepEqual(actual, expected)
  assert.equal(captures.effect.length, 6)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS 6 HTTP exchanges per SDK, 9 typed citations live, collected and restored, document replay and truncation')
} finally {
  server.closeAllConnections()
  server.close()
}
