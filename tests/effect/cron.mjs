import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

process.env.TZ = 'UTC'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Cron, DateTime, Option, Result } = await import(req.resolve('effect'))
const expected = []
const record = (...fields) => expected.push(['cron', ...fields].join('|'))
const parse = (expression, zone, onDstOverlap) => Cron.parseUnsafe(expression, zone, { onDstOverlap })
const bad = Cron.parse('bad').failure
const guards = [parse('* * * * *'), bad, 1]
record(guards[0]['~effect/Cron'], bad['~effect/Cron/CronParseError'],
  ...guards.map(Cron.isCron), ...guards.map(Cron.isCronParseError))

function inspect(c) {
  const values = [Cron.format(c), Cron.format(c, { includeSeconds: true }), c.and]
  for (const field of ['second', 'minute', 'hour', 'day', 'month', 'weekday']) {
    let mask = 0n
    for (const n of c[field + 's']) mask |= 1n << BigInt(n)
    values.push(mask, [c.first[field], ...c.next[field]].join(','), [c.last[field], ...c.prev[field]].join(','))
  }
  record(...values)
}
const made = Cron.make({ minutes: [37,7,22,7], hours: [21,1], days: [31,6], months: [11,3,7], weekdays: [7,0,1,6] })
assert(Cron.equals(made, parse('7,22,37 1,21 6,31 Mar,Jul,Nov Sun,Mon,Sat')))
inspect(made)
const empty = { seconds: [], minutes: [], hours: [], days: [], months: [], weekdays: [] }
const all = Cron.make(empty)
inspect(all)
let invalid = false
try { Cron.make({ ...empty, months: [0] }) } catch (e) { invalid = e instanceof RangeError }
record(invalid, Cron.equals(all, parse('0-59 * * * * *')))
for (const text of ['  2-17/3,23,29,30,31,43 5/20 1-3 */3 jan-jul/2 MoN-fri  ', '*,3 */1 * * *', '\ufeff30\u00a02\v* * *', '0-59 * 1,15 * SUN,7']) {
  inspect(parse(text))
}
function rejected(text, zone) {
  const result = Cron.parse(text, zone)
  assert(Result.isFailure(result) && Cron.isCronParseError(result.failure))
  record(result.failure.input, result.failure.message)
  assert.throws(() => Cron.parseUnsafe(text, zone))
}
for (const expression of ['bad','*/x * * * *','*/0 * * * *','*/60 * * * *','0 24 * * *','0 0 0 * *',
  '0 0 * 13 *','0 0 * * 8','0 0 * * fri-mon','*,bad * * * *']) rejected(expression)
for (const text of ['* * * * *','60 * * * *','bad']) rejected(text, 'Bad/Zone')
rejected('60 * * * *','UTC')
for (const [mode, expression, zone] of [['columns', '', undefined], ['zone', '0 0 4 8-14 * *', '']]) {
  const result = spawnSync(process.env.DERP || 'bin/derp', ['miri','--test','tests/effect/cron_unsafe.derp'], {
    cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8',
    env: { ...process.env, DERP_CRON_INVALID: mode }
  })
  if (result.error) throw result.error
  assert(result.status > 0)
  assert.throws(() => Cron.parseUnsafe(expression, zone), error =>
    Cron.isCronParseError(error) && error.input === '' &&
    result.stderr.split('\n')[0] === error.message && result.stderr.includes('at parse_unsafe:'))
}
const never = parse('0 0 31 FEB *','UTC')
record(...[Cron.next,Cron.prev].map(search => {
  try { search(never,0) } catch (e) { return e.message === 'Unable to find cron date' }
  return false
}))

function sample(expression, zone, times, policy) {
  const c = parse(expression, zone, policy)
  const tz = Option.getOrUndefined(c.tz)
  const fields = [tz ? tz.id ?? tz.offset / 1000 : 'local', c.onDstOverlap]
  for (const t of times) for (const ms of [0,123]) {
    const now = t*1000 + ms
    fields.push([Cron.match(c, now), Cron.next(c, now).getTime()/1000, Cron.prev(c, now).getTime()/1000].join(','))
  }
  const seq = Cron.sequence(c, times[0]*1000)
  for (let i = 0; i < 4; i++) fields.push(seq.next().value.getTime()/1000)
  record(...fields)
}
for (const policy of ['earlier', 'later', 'both']) {
  sample('30 2 * * *', 'Europe/Berlin',
    [1792886340,1792888200,1792890000,1792891800,1774742400,1774746000,1774747800,1774751400,2531952000], policy)
  sample('45 1 * * *', 'Australia/Lord_Howe', [1775313840,1775313900,1775314800,1775315700], policy)
  sample('* * * * * *', 'America/New_York', [1793512799,1793512800,1793514600,1793516399], policy)
}
record((Cron.next(parse('30 2 * * *','+01:00'),123).getTime()-123)*1e6)
sample('0 0 29 FEB *', 'UTC', [4076006400,1709164800])
sample('45 23 1,31 * 0', 'GMT+0530', [-2000,0,1709251200])
sample('0 0 */2 * SUN', undefined, [0,259200,864000])
sample('0 9 * * *', 'Australia/Sydney', [2524608000,2540246400])
const a = parse('0 0 */2 * sun', 'UTC')
const b = Cron.make({ minutes: [0], hours: [0], days: Array.from({length: 16}, (_,i) => 2*i+1),
  months: [], weekdays: [7], and: true, tz: DateTime.zoneMakeNamedUnsafe('UTC') })
record(Cron.Equivalence(a,b), ...[parse('0 0 1-31/2 * sun','UTC'),parse('0 0 */2 * sun','UTC','both'),
  parse('0 0 */2 * sun','+00:00'),parse('0 0 */2 * mon','UTC')].map(Cron.equals(a)))

const output = execFileSync(process.env.DERP || 'bin/derp', ['miri','--test','tests/pass/cron.derp'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8', stdio: ['ignore','pipe','inherit']
})
const actual = output.split('\n').filter(line => line.startsWith('cron|'))
assert.equal(actual.length, expected.length)
for (const [i,row] of expected.entries()) assert.equal(actual[i],row)
for (const name of ['fields','errors','occurrences','equivalence']) assert(output.includes('PASS cron_' + name))
console.log('PASS',actual.length,'Cron comparisons')
