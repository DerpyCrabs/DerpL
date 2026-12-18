// Exercise the installed generated clients against the same peer as DerpL.
// The request builder and reply fixtures here do not read the generated tables.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dirs = args.filter(x => x !== '--miri')
const modules = dir => {
  const req = createRequire(resolve(dir, '../package.json'))
  return name => import(req.resolve(name))
}
const v4 = modules(dirs[0] ?? 'target/effect-reference/node_modules')
const v3 = modules(dirs[1] ?? 'target/effect-google-reference/node_modules')
const captures = { effect: [], derpl: [] }
const replies = []
const expected = []
const cases = {}
const bytes = Buffer.from([0, 1, 255, 65])
const server = createServer(async (req, res) => {
  const [, sdk, provider, ...parts] = req.url.split('/')
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks)
  const headers = {}
  for (const key of ['accept', 'authorization', 'openai-organization', 'openai-project', 'x-goog-api-key',
    'x-api-key', 'anthropic-version', 'anthropic-beta', 'x-scope', 'content-type']) headers[key] = req.headers[key]
  let body = [...raw]
  if (headers['content-type']?.startsWith('multipart/form-data')) {
    const form = await new Request('http://localhost', { method: 'POST', headers: req.headers, body: raw }).formData()
    body = [...form.entries()]
    headers['content-type'] = 'multipart/form-data'
  }
  const reply = replies[captures[sdk].length]
  captures[sdk].push({ provider, method: req.method, headers, path: '/' + parts.join('/'), body })
  res.writeHead(reply.status ?? 200, { 'content-type': reply.type ?? 'application/json', 'x-request-id': 'op-1' })
  res.end(reply.raw ?? JSON.stringify(reply.json))
})

const googleModel = { name: 'models/m', version: '1', baseModelId: 'm', displayName: null, extra: true }
const cached = { model: 'models/m', name: 'cachedContents/a', usageMetadata: { totalTokenCount: 6, extra: true },
  tools: [{ functionDeclarations: [{ name: 'lookup', description: 'test', parameters: { type: 'OBJECT', anyOf: [{ type: 'ARRAY',
    items: { type: 'STRING', extra: 1 } }] } }] }] }
