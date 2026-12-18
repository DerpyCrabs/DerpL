import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Schema: S, Context, SchemaTransformation, Stream, Layer, FileSystem } = await import(req.resolve('effect'))
const { HttpServer, HttpRouter, FetchHttpClient } = await import(req.resolve('effect/http'))
const { HttpApi, HttpApiGroup, HttpApiEndpoint: Endpoint, HttpApiSchema: H, HttpApiTest, HttpApiClient, HttpApiBuilder, HttpApiMiddleware } =
  await import(req.resolve('effect/http-api'))

const client = Context.Service('ClientOffset')
const server = Context.Service('ServerOffset')
const uploadOffset = Context.Service('UploadOffset')
const itemOffset = Context.Service('ItemOffset')
const failureOffset = Context.Service('FailureOffset')
const shifted = (sender, receiver, scale) => S.Int.pipe(S.decodeTo(S.Int, SchemaTransformation.transformEffect({
  encode: n => E.map(sender, offset => n + scale * offset),
  decode: n => E.map(receiver, offset => n - scale * offset)
})))
const input = shifted(client, server, 1)
const output = scale => shifted(server, client, scale)
const options = {
  params: { id: input }, payload: S.Struct({ value: input }),
  error: S.Struct({ code: output(10) }).pipe(H.status(422))
}
const headers = { 'x-feed': output(4) }
const deny = HttpApiMiddleware.Service()('Supply', { error: S.Struct({ code: output(10) }).pipe(H.status(403)) })
const lines = H.StreamNdjson({ schema: shifted(server, itemOffset, 3) })
const upload = H.StreamNdjson({ schema: shifted(uploadOffset, server, 1) })
const events = H.StreamSse({ data: shifted(server, itemOffset, 3), error: S.Struct({ n: shifted(server, failureOffset, 5) }) })
const compute = Endpoint.post('compute', '/compute/:id', {
  ...options, payload: [options.payload, upload], success: [S.Struct({ n: output(2) }), H.WithHeaders(lines, headers)]
})
const watch = name => Endpoint.post(name, '/' + name + '/:id', { ...options, success: H.WithHeaders(events, headers) })
const fields = {fieldMimeTypes: ['text/plain','x-book']}
const book = Endpoint.post('book','/book',{payload: S.Struct({text:S.String}).pipe(H.asMultipart(fields)),success:S.Struct({text:S.String})})
const attach = Endpoint.post('attach','/attach/:id',{
  ...options,payload:[options.payload,S.Struct({text:S.String}).pipe(H.asMultipartStream(fields))],success:S.Struct({n:output(2)})
})
const group = HttpApiGroup.make('math').add(book,attach,compute, watch('watch'), watch('denied')).middleware(deny)
const api = HttpApi.make('Test').add(group)
const services = Layer.mergeAll(
  Layer.succeed(client, 7), Layer.succeed(server, 10),
  Layer.succeed(uploadOffset, 7), Layer.succeed(itemOffset, 7), Layer.succeed(failureOffset, 7),
  Layer.succeed(deny, (next, { endpoint }) => endpoint.identifier === 'denied' ? E.fail({ code: 42 }) : next)
)
const live = (id, body) => H.withHeaders({ body, headers: { 'x-feed': id } })
const observe = ({ params: { id }, payload }) =>
  E.succeed(live(id, Stream.concat(Stream.make(payload.value), Stream.fail({ n: 17 }))))
const handlers = HttpApiBuilder.group(api, 'math', routes => routes
  .handle('compute', ({ params: { id }, payload }) => E.gen(function* () {
    const n = Stream.isStream(payload) ? yield* Stream.runFold(payload, () => 0, (a, b) => a + b) : payload.value
    if (id === 5 || id === 6) return yield* E.fail({ code: id + 12 })
    return id % 2 ? { n } : live(id, Stream.make(n, n + 1))
  }))
  .handle('book', ({payload}) => E.succeed(payload))
  .handle('attach', ({params:{id},payload}) => E.gen(function*() {
    if (!Stream.isStream(payload)) return {n:id+payload.value}
    const parts = Array.from(yield* Stream.runCollect(payload))
    assert.deepEqual(parts.map(p => [p.key,p.value]),[['text','book']])
    if (id === 5) return yield* E.fail({code:17})
    return {n:id+parts[0].value.length+(yield* server)}
  }))
  .handle('watch', observe).handle('denied', observe))

