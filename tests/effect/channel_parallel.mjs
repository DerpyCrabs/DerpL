import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Channel: C, Stream: S, Cause, Exit, Scope, Deferred } = await import(req.resolve('effect'))
const run = effect => E.runPromise(E.scoped(effect).pipe(E.timeout('5 seconds')))
const merged = (children, concurrency = 2) => C.mergeAll(C.concat(C.fromArray(children), C.end(41)),
  { concurrency, bufferSize: 1 })
const closed = []
const children = [1,2,3,4].map(n => C.fromTransform((_, scope) => E.gen(function* () {
  yield* Scope.addFinalizerExit(scope, exit => E.sync(() => closed.push(exit.value)))
  let sent = false
  return E.suspend(() => {
    if (sent) return Cause.done(7)
    sent = true
    return E.succeed(n)
  })
})))
const sum = ns => ns.reduce((a,b) => a+b,0)
const collected = []
const done = await run(C.runDrain(C.tap(merged(children), n => E.sync(() => collected.push(n)))))
assert.deepEqual([done,sum(collected),sum(closed)],[41,10,28])
assert.equal(sum(await run(S.runCollect(S.flatMap(S.fromIterable([1,2,3,4]),n => S.succeed(n),
  { concurrency: 2, bufferSize: 1 })))),10)
assert.equal(sum(await run(S.runCollect(S.mergeAll([1,2,3,4].map(n => S.succeed(n)),
  { concurrency: 2, bufferSize: 1 })))),10)
const switched = await run(E.gen(function* () {
  const started = yield* Deferred.make()
  let stopped = false
  const inputs = C.concat(C.succeed(1), C.concat(C.fromEffect(E.as(Deferred.await(started),2)), C.end(41)))
  const values = []
  const output = C.switchMap(inputs, n => n === 1
    ? C.fromTransform((_,scope) => E.gen(function* () {
      yield* Scope.addFinalizerExit(scope, exit => E.sync(() => { stopped = Exit.hasInterrupts(exit) }))
      return E.andThen(Deferred.succeed(started,undefined), E.never)
    }))
    : C.fromEffect(E.sync(() => stopped ? 9 : 77)), { concurrency: 1, bufferSize: 1 })
  const done = yield* C.runDrain(C.tap(output, n => E.sync(() => values.push(n))))
  return [...values,done].join('/')
}))
const prefix = []
const failing = C.fromTransform((_,scope) => E.gen(function* () {
  yield* Scope.addFinalizer(scope, E.die(12))
  let sent = false
  return E.suspend(() => {
    if (sent) return E.fail(11)
    sent = true
    return E.succeed(3)
  })
}))
const exit = await run(E.exit(C.runDrain(C.tap(merged([failing],1), n => E.sync(() => prefix.push(n))))))
assert.ok(Exit.isFailure(exit))
const failure = prefix.join('') + exit.cause.reasons.map(r => r._tag === 'Fail' ? '/' + r.error : '!' + r.defect).join('')
console.log('Channel.mergeAll typed done, switch finalization, prefix and compound cause', done, switched, failure)
assert.equal(switched,'9/41')
assert.equal(failure,'3/11!12')
const winners = []
const failedWinner = await run(E.exit(S.runDrain(S.raceAll(S.never, S.fail(13), S.concat(S.make(7,8), S.fail(17)))
  .pipe(S.tap(n => E.sync(() => winners.push(n)))))))
assert.ok(Exit.isFailure(failedWinner))
assert.equal(failedWinner.cause.reasons.length,1)
const winner = winners.join('') + '/' + failedWinner.cause.reasons[0].error
const elections = []
for (const other of [S.fail(7),S.die(7),S.empty]) {
  const race = await run(E.exit(S.runDrain(S.race(S.fail(7),other))))
  assert.ok(Exit.isFailure(race))
  elections.push(race.cause.reasons.map(r => r._tag === 'Fail' ? 'f' + r.error : 'd' + r.defect).join(''))
}
const election = elections.join('/')
assert.deepEqual([winner,election],['78/17','f7f7/d7d7/f7'])
console.log('Stream.raceAll winner and compound failures',winner,election)
const result = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/channel_parallel.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_CHANNEL_DONE: [done,sum(collected),sum(closed)].join("/"), DERP_CHANNEL_SWITCH: switched, DERP_CHANNEL_CLOSE: failure, DERP_CHANNEL_WINNER: winner, DERP_CHANNEL_ELECTION: election }
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const name of ['done','switch','finalizer','pressure','leftover','outer','winner','election']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS channel_parallel_' + name + '$', 'm'))
}
