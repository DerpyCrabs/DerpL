import { testArgs } from './backend.mjs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Schema, Effect, Layer, Stream } = await import(req.resolve('effect'))
const { HttpRouter, FetchHttpClient, HttpServer, HttpServerResponse, Multipart } = await import(req.resolve('effect/http'))
const { HttpApiError, HttpApiBuilder, HttpApiClient, HttpApi, HttpApiGroup, HttpApiEndpoint, HttpApiMiddleware, HttpApiSecurity, HttpApiSchema, OpenApi } =
  await import(req.resolve('effect/http-api'))

const security = (name, schemes) => HttpApiMiddleware.Service()(name, { security: schemes })
const principal = security('principal', {
  bearer: HttpApiSecurity.annotateMerge(HttpApiSecurity.bearer, OpenApi.annotations({ format: 'JWT', description: 'Session' })),
  basic: HttpApiSecurity.basic
})
const tenant = security('tenant', {
  header: HttpApiSecurity.apiKey({ key: 'X-Tenant' }),
  cookie: HttpApiSecurity.apiKey({ key: 'tenant', in: 'cookie' })
})
const query = security('workspace', {
  workspace: HttpApiSecurity.apiKey({ key: 'workspace', in: 'query' }),
  header: HttpApiSecurity.apiKey({ key: 'x-tenant' })
})
const info = {
  title: 'Book "shop"', version: '2.1', summary: 'Books', description: 'Public\nAPI',
  license: { name: 'MIT', url: 'https://example.org/license' },
  servers: [
    { url: 'https://{region}.example.org', description: 'Regional', variables: {
      region: { default: 'east', enum: ['east', 'west'], description: 'Zone' }
    } },
    { url: '/local' }
  ]
}
const docs = { url: 'https://example.org/books', description: 'Guide' }
const success = Schema.Struct({ title: Schema.String }).annotate({ identifier: 'Book' })
const error = Schema.Struct({ reason: Schema.String }).annotate({ identifier: 'BookError' })
const get = HttpApiEndpoint.get('lookup', '/books/:id', {
  params: { id: Schema.String }, query: { q: Schema.optionalKey(Schema.String) }, success, error
}).annotateMerge(OpenApi.annotations({
  summary: 'Lookup', description: 'One book', deprecated: false, externalDocs: docs
})).middleware(principal).middleware(tenant)
const patch = HttpApiEndpoint.patch('edit', '/books/:id', {
  params: { id: Schema.String }, payload: Schema.Struct({ title: Schema.String }), success, error
}).annotateMerge(OpenApi.annotations({ identifier: 'rename', deprecated: true })).middleware(query)
const hidden = HttpApiEndpoint.get('hidden', '/hidden').annotate(OpenApi.Exclude, true)
const books = HttpApiGroup.make('books').add(get, patch, hidden).annotateMerge(
  OpenApi.annotations({ title: 'Books', description: 'Library', externalDocs: docs }))
const status = HttpApiGroup.make('health', { topLevel: true })
  .add(HttpApiEndpoint.get('ping', '/ping', { success, error }))
const excluded = HttpApiGroup.make('private').add(HttpApiEndpoint.get('secret', '/secret')).annotate(OpenApi.Exclude, true)
const api = HttpApi.make('library').add(books, status, excluded).annotateMerge(OpenApi.annotations(info))
const spec = OpenApi.fromApi(api)

function conflict(endpoint, expected) {
  const other = HttpApiGroup.make('other').add(endpoint)
  assert.throws(() => OpenApi.fromApi(api.add(other)), expected)
}
conflict(HttpApiEndpoint.get('alternate', '/books/:title', { params: { title: Schema.String } }),
  /Duplicate OpenAPI operation for GET/)
conflict(HttpApiEndpoint.post('duplicate', '/add').annotate(OpenApi.Identifier, 'rename'),
  /Duplicate OpenAPI operationId: rename/)
