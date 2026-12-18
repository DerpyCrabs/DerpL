import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Schema: S, Stream } = await import(req.resolve('effect'))
const { HttpClient, HttpClientRequest: Request, HttpClientResponse: ResponseApi } = await import(req.resolve('effect/http'))
const { HttpApi, HttpApiGroup, HttpApiEndpoint: Endpoint, HttpApiSchema: H, HttpApiClient } =
  await import(req.resolve('effect/http-api'))

const params = { id: S.Int }
const contract = { params, success: S.Struct({ n: S.Int }), error: H.Empty(404) }
const items = HttpApiGroup.make('items').add(
  Endpoint.get('get', '/item/:id', contract),
  Endpoint.get('search', '/search/:id', {
    ...contract, params: { id: S.String }, query: { q: S.optional(S.String) }
  })
).prefix('/v1')
const root = HttpApiGroup.make('public', { topLevel: true }).add(
  Endpoint.get('current', '/now/:id', contract),
  Endpoint.get('feed', '/feed/:id', {
    ...contract, success: H.WithHeaders(H.StreamNdjson({ schema: S.Int }), { 'x-feed': S.Int })
  })
)
const api = HttpApi.make('Catalog').add(items).add(root)
const input = id => ({ params: { id } })
const links = [undefined, 'https://example.test/root/'].flatMap(baseUrl => {
  const urls = HttpApiClient.urlBuilder(api, { baseUrl })
  return [urls.items.get(input(8)), urls.current(input(8)), urls.feed(input(8)),
    urls.items.search({ ...input('book A/!*()'), query: { q: 'x y+~*' } })]
})
const baseUrl = 'http://localhost/'
const httpClient = HttpClient.make((request, url) => {
  assert.match(url.pathname, /^\/(?:v1\/item|now|feed)\/\d+$/)
  const id = Number(url.pathname.split('/').at(-1))
  const n = id + 2 + (request.headers.authorization === 'Bearer scoped' ? 100 : 0)
  const response = id === 0 ? new Response(null, { status: 404 })
    : url.pathname.startsWith('/feed/')
      ? new Response(`${n}\n${n + 1}\n`, { headers: { 'x-feed': String(id), 'content-type': 'application/x-ndjson' } })
      : Response.json({ n })
  return E.succeed(ResponseApi.fromWeb(request, response))
})
const transformClient = client => HttpClient.mapRequestEffect(client, request =>
  request.url.endsWith('/13') ? E.fail(13) : E.succeed(Request.bearerToken(request, 'scoped')))
const expected = await E.runPromise(E.scoped(E.gen(function* () {
  const client = yield* HttpApiClient.make(api, { baseUrl, transformClient,
    transformResponse: effect => E.map(effect, value => ({ n: value.n + 3 }))
  })
  const scoped = yield* HttpApiClient.makeWith(api, { baseUrl, httpClient: transformClient(httpClient) })
  const trace = ['api', (yield* scoped.items.get(input(8))).n, (yield* client.current(input(8))).n]
  let transforms = 0
  const transformResponse = effect => {
    transforms++
    return E.match(effect, { onSuccess: value => value.n * 2, onFailure: () => 404 })
  }
  const get = yield* HttpApiClient.endpoint(api, {
    group: 'items', endpoint: 'get', baseUrl, httpClient, transformClient, transformResponse
  })
  trace.push(yield* get(input(5)), yield* get(input(0)))
  assert.equal(yield* E.flip(get(input(13))), 13)
  const raw = yield* get({ ...input(0), responseMode: 'response-only' })
  const decode = HttpApiClient.decodeResponse(api, { group: 'items', endpoint: 'get' })
  assert.equal(yield* E.isFailure(decode(raw)), true)
  trace.push(transforms, raw.status)
  const standalone = yield* HttpApiClient.fromGroup(items, { baseUrl, transformClient })
  trace.push((yield* standalone.get(input(1))).n)
  const plain = yield* HttpApiClient.makeWith(api, { baseUrl, httpClient })
  trace.push((yield* plain.current(input(8))).n)
  const groups = []
  const methods = []
  yield* HttpApiClient.makeClient(api, {
    baseUrl, httpClient, predicate: ({ endpoint }) => endpoint.identifier === 'get',
    onGroup: ({ group }) => groups.push(group.identifier),
    onEndpoint: ({ endpointFn }) => methods.push(endpointFn)
  })
  assert.deepEqual(groups, ['items', 'public'])
  assert.equal(methods.length, 1)
  trace.push((yield* methods[0](input(8))).n, groups.length)
  const group = yield* HttpApiClient.group(api, { group: 'items', httpClient, baseUrl })
  const response = yield* group.get({ ...input(8), responseMode: 'response-only' })
  trace.push((yield* decode(response)).n)
  const feed = HttpApiClient.decodeResponse(api, { group: 'public', endpoint: 'feed' })
  const result = yield* feed(yield* httpClient.get(baseUrl + 'feed/8'))
  trace.push(result.headers['x-feed'], ...Array.from(yield* Stream.runCollect(result.body)))
  assert.equal(yield* E.isFailure(feed(yield* httpClient.get(baseUrl + 'feed/0'))), true)
  trace.push('absent')
  return trace.join('/')
}).pipe(E.provideService(HttpClient.HttpClient, httpClient))))

const libs = ['http_api','http_server','http_client','tls','compress','websocket'].flatMap(lib => ['-I','libs/' + lib])
const args = process.argv.includes('--miri')
  ? ['miri','--test',...libs,'libs/http_api/tests/api_client.derp']
  : ['test','libs/http_api']
const log = execFileSync(process.env.DERP || 'bin/derp', [...args, '--filter', 'http_api_client_scope'],
  { encoding: 'utf8' }).split('\n')
assert.ok(log.includes('PASS http_api_client_scope'))
assert.deepEqual(log.filter(line => /^(?:https:|\/)/.test(line)), links)
assert.equal(log.find(line => line.startsWith('api/')), expected)
console.log('PASS API-wide HTTP clients, links, scoped transforms and independent decoders', expected)

await import('./http_client_transport.mjs')
