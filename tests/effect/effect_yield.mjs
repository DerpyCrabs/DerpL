import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const ts = req('typescript')
const program = ts.createProgram([resolve(root, 'tests/effect/fixtures/effect_yield.ts')], {
  strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  paths: { effect: [req.resolve('effect').replace(/\.js$/, '.d.ts')] }
})
const errors = ts.getPreEmitDiagnostics(program)
assert.equal(errors.length, 0, ts.formatDiagnostics(errors, {
  getCanonicalFileName: s => s, getCurrentDirectory: () => root, getNewLine: () => '\n'
}))

const { Effect: E, Cause, Context, Data, Effectable, Exit } = await import(req.resolve('effect'))
class Denied extends Data.TaggedError('Denied') {}
const issue = new Denied({ id: 7, attempt: 2 })
assert(E.isEffect(issue) && E.TypeId in issue)
assert.equal(E.satisfiesSuccessType()(issue), issue)
assert.equal(E.satisfiesErrorType()(issue), issue)
const iterator = issue[Symbol.iterator]()
const first = iterator.next(99)
assert(!first.done && first.value === issue)
for (const value of [42, undefined]) {
  const done = iterator.next(value)
  assert(done.done && done.value === value)
}
assert.equal(E.runSyncExit(first.value).cause.reasons[0].error, issue)

const rate = Context.Service('Rate')
let reads = 0
class Lookup extends Effectable.Class {
  constructor(id, attempt) { super(); this.id = id; this.attempt = attempt }
  asEffect() {
    reads++
    return E.flatMap(rate, n => n ? E.succeed(this.id + n) : E.failCause(Cause.fromReasons([
      Cause.makeFailReason(new Denied({ id: this.id, attempt: this.attempt })),
      Cause.makeDieReason(9), Cause.makeInterruptReason(12)
    ])))
  }
}
function build(builder, base) {
  const self = { opens: 0 }
  let pipes = 0
  const task = builder({ self }, function*(id) {
    const attempt = ++this.opens
    const issue = new Denied({ id, attempt })
    if (id === 0) return yield* issue
    if (id === 1) return yield* E.fail(issue)
    const input = yield* E.succeed(id)
    const n = yield* new Lookup(input, attempt)
    if (n === id + 1) return yield* new Denied({ id: n, attempt })
    return yield* new Lookup(n, attempt)
  }, (source, id) => {
    pipes++
    assert.equal(id, base)
    assert.equal(Exit.isExit(source), builder === E.fnUntracedEager && id === 1)
    return E.map(source, value => value + id)
  })(base)
  assert.equal(pipes, 1)
  assert.equal(self.opens, builder === E.fnUntracedEager ? 1 : 0)
  return { self, task }
}

function trace(exit) {
  if (Exit.isSuccess(exit)) return exit.value
  return exit.cause.reasons.map(r => {
    if (Cause.isDieReason(r)) return 'D' + r.defect
    if (Cause.isInterruptReason(r)) return 'I' + r.fiberId
    assert(r.error instanceof Denied)
    return 'F' + r.error.id + '/' + r.error.attempt
  }).join('')
}

const expected = []
for (const base of [0, 1, 7]) {
  const lazy = build(E.fnUntraced, base)
  const eager = build(E.fnUntracedEager, base)
  assert.equal(reads, 0)
  for (const n of [2, 1, 0, 4]) {
    for (const { task } of [lazy, eager]) expected.push(trace(E.runSyncExit(E.provideService(task, rate, n))))
  }
  assert.equal(lazy.self.opens, 4)
  assert.equal(eager.self.opens, base === 1 ? 1 : 4)
}
expected.push(reads)
const count = E.gen({ self: { turns: 0 } }, function*() {
  let n = ++this.turns
  while (n < 64) n = yield* E.succeed(n + 1)
  return n - this.turns
})
const it = count[Symbol.iterator]()
const start = it.next(99)
assert(!start.done && start.value === count)
const resumed = [1, 2].map(() => {
  const done = it.next(E.runSync(start.value))
  assert(done.done)
  return done.value
})

const file = 'tests/pass/effect_yield.derp'
const args = process.argv.includes('--miri') ? ['miri', '--test', file] : ['test', file]
const output = execFileSync(process.env.DERP || 'bin/derp', args, { cwd: root, encoding: 'utf8' })
for (const line of [expected.join(','), resumed.join(',') + ',']) assert(output.split('\n').includes(line), output)
assert.match(output, /3 passed, 0 failed/)
console.log('PASS custom yields, generator replay, eager boundaries and channel types', expected.join(','))