conflict(HttpApiEndpoint.post('invalid', '/add').middleware(security('bad', {
  workspace: HttpApiSecurity.apiKey({ key: 'WORKSPACE', in: 'query' })
})), /Conflicting OpenAPI security scheme: workspace/)

const saved = HttpApiSchema.WithHeaders(Schema.Struct({ accepted: Schema.Boolean }), {
  'x-version': Schema.String
}).pipe(HttpApiSchema.status(201))
const denied = HttpApiSchema.WithHeaders(Schema.Struct({ conflict: Schema.Boolean }), {
  'x-reason': Schema.optionalKey(Schema.String)
}).pipe(HttpApiSchema.status(409))
const save = HttpApiEndpoint.post('save', '/save/:id', {
  params: { id: Schema.String }, headers: { 'x-client': Schema.String, 'x-tag': Schema.optionalKey(Schema.String) },
  query: { rev: Schema.String }, payload: Schema.Struct({ title: Schema.String }),
  success: saved, error: denied
})
const erase = HttpApiEndpoint.post('erase', '/erase/:id', {
  params: { id: Schema.Int }, success: HttpApiSchema.NoContent, error: HttpApiSchema.Empty(404)
})
const enqueue = HttpApiEndpoint.post('enqueue', '/enqueue/:id', {
  params: { id: Schema.Int }, success: HttpApiSchema.WithHeaders(HttpApiSchema.Accepted, { 'x-job': Schema.Int }),
  error: HttpApiSchema.Empty(404)
})
const inspect = ['HEAD', 'OPTIONS', 'TRACE'].map(method =>
  HttpApiEndpoint.make(method)(method, '/inspect/:id', {
    params: { id: Schema.Int }, query: { label: Schema.String },
    success: HttpApiSchema.WithHeaders(HttpApiSchema.Accepted, { 'x-job': Schema.Int }),
    error: HttpApiSchema.Empty(404)
  }))
const change = ['QUERY', 'DELETE'].map(method =>
  HttpApiEndpoint.make(method)(method, '/change/:id', {
    params: { id: Schema.Int }, payload: Schema.Struct({ label: Schema.String }),
    success: HttpApiSchema.NoContent, error: HttpApiSchema.Empty(404)
  }))
const octets = Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array())
const bytes = HttpApiEndpoint.post('bytes', '/bytes', {
  headers: { 'x-index': Schema.Int }, payload: octets,
  success: HttpApiSchema.WithHeaders(octets, { 'x-index': Schema.Int }), error: HttpApiSchema.Empty(404)
})
const md = Schema.String.pipe(HttpApiSchema.asText({ contentType: 'text/markdown' }))
const text = HttpApiEndpoint.post('text', '/text', { payload: md, success: md, error: HttpApiSchema.Empty(404) })
const fields = Schema.Struct({ name: Schema.String, count: Schema.Int, done: Schema.Boolean })
  .pipe(HttpApiSchema.asFormUrlEncoded())
