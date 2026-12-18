import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Schedule: S, Cause, Result, Duration: D, Exit, Clock } = await import(req.resolve('effect'))
let base = 10
const plan = (limit,delay) => S.fromStepWithMetadata(E.suspend(() => {
  if (base === 0) return E.fail(73)
  let total = base
  return E.succeed(({input,attempt}) => {
    if (input === 99) return E.fail(88)
    total += input
    return attempt > limit ? Cause.done(total) : E.succeed([total,D.millis(delay)])
  })
}))
const source = S.map(plan(2,7), p => base === 0 ? E.fail(76) : E.succeed([p.output+base,p.elapsedSincePrevious+D.toMillis(p.duration)]))
const step = s => E.runSync(S.toStep(s))
const next = (f,t,input) => {
  const exit = E.runSyncExit(f(t,input))
  if (Exit.isFailure(exit)) {
    const reason = exit.cause.reasons[0].error
    return Cause.isDone(reason) ? ['done',reason.value] : ['error',reason]
  }
  return [exit.value[0],D.toMillis(exit.value[1])]
}
const a = step(source), b = step(source)
assert.deepEqual(next(a,100,2),[[22,7],7])
assert.deepEqual(next(a,111,4),[[26,18],7])
assert.deepEqual(next(a,125,1),['done',[27,14]])
assert.deepEqual(next(b,110,1),[[21,7],7])
base = 0
const failed = step(source)
assert.deepEqual(next(failed,1,1),['error',73])
assert.deepEqual(next(failed,2,2),['error',73])
assert.deepEqual(next(b,120,1),['error',76])
assert.deepEqual(next(b,130,99),['error',88])
const left=plan(1,5),right=plan(2,7)
const cursor=step(S.concatResult(left,right))
base = 10
assert.deepEqual(next(cursor,100,2),[Result.fail(12),5])
base = 20
assert.deepEqual(next(cursor,105,2),[Result.succeed(22),7])
base = 10
assert.deepEqual(next(cursor,112,2),[Result.succeed(24),7])
assert.deepEqual(next(cursor,119,2),['done',Result.succeed(26)])
for (const [schedule,expected] of [[S.min([left,right]),[5,7]],[S.max([left,right]),[7]]]) {
  const f=step(schedule)
  for(const ms of expected) assert.deepEqual(next(f,1,2),[D.millis(ms),ms])
  assert.deepEqual(next(f,3,2),['done',D.zero])
}
const afterError=step(source)
assert.deepEqual(next(afterError,50,99),['error',88])
assert.deepEqual(next(afterError,70,1),[[21,7],7])
const unit = S.setInputType()(S.fromStep(E.succeed(() => E.succeed([10,D.millis(5)]))))
assert.deepEqual(next(step(unit),20,100),[10,5])

const pulse = primary => S.fromStepWithMetadata(E.succeed(({input, attempt}) => {
  if (primary && attempt === 1) return Cause.done(10)
  if (!primary && input < 0) return E.fail(81)
  return E.succeed([attempt, D.millis(primary ? 7 : 9)])
}))
for (const combine of [S.min, S.max]) {
  const pair = step(combine([pulse(true), pulse(false)]))
  assert.deepEqual(next(pair, 10, -1), ['error', 81])
  assert.deepEqual(next(pair, 20, 1), [D.millis(9), 9])
}
const manual = step(S.max([pulse(true), pulse(false)]))
assert.deepEqual(next(manual, 10, 1), ['done', D.zero])
assert.deepEqual(next(manual, 20, 1), [D.millis(9), 9])

let time = 1
const waits = []
const clock = {
  currentTimeMillisUnsafe: () => time,
  sleep: duration => E.sync(() => waits.push(D.toMillis(duration)))
}
E.runSync(E.provideService(E.gen(function* () {
  const pull = yield* S.toStepWithMetadata(pulse(false))
  assert.equal((yield* E.exit(pull(-1))).cause.reasons[0].error, 81)
  time = 10
  assert.deepEqual(yield* pull(2), {
    input: 2, output: 2, duration: D.millis(9), attempt: 1, start: 10, now: 10, elapsed: 0, elapsedSincePrevious: 0
  })
  time = 20
  assert.equal((yield* E.exit(pull(-1))).cause.reasons[0].error, 81)
  time = 32
  assert.deepEqual(yield* pull(3), {
    input: 3, output: 4, duration: D.millis(9), attempt: 2, start: 10, now: 32, elapsed: 22, elapsedSincePrevious: 22
  })
}), Clock.Clock, clock))
assert.deepEqual(waits, [9, 9])

const path = 'tests/pass/schedule_policy.derp'
const args = process.argv.includes('--miri') ? ['miri','--test',path] : ['test',path,'--sanitize']
execFileSync(process.env.DERP || 'bin/derp',args,{stdio:'inherit',cwd:fileURLToPath(new URL('../..',import.meta.url))})
