import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Schema, Context, Layer, Stream, SchemaTransformation, PrimaryKey } = await import(req.resolve('effect'))
const { Rpc, RpcGroup, OpenRpc, RpcSchema, RpcMiddleware, RpcTest, RpcClient } = await import(req.resolve('effect/rpc'))
const uint = maximum => Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum }))
const add = Rpc.make('Add', {
  payload: { x: uint(4294967295) }, success: Schema.Struct({ n: uint(4294967295) }),
  error: Schema.Union([Schema.Literal('Zero'), Schema.Struct({ Limit: uint(4294967295) })])
})
const pair = Rpc.make('Both', { payload: Schema.Tuple([Schema.Boolean, Schema.Boolean]), success: Schema.Boolean })
const first = RpcGroup.make(add, pair).annotate(OpenRpc.Summary, 'Old').annotateRpcs(OpenRpc.Deprecated, true)
const Offset = Context.Service('catalog.offset')
const archived = add.annotate(Offset, 2).annotate(OpenRpc.Deprecated, true)
const current = archived.annotateMerge(Context.make(OpenRpc.Deprecated, false))
assert.equal(Context.get(archived.annotations, OpenRpc.Deprecated), true)
assert.equal(Context.get(current.annotations, OpenRpc.Deprecated), false)
assert.equal(Context.getUnsafe(current.annotations, Offset), 2)
assert.equal(Context.getOrUndefined(add.annotations, Offset), undefined)
const last = RpcGroup.make(current)
  .add(Rpc.make('Ping')).annotateMerge(OpenRpc.annotations({ summary: 'Catalog' }))
