import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, Stream:S, Channel:C, Deferred, Exit } = await import(req.resolve('effect'))
const run = effect => E.runPromise(effect.pipe(E.timeout('5 seconds')))
const order = async unordered => run(E.gen(function* () {
  const gate = yield* Deferred.make()
  const first = E.as(Deferred.await(gate),1)
  const second = unordered ? E.succeed(2) : E.as(Deferred.succeed(gate,undefined),2)
  const seen = yield* S.runCollect(S.make(first,second).pipe(
    S.flattenEffect({concurrency:2,unordered}),
    S.tap(n => unordered && n === 2 ? Deferred.succeed(gate,undefined) : E.void)
  ))
  return seen.join('')
}))
const pair = [await order(false),await order(true)].join('/')
const mapped = []
const done = await run(C.runDrain(C.concat(C.fromArray([1,2,3]),C.end(9)).pipe(
  C.mapEffect((n,i) => E.succeed(n+i),{concurrency:2}),
  C.tap(n => E.sync(() => mapped.push(n)))
)))
const channel = mapped.join('') + '/' + done
const failure = await run(E.exit(S.runDrain(S.flattenEffect(
  S.make(E.never,E.ensuring(E.fail(21),E.die(22))),{concurrency:2}
))))
assert.ok(Exit.isFailure(failure))
const reasons = failure.cause.reasons.map(r => [r._tag,r.error ?? r.defect])
console.log('Stream.flattenEffect ordering and causes, Channel.mapEffect completion',pair,reasons,channel)
assert.deepEqual(reasons,[['Die',21],['Die',22]])
assert.equal(pair,'12/21')
assert.equal(channel,'135/9')
const result = spawnSync(process.env.DERP || 'bin/derp',testArgs('tests/pass/stream_program.derp'),{
  cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8',
  env:{...process.env,DERP_PROGRAM_ORDER:pair,DERP_PROGRAM_CHANNEL:channel}
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status,0)
for (const name of ['order','failure','channel','parent']) {
  assert.match(result.stdout + result.stderr,new RegExp('^PASS stream_program_' + name + '$','m'))
}
