import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cause, Context, Data, Effect: E } = await import(req.resolve('effect'))

function pipeArguments() {
  let pipes = 0, reads = 0
  const length = E.fn(function*(value) {
    reads++
    return value.length
  }, (source, ...args) => {
    pipes++
    return E.map(source, size => [size, ...args])
  })
  const output = []
  for (const value of ['a', 'beta', 'z']) {
    pipes = reads = 0
    const task = length(value)
    assert.equal(reads, 0)
    for (const run of [1, 2]) {
      const pair = E.runSync(task)
      assert.deepEqual(pair, [value.length, value])
      assert.equal(pipes, 1)
      assert.equal(reads, run)
      output.push(pair.join(' '))
    }
  }
  return output
}

function boundReceivers() {
  const output = []
  for (const build of [E.fn, E.fnUntraced, E.fnUntracedEager]) {
    const eager = build === E.fnUntracedEager
    for (const [prefix, input] of [['bound', 'value'], ['other', 'again']]) {
      const self = { prefix, bodies: 0 }
      let maps = 0
      const call = build({ self }, function*(value) {
        this.bodies++
        return this.prefix + ':' + value
      }, E.map(value => {
        maps++
        return value.toUpperCase()
      }))
      assert.equal(call.length, 1)
      const task = call(input)
      assert.equal(self.bodies, eager ? 1 : 0)
      assert.equal(maps, 0)
      for (const run of [1, 2]) {
        output.push(E.runSync(task))
        assert.equal(self.bodies, eager ? 1 : run)
        assert.equal(maps, run)
      }
    }
  }
  return output
}

function provideName() {
  const name = Context.Service('Name')
  const greet = E.map(name, value => 'hello ' + value)
  const provide = E.provideService(name)
  return E.runSync(E.provideService(E.gen(function*() {
    const output = []
    for (const task of [
      E.provideService(greet, name, 'first'),
      greet.pipe(E.provideService(name, 'last')),
      provide(greet, 'curried first'),
      greet.pipe(provide('curried last'))
    ]) {
      output.push(yield* task)
      assert.equal(yield* name, 'outer')
    }
    return output
  }), name, 'outer'))
}

// These observations require JavaScript's calling convention. The native
// checks exercise the corresponding typed payloads and control flow.
function unaryOutcomes() {
  function handler(outcome) {
    assert.equal(arguments.length, 1)
    return outcome
  }
  const options = { onSuccess: handler, onFailure: handler }
  for (const [input, expected] of [[E.succeed(1), 1], [E.fail(7), 7]]) {
    assert.equal(E.runSync(E.match(input, options)), expected)
    const outcome = E.runSync(E.matchCause(input, options))
    assert.equal(expected === 1 ? outcome : Cause.squash(outcome), expected)
  }
  function callback(value) { return E.succeed([this, arguments.length, value + 1]) }
  assert.deepEqual(E.runSync(E.flatMap(E.succeed(1), callback)), [undefined, 1, 2])
}

function recoveryArguments() {
  class Boom extends Data.TaggedError('Boom') {}
  const error = new Boom({ code: 7 })
  const failed = E.fail(error)
  const argsOf = (...args) => E.succeed(args)
  function nullary() { return E.succeed([...arguments]) }
  for (const [task, cause] of [
    [E.catchCause(failed, argsOf), true], [E.catchCause(failed, nullary), true],
    [E.catch(failed, argsOf), false], [E.catchTag(failed, 'Boom', argsOf), false],
    [E.catchIf(failed, () => true, argsOf), false], [E.catchCauseIf(failed, () => true, argsOf), true],
    [E.sandbox(failed).pipe(E.catch(argsOf)), true]
  ]) {
    const args = E.runSync(task)
    assert.equal(args.length, 1)
    assert.equal(cause ? Cause.squash(args[0]) : args[0], error)
  }
}

function bodyLengths() {
  const traced = E.fn(function*(a, b) { return a.length + b })
  const named = E.fn('named')(function*(a, b, c) { return c ? a.length + b : b })
  const lazy = E.fnUntraced(function*(a, b) { return a.length + b }, E.map(n => n))
  assert.deepEqual([traced.length, named.length, lazy.length], [2, 3, 2])
}

unaryOutcomes()
recoveryArguments()
bodyLengths()
const expected = [...pipeArguments(), ...boundReceivers(), ...provideName()]
const file = 'tests/pass/effect_function_calls.derp'
const args = process.argv.includes('--miri') ? ['miri', '--test', file] : ['test', file]
const output = execFileSync(process.env.DERP || 'bin/derp', args, {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8'
})
assert.match(output, /5 passed, 0 failed/)
assert.deepEqual(output.split('\n').filter(line => line && !/^(PASS |\d+ passed,)/.test(line)), expected)
console.log('PASS Effect function arguments, receiver replay, service bindings and typed handlers')