const form = HttpApiEndpoint.post('form', '/form', { payload: fields, success: fields, error: HttpApiSchema.Empty(404) })
const feed = stream => HttpApiSchema.WithHeaders(stream, { 'x-feed': Schema.Int })
const streamReply = (id, body) => HttpApiSchema.withHeaders({ body, headers: { 'x-feed': id } })
const events = HttpApiEndpoint.get('events', '/events/:id', {
  params: { id: Schema.Int }, success: feed(HttpApiSchema.StreamSse({ data: success, error, contentType: ['text/event-stream', 'text/x-notes'] })), error: HttpApiSchema.Empty(404)
})
const catalog = HttpApiEndpoint.get('catalog', '/catalog/:id', {
  params: { id: Schema.Int }, success: feed(HttpApiSchema.StreamNdjson({ schema: success })), error: HttpApiSchema.Empty(404)
})
const download = HttpApiEndpoint.get('download', '/download/:id', {
  params: { id: Schema.Int },
  success: feed(HttpApiSchema.StreamUint8Array({ contentType: ['application/octet-stream', 'binary/data'] })),
  error: HttpApiSchema.Empty(404)
})
const attach = HttpApiEndpoint.post('attach', '/attach/:id', {
  params: { id: Schema.Int },
  payload: Schema.Struct({ title: Schema.String, asset: Multipart.SingleFileSchema })
    .pipe(HttpApiSchema.asMultipartStream({ maxParts: 4, maxFieldSize: 12, maxFileSize: 160 })),
  success, error: HttpApiSchema.Empty(404)
})
const publish = HttpApiEndpoint.post('publish', '/publish/:id', {
  params: { id: Schema.Int }, payload: HttpApiSchema.StreamNdjson({ schema: success, maxBytes: 64, maxElementBytes: 32 }),
  success, error: HttpApiSchema.Empty(404)
})
const upload = HttpApiEndpoint.post('upload', '/upload/:id', {
  params: { id: Schema.Int }, payload: HttpApiSchema.StreamUint8Array({ maxBytes: 4 }),
  success, error: HttpApiSchema.Empty(404)
})
class Budget extends HttpApiError.Problem()('Budget', {
  status: 429, type: 'urn:budget', title: 'Slow down'
}, { bucket: Schema.String }) {}
const failures = new Map([
  [400, 'BadRequest'], [401, 'UnauthorizedNoContent'], [403, 'Forbidden'], [404, 'NotFoundNoContent'],
  [405, 'MethodNotAllowed'], [406, 'NotAcceptableNoContent'], [408, 'RequestTimeout'], [409, 'Stale'],
  [410, 'Gone'], [422, 'UnprocessableEntityNoContent'], [429, 'Budget'], [500, 'InternalServerError'],
  [501, 'NotImplementedNoContent'], [503, 'ServiceUnavailable']
])
const reject = HttpApiEndpoint.get('reject', '/reject/:id', {
  params: { id: Schema.Int },
  success: [success, HttpApiSchema.Created, HttpApiSchema.Accepted, HttpApiSchema.NoContent],
  error: Array.from(failures.values(), name => name === 'Stale' ? denied : name === 'Budget' ? Budget : HttpApiError[name])
})
const validate = HttpApiEndpoint.get('validate', '/validate/:id', {
  params: { id: Schema.Int },
  success: HttpApiSchema.WithHeaders(HttpApiSchema.Accepted, { 'x-job': Schema.String })
}).middleware(HttpApiMiddleware.ProblemDetails)
const service = HttpApi.make('service').add(HttpApiGroup.make('edits').add(save, erase, enqueue, bytes, text, form, events, catalog, download, attach, publish, upload, ...inspect, ...change, validate, reject))
const projected = OpenApi.fromApi(service)
function inspectBook({ params, query }) {
  assert.deepEqual(query, { label: 'sea + air' })
  return Effect.succeed(HttpApiSchema.withHeaders({ body: undefined, headers: { 'x-job': params.id } }))
}
function changeBook({ params, payload }) {
  assert.deepEqual(params, { id: 7 })
  assert.deepEqual(payload, { label: 'sea + air' })
  return Effect.void
}
const handlers = HttpApiBuilder.group(service, 'edits', group => group.handle('save', input => {
  assert.deepEqual(input.params, { id: 'A 1' })
  assert.equal(input.headers['x-client'], 'read')
  assert.deepEqual(input.query, { rev: '1+2' })
  assert.deepEqual(input.payload, { title: 'Book' })
  return input.headers['x-tag'] === 'stale'
    ? Effect.fail(HttpApiSchema.withHeaders({ body: { conflict: true }, headers: { 'x-reason': 'old' } }))
    : Effect.succeed(HttpApiSchema.withHeaders({ body: { accepted: true }, headers: { 'x-version': '42' } }))
}).handle('erase', ({ params }) => params.id === 1 ? Effect.void : Effect.fail(undefined))
  .handle('validate', () => Effect.succeed(HttpApiSchema.withHeaders({
    body: undefined, headers: { 'x-job': 0 }
  })))
  .handle('HEAD', inspectBook).handle('OPTIONS', inspectBook).handle('TRACE', inspectBook)
  .handle('QUERY', changeBook).handle('DELETE', changeBook)
  .handle('reject', ({ params }) => {
    if (params.id === 200) return Effect.succeed({ title: 'Available' })
    if (params.id < 400) return Effect.succeed(HttpServerResponse.empty({ status: params.id }))
    const name = failures.get(params.id)
    if (name === 'Budget') return Effect.fail(new Budget({ bucket: 'books', detail: 'Daily limit' }))
    return Effect.fail(name === 'Stale'
      ? HttpApiSchema.withHeaders({ body: { conflict: true }, headers: { 'x-reason': 'stale' } })
      : new HttpApiError[name.replace(/NoContent$/, '')]())
  })
  .handle('enqueue', ({ params }) => Effect.succeed(HttpApiSchema.withHeaders({
    body: undefined, headers: { 'x-job': params.id * 10 }
  })))
  .handle('bytes', ({ payload, headers }) => Effect.succeed(HttpApiSchema.withHeaders({
    body: payload, headers: { 'x-index': headers['x-index'] + 1 }
  })))
  .handle('text', ({ payload }) => Effect.succeed(payload))
  .handle('form', ({ payload }) => Effect.succeed({ ...payload, count: payload.count + 1, done: !payload.done }))
  .handle('events', ({ params }) => Effect.succeed(streamReply(params.id, params.id === 1
    ? Stream.concat(Stream.make({ title: 'First' }), Stream.fail({ reason: 'missing' }))
    : Stream.make({ title: 'First' }, { title: 'Second' }))))
  .handle('catalog', ({ params }) => params.id === 9 ? Effect.fail(undefined)
    : Effect.succeed(streamReply(params.id, params.id === 0 ? Stream.empty : Stream.make({ title: 'First' }, { title: 'Second' }))))
  .handle('download', ({ params }) => Effect.succeed(streamReply(params.id, Stream.make(Uint8Array.of(0, 255), Uint8Array.of(1, 255)))))
  .handle('attach', ({ params, payload }) => Effect.gen(function* () {
    assert.equal(params.id, 1)
    const parts = []
    yield* Stream.runForEach(payload, part => Effect.gen(function* () {
      if (Multipart.isField(part)) parts.push([part.key, part.value])
      else {
        const bytes = yield* Stream.runCollect(part.content)
        parts.push([part.key, part.name, part.contentType, Array.from(bytes).flatMap(x => [...x])])
      }
    }))
    assert.deepEqual(parts, [['title', 'Book'], ['asset', 'cover.bin', 'application/octet-stream', [0, 255, 1]]])
    return { title: 'Attached' }
  }))
  .handle('publish', ({ params, payload }) => Effect.gen(function* () {
    assert.equal(params.id, 1)
    const items = yield* Stream.runCollect(payload)
    return { title: Array.from(items, item => item.title).join('') }
  }))
  .handle('upload', ({ params, payload }) => Effect.gen(function* () {
    assert.equal(params.id, 2)
    const chunks = yield* Stream.runCollect(payload)
    assert.deepEqual(Array.from(chunks).flatMap(chunk => [...chunk]), [0, 255, 1, 255])
    return { title: 'Uploaded' }
  })))