function googleReply(name) {
  if (name === 'GetModel') return googleModel
  if (name === 'ListModels') return { models: [googleModel], nextPageToken: 'more' }
  if (/^(Get|Update)TunedModel$/.test(name)) return { tuningTask: { trainingData: {} } }
  if (/^Update.*Batch$/.test(name)) return { model: 'm', displayName: 'batch', inputConfig: {} }
  if (/^(Create|Get|Update)Permission/.test(name)) return { role: 'READER', emailAddress: null }
  if (/^(Get|Create|Update)CachedContent$/.test(name)) return cached
  if (/^ListOperations/.test(name)) return { operations: [{ done: false, metadata: { trace: 2 }, error: null }] }
  if (/^GetOperation/.test(name)) return { done: true, response: { nested: [1, 2] } }
  if (name === 'CountTokens') return { totalTokens: 7, cachedContentTokenCount: null }
  if (name === 'EmbedContent') return { embedding: { values: [0.25, 0.75], extra: true } }
  if (name === 'BatchEmbedContents') return { embeddings: [{ values: [3] }, { values: [4] }] }
  if (/^(Stream)?GenerateContent/.test(name)) return { candidates: [{ content: { parts: [{ text: 'reply' }] } }] }
  return { name: 'fixture' }
}
const created_at = '2025-01-02T03:04:05Z'
const model = { created_at, id: 'm', display_name: 'example', type: 'model', extra: true }
const file = { created_at, filename: 'report.txt', id: 'f', mime_type: 'text/plain', size_bytes: 10, type: 'file' }
function claudeReply(name) {
  if (/ModelsList$/.test(name)) return { data: [model], has_more: false, first_id: 'm', last_id: 'm' }
  if (/ModelsGet$/.test(name)) return model
  if (/CountTokensPost$/.test(name)) return { input_tokens: 7, context_management: null }
  if (/MessagesPost$/.test(name)) return { id: 'm', type: 'message', role: 'assistant', content: [], model: 'm',
    stop_reason: 'end_turn', stop_sequence: null, container: null, usage: { input_tokens: 3, output_tokens: 1,
      cache_creation: null, cache_creation_input_tokens: null, cache_read_input_tokens: null, service_tier: 'standard' } }
  if (name === 'CompletePost') return { id: 'c', completion: 'hi', model: 'm', stop_reason: null, type: 'completion' }
  if (/BatchesList$/.test(name)) return { data: [], first_id: null, last_id: null, has_more: false }
  if (/BatchesDelete$/.test(name)) return { id: 'b', type: 'message_batch_deleted' }
  if (/Batches/.test(name)) return { id: 'b', type: 'message_batch', archived_at: null, cancel_initiated_at: null,
    created_at, expires_at: created_at, ended_at: null, processing_status: 'in_progress', results_url: null,
    request_counts: { canceled: 0, errored: 0, expired: 0, processing: 2, succeeded: 1 } }
  if (/ListFiles/.test(name)) return { data: [file], next_page: 'next' }
  if (/DeleteFile/.test(name)) return { id: 'f', type: 'file_deleted' }
  if (/File/.test(name)) return file
  if (/ListSkill/.test(name)) return { data: [], next_page: null }
  if (/DeleteSkill/.test(name)) return { id: 's', type: name.includes('Version') ? 'skill_version_deleted' : 'skill_deleted' }
  if (/SkillVersion/.test(name)) return { created_at, description: 'notes', id: 'v', name: 'skill', skill_id: 's', type: 'skill_version' }
  if (/Skill/.test(name)) return { created_at, updated_at: created_at, display_name: 'code', id: 's',
    latest_version_id: 'v', source: { type: 'custom' }, type: 'skill' }
  throw new Error(name)
}

function googleInput(name, arity) {
  const query = {}
  if (name.startsWith('List')) Object.assign(query, { pageToken: 'a +/~?', pageSize: 4 })
  if (name.startsWith('ListOperations')) Object.assign(query, { filter: 'name = a', returnPartialSuccess: false })
  if (name === 'ListTunedModels') query.filter = 'owner:me'
  if (name.startsWith('Update')) query.updateMask = 'name,displayName'
  if (name === 'CreateTunedModel') query.tunedModelId = 'id_2'
  if (/^Delete(FileSearchStore|Corpus|Document)$/.test(name)) query.force = true
  const payload = /^(List|Get|Delete|Cancel|Download)/.test(name) ? undefined : { model: 'm', contents: [], probe: name }
  const options = Object.keys(query).length ? payload ? { params: query, payload } : query : payload
  const path = ['m.2', 'sub_3'].slice(0, arity - Number(!!options))
  return { path, query, payload, options }
}

function claudeInput(name, arity) {
  const query = {}
  if (name.endsWith('List')) Object.assign(query, { limit: 3, after_id: 'a +/~?' })
  if (name.endsWith('ModelsList')) query['lifecycle[]'] = ['active', 'deprecated']
  if (name.includes('ListFiles')) Object.assign(query, { 'ids[]': ['one', 'two'], limit: 1 })
  if (name.includes('ListSkill')) Object.assign(query, { page: 'next', limit: 2 })
  const beta = /^(Beta|Models|Complete)/.test(name) ? 'fixture-2026' : ''
  const params = beta ? { ...query, 'anthropic-beta': beta } : query
  const multipart = /UploadFile|CreateSkill/.test(name)
  const payload = multipart ? { name: 'fixture' } : name.endsWith('Post') ? { model: 'm', messages: [], probe: name } : undefined
  return { path: ['a/b ?#+é', 'v.2'].slice(0, arity - 1), query, beta, payload, multipart,
    options: { params, payload, config: { includeResponse: true } } }
}

