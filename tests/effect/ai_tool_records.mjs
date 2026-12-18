import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const req = createRequire(resolve(args.find(x => x !== '--miri') ?? 'target/effect-reference/node_modules','../package.json'))
const { Context, Effect, Schema, Stream } = await import(req.resolve('effect'))
const { Tool, Toolkit } = await import(req.resolve('effect/ai'))
const params = Schema.Struct({x: Schema.Int})
const policy = Context.Service('Policy')
const math = Context.Service('Math')
const sum = description => Tool.make('sum', { description, parameters: params, success: Schema.Int }).addDependency(math)
const accept = Tool.make('accept', {
  description:'policy', parameters:params, success: Schema.Boolean, failure: params, failureMode: 'return'
}).addDependency(policy)
const initial = Toolkit.make(sum('original'),accept)
const merged = Toolkit.merge(initial, Toolkit.make(sum('override')))
const expected = []
function describe(kit) {
  assert.deepEqual(Object.keys(kit.tools), ['sum','accept'])
  expected.push(...Object.values(kit.tools).map(t => t.description))
}
describe(merged)
assert.equal(initial.tools.sum.description,'original')
const handlers = merged.toLayer({
  sum: ({x}) => Effect.map(math, service => x + service),
  accept: arg => Effect.flatMap(policy, allowed => allowed ? Effect.succeed(true) : Effect.fail(arg))
})
for (const allow of [true,false]) {
  const values = await Effect.runPromise(Effect.gen(function* () {
    const bound = yield* merged
    const values = []
    for (const tag of ['sum','accept']) {
      const results = yield* Stream.runCollect(yield* bound.handle(tag,{x:3},'c'))
      assert.equal(results.length,1)
      values.push(JSON.stringify(results[0].encodedResult))
    }
    return values
  }).pipe(Effect.provide(handlers),Effect.provideService(math,8),Effect.provideService(policy,allow)))
  describe(merged)
  expected.push(...values)
}
const commands = args.includes('--miri') ? ['miri','--test','libs/ai'] : ['test','libs/ai','--sanitize']
const out = execFileSync(process.env.DERP || 'bin/derp', [...commands,'--filter','ai_record_tools'],{encoding:'utf8'})
assert.match(out,/^PASS ai_record_tools$/m)
assert.deepEqual(out.trim().split('\n').slice(0,-2),expected)
console.log('PASS typed toolkit records and handler resolution',expected.join('/'))
