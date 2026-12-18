import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Stream: S, Cause, Result } = await import(req.resolve('effect'))
const run = effect => E.runPromise(effect.pipe(E.timeout('5 seconds')))
const remote = (tag, code) => S.fail({ _tag: 'Remote', reason: { _tag: tag, code } })
const selected = remote('Busy', 7).pipe(
  S.catchReason('Remote', 'Busy', reason => S.concat(S.make(reason.code), remote('Gone'))),
  S.catchReasons('Remote', { Gone: () => S.make(12) })
)
const projected = await run(E.result(S.runDrain(S.unwrapReason(remote('Busy', 23), 'Remote'))))
assert.ok(Result.isFailure(projected))
const trace = [...await run(S.runCollect(selected)), projected.failure.code]
const handled = S.catchCauseIf(S.die(7), Cause.hasDies, () => S.make('replacement'))
assert.deepEqual(await run(S.runCollect(handled)), ['replacement'])
assert.deepEqual(await run(S.runCollect(S.ignoreCause(S.die(7)))), [])
console.log('Stream nested reason and cause selection', trace)
const check = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/stream_reason.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_STREAM_TAGS: trace.join('/') }
})
if (check.error) throw check.error
process.stdout.write(check.stdout)
process.stderr.write(check.stderr)
assert.equal(check.status, 0)
for (const name of ['stream_tagged_reason', 'stream_recover_cause_owner']) {
  assert.match(check.stdout + check.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
