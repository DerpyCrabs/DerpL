import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, Schema:S, Layer, Context } = await import(req.resolve('effect'))
const { HttpServer } = await import(req.resolve('effect/http'))
const { HttpApiTest, HttpApi, HttpApiGroup, HttpApiEndpoint, HttpApiMiddleware, HttpApiBuilder } =
  await import(req.resolve('effect/http-api'))

const post = (name, path) => HttpApiEndpoint.post(name, path, {
  payload:S.Struct({x:S.Number}), success:S.Struct({n:S.Number}), error:S.Literal('Zero')
})
const amount = Context.Reference('amount', { defaultValue: () => 2 })
const plus = HttpApiMiddleware.Service()('Plus')
const api = HttpApi.make('Test').add(
  HttpApiGroup.make('math').add(post('add','/sum')).middleware(plus),
  HttpApiGroup.make('other').add(post('missing','/missing'), post('live','/live'))
)
const auth = Layer.succeed(plus, next => E.flatMap(amount, n => E.provideService(next, amount, n + 1)))
const math = HttpApiBuilder.group(api, 'math', handlers => handlers.handle('add', ({payload}) =>
  payload.x === 0 ? E.fail('Zero') : E.map(amount, n => ({n:payload.x + n}))))
let liveCalls = 0
const other = HttpApiBuilder.group(api, 'other', handlers => handlers.handle('missing', () => E.die('wrong stub'))
  .handle('live', () => E.sync(() => ({n:++liveCalls}))))
const expected = await E.runPromise(E.scoped(E.gen(function* () {
  const values = []
  const client = yield* HttpApiTest.groups(api, ['math'])
  for (const x of [7,0,15]) {
    const call = client.math.add({payload:{x}})
    if (x === 0) values.push('remote=' + (yield* E.flip(call)))
    else values.push('sum=' + (yield* call).n)
  }
  for (const name of ['missing','live']) {
    const restricted = yield* HttpApiTest.groups(api, ['math'], {baseUrl:'https://no-network.invalid'})
    const exit = yield* E.exit(restricted.other[name]({payload:{x:1}}))
    const [reason] = exit.cause.reasons
    assert.equal(reason._tag,'Die')
    assert.equal(reason.defect.message, 'Unhandled endpoint: ' + name)
    values.push(reason.defect.message.slice('Unhandled endpoint: '.length))
  }
  return values
}).pipe(E.provide([math.pipe(Layer.provide(auth)),other,auth,HttpServer.layerServices]))))
assert.equal(liveCalls,0)
const output = execFileSync(process.env.DERP || 'bin/derp', [
  ...(process.argv.includes('--miri') ? ['miri','--test','libs/http_api'] : ['test','libs/http_api','--sanitize']),
  '--filter', 'selected_http_groups'
], { cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8' })
assert.match(output,/^PASS selected_http_groups$/m)
assert.deepEqual(output.split('\n').slice(0,expected.length),expected)
console.log('PASS selected groups, service middleware, remote error and isolated stubs', expected)
