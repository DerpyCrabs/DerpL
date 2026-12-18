import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const dir = resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(dir, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cause, Context, Effect: E, Effectable } = await import(req.resolve('effect'))
const Rate = Context.Service('effectable/Rate')
const quote = units => E.flatMap(Rate, rate =>
  rate === 0 ? E.fail(units) : rate < 0 ? E.die(rate) : E.succeed(rate * units))

function replay(source) {
  assert(E.isEffect(source))
  const it = source[Symbol.iterator]()
  assert.deepEqual(it.next(), { done: false, value: source })
  let trace = source.toJSON().op + ' '
  const mapped = source.pipe(E.map(n => n + 3))
  let answer
  for (const rate of [2, 0, -7, 4]) {
    const exit = E.runSync(E.provideService(E.gen(function* () {
      const result = yield* E.exit(E.provideService(mapped, Rate, rate))
      assert.equal(yield* Rate, 42)
      return result
    }), Rate, 42))
    if (exit._tag === 'Success') {
      answer = exit.value
      trace += 'S' + answer
    } else {
      trace += (Cause.hasFails(exit.cause) ? 'F' : 'D') + Cause.squash(exit.cause)
    }
    trace += '/'
  }
  const resumed = it.next(answer)
  assert(resumed.done && resumed.value === answer)
  return trace
}

class Order extends Effectable.Class {
  count = 0
  asEffect() { return quote(++this.count) }
}
const order = new Order()
assert.equal(order.count, 0)
const direct = order.asEffect()
assert.equal(order.count, 1)
const first = E.runSync(E.provideService(direct, Rate, 8))
const expected = [first + ' ' + replay(order)]
assert.equal(order.count, 5)

class Box {
  constructor(size, packs) { this.size = size; this.packs = packs }
  units() { return this.size * this.packs }
  toJSON() { return { op: 'Box' } }
  pipe() { throw new Error('base pipe') }
}
class Wholesale extends Effectable.Mixin(Box) {
  count = 0
  asEffect() {
    this.count++
    return E.flatMap(Rate, rate => {
      if (rate === 2) this.packs++
      return quote(this.units() + this.count)
    })
  }
}
const mixed = new Wholesale(3, 2)
assert(mixed instanceof Box && mixed.units() === 6 && mixed.count === 0)
expected.push(replay(mixed))
assert.equal(mixed.count, 4)
const original = new Box(3, 2)
assert(!E.isEffect(original) && original.units() === 6 && original.toJSON().op === 'Box')

const proto = Effectable.Prototype({
  label: 'PriceItem',
  evaluate(fiber) {
    assert.notEqual(fiber.id, this.last)
    this.last = fiber.id
    this.units += 2
    return E.flatMap(E.fiber, current => {
      assert.equal(fiber, current)
      return quote(this.units)
    })
  }
})
const item = Object.assign(Object.create(proto), { units: 5 })
assert.equal(item.last, undefined)
expected.push(replay(item))
assert.equal(item.units, 13)

const result = spawnSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'tests/pass/effectable.derp'],
  { cwd: root, encoding: 'utf8', timeout: 60000 })
if (result.error) throw result.error
assert.equal(result.status, 0, result.stdout + result.stderr)
for (const name of ['class', 'mixin', 'prototype']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS effectable_' + name + '$', 'm'))
}
assert.deepEqual(result.stdout.split('\n').filter(line => /^(?:\d+ )?(?:Effectable|PriceItem) /.test(line)), expected)
console.log('PASS Effectable', ...expected)