const app = HttpRouter.toWebHandler(HttpApiBuilder.layer(service).pipe(
  Layer.provide([handlers.pipe(Layer.provide(HttpApiMiddleware.layerProblemDetails({ includeDetails: true }))), HttpServer.layerServices, HttpApiMiddleware.layerProblemDetails({ includeDetails: true })])), { disableLogger: true })
async function peer(baseUrl) {
  const calls = Effect.gen(function* () {
    const client = yield* HttpApiClient.make(service, { baseUrl })
    assert.equal(yield* client.edits.erase({ params: { id: 1 } }), undefined)
    assert.equal(yield* Effect.flip(client.edits.erase({ params: { id: 2 } })), undefined)
    const result = yield* client.edits.enqueue({ params: { id: 3 } })
    assert.deepEqual(result.headers, { 'x-job': 30 })
    assert.equal(result.body, undefined)
    for (const verb of ['HEAD', 'OPTIONS']) {
      const queued = yield* client.edits[verb]({ params: { id: 7 }, query: { label: 'sea + air' } })
      assert.deepEqual(queued.headers, { 'x-job': 7 })
    }
    for (const verb of ['QUERY', 'DELETE']) {
      assert.equal(yield* client.edits[verb]({ params: { id: 7 }, payload: { label: 'sea + air' } }), undefined)
    }
    assert.deepEqual(yield* client.edits.reject({ params: { id: 200 } }), { title: 'Available' })
    for (const id of [201, 202, 204]) {
      assert.equal(yield* client.edits.reject({ params: { id } }), undefined)
    }
    for (const [id, name] of failures) {
      const error = yield* Effect.flip(client.edits.reject({ params: { id } }))
      if (id === 429) {
        assert.ok(error instanceof Budget)
        assert.deepEqual(Schema.encodeSync(Budget)(error), {
          type: 'urn:budget', status: 429, title: 'Slow down', bucket: 'books', detail: 'Daily limit'
        })
      } else if (id === 409) {
        assert.deepEqual(error.body, { conflict: true })
        assert.deepEqual(error.headers, { 'x-reason': 'stale' })
      } else {
        const tag = name.replace(/NoContent$/, '')
        assert.ok(error instanceof HttpApiError[tag])
        assert.equal(error._tag, tag)
      }
    }
    const data = Uint8Array.of(0, 255, 13, 10, 128)
    const file = yield* client.edits.bytes({ payload: data, headers: { 'x-index': 42 } })
    assert.deepEqual(file.headers, { 'x-index': 43 })
    assert.deepEqual(file.body, data)
    const message = '## Plain\n\\text'
    assert.equal(yield* client.edits.text({ payload: message }), message)
    const input = { name: 'Joe + 1 /&=', count: 7, done: true }
    assert.deepEqual(yield* client.edits.form({ payload: input }), { ...input, count: 8, done: false })
    for (const id of [1, 2]) {
      const payload = new FormData()
      payload.append('title', 'Book')
      payload.append('asset', new Blob([Uint8Array.of(0, 255, 1)], { type: 'application/octet-stream' }), 'cover.bin')
      const attached = yield* client.edits.attach({ params: { id }, payload })
      assert.deepEqual(attached, { title: 'Attached' })
    }
    const titles = Stream.make({ title: 'First' }, { title: 'Second' })
    const published = yield* client.edits.publish({ params: { id: 1 }, payload: titles })
    assert.deepEqual(published, { title: 'FirstSecond' })
    const chunks = Stream.make(Uint8Array.of(0, 255), Uint8Array.of(1, 255))
    const uploaded = yield* client.edits.upload({ params: { id: 2 }, payload: chunks })
    assert.deepEqual(uploaded, { title: 'Uploaded' })
    const notes = yield* client.edits.events({ params: { id: 2 } })
    assert.deepEqual(notes.headers, { 'x-feed': 2 })
    assert.deepEqual(Array.from(yield* Stream.runCollect(notes.body)), [{ title: 'First' }, { title: 'Second' }])
    const prefix = []
    const broken = yield* client.edits.events({ params: { id: 1 } })
    assert.deepEqual(broken.headers, { 'x-feed': 1 })
    const failure = yield* Effect.flip(Stream.runForEach(broken.body, book => Effect.sync(() => prefix.push(book))))
    assert.deepEqual(prefix, [{ title: 'First' }])
    assert.deepEqual(failure, { reason: 'missing' })
    const books = yield* client.edits.catalog({ params: { id: 2 } })
    assert.deepEqual(books.headers, { 'x-feed': 2 })
    assert.deepEqual(Array.from(yield* Stream.runCollect(books.body)), [{ title: 'First' }, { title: 'Second' }])
    const none = yield* client.edits.catalog({ params: { id: 0 } })
    assert.deepEqual(none.headers, { 'x-feed': 0 })
    assert.deepEqual(Array.from(yield* Stream.runCollect(none.body)), [])
    assert.equal(yield* Effect.flip(client.edits.catalog({ params: { id: 9 } })), undefined)
    const parts = yield* client.edits.download({ params: { id: 1 } })
    assert.deepEqual(parts.headers, { 'x-feed': 1 })
    assert.deepEqual(Array.from(yield* Stream.runCollect(parts.body)).flatMap(chunk => [...chunk]), [0, 255, 1, 255])
    const record = {
      params: { id: 'A 1' }, query: { rev: '1+2' }, payload: { title: 'Book' }, headers: { 'x-client': 'read' }
    }
    const ok = yield* client.edits.save(record)
    assert.deepEqual(ok.body, { accepted: true })
    assert.deepEqual(ok.headers, { 'x-version': '42' })
    const err = yield* Effect.flip(client.edits.save({ ...record, headers: { ...record.headers, 'x-tag': 'stale' } }))
    assert.deepEqual(err.body, { conflict: true })
    assert.deepEqual(err.headers, { 'x-reason': 'old' })
  })
  const hidden = await fetch(baseUrl + '/hidden/bad')
  assert.equal(hidden.status, 400)
  const generic = { type: 'about:blank', title: 'Bad Request', status: 400, detail: 'Request validation failed' }
  assert.deepEqual(await hidden.json(), generic)
  for (const [url, headers, body, path] of [
    ['/validate/bad', {}, undefined, ['params', 'id']],
    ['/details?rev=bad', { 'x-amount': '1' }, { 'items.v1': [1, 2] }, ['query', 'rev']],
    ['/details?rev=3', { 'x-amount': 'bad' }, { 'items.v1': [1, 2] }, ['headers', 'x-amount']],
    ['/details?rev=3', { 'x-amount': '2' }, { 'items.v1': [1, 'bad'] }, ['payload', 'items.v1', 1]]
  ]) {
    const response = await fetch(baseUrl + url, body === undefined ? {} : {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body)
    })
    assert.equal(response.status, 400)
    assert.match(response.headers.get('content-type'), /^application\/problem\+json/)
    const problem = Schema.decodeUnknownSync(HttpApiError.BadRequestProblem)(await response.json())
    assert.deepEqual(problem.errors.map(issue => issue.path), [path])
    assert.ok(problem.errors[0].message.length)
  }
  const encoding = await fetch(baseUrl + '/validate/1')
  assert.equal(encoding.status, 500)
  assert.deepEqual(await encoding.json(), { type: 'about:blank', status: 500, title: 'Internal Server Error' })
  const unsupported = await fetch(baseUrl + '/bytes', { method: 'POST', headers: {
    'x-index': '1', 'content-type': 'TEXT/PLAIN; charset=UTF-8' }, body: 'abc' })
  assert.equal(unsupported.status, 415)
  assert.equal(await unsupported.text(), 'Unsupported content-type: text/plain')
  await Effect.runPromise(calls.pipe(Effect.provide(FetchHttpClient.layer), Effect.scoped, Effect.timeout(5000)))
}
const seen = []
const server = createServer(async (request, response) => {
  try {
    if (request.url === '/publish/1' || request.url === '/upload/2') {
      assert.equal(request.headers['transfer-encoding'], 'chunked')
      const result = await app.handler(new Request(base + request.url, {
        method: 'POST', headers: request.headers, body: Readable.toWeb(request), duplex: 'half'
      }))
      seen.push([request.url, result.status])
      response.writeHead(result.status, Object.fromEntries(result.headers))
      response.end(await result.text())
      return
    }
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const raw = Buffer.concat(chunks)
    const body = raw.toString()
    if (request.url === '/peer') {
      assert.match(body, /^[1-9][0-9]{0,4}$/)
      await peer('http://127.0.0.1:' + body)
      seen.push('peer')
      response.end('ok')
      return
    }
    if (request.url === '/attach/1') {
      assert.match(request.headers['content-type'], /^multipart\/form-data;/)
    } else if (request.url.startsWith('/save/')) {
      assert.equal(request.headers['x-config'], 'kept')
      assert.deepEqual(JSON.parse(body), { title: 'Book' })
    } else if (request.url === '/change/7') {
      assert.deepEqual(JSON.parse(body), { label: 'sea + air' })
    } else if (request.url === '/bytes') {
      assert.deepEqual([...raw], [0, 255, 13, 10, 128])
    } else if (request.url === '/text') {
      assert.equal(request.headers['content-type'], 'text/markdown')
    } else if (request.url === '/form') {
      assert.equal(new URLSearchParams(body).get('name'), 'Joe + 1 /&=')
    } else {
      assert.equal(body, '')
      assert.equal(request.headers['content-type'], undefined)
    }
    const result = await app.handler(new Request(base + request.url, {
      method: request.method, headers: request.headers, body: ["GET", "HEAD"].includes(request.method) ? undefined : raw
    }))
    seen.push(result.status)
    if (request.url === '/reject/429') {
      assert.match(result.headers.get('content-type'), /^application\/problem\+json/)
      const valid = await result.json()
      const wire = { ...valid, status: 504, title: 0, instance: 10 }
      assert.deepEqual(Schema.encodeSync(Budget)(Schema.decodeUnknownSync(Budget)(wire)), valid)
      response.writeHead(result.status, { 'content-type': 'application/problem+json' })
      response.end(JSON.stringify(wire))
      return
    }
    response.writeHead(result.status, Object.fromEntries(result.headers))
    if (result.body) {
      for await (const chunk of result.body) {
        for (let i = 0; i < chunk.length; i += 3) response.write(chunk.slice(i, i + 3))
      }
    }
    response.end()
  } catch (error) {
    console.error(error)
    response.writeHead(500).end()
  }
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const base = 'http://127.0.0.1:' + server.address().port
try {
  const unsupported = await app.handler(new Request(base + '/bytes', {
    method: 'POST', headers: { 'x-index': '1', 'content-type': 'TEXT/PLAIN; charset=UTF-8' }, body: 'abc'
  }))
  assert.equal(unsupported.status, 415)
  assert.equal(await unsupported.text(), 'Unsupported content-type: text/plain')
  const child = spawn(process.env.DERP || 'bin/derp', testArgs('libs/http_api', '--filter', 'openapi'), {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_OPENAPI_TRACE: '1', DERP_EFFECT_HTTP_API: base }
  })
  let raw = ''
  child.stdout.on('data', data => { raw += data })
  child.stderr.pipe(process.stderr)
  const [code] = await once(child, 'close')
  assert.equal(code, 0, JSON.stringify(seen) + raw.slice(-550))
  assert.match(raw, /^PASS openapi_metadata$/m)
  assert.match(raw, /^PASS openapi_transport$/m)
  const docs = raw.split('\n').filter(line => line.startsWith('{"openapi"')).map(line => JSON.parse(line))
  assert.deepEqual(docs.find(doc => doc.paths['/ping']), spec)
  assert.deepEqual(docs.find(doc => doc.paths['/save/{id}']), projected)
  assert.deepEqual(seen, [400, 201, 409, 202, 202, 204, 204, 200, 201, 202, 204, ...failures.keys(), 204, 404, 202, 200, ['/publish/1', 200], ['/upload/2', 200], 200, 200, 200, 404, 200, 200, 200, 200, 200, 200, 'peer'])
  console.log('Both OpenAPI documents, three rejection cases and bidirectional typed HTTP exchanges match')
} finally {
  server.close()
  await app.dispose()
}
