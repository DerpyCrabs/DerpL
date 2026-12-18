import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect, Layer, Context, Schema, Stream } = await import(req.resolve('effect'))
const { Rpc, RpcClient, RpcGroup, RpcMiddleware, RpcTest } = await import(req.resolve('effect/rpc'))
const { Headers } = await import(req.resolve('effect/http'))
const Shift = RpcMiddleware.Service()('catalog.shift', { requiredForClient: true })
const Scale = RpcMiddleware.Service()('Scale')
const Absent = RpcMiddleware.Service()('Absent')
const spec = { payload: Schema.Int, success: Schema.Int, error: Schema.Int }
const group = RpcGroup.make(Rpc.make('Read', spec).middleware(Shift))
  .middleware(Scale).middleware(Shift)
  .add(Rpc.make('Items', { ...spec, stream: true }).middleware(Absent))
  .prefix('v.').add(Rpc.make('Ready', { payload: Schema.Boolean, success: Schema.Boolean, error: Schema.Boolean }))
assert.deepEqual([...group.requests.get('v.Read').middlewares].map(m => m.key), ['catalog.shift', 'Scale'])
assert.equal(Shift.requiredForClient, true)
const Offset = Context.Service('Offset')
const Bonus = Context.Service('Bonus')
const Factor = Context.Service('Factor')
const admitted = []
const handlers = group.toLayer({
  'v.Read': (n, { headers }) => {
    assert.equal(headers['x-user'], 'alice')
    assert.equal(headers['x-scope'], 'root')
    assert.equal(headers['x-scale'], 'set')
    admitted.push(n)
    return n === 19 ? Effect.fail(77) : Effect.succeed(n)
  },
  'v.Items': n => Stream.concat(Stream.make(n, n + 1), Stream.fail(81)),
  Ready: flag => Effect.succeed(!flag)
})
const scale = RpcMiddleware.layerClient(Scale, ({ request, next }) => Effect.gen(function* () {
  const payload = request.payload * (yield* Factor)
  return yield* next({ ...request, payload, headers: Headers.set(request.headers, 'x-scale', 'set') })
})).pipe(Layer.provide(Layer.succeed(Factor, 2)))
const shift = RpcMiddleware.layerClient(Shift, ({ request, next }) => Effect.gen(function* () {
  assert.equal(request.headers['x-user'], 'call')
  assert.equal(request.headers['x-scale'], 'set')
  if (request.payload === 0) return yield* Effect.fail(-7)
  const payload = request.payload + (yield* Offset) + (yield* Bonus)
  return yield* next({ ...request, payload, headers: Headers.set(request.headers, 'x-user', 'alice') })
})).pipe(Layer.provide([Layer.succeed(Offset, 3), Layer.succeed(Bonus, 4)]))
const expected = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const client = yield* RpcTest.makeClient(group)
  const opts = { headers: { 'X-USER': 'call' } }
  const read = n => client['v.Read'](n, opts)
  const trace = ['catalog', yield* Effect.provideService(read(2), Offset, 9), yield* read(2)]
  trace.push('local' + (yield* Effect.flip(read(0))), 'fail' + (yield* Effect.flip(read(6))))
  const fail = yield* Effect.flip(Stream.runForEach(client['v.Items'](5, opts), n => Effect.sync(() => trace.push(n))))
  trace.push('fail' + fail, yield* client.Ready(false, opts))
  assert.equal((yield* RpcClient.CurrentHeaders)['x-user'], 'root')
  return trace.join(' ')
})).pipe(
  RpcClient.withHeaders({ 'X-Scope': 'root', 'x-user': 'root' }),
  Effect.provide([handlers, shift, scale, ...[Shift, Scale, Absent].map(m => Layer.succeed(m, run => run))]),
  Effect.timeout('5 seconds')
))
assert.deepEqual(admitted, [17, 11, 19])
assert.equal(expected, 'catalog 17 11 local-7 fail77 5 6 fail81 true')

const derp = process.env.DERP || 'bin/derp'
const paths = ['http_api','http_client','http_server','tls','compress','websocket'].flatMap(lib => ['-I', 'libs/' + lib])
const options = { cwd: new URL('../..', import.meta.url), encoding: 'utf8', timeout: 60000 }
const dir = mkdtempSync(resolve(tmpdir(), 'rpc-client-'))
try {
  const file = resolve(dir, 'missing.derp')
  writeFileSync(file, `import http_api.{RpcGroup,RpcClientMethod,RpcForClient,RpcLayer,RpcBase};
@rpc(required_for_client = true)
struct Required { @rpc(client_error = true) pub code: i32 }
@view
struct Proxy { pub get: RpcClientMethod[u32,u32,u32,RpcLayer[RpcBase,Required],(),(),1] }
fn check(group: RpcGroup[(),()]) {
    let _ = group.from_group::[Proxy,(),()]((),|client| ());
}
struct Installed { pub value: RpcForClient[Required,u32] }
@view
struct InvalidError { pub get: RpcClientMethod[u32,u32,u32,RpcLayer[RpcBase,Required],Installed,bool,1] }
fn wrong(group: RpcGroup[(),()],services: Installed) {
    let _ = group.from_group::[InvalidError,Installed,()](services,|client| ());
}
fn main() -> i32 { return 0i32; }
`)
  const check = spawnSync(derp, ['check', ...paths, file], options)
  assert.equal(check.status, 1)
  assert.match(check.stderr + check.stdout, /Missing required RPC client binding/)
  assert.match(check.stderr + check.stdout, /Incompatible RPC client error/)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
const lines = execFileSync(derp, ['miri','--test', ...paths, 'libs/http_api/tests/rpc_group_client.derp',
  '--filter', 'rpc_proxy_'], options).split('\n')
for (const name of ['http', 'integrity']) assert.ok(lines.includes('PASS rpc_proxy_' + name), lines.join('\n'))
assert.deepEqual(lines.filter(line => line.startsWith('catalog ')), [expected])

console.log('PASS typed RPC group clients, heterogeneous services, request overrides and streaming exits', expected)
