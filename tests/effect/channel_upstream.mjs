import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { testArgs } from './backend.mjs'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cause, Channel, Context, Effect, Exit, Pull, Scope, Sink, Stream } = await import(req.resolve('effect'))
const failure = Cause.makeFailReason({ code: 3 })
const defect = Cause.makeDieReason({ code: 4 })
const key = Context.Service('channel/abort')
const note = { code: 42, detail: [1, 2, 3] }
const fields = Context.make(key, note)
const interrupt = Cause.annotate(Cause.interrupt(0), fields).reasons[0]
const done = Cause.makeFailReason(Cause.Done(17))
const mixed = Cause.fromReasons([failure, defect, interrupt, failure])
const text = reason => Cause.isDieReason(reason) ? 'D' + reason.defect.code
  : Cause.isInterruptReason(reason) ? 'I' + reason.fiberId
    : Cause.isDone(reason.error) ? 'Z' + reason.error.value : 'F' + reason.error.code
const sameReasons = (actual, expected) => {
  assert.equal(actual.reasons.length, expected.length)
  actual.reasons.forEach((reason, i) => assert.equal(reason, expected[i]))
  return actual.reasons.map(text).join('') + '|'
}

let direct = ''
for (const cause of [Cause.fromReasons([failure]), Cause.fromReasons([defect]), Cause.fromReasons([interrupt]),
  mixed, Cause.empty, Cause.fromReasons([done]), Cause.fromReasons([done, failure, defect, done])]) {
  const hidden = Channel.upstreamFailureToDefect(Effect.failCause(cause))
  const masked = Effect.runSyncExit(hidden).cause
  assert.equal(Channel.hasUpstreamFailure(masked), !Pull.isDoneCause(cause))
  if (Channel.hasUpstreamFailure(masked)) {
    assert.equal(masked.reasons.length, 1)
    assert.ok(Cause.isDieReason(masked.reasons[0]) && Cause.isDone(masked.reasons[0].defect))
    assert.equal(masked.reasons[0].defect.value, cause)
    direct += 'M'
  } else {
    assert.equal(Channel.unwrapUpstreamFailure(masked), masked)
    direct += 'P'
  }
  const restored = Effect.runSyncExit(Channel.restoreUpstreamFailure(hidden))
  direct += sameReasons(restored.cause, cause.reasons)
}
const marker = Effect.runSyncExit(Channel.upstreamFailureToDefect(Effect.failCause(mixed))).cause.reasons[0]
const local = Cause.makeDieReason({ code: 8 })
const sender = Cause.annotate(Cause.interrupt(9), fields).reasons[0]
const joined = Cause.fromReasons([local, marker, sender, marker])
direct += sameReasons(Channel.unwrapUpstreamFailure(joined), [local, ...mixed.reasons, sender, ...mixed.reasons])
const item = { name: 'item' }
let calls = 0
const pull = Channel.restoreUpstreamFailure(Channel.upstreamFailureToDefect(
  Effect.suspend(() => ++calls === 1 ? Effect.succeed(item) : Effect.failCause(Cause.fromReasons([done])))
))
assert.equal(calls, 0)
const passed = Effect.runSync(pull)
assert.equal(passed, item)
direct += passed.name + sameReasons(Effect.runSyncExit(pull).cause, [done])
assert.equal(calls, 2)

let scoped = ''
for (const channel of [false, true]) {
  for (const reason of [failure, defect, interrupt, undefined]) {
    const observe = (id, exit) => {
      assert.ok(Exit.isFailure(exit))
      assert.equal(exit.cause.reasons.length, 1)
      const seen = exit.cause.reasons[0]
      scoped += id + text(seen)
      if (reason) assert.equal(seen, reason)
      else {
        const payload = Context.get(Cause.reasonAnnotations(seen), key)
        assert.equal(payload, note)
        scoped += '+' + payload.code
      }
    }
    const release = id => exit => Effect.sync(() => observe(id, exit))
    let reads = 0
    const input = Channel.fromTransform((_, scope) => Effect.gen(function* () {
      yield* Scope.addFinalizerExit(scope, release(6))
      return Effect.suspend(() => {
        if (++reads === 1) return Effect.succeed([1])
        assert.ok(reason)
        return Effect.failCause(Cause.fromReasons([reason]))
      })
    }))
    const sink = Sink.fromTransform((read, scope) => Effect.gen(function* () {
      yield* Scope.addFinalizerExit(scope, release(7))
      assert.deepEqual(yield* read, [1])
      if (!reason) (yield* Effect.fiber).interruptUnsafe(77, fields)
      yield* read
      return [undefined]
    })).pipe(Sink.mapError(assert.fail))
    const action = channel ? Channel.runDrain(Channel.pipeToOrFail(input, Sink.toChannel(sink)))
      : Stream.run(Stream.fromChannel(input), Sink.catchCause(sink, assert.fail))
    const exit = await Effect.runPromiseExit(action)
    observe(9, exit)
    assert.equal(reads, reason ? 2 : 1)
    scoped += '|'
  }
}

const result = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/channel_upstream.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 30000
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
const combined = result.stdout + result.stderr
assert.match(combined, /^PASS channel_upstream_exit$/m)
assert.match(combined, /^PASS channel_upstream_scope$/m)
assert.deepEqual(combined.split(/\r?\n/).filter(line => line.includes('|')), [direct, scoped])
