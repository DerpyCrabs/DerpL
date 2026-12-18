import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Effect: E, Fiber, Tracer } = await import(req.resolve('effect'))
const ends = []
let active, owner
const tracer = name => Tracer.make({
  span(options) {
    const span = Tracer.nativeTracer.span(options)
    const end = span.end.bind(span)
    span.end = (time,exit) => {
      assert.equal(name,'registration')
      assert.equal(active.fiber,owner)
      assert.equal(active.fiber.interruptible,false)
      assert.equal(exit.cause.reasons[0].error,7)
      ends.push(span.name + '@' + active.name)
      end(time,exit)
    }
    return span
  },
  context(primitive,fiber) {
    const saved = active
    active = {name,fiber}
    try { return primitive['~effect/Effect/evaluate'](fiber) }
    finally { active = saved }
  }
})
const release = (span,exit) => E.sync(() => span.end(1n,exit))
const program = E.gen(function* () {
  owner = Fiber.getCurrent()
  const added = yield* E.makeSpan('added')
  yield* E.addFinalizer(exit => release(added,exit))
  yield* E.acquireRelease(E.makeSpan('acquired'),release)
  yield* E.makeSpanScoped('scoped')
  return yield* E.fail(7)
})
const exit = E.runSyncExit(E.withTracer(E.scoped(E.withTracer(program,tracer('registration'))),tracer('close')))
assert.equal(active,undefined)
assert.deepEqual(exit.cause.reasons.map(reason => reason.error),[7])
assert.deepEqual(ends,['scoped@close','acquired@registration','added@registration'])
const output = execFileSync(process.env.DERP || 'bin/derp',['miri','--test','libs/opentelemetry','--filter','tracer_finalizers'],
  {cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',timeout:90000})
assert.match(output,/PASS tracer_finalizers\b/)
assert.deepEqual(output.split('\n').filter(line => line.startsWith('|')),['|' + ends.join('|')])
console.log('Effect 4.2.1 and Miri agree on ' + ends.join(', '))
