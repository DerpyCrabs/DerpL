import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Schedule: S, Cause, Duration: D, Exit, Option } = await import(req.resolve('effect'))
const open = policy => E.runSync(S.toStep(policy))
const millis = output => D.isDuration(output) ? D.toMillis(output) : output
function pull(step, now, input = 0) {
  const result = E.runSyncExit(step(now, input))
  if (Exit.isSuccess(result)) return [millis(result.value[0]), D.toMillis(result.value[1])]
  const reason = result.cause.reasons[0].error
  return Cause.isDone(reason) ? ['done', millis(reason.value)] : ['fail', reason]
}

const seen = []
let base = 7
const graph = open(S.upTo(S.identity(), { times: 6 }).pipe(
  S.addDelay(p => p.input === 1 ? E.fail(71) : E.succeed(base + p.attempt)),
  S.modifyDelay(p => p.input === 2 ? E.fail(72) : E.succeed(2 * D.toMillis(p.duration) + p.elapsed)),
  S.while(p => p.input !== 4),
  S.tap(p => E.sync(() => seen.push([p.attempt, p.start, p.elapsed, p.elapsedSincePrevious])))
))
assert.deepEqual(pull(graph, 10, 1), ['fail', 71])
assert.deepEqual(pull(graph, 20, 2), ['fail', 72])
assert.deepEqual(pull(graph, 30, 3), [3, 30])
assert.deepEqual(pull(graph, 40, 4), ['done', 4])
base = 8
assert.deepEqual(pull(graph, 50, 5), [5, 56])
assert.deepEqual(pull(graph, 51, 6), [6, 59])
assert.deepEqual(pull(graph, 52, 7), ['done', 7])
assert.deepEqual(seen, [[1, 30, 0, 0], [2, 30, 20, 20], [3, 30, 21, 1]])
const capped = open(S.upTo(S.identity(), { times: 2, duration: 3 }))
assert.deepEqual(pull(capped, 0, 7), [7, 0])
assert.deepEqual(pull(capped, 3, 8), [8, 0])
assert.deepEqual(pull(capped, 3, 9), ['done', 9])
const bounded = open(S.upTo(S.identity(), { duration: 3 }))
assert.deepEqual(pull(bounded, 0, 7), [7, 0])
assert.deepEqual(pull(bounded, 4, 8), ['done', 8])

const left = S.duration(8)
const right = S.upTo(S.fixed(5), { times: 2 })
const slow = S.duration(12)
const sequence = open(S.concat(left, right))
assert.deepEqual([20, 30, 33, 35].map(t => pull(sequence, t)), [[8, 8], [0, 5], [1, 2], ['done', 2]])
const any = open(S.min([left, right, slow]))
const all = open(S.max([left, right, slow]))
assert.deepEqual([0, 4, 5].map(t => pull(any, t)), [[5, 5], [1, 1], ['done', 0]])
assert.deepEqual([0, 4].map(t => pull(all, t)), [[12, 12], ['done', 0]])
const pass = open(S.passthrough(S.once))
assert.deepEqual(pull(pass, 0, 7), [7, 0])
assert.deepEqual(pull(pass, 10, 8), ['done', 8])
const varied = open(S.jittered(S.duration(1000)))
const [output, delay] = pull(varied, 0)
assert(output === 1000 && delay >= 800 && delay <= 1200)
assert.deepEqual(pull(varied, 10), ['done', 0])

const source = S.map(S.upTo(S.identity(), { times: 1 }),
  p => p.input === 9 ? E.fail(79) : E.succeed([p.output * 2, p.attempt]))
const retry = E.flatMap(S.CurrentMetadata, p => {
  if (p.attempt === 0) return E.fail(3)
  assert.deepEqual([p.input, p.output, p.attempt], [3, [6, 1], 1])
  return E.fail(4)
})
assert.equal(await E.runPromise(E.retryOrElse(retry, source, (error, out) => {
  assert.deepEqual([error, out], [4, [8, 2]])
  return E.succeed(error + out[0])
})), 12)
const failure = await E.runPromiseExit(E.retryOrElse(E.fail(9), source, () => E.die('unexpected recovery')))
assert.equal(failure.cause.reasons[0].error, 79)
const repeat = E.map(S.CurrentMetadata, p => p.attempt === 0 ? 3 : 9)
assert.deepEqual(await E.runPromise(E.repeatOrElse(repeat, source, (error, meta) => {
  const p = Option.getOrThrow(meta)
  assert.deepEqual([error, p.input, p.attempt], [79, 3, 1])
  return E.succeed(p.output)
})), [6, 1])
assert.deepEqual(await E.runPromise(E.repeat(E.succeed(5), source)), [10, 2])
const initial = await E.runPromiseExit(E.repeatOrElse(E.succeed(9), source, (error, meta) => {
  assert(Option.isNone(meta))
  return E.fail(error)
}))
assert.equal(initial.cause.reasons[0].error, 79)

const calendar = open(S.upTo(S.cron('* * * * *', 'UTC'), { times: 2 }))
assert.deepEqual(pull(calendar, 58500), [1500, 1500])
assert.deepEqual(pull(calendar, 60000), [60000, 60000])
const invalid = open(S.cron('bad', 'UTC'))
for (const now of [1, 2]) assert.equal(pull(invalid, now)[0], 'fail')

const path = 'tests/pass/schedule_graph.derp'
const args = process.argv.includes('--miri') ? ['miri', '--test', path] : ['test', path, '--sanitize']
execFileSync(process.env.DERP || 'bin/derp', args, { stdio: 'inherit', cwd: fileURLToPath(new URL('../..', import.meta.url)) })
