import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const dir = resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(dir, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const ts = req('typescript')
const program = ts.createProgram([resolve(root, 'tests/effect/fixtures/effect_variants.ts')], {
  strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  paths: { effect: [req.resolve('effect').replace(/\.js$/, '.d.ts')] }
})
const diagnostics = ts.getPreEmitDiagnostics(program)
assert.equal(diagnostics.length, 0, ts.formatDiagnostics(diagnostics, {
  getCanonicalFileName: s => s, getCurrentDirectory: () => root, getNewLine: () => '\n'
}))

const { Effect: E, Cause: C, Unify, ExecutionPlan: Plan, Layer, Context, Request, RequestResolver } =
  await import(req.resolve('effect'))
const expected = []
const record = (...items) => expected.push('variant ' + items.join(' ').replaceAll('\n', '~'))
const report = { name: 'Rejected', flags: [true, false], cause: { code: 23, note: 'a\n"b\\c\t', missing: undefined } }
for (const includeCauseInStack of [false, true]) {
  record(C.prettyErrors(C.fail(report), { includeCauseInStack })[0].stack)
}
record(C.pretty(C.combine(C.fail(report), C.die([2, 3]))))

let amount = 0
const invoice = E.sync(() => ({ amount: ++amount, ticket: { id: amount + 10 } })).pipe(
  E.let('fee', x => x.ticket.id + 1),
  E.bind('ticket', x => x.amount === 2 ? E.fail(9) : E.succeed(x.fee + x.ticket.id))
)
record('binding', ...Array.from({ length: 3 }, () => {
  const exit = E.runSyncExit(invoice)
  return exit._tag === 'Success' ? exit.value.ticket : exit.cause.reasons[0].error
}))

let order = 0
const counter = () => {
  let runs = 0
  return E.sync(() => 10 * ++runs + order++)
}
const values = []
for (const item of [counter(), E.succeed(true), E.fail(8)]) {
  const selected = Unify.unify(item)
  assert.equal(selected, item)
  for (let i = 0; i < 2; i++) {
    const exit = E.runSyncExit(selected)
    values.push(exit._tag === 'Success' ? exit.value : exit.cause.reasons[0].error)
  }
}
const skipped = Object.assign(counter(), { skip: true })
assert.equal(Unify.unify(skipped), skipped)
assert.equal(Unify.unify(3), 3)
assert.equal(Unify.unify(undefined), undefined)
record('selected', ...values, 'skip', 'other', 'empty')
order = 0
const jobs = () => ({ left: counter(), right: counter() })
const plain = E.runSync(E.all(jobs()))
const results = E.runSync(E.all(jobs(), { mode: 'result' }))
record('fields', plain.left, plain.right, results.left.success, results.right.success)

const reasons = [C.makeInterruptReason(12), C.makeFailReason(5), C.makeDieReason(7), C.makeFailReason(5)]
const input = C.fromReasons(reasons)
await E.runPromiseExit(E.withExecutionPlan(E.failCause(input), Plan.make({ provide: Context.empty() }), {
  onEvent: event => E.sync(() => {
    if (event._tag !== 'AttemptFailure') return
    assert.deepEqual(event.cause.reasons, reasons)
    record('attempt', ...event.cause.reasons.map(r => r._tag[0] + (r.error ?? r.defect ?? r.fiberId)))
  })
}))

const [one, two, three] = ['one', 'two', 'three'].map(id => Context.Service('variants/' + id))
const total = E.map(E.all([one, two, three]), ([a, b, c]) => a + b + c)
const layers = [Layer.succeed(one, 2), Layer.succeed(two, 3), Layer.succeed(one, 4)]
const totals = []
for (const local of [false, true]) {
  totals.push(await E.runPromise(E.provide(total, layers, { local }).pipe(
    E.provideService(one, 90), E.provideService(three, 10))))
}
record('provide', ...totals)

const responses = []
const resolver = RequestResolver.makeWith({
  batchKey: () => 0, delay: E.never, collectWhile: entries => entries.size < 2,
  preCheck(entry) { entry.uninterruptible = entry.request.keep; return true },
  runAll: entries => E.forEach(entries, entry => Request.succeed(entry, entry.request.id + 7), { discard: true })
})
const read = Request.of()
const done = Promise.withResolvers()
const submit = id => E.requestUnsafe(read({ id, keep: id === 1 }), {
  resolver, context: Context.empty(), onExit: exit => {
    responses.push(exit.value)
    if (responses.length === 2) done.resolve()
  }
})
const remove = submit(5)
remove()
remove()
submit(1)()
const cancel = submit(2)
const timer = setTimeout(() => done.reject(new Error('request timeout')), 5000)
try { await done.promise } finally { clearTimeout(timer) }
cancel()
assert.deepEqual(responses, [8, 9])
record('callbacks', responses.length, responses.reduce((a, b) => a + b))

const result = spawnSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'tests/pass/effect_variants.derp'],
  { encoding: 'utf8', cwd: root, timeout: 60000 })
assert.equal(result.status, 0, result.stdout + result.stderr + (result.error ?? ''))
assert.match(result.stdout, /7 passed, 0 failed/)
assert.deepEqual(result.stdout.split('\n').filter(row => row.startsWith('variant ')).sort(), expected.sort())
console.log('effect variants: 7 comparisons passed')