const combined = first.merge(last).prefix('v1.')
assert.deepEqual([...combined.requests.keys()], ['v1.Add', 'v1.Both', 'v1.Ping'])
const group = combined.omit('Ping', 'v1.Ping')
// RpcGroup declares a nominal key in TypeScript only.
assert.equal("~effect/rpc/RpcGroup" in group, false)
assert(Rpc.isRpc(archived) && Rpc.isRpc(current) && !Rpc.isRpc(group))
const expected = OpenRpc.fromRpcGroup(group, { info: { title: 'Catalog', version: '1' } })
const handlers = group.toLayer({
  'v1.Add': ({ x }) => x === 0 ? Effect.fail('Zero') : x > 4294967290 ? Effect.fail({ Limit: 4294967295 }) : Effect.succeed({ n: x + Context.getUnsafe(current.annotations, Offset) + 3 }),
  'v1.Both': ([a, b]) => Effect.succeed(a && b)
})
await Effect.runPromise(Effect.gen(function* () {
  const plus = yield* group.accessHandler('v1.Add')
  const both = yield* group.accessHandler('v1.Both')
  assert.deepEqual(yield* plus({ x: 7 }, {}), { n: 12 })
  assert.equal(yield* Effect.flip(plus({ x: 0 }, {})), 'Zero')
  assert.equal(yield* both([true, true], {}), true)
}).pipe(Effect.provide(handlers)))
const changed = Rpc.make("Scan").setPayload(add.payloadSchema).setSuccess(add.successSchema).setError(add.errorSchema)
assert.equal(changed.payloadSchema,add.payloadSchema)
assert.equal(changed.successSchema,add.successSchema)
assert.equal(changed.errorSchema,add.errorSchema)
assert.equal(RpcSchema.isStreamSchema(changed.successSchema),false)
const scan = Rpc.make('Scan',{payload:changed.payloadSchema,success:changed.successSchema,error:changed.errorSchema,stream:true})
const parts = RpcSchema.getStreamSchemas(scan.successSchema)
assert.equal(parts._tag,'Some')
assert.equal(parts.value.success,add.successSchema)
assert.equal(parts.value.error,add.errorSchema)
const strict = changed.annotate(Rpc.ParseOptions,{errors:"all",onExcessProperty:"error"})
const project=(rpc,input)=>Schema.decodeUnknownSync(rpc.payloadSchema, Context.get(rpc.annotations,Rpc.ParseOptions))(input)
const extra={x:3,y:4,z:false}
assert.deepEqual(project(changed,extra),{x:3})
assert.throws(()=>project(strict,extra),e=>e.message.includes("y") && e.message.includes("z"))
const { Request: EffectRequest, RequestResolver, Exit, Deferred, Queue, Fiber } = await import(req.resolve('effect'))
const { RpcServer, RpcSerialization } = await import(req.resolve('effect/rpc'))
const { HttpEffect } = await import(req.resolve('effect/http'))
class GetUser extends EffectRequest.Class {}
for (const [concurrency, expectedBatches] of [[1, [[1], [2], [3]]], [2, [[1, 2], [3]]], ['unbounded', [[1, 2, 3]]]]) {
  const batches = []
  const resolver = RequestResolver.make(entries => Effect.sync(() => {
    batches.push(entries.map(entry => entry.request.id))
    for (const entry of entries) entry.completeUnsafe(Exit.succeed('user-' + entry.request.id))
  }))
  const user = Schema.Number.pipe(Schema.decodeTo(Schema.String, SchemaTransformation.transformEffect({
    decode: id => Effect.request(new GetUser({ id }), resolver),
    encode: name => Effect.succeed(Number(name.slice(5)))
  })))
  const expectedNames = ['user-1', 'user-2', 'user-3']
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const group = RpcGroup.make(Rpc.make('getUsers', {
      payload: { users: Schema.Array(user) }, success: Schema.Array(Schema.String)
    }).annotate(Rpc.ParseOptions, { concurrency }))
    const app = yield* RpcServer.toHttpEffect(group).pipe(Effect.provide(Layer.mergeAll(
      group.toLayer({ getUsers: ({ users }) => Effect.succeed(users) }), RpcSerialization.layerNdjson)))
    const handle = HttpEffect.toWebHandler(app)
    const body = JSON.stringify({ _tag: 'Request', id: 1, tag: 'getUsers', payload: { users: [1,2,3] }, headers: [] }) + '\n'
    const response = yield* Effect.promise(async () => (await handle(new Request('http://test/rpc', { method: 'POST', body }))).json())
    assert.deepEqual(response.exit, { _tag: 'Success', value: expectedNames })
    assert.deepEqual(batches.splice(0), expectedBatches)
    const received = yield* Deferred.make()
    const sent = yield* Queue.unbounded()
    const get = Rpc.make('GetUsers', { success: Schema.Array(user) }).annotate(Rpc.ParseOptions, { concurrency })
    const client = yield* RpcClient.make(RpcGroup.make(get)).pipe(Effect.provideService(
      RpcClient.Protocol, RpcClient.Protocol.of({
        codecFor: RpcSerialization.json.codecFor, supportsAck: false, supportsTransferables: false,
        run: (_, deliver) => Deferred.succeed(received, deliver).pipe(Effect.andThen(Effect.never)),
        send: (_, message) => Effect.asVoid(Queue.offer(sent, message))
      })))
    const deliver = yield* Deferred.await(received)
    const reader = yield* client.GetUsers().pipe(Effect.forkChild)
    const request = yield* Queue.take(sent)
    yield* deliver({ _tag: 'Exit', requestId: request.id, exit: { _tag: 'Success', value: [1,2,3] } })
    assert.deepEqual(yield* Fiber.join(reader), expectedNames)
    assert.deepEqual(batches, expectedBatches)
  })))
}

const Guard = RpcMiddleware.Service()('CatalogGuard', { error: add.errorSchema })
const AddOffset = RpcMiddleware.Service()('AddOffset')
const Service = Context.Service('CatalogService')
const intercepted = first.middleware(Guard).merge(last.middleware(AddOffset))
  .middleware(Guard).middleware(Guard).prefix('v1.').omit('v1.Ping').add(scan.prefix('v1.'))