server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  for (const [provider, prefix] of [['openai', 'OpenAi'], ['anthropic', 'Anthropic'], ['google', 'Google']]) {
    const google = provider === 'google'
    const openai = provider === 'openai'
    const load = google ? v3 : v4
    const { Effect, Stream, Schema, Redacted } = await load('effect')
    const { HttpClient, HttpClientRequest: Request, FetchHttpClient } = await load(google ? '@effect/platform' : 'effect/http')
    const sdk = await load('@effect/ai-' + provider)
    const Client = sdk[prefix + 'Client']
    const Settings = sdk[prefix + 'Config']
    const config = { apiUrl: origin + '/effect/' + provider, apiKey: Redacted.make('fixture'),
      ...(openai ? { organizationId: Redacted.make('org'), projectId: Redacted.make('team') } : {}) }
    const scoped = client => HttpClient.mapRequest(client, Request.setHeader('x-scope', 'yes'))
    const rows = []
    cases[provider] = { url: origin + '/derpl/' + provider, rows }
    const program = Effect.gen(function*() {
      const service = yield* Client[prefix + 'Client']
      const client = service.client
      if (openai) {
        for (const request of [Request.head('/files/a'), Request.options('/files/a'), Request.get('/files/a/content'),
          Request.bodyUint8Array(Request.post('/files'), bytes, 'application/octet-stream')]) {
          replies.push({ raw: bytes, type: 'application/octet-stream' })
          const response = yield* client.execute(request)
          assert.deepEqual([...new Uint8Array(yield* response.arrayBuffer)], request.method === 'HEAD' ? [] : [...bytes])
        }
        replies.push({ status: 403, json: { error: { message: 'denied' } } })
        const err = yield* Effect.flip(client.execute(Request.get('/reject')))
        assert.equal(err.reason.response.status, 403)
        return
      }
      const methods = Object.keys(client).filter(k => typeof client[k] === 'function')
      assert.equal(methods.length, google ? 80 : 53)
      for (const key of [...methods, ...(google ? ['GetModel', 'GetCachedContent', 'BatchEmbedContents', 'CountTokens', 'ListModels']
        : ['modelsGet', 'messagesCountTokensPost', 'betaMessageBatchesRetrieve', 'modelsList'])]) {
        const name = key[0].toUpperCase() + key.slice(1)
        const extra = rows.length >= methods.length
        const failure = extra && ['ListModels', 'ModelsList'].includes(name)
        const binary = !google && /Results|Download/.test(name)
        const stream = binary && name.endsWith('Stream')
        const { path, query, beta, payload, multipart, options } = (google ? googleInput : claudeInput)(name, client[key].length)
        rows.push({ name, path,
          query: Object.entries(query).flatMap(([k, v]) => [v].flat().map(x => ({ k, v: String(x) }))),
          payload: JSON.stringify(payload), multipart, beta, binary, stream, invalid: extra, failure })
        const reply = binary ? { raw: bytes, type: 'application/octet-stream' }
          : { json: { ...(google ? googleReply(name) : claudeReply(name)), extra: true } }
        if (extra) {
          if (failure) Object.assign(reply, { status: 503, json: { error: { message: 'offline' } } })
          else if (name === 'GetCachedContent') reply.json = { model: 'm', tools: [{ functionDeclarations: [{ name: 'f', description: 'test',
            parameters: { items: { type: 'BAD' } } }] }] }
          else if (name === 'BatchEmbedContents') reply.json = { embeddings: [{ values: [false] }] }
          else if (name === 'CountTokens') reply.json = { totalTokens: 1.5 }
          else if (name === 'BetaMessageBatchesRetrieve') reply.json.request_counts.expired = false
          else reply.json = {}
        }
        replies.push(reply)
        const call = client[key](...path, options)
        if (extra) {
          const error = yield* Effect.flip(call)
          assert.equal(error._tag, failure ? google ? 'ResponseError' : 'HttpClientError' : google ? 'ParseError' : 'SchemaError')
        } else if (stream) {
          const parts = yield* Stream.runCollect(call)
          assert.deepEqual(Buffer.concat([...parts]), bytes)
        } else {
          const answer = yield* call
          if (!google) assert.equal(answer[1].status, 200)
          const data = google ? answer : answer[0]
          if (binary) assert.deepEqual([...data], [...bytes])
          else expected.push(data)
        }
      }
      if (!google) {
        const kinds = ['invalid_request_error', 'authentication_error', 'billing_error', 'permission_error',
          'not_found_error', 'rate_limit_error', 'timeout_error', 'api_error', 'overloaded_error']
        for (const [index, key] of [...methods, 'modelsGet', 'betaModelsList', 'messagesPost'].entries()) {
          const name = key[0].toUpperCase() + key.slice(1)
          const { path, query, beta, payload, multipart, options } = claudeInput(name, client[key].length)
          const stream = name.endsWith('Stream')
          const status = [400, 401, 403, 404, 429, 499][index % 6]
          const json = { type: 'error', request_id: index % 2 ? null : 'req-' + index, unknown: true,
            error: { type: kinds[index % kinds.length], message: 'unavailable ' + index, unknown: 42 } }
          const malformed = index >= methods.length
          if (malformed) {
            if (key === 'modelsGet') delete json.request_id
            else if (key === 'betaModelsList') json.error.type = 'unknown_error'
            else json.error.message = false
          }
          replies.push({ status, json })
          const call = client[key](...path, options)
          const error = yield* Effect.flip(stream ? Stream.runCollect(call) : call)
          assert.equal(error._tag, stream ? 'HttpClientError' : malformed ? 'SchemaError' : name + '4XX')
          if (stream) assert.equal(error.reason.response.status, status)
          else if (!malformed) {
            assert.equal(error.response.status, status)
            assert.equal(error.response.headers['x-request-id'], 'op-1')
            expected.push(error.cause)
          }
          rows.push({ name, path, status, tag: error._tag, multipart, beta, payload: JSON.stringify(payload),
            query: Object.entries(query).flatMap(([k, v]) => [v].flat().map(x => ({ k, v: String(x) }))) })
        }
        for (const id of ['', '.', '..', '%2E.', '.%2e', '%2e%2E']) {
          const error = yield* Effect.flip(client.modelsGet(id))
          assert.equal(error.reason._tag, 'InvalidUrlError')
        }
        replies.push({ type: 'text/event-stream', raw: 'id: 42\nevent: ping\ndata: one\ndata: two\n\ndata: raw\n\n' })
        const codec = Schema.Struct({ event: Schema.String, data: Schema.String, id: Schema.String })
        const events = yield* Stream.runCollect(service.streamRequest(codec)(Request.get('/events')))
        assert.deepEqual([...events], [{ event: 'ping', id: '42', data: 'one\ntwo' }, { event: 'message', id: '42', data: 'raw' }])
      }
    })
    await Effect.runPromise(program.pipe(Settings.withClientTransform(scoped),
      Effect.provide(Client.layer(config)), Effect.provide(FetchHttpClient.layer)))
  }
  assert.equal(captures.effect.length, replies.length)
  const target = 'target/ai-operations-miri'
  const child = spawn(process.env.DERP || 'bin/derp', ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_operations'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_OPERATIONS: JSON.stringify(cases), DERP_TARGET_DIR: target }
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output.slice(-3500) + JSON.stringify(captures.derpl.at(-1)))
  assert.ok(output.includes('PASS effect_ai_operations'), output.slice(-1000))
  assert.deepEqual(captures.derpl, captures.effect)
  const actual = output.split('\n').filter(line => line.startsWith('{"document"')).map(line => JSON.parse(line).document)
  assert.deepEqual(actual, JSON.parse(JSON.stringify(expected)))
  console.log('PASS', replies.length, 'HTTP exchanges per SDK, 80 Google and 53 Anthropic methods,',
    actual.length, 'projected documents, binary data, raw OpenAI HTTP and text SSE')
} finally {
  server.closeAllConnections()
  server.close()
}
