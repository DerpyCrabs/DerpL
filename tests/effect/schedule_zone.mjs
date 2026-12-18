import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Cron } = await import(req.resolve('effect'))
const expected = []
for (const [zone,text,times] of [
  ['Europe/Berlin','30 2 * * *',[1774742400,1792886340,1792888200,1792891800,2531952000]],
  ['America/New_York','30 1 * * *',[1793511000,1793512800,2551320000]],
  ['Asia/Kathmandu','0 9 * * *',[0,1774742400]],
  ['Australia/Sydney','15 7 * * *',[2524608000,2540246400]],
  ['Australia/Lord_Howe','45 1 * * *',[2524608000,2540246400]],
  ['UTC','0 0 29 2 *',[4076006400]]
]) for (const t of times) for (const onDstOverlap of ['earlier','later','both']) {
  const spec = Cron.parseUnsafe(text, zone, {onDstOverlap})
  expected.push(Cron.next(spec, t*1000+123).getTime()/1000)
}
const path = 'tests/pass/schedule_zone.derp'
const args = process.argv.includes('--miri') ? ['miri','--test',path] : ['test',path,'--sanitize']
const result = execFileSync(process.env.DERP || 'bin/derp',args,{encoding:'utf8',cwd:fileURLToPath(new URL('../..',import.meta.url))})
const line = result.split('\n').find(row => /^\d+,/.test(row))
assert.deepEqual(line?.split(',').map(Number),expected)
assert.match(result,/PASS schedule_zone_rejects_bad_inputs/)
console.log('PASS',expected.length,'named zone occurrences')