assert.deepEqual([...intercepted.requests.values()].map(rpc => rpc.middlewares.size), [2, 1, 0])
const live = intercepted.middleware(Guard)
const order = []
const around = (start, end, handler) => Effect.suspend(() => {
  order.push(start)
  return Effect.ensuring(handler(), Effect.sync(() => order.push(end)))
})
const layers = [
  Layer.succeed(Guard, (run, { headers }) => around(1, 4, () =>
    headers.deny === '77' ? Effect.fail({ Limit: 77 }) : run)),
  Layer.succeed(AddOffset, run => around(2, 3, () => Effect.provideService(run, Service, 3))),
  live.toLayer({
    'v1.Add': ({ x }) => x === 0 ? Effect.fail('Zero') :
      Effect.map(Service, extra => ({ n: x + extra + Context.getUnsafe(current.annotations, Offset) })),
    'v1.Both': ([a, b]) => Effect.succeed(a && b),
    'v1.Scan': ({ x }) => Stream.range(0, x - 1).pipe(Stream.map(n => ({ n })))
  })
]
await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const direct = yield* live.accessHandler('v1.Scan')
  assert.deepEqual(Array.from(yield* Stream.runCollect(direct({ x: 3 }, {}))), [{n:0},{n:1},{n:2}])
  assert.deepEqual(Array.from(yield* Stream.runCollect(direct({ x: 9 }, {}).pipe(Stream.take(2)))), [{n:0},{n:1}])
  const client = yield* RpcTest.makeClient(live)
  for (const x of [3, 7]) assert.deepEqual(yield* client['v1.Add']({ x }), { n: x + 5 })
  const denied = client['v1.Add']({ x: 1 }).pipe(RpcClient.withHeaders({ deny: '77' }))
  assert.deepEqual(yield* Effect.flip(denied), { Limit: 77 })
  assert.equal(yield* Effect.flip(client['v1.Add']({ x: 0 })), 'Zero')
  assert.equal(yield* client['v1.Both']([true, true]), true)
  assert.deepEqual(Array.from(yield* Stream.runCollect(client['v1.Scan']({ x: 3 }))), [{n:0},{n:1},{n:2}])
})).pipe(Effect.provide(layers), Effect.timeout('5 seconds')))
assert.equal(order.join(''), '123412341412341414')
// A whole group takes one snapshot before building the handlers. A later
// single-handler layer captures a different value for the same key.
const Tenant = Context.Service("rpc.tenant")
const Base = Context.Service("rpc.base")
const Extra = Context.Service("rpc.extra")
const Increment = RpcMiddleware.Service()("Increment")
const Double = RpcMiddleware.Service()("Double")
const read = Rpc.make("Read", { stream: true }).middleware(Increment).setPayload(Schema.Int)
  .annotate(Offset, 0).setSuccess(Schema.Int).setError(Schema.Int).middleware(Increment)
const items = Rpc.make("Items").annotate(Offset, 0).middleware(Increment)
  .setPayload(Schema.Int).setSuccess(RpcSchema.Stream(Schema.Int, Schema.Int))
assert.equal(RpcSchema.isStreamSchema(read.successSchema), false)
assert.equal(RpcSchema.isStreamSchema(items.successSchema), true)
const pairGroup = RpcGroup.make(read, items).prefix("v.")
const late = Rpc.make("v.Late", { payload: Schema.Int, success: Schema.Int, error: Schema.Int })
const registry = pairGroup.add(late).middleware(Double)
assert.deepEqual([...registry.requests.values()].map(m => m.middlewares.size), [2,2,1])
const lookup = n => Effect.gen(function* () {
  return 100 * (yield* Tenant) + 10 * (yield* Base) + (yield* Extra) + n
})
const initial = Context.make(Tenant, 2).pipe(Context.add(Base, 3))
const staged = pairGroup.of({
  "v.Read": lookup,
  "v.Items": n => Stream.fromEffect(lookup(n)).pipe(Stream.flatMap(x => Stream.make(x, x + 1)))
})
const snapshot = await Effect.runPromise(pairGroup.toHandlers(
  Effect.succeed(staged).pipe(Effect.provideService(Base, 7))
).pipe(Effect.provide(initial)))
const entries = [...pairGroup.requests.values()].map(rpc => Context.getUnsafe(snapshot, rpc))
assert.equal(entries[0].context, entries[1].context)
assert.equal(Context.getUnsafe(entries[0].context, Base), 3)
for (const entry of entries) assert.equal(entry.handler, staged[entry.tag])
const failed = await Effect.runPromise(Effect.flip(pairGroup.toHandlers(Effect.fail("aborted"))))
assert.equal(failed, "aborted")
const later = registry.toLayerHandler("v.Late", Effect.succeed(lookup))
  .pipe(Layer.provide(Layer.merge(Layer.succeed(Tenant, 2), Layer.succeed(Base, 7))))
