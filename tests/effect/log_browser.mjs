import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Logger, References, Cause } = await import(req.resolve('effect'))
process.env.TZ = 'UTC'
const expected = []
const sink = Object.fromEntries(['groupCollapsed','groupEnd','log','error'].map(method =>
  [method, (...args) => expected.push(method + args.map(v => '|' + (typeof v)[0] + v).join(''))]))
function write(id, logLevel, message, options) {
  Logger.consolePrettyBrowser(options).log({
    date: new Date(1700000000054), cause: id ? Cause.fail('boom') : Cause.empty,
    logLevel, message, fiber: {id,getRef: key => {
      if (key === References.CurrentLogAnnotations) return id ? {route:12,hot:true} : {}
      if (key === References.CurrentLogSpans) return id ? [['work phase',1700000000011]] : []
      return sink
    }}
  })
}
for (const level of ['Trace','Debug','Info','Warn','Error','Fatal']) {
  write(24,level,['failed',3,'end'])
  write(24,level,['failed',3,'end'],{colors:false,formatDate: d => String(d.getTime())})
}
write(0,'Warn',[])
write(0,'Info',[false,'tail'])
const path = 'tests/pass/log_browser.derp'
const out = execFileSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri') ?
  ['miri','--test',path] : ['test',path,'--sanitize'], {encoding:'utf8'})
assert.match(out,/^PASS logger_browser$/m)
assert.deepEqual(out.trim().split('\n').slice(0,-2),expected)
console.log('PASS',expected.length,'browser console calls')