let bufferedField
const trace = await E.runPromise(E.scoped(E.gen(function* () {
  const { math } = yield* HttpApiTest.groups(api, ['math'])
  const trace = ['codec']
  for (const id of [1, 2, 3, 4, 5, 6]) {
    const payload = id === 3 || id === 4 ? Stream.make(9, 12) : { value: 15 }
    const call = math.compute({ params: { id: id + 3 }, payload })
    if (id >= 5) { trace.push((yield* E.flip(call)).code); continue }
    const result = yield* call
    if (id % 2) trace.push(result.n)
    else trace.push(result.headers['x-feed'], ...yield* Stream.runCollect(result.body))
  }
  const request = { params: { id: 5 }, payload: { value: 15 } }
  const result = yield* math.watch(request)
  trace.push(result.headers['x-feed'])
  const failure = yield* E.flip(Stream.runForEach(result.body, n => E.sync(() => trace.push(n))))
  trace.push(failure.n, (yield* E.flip(math.denied(request))).code)
  // HttpApiTest forwards FormData without a content-type header. Use a
  // web Request so the multipart boundary participates in media selection.
  // The persisted parser allocates a directory even when every part is a field.
  const fs = FileSystem.layerNoop({makeTempDirectoryScoped: () => E.succeed('/forms')})
  const app = HttpRouter.toWebHandler(HttpApiBuilder.layer(api).pipe(
    Layer.provideMerge([handlers.pipe(Layer.provide(services)), services, HttpServer.layerServices, fs])), {disableLogger:true})
  yield* E.addFinalizer(() => E.promise(() => app.dispose()))
  const files = yield* HttpApiClient.fromGroup(api.groups.math,{baseUrl:'http://localhost'})
  for (const id of [5,8]) {
    const payload = new FormData()
    if (id === 5) {
      payload.append('text',new Blob(['book'],{type:'application/x-book'}),'book.txt')
      const response = yield* E.promise(() => app.handler(new Request('http://localhost/book',{method:'POST',body:payload})))
      assert.equal(response.status,200)
      bufferedField = (yield* E.promise(() => response.json())).text
      assert.equal(bufferedField,'book')
    } else payload.append('text','book')
    const sent = files.attach({params:{id},payload}).pipe(
      E.provideService(FetchHttpClient.Fetch,(url,init) => app.handler(new Request(url,init))))
    trace.push(id === 5 ? (yield* sent).n : (yield* E.flip(sent)).code)
  }
  trace.push((yield* math.attach(request)).n)
  return trace.join('/')
}).pipe(E.provide([handlers.pipe(Layer.provide(services)), services, HttpServer.layerServices, FetchHttpClient.layer]))))
assert.equal(trace, 'codec/18/14/21/22/21/16/24/25/47/48/14/21/32/72/22/47/20')

const probe = Endpoint.head('probe', '/', {
  query: { n: S.Int }, success: S.Struct({ n: S.Int }), error: S.Struct({ code: S.Int }).pipe(H.status(422))
})
const meta = HttpApiGroup.make('meta').add(probe.prefix('/:item/')).prefix('/:tenant/').middleware(HttpApiMiddleware.ProblemDetails)
const probes = HttpApi.make('Test').add(meta).prefix('/:region/')
assert.equal(probe.path, '/')
assert.throws(() => Endpoint.get('read', '/:id', { params: { id: S.Int } }).prefix('/:missing'))
assert.throws(() => Endpoint.head('stream', '/', { success: lines }))
const probeUrl = HttpApiClient.urlBuilder(probes).meta.probe({ query: { n: 1 } })
const problemService = HttpApiMiddleware.ProblemDetails
assert.equal(problemService.requiredForClient,false)
assert.deepEqual([...problemService.error].map(H.getStatusErrorSchema),[400,500])
const problems = HttpApiMiddleware.layerProblemDetails()
const metaHandlers = HttpApiBuilder.group(probes, 'meta', routes => routes.handle('probe', ({query}) =>
  query.n === 0 ? E.fail({code:9}) : E.succeed(query)))
const app = HttpRouter.toWebHandler(HttpApiBuilder.layer(probes).pipe(
  Layer.provide([metaHandlers.pipe(Layer.provide(problems)), problems, HttpServer.layerServices])), {disableLogger:true})
const heads = []
try {
  for (const suffix of ['/eu/acme/one?n=1','/eu/acme/two?n=0','/eu/acme/three?n=bad']) {
    const reply = await app.handler(new Request('http://localhost'+suffix,{method:'HEAD'}))
    heads.push(['HEAD',reply.status,reply.headers.get('content-type'),(await reply.text()).length].join('/'))
  }
} finally { await app.dispose() }
assert.deepEqual(heads.map(value=>value.split('/')[1]),['200','422','400'])

const libs = ['http_api','http_server','http_client','tls','compress','websocket'].flatMap(lib => ['-I','libs/' + lib])
const args = process.argv.includes('--miri') ? ['miri','--test',...libs,'libs/http_api/tests/stream_codec.derp'] : ['test','libs/http_api']
const log = execFileSync(process.env.DERP || 'bin/derp', [...args, '--filter', 'http_stream_codec'], { encoding: 'utf8' }).split('\n')
assert.ok(log.includes('PASS http_stream_codec'))
assert.ok(log.includes(bufferedField))
assert.ok(log.includes(probeUrl))
assert.ok(log.includes(problemService.key))
assert.deepEqual(log.filter(line=>line.startsWith('HEAD/')),heads)
assert.equal(log.find(line => line.startsWith('codec/')), trace)
console.log('PASS mixed HTTP service codecs, stream headers, SSE failures and middleware errors', trace)