const update = f => run => Effect.flatMap(Extra, value => Effect.provideService(run, Extra, f(value)))
const registration = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const direct = []
  for (const tag of ["v.Read","v.Late"]) direct.push(yield* (yield* registry.accessHandler(tag))(1, {}))
  direct.push(...yield* Stream.runCollect((yield* registry.accessHandler("v.Items"))(1, {})))
  const remote = yield* RpcTest.makeClient(registry)
  const request = [yield* remote["v.Read"](1), yield* remote["v.Late"](1),
    ...yield* Stream.runCollect(remote["v.Items"](1))]
  return ["direct " + direct.join(" "), "request " + request.join(" ")]
})).pipe(Effect.provide(snapshot), Effect.provide([
  later, Layer.succeed(Tenant, 5), Layer.succeed(Extra, 4),
  Layer.succeed(Increment, update(n => n + 1)), Layer.succeed(Double, update(n => n * 2))
]), Effect.timeout("5 seconds")))
assert.deepEqual(registration, ["direct 235 275 235 236", "request 540 579 540 541"])

const rank = schema => schema.pipe(Schema.decodeTo(Schema.Int, SchemaTransformation.transform({
  decode: x => x + 1, encode: x => x - 1
})))
const ranked = Rpc.custom(({success,error,defect}) => ({
  success: rank(success), error: rank(error), defect
}))("Score", {
  payload: { id: Schema.Int }, primaryKey: p => "player/" + p.id,
  success: Schema.NumberFromString, error: Schema.NumberFromString, defect: Schema.NumberFromString
}).prefix("v.")
const player = Schema.decodeUnknownSync(ranked.payloadSchema)({id:42})
assert(PrimaryKey.isPrimaryKey(player))
assert.equal(ranked.defectSchema, Schema.NumberFromString)
const custom = [PrimaryKey.value(player)]
for (const [schema,value] of [[ranked.successSchema,42],[ranked.errorSchema,9]]) {
  const wire = Schema.encodeSync(schema)(value)
  assert.equal(Schema.decodeUnknownSync(schema)(wire), value)
  custom.push(JSON.stringify(wire))
}

const stdout = execFileSync(process.env.DERP || 'bin/derp', [
  ...(process.argv.includes('--miri') ? ['miri', '--test', 'libs/http_api'] : ['test', 'libs/http_api', '--sanitize']),
  '--filter', 'rpc_group_'
], { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8' })
assert.match(stdout, /^PASS rpc_group_composition$/m)
assert.match(stdout,/^PASS rpc_group_schema$/m)
assert.match(stdout,/^PASS rpc_group_parse$/m)
assert.match(stdout,/^PASS rpc_group_parse_batches$/m)
assert.match(stdout,/^PASS rpc_group_registration$/m)
assert.match(stdout,/^PASS rpc_group_custom$/m)
assert.deepEqual(stdout.split('\n').filter(line => /^(player\/|")/.test(line)), custom)
assert.deepEqual(stdout.split('\n').filter(line => /^(direct|request) /.test(line)), registration)
assert.deepEqual(stdout.split('\n').filter(line=>line.startsWith('effect/rpc/Rpc/')),[scan.key,scan.prefix('v1.').key])
const actual = stdout.split('\n').filter(line => line.startsWith('{"openrpc"')).map(line => JSON.parse(line))
assert.deepEqual(actual, [expected])
assert.deepEqual(stdout.split('\n').filter(line => line.startsWith('group:')), order.map(step => 'group:' + step))
console.log('PASS combined RPC groups, registration order, annotations, OpenRPC and typed dispatch')
