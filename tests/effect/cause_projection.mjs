import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Cause: C, Exit, Result, Context, Option } = await import(req.resolve('effect'))
const k1 = Context.Service('first')
const k2 = Context.Service('second')
const fields = Context.add(Context.make(k1, 10), k2, 20)
const other = Context.add(Context.make(k2, 20), k1, 10)
const change = Context.make(k1, 12)
let annotations = ''
for (const raw of [C.fail(3), C.die(3), C.interrupt(3)]) {
  const a = C.annotate(raw, fields)
  const b = C.annotate(raw, other)
  const c = C.annotate(a, change)
  const d = C.annotate(a, fields, { overwrite: true })
  const e = C.annotate(a, change, { overwrite: true })
  for (const next of [b, c, d, e]) {
    const pair = C.combine(a, next)
    const merged = C.annotations(pair)
    annotations += [pair.reasons.length, Context.get(merged, k1), Context.get(merged, k2)].join(',') + ','
  }
  for (const r of C.map(C.combine(a, e), x => String(x)).reasons) {
    annotations += Context.get(C.reasonAnnotations(r), k1) + ','
  }
}
const i = C.makeInterruptReason()
const z = C.makeInterruptReason(0)
const n = C.makeInterruptReason(42)
const f = C.makeFailReason(7)
const d = C.makeDieReason(3)
let projection = ''
let pretty = ''
const pick = r => Result.isSuccess(r) ? r.success + ',' : '-'
for (const cause of [C.empty, C.fail(7), C.die(3), C.interrupt(), C.fromReasons([z, z, n, i, n]),
  C.fromReasons([i, d, f, z, f, n]), C.fail(0)]) {
  const exit = Exit.failCause(cause)
  assert(Exit.isFailure(exit) && !Exit.isSuccess(exit))
  assert.equal(Exit.filterFailure(exit).success, exit)
  assert.equal(Exit.filterSuccess(exit).failure, exit)
  assert.equal(Exit.filterCause(exit).success, cause)
  assert.equal(Exit.filterValue(exit).failure.cause, cause)
  assert.equal(Option.getOrUndefined(Exit.getSuccess(exit)), undefined)
  for (const flag of ['hasFails', 'hasDies', 'hasInterrupts']) {
    assert.equal(Exit[flag](exit), C[flag](cause))
    projection += +C[flag](cause)
  }
  for (const [prefix, result, check, key] of [
    ['F', C.findFail(cause), C.isFailReason, 'error'],
    ['D', C.findDie(cause), C.isDieReason, 'defect'],
    ['I', C.findInterrupt(cause), C.isInterruptReason, 'fiberId']
  ]) {
    if (Result.isFailure(result)) {
      assert.equal(result.failure, cause)
      projection += '-'
    } else {
      assert(check(result.success))
      projection += prefix + cause.reasons.indexOf(result.success) + ','
      if (result.success[key] !== undefined) projection += result.success[key] + ','
    }
  }
  const interrupts = C.filterInterruptors(cause)
  projection += Result.isSuccess(interrupts) ? '[' + [...interrupts.success].map(n => n + ',').join('') + ']' : '-'
  assert.equal(pick(C.findError(cause)), pick(Exit.findError(exit)))
  assert.equal(Option.getOrUndefined(Exit.findErrorOption(exit)), Exit.findError(exit).success)
  projection += pick(Exit.findError(exit)) + pick(Exit.findDefect(exit))
  const mapped = Exit.mapBoth(exit, { onSuccess: assert.fail, onFailure: x => x + 10 })
  projection += Exit.match(mapped, {
    onSuccess: assert.fail, onFailure: c => Option.getOrElse(C.findErrorOption(c), () => 0)
  }) + ',' + C.prettyErrors(cause).length + ',|'
  pretty += C.pretty(cause) + '|'
}
assert.equal(Exit.filterValue(Exit.void).success, undefined)
assert(Exit.hasInterrupts(Exit.interrupt()) && Exit.hasDies(Exit.die(3)))
const success = Exit.succeed(17)
assert.equal(Exit.filterSuccess(success).success, success)
assert.equal(Exit.filterFailure(success).failure, success)
assert.equal(Exit.filterCause(success).failure, success)
assert.equal(Exit.filterValue(success).success, 17)
assert.equal(Exit.findError(success).failure, success)
assert.equal(Exit.findDefect(success).failure, success)
assert.equal(Exit.match(Exit.mapBoth(success, { onSuccess: n => n * 2, onFailure: assert.fail }),
  { onSuccess: n => n + 1, onFailure: assert.fail }), 35)
const result = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/cause_projection.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_CAUSE_PROJECTION: projection, DERP_CAUSE_PRETTY: pretty,
    DERP_CAUSE_ANNOTATIONS: annotations },
  encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const test of ['cause_annotations', 'cause_projections', 'projection_owner']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS ' + test + '$', 'm'))
}
