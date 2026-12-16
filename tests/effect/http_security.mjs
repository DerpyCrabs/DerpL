import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import assert from 'node:assert/strict'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Schema, Layer, Redacted } = await import(req.resolve('effect'))
const { HttpRouter, HttpServer, HttpServerRequest, HttpClientRequest } = await import(req.resolve('effect/http'))
const { HttpApi, HttpApiGroup, HttpApiEndpoint, HttpApiSchema, HttpApiBuilder, HttpApiClient,
  HttpApiMiddleware, HttpApiSecurity, HttpApiError } = await import(req.resolve('effect/http-api'))
const schemes = {
  basic: HttpApiSecurity.basic, bearer: HttpApiSecurity.bearer, custom: HttpApiSecurity.http({ scheme: 'Example' }),
  header: HttpApiSecurity.apiKey({ key: 'X-Tenant' }),
  query: HttpApiSecurity.apiKey({ key: 'workspace', in: 'query' }),
  cookie: HttpApiSecurity.apiKey({ key: 'tenant', in: 'cookie' })
}
const keys = Object.keys(schemes)
const security = HttpApiMiddleware.Service()('Guard', { security: schemes, error: HttpApiError.UnauthorizedNoContent })
const route = HttpApiEndpoint.get('session', '/session/:id', {
  params: { id: Schema.Int }, success: HttpApiSchema.NoContent, error: HttpApiError.NotFoundNoContent
}).middleware(security)
const api = HttpApi.make('service').add(HttpApiGroup.make('guard').add(route,
  HttpApiEndpoint.get('cookie', '/cookie', { success: HttpApiSchema.NoContent })))
const secret = 'demo/? +!*'
const trace = []
const auth = Layer.succeed(security, Object.fromEntries(keys.map((key, index) => [key, (next, { credential }) => {
  trace.push(index)
  const valid = key === 'basic'
    ? credential.username === 'tester' && Redacted.value(credential.password) === 'demo:value'
    : Redacted.value(credential) === secret
  if (!valid) return Effect.fail(new HttpApiError.Unauthorized({}))
  return next
}])))
const handlers = HttpApiBuilder.group(api, 'guard', group => group
  .handle('session', ({ params }) => params.id >= 6 ? Effect.fail(new HttpApiError.NotFound({})) : Effect.void)
  .handle('cookie', ({ request }) => HttpApiBuilder.securitySetCookie(schemes.cookie, secret,
    request.url.includes('?') ? { secure: false, httpOnly: false, domain: 'example.test', path: '/service',
      maxAge: '60 seconds', expires: new Date(0), priority: 'high', sameSite: 'lax' } : undefined)))
const app = HttpRouter.toWebHandler(HttpApiBuilder.layer(api).pipe(
  Layer.provide([handlers.pipe(Layer.provide(auth)), auth, HttpServer.layerServices])), { disableLogger: true })
const flags = []
const samples = [
  ['basic', 'bAsIc   dGVzdGVyOmRlbW86dmFsdWU='], ['basic', 'Basic !!!!'], ['basic', 'Basic ZGVtbw=='],
  ['bearer', 'bEaReR    token'], ['bearer', 'Bearer\ttoken'], ['custom', 'Example token'],
  ['header'], ['query'], ['query'], ['cookie']
]
for (const [i, [key, auth]] of samples.entries()) {
  const url = new URL('http://127.0.0.1/?' + (i === 8 ? 'workspace=a&workspace=b' : 'workspace=%74oken'))
  const request = HttpServerRequest.fromWeb(new Request(url, { headers: {
    authorization: auth ?? '', 'X-TENANT': 'token', cookie: 'skip; tenant="%74oken"; tenant=other'
  } }))
  const credential = await Effect.runPromise(HttpApiBuilder.securityDecode(schemes[key]).pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, request),
    Effect.provideService(HttpServerRequest.ParsedSearchParams, HttpServerRequest.searchParamsFromURL(url))))
  const value = Redacted.value(key === 'basic' ? credential.password : credential)
  flags.push(value === '' ? 'missing' : key === 'basic' && credential.username === 'tester' ? 'principal' : 'present')
}
const statuses = []
let failure
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://127.0.0.1')
    const index = Number(url.pathname.split('/')[2])
    if (statuses.length < 6 && index >= 0 && index < 6) {
      const expected = HttpApiClient.securityEncode(HttpClientRequest.get('http://localhost', {
        headers: { cookie: 'tenant=old; other=kept; tenant=stale' }
      }), schemes[keys[index]], index === 0 ? { username: 'tester', password: Redacted.make('demo:value') } : Redacted.make(secret))
      if (index === 4) assert.equal(url.searchParams.get('workspace'), secret)
      else {
        const name = index === 5 ? 'cookie' : index === 3 ? 'x-tenant' : 'authorization'
        assert(request.headers[name] === expected.headers[name], keys[index] + " encoding")
      }
    }
    const result = await app.handler(new Request(url, { headers: request.headers }))
    statuses.push(result.status)
    response.writeHead(result.status, Object.fromEntries(result.headers))
    response.end(await result.text())
  } catch (e) { failure ??= e; response.destroy() }
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  const args = process.argv.includes('--miri') ? ['miri', '--test', 'libs/http_api'] : ['test', 'libs/http_api', '--sanitize']
  const child = spawn(process.env.DERP || 'bin/derp', [...args, '--filter', 'security_'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), timeout: 60000,
    env: { ...process.env, DERP_SECURITY: 'http://127.0.0.1:' + server.address().port }
  })
  let output = ''
  for (const pipe of [child.stdout, child.stderr]) pipe.on('data', data => { output += data })
  const [code] = await once(child, 'close')
  assert.ifError(failure)
  assert.equal(code, 0, output + JSON.stringify(statuses))
  const lines = output.split('\n')
  assert.deepEqual(lines.filter(x => ['principal', 'present', 'missing'].includes(x)), flags)
  const cookies = lines.filter(x => x.startsWith(';'))
  assert.equal(cookies.length, 4)
  assert.deepEqual(cookies.slice(0, 2), cookies.slice(2))
  assert.deepEqual(statuses, [204, 204, 204, 204, 204, 204, 404, 401, 204, 204])
  assert.deepEqual(trace, [1, 2, 3, 4, 5, 6, 2, 6].flatMap(n => Array.from({ length: n }, (_, i) => i)))
  console.log('PASS HTTP security, six credential schemes, fallback, handler failure and cookie attributes')
} finally {
  server.close()
  await app.dispose()
}
