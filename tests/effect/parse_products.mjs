import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const modules = resolve(process.argv.slice(2).find(a => !a.startsWith('--')) ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Context, Effect, Schema: S, SchemaGetter, SchemaIssue, Result } = await import(req.resolve('effect'))
const { HttpApi } = await import(req.resolve('effect/http-api'))
const { Rpc } = await import(req.resolve('effect/rpc'))
const expected = []
const check = SchemaGetter.checkEffect(value => Effect.gen(function* () {
  for (let i = 0; i < value.turns; i++) yield* Effect.yieldNow
  return value.ok
}))
const item = S.Struct({ turns: S.Int, ok: S.Boolean }).pipe(S.decode({ decode: check, encode: check }))
const batch = S.Struct({ a: item, b: item, c: item })
const invalid = turns => ({ turns, ok: false })
const input = { a: invalid(8), b: invalid(3), c: invalid(0) }
const strict = { errors: 'all', reportInput: true, onExcessProperty: 'error', concurrency: 2 }

async function rejected(schema, data, options) {
  const exit = await Effect.runPromise(Effect.result(S.decodeUnknownEffect(schema)(data, options)))
  assert(Result.isFailure(exit))
  const issues = SchemaIssue.makeFormatterStandardSchemaV1()(exit.failure.issue).issues
  for (const { path } of issues) {
    expected.push('$' + path.map(k => typeof k === 'number' ? '['+k+']' : '.'+k).join(''))
    expected.push(JSON.stringify(path.reduce((v,k) => v[k], data)))
  }
  return exit.failure.issue
}

for (const concurrency of [1, 2, 'unbounded']) {
  for (const errors of ['first', 'all']) {
    const options = { ...strict, concurrency, errors }
    const slots = HttpApi.getSlotParseOptions(Context.make(HttpApi.PayloadParseOptions, options))
    await rejected(batch, input, slots.payload)
    const rpc = Rpc.make('Batch', { payload: batch, success: batch }).annotate(Rpc.ParseOptions, options)
    await rejected(rpc.payloadSchema, input, Context.get(rpc.annotations, Rpc.ParseOptions))
  }
}
for (const schema of [S.Tuple([item, item]), S.Array(item), S.Array(item)]) {
  await rejected(schema, [invalid(2), invalid(0)], strict)
}
for (const errors of ['first', 'all']) {
  await rejected(S.Array(S.Array(item)), [[invalid(5), invalid(3)], [invalid(1), invalid(0)]], { ...strict, errors })
}
const slots = HttpApi.getSlotParseOptions(Context.make(HttpApi.ParseOptions, strict))
for (const [schema, data, opts] of [
  [S.Struct({'x-id': S.NumberFromString}), {'x-id': '1', unknown: 'abc'}, slots.headers],
  [S.Struct({rev: S.NumberFromString}), {rev: '2', extra: ['a b', '+']}, slots.query],
  [S.Struct({flag: S.Boolean}), {flag: null, extra: [1,2]}, slots.payload],
  [S.Struct({revision: S.NumberFromString}), {revision: '4', extra: 'abc!'}, slots.payload]
]) {
  const composite = await rejected(schema, data, opts)
  for (const pointer of composite.issues) assert.deepEqual(pointer.issue.input, data[pointer.path[0]])
}
const valid = { a: {turns:3, ok:true}, b: {turns:0, ok:true}, c: {turns:1, ok:true} }
const wire = await Effect.runPromise(S.encodeEffect(batch)(valid, strict))
assert.deepEqual(await Effect.runPromise(S.decodeUnknownEffect(batch)(wire, strict)), valid)
const paths = ['http_api','http_client','http_server','tls','compress','websocket'].flatMap(lib => ['-I','libs/'+lib])
const lines = execFileSync(process.env.DERP || 'bin/derp',['miri','--test',...paths,'libs/http_api/tests/parse_products.derp','--filter','parse_products_'],
  { cwd:new URL('../..',import.meta.url),encoding:'utf8',timeout:120000 }).trim().split(/\r?\n/)
for (const name of ['order','wire','routes']) assert(lines.includes('PASS parse_products_'+name),lines.join('\n'))
assert.equal(lines.pop(), '3 passed, 0 failed')
assert.deepEqual(lines.filter(line => !line.startsWith('PASS ')), expected)
console.log('PASS HTTP and RPC product concurrency, issue order, rejected inputs and typed loopback calls')
