import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cause, Effect, Effectable, Exit } = await import(req.resolve('effect'))

function compare(name, expected) {
  const result = spawnSync(process.env.DERP || 'bin/derp', ['miri', '--test', `tests/pass/${name}.derp`], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8'
  })
  if (result.error) throw result.error
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.deepEqual(result.stdout.split('\n').filter(line => line && !/^(PASS |\d+ passed,)/.test(line)), expected)
  console.log('PASS', name, expected)
}

const length = Effect.fnUntracedEager(function*(value) { return value.length }, (effect, value) =>
  Effect.map(effect, size => `${value}:${size}`))
const calculate = Effect.fnUntracedEager(function*(a, b, c) { return c ? a.length + b : b })
assert.equal(length.length, 1)
assert.equal(calculate.length, 3)
const failure = Effect.fnUntracedEager(function*() {
  yield* Effect.succeed(1)
  throw new Error('sync error')
})()
assert(Exit.isFailure(failure) && Cause.hasDies(failure.cause))
compare('effect_eager_generator_upstream', [
  ...['hello', 'abc'].map(value => Effect.runSync(length(value))),
  ...[true, false].map(c => {
    const ready = calculate('hello', 7, c)
    assert(Exit.isSuccess(ready))
    return `arity ${calculate.length} result ${ready.value}`
  }),
  Cause.squash(failure.cause).message
])

class Box {
  constructor(value) { this.value = value }
  double() { return this.value * 2 }
  pipe() { return -1 }
}
class EffectBox extends Effectable.Mixin(Box) {
  asEffect() { return Effect.succeed(this.value) }
}
const box = new EffectBox(1)
let current = Object.getPrototypeOf(box)
let found = false
while (current !== null && current !== Box.prototype) {
  if (Object.hasOwn(current, Effect.TypeId)) found = true
  current = Object.getPrototypeOf(current)
}
assert.equal(current, Box.prototype)
assert(found && !(Effect.TypeId in Box.prototype))
const member = new EffectBox(2)
assert(member instanceof EffectBox && member instanceof Box && member.constructor === EffectBox)
const mixed = new EffectBox(3)
assert(Effect.isEffect(mixed) && !Effect.isEffect(new Box(3)))
let calls = 0
const projected = mixed.pipe(b => { calls++; return b.value })
assert.equal(new Box(3).pipe(), -1)
compare('effectable_upstream', [
  `${box.toJSON().op} ${current.constructor.name} ${Number(found)}`,
  `members ${Number(member.constructor === EffectBox)} ${member.value} ${member.double()}`,
  `pipe ${projected} ${calls}`
])
