import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Schema, Context } = await import(req.resolve('effect'))
const { Rpc, RpcGroup, OpenRpc, RpcSchema } = await import(req.resolve('effect/rpc'))
const uint = maximum => Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum }))
const add = Rpc.make('Add', {
  payload: { x: uint(4294967295) }, success: Schema.Struct({ n: uint(4294967295) }),
  error: Schema.Union([Schema.Literal('Zero'), Schema.Struct({ Limit: uint(4294967295) })])
})
const pair = Rpc.make('Both', { payload: Schema.Tuple([Schema.Boolean, Schema.Boolean]), success: Schema.Boolean })
const first = RpcGroup.make(add, pair).annotate(OpenRpc.Summary, 'Old').annotateRpcs(OpenRpc.Deprecated, true)
const last = RpcGroup.make(add.annotate(OpenRpc.Deprecated, false))
  .add(Rpc.make('Ping')).annotateMerge(OpenRpc.annotations({ summary: 'Catalog' }))
const combined = first.merge(last).prefix('v1.')
assert.deepEqual([...combined.requests.keys()], ['v1.Add', 'v1.Both', 'v1.Ping'])
const group = combined.omit('Ping', 'v1.Ping')
const expected = OpenRpc.fromRpcGroup(group, { info: { title: 'Catalog', version: '1' } })
const handlers = group.toLayer({
  'v1.Add': ({ x }) => x === 0 ? Effect.fail('Zero') : x > 4294967290 ? Effect.fail({ Limit: 4294967295 }) : Effect.succeed({ n: x + 2 + 3 }),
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
const stdout = execFileSync(process.env.DERP || 'bin/derp', [
  ...(process.argv.includes('--miri') ? ['miri', '--test', 'libs/http_api'] : ['test', 'libs/http_api', '--sanitize']),
  '--filter', 'rpc_group_'
], { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8' })
assert.match(stdout, /^PASS rpc_group_composition$/m)
assert.match(stdout,/^PASS rpc_group_schema$/m)
assert.match(stdout,/^PASS rpc_group_parse$/m)
assert.deepEqual(stdout.split('\n').filter(line=>line.startsWith('effect/rpc/Rpc/')),[scan.key,scan.prefix('v1.').key])
const actual = stdout.split('\n').filter(line => line.startsWith('{"openrpc"')).map(line => JSON.parse(line))
assert.deepEqual(actual, [expected])
console.log('PASS combined RPC groups, registration order, annotations, OpenRPC and typed dispatch')
