import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Cause, Effect, Exit, Pull, Stream, Take } = await import(req.resolve('effect'))

const batches = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  let trace = 'take batches '
  for (const width of [6, 4, 17]) {
    const source = yield* Stream.toPull(Stream.range(1, 13, width))
    const read = Pull.catchDone(source, () => Effect.succeed(null))
    for (;;) {
      const chunk = yield* read
      if (chunk === null) break
      assert.ok(chunk.length > 0)
      const replay = Take.toPull(chunk)
      const first = yield* replay
      let seen = 0
      const failed = yield* Effect.exit(Effect.forEach(first, (value, i) => {
        seen++
        return i === first.length - 1 ? Effect.fail(8) : Effect.succeed(value)
      }))
      assert.ok(Exit.isFailure(failed))
      assert.equal(failed.cause.reasons[0].error, 8)
      const next = yield* replay
      assert.equal(next, first)
      const mapped = yield* Effect.forEach(next, (value, i) => Effect.succeed(value * 2 + i))
      trace += 'F' + seen + '[' + mapped.join(',') + ',]'
    }
    trace += '|'
  }
  return trace
})))

const error = Cause.makeFailReason(7)
const mixed = Cause.fromReasons([error, Cause.makeDieReason(3), Cause.makeInterruptReason(), error])
let terminals = 'take terminals '
for (const packet of [Exit.succeed(7), Exit.failCause(mixed)]) {
  const render = Pull.matchEffect(Take.toPull(packet), {
    onSuccess: () => assert.fail('unexpected batch'),
    onDone: value => Effect.succeed('Z' + value),
    onFailure: cause => Effect.succeed(cause.reasons.map(reason => Cause.isFailReason(reason)
      ? 'F' + reason.error : Cause.isDieReason(reason) ? 'D' + reason.defect : 'I').join(''))
  })
  for (let i = 0; i < 2; i++) terminals += Effect.runSync(render) + '|'
}

const test = spawnSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'tests/pass/take_batches.derp'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 30000
})
if (test.error) throw test.error
assert.equal(test.status, 0, test.stdout + test.stderr)
for (const name of ['take_batches', 'take_rejections', 'take_terminals'])
  assert.match(test.stdout, new RegExp('^PASS ' + name + '$', 'm'))
assert.deepEqual(test.stdout.split(/\r?\n/).filter(line => line.startsWith('take ')), [batches, terminals])
console.log('PASS Take batch replay, linear transformations and terminal causes')
