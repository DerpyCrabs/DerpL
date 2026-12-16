import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Context, Schema, Result } = await import(req.resolve('effect'))
const { HttpApi } = await import(req.resolve('effect/http-api'))
const fail = {errors:'all', onExcessProperty:'error'}
const ignore = {errors:'first', onExcessProperty:'ignore'}
const mixed = {errors:'all', onExcessProperty:'ignore'}
const base = Context.make(HttpApi.ParseOptions,fail).pipe(Context.add(HttpApi.QueryParseOptions,ignore))
const group = Context.make(HttpApi.ParseOptions,mixed).pipe(Context.add(HttpApi.HeadersParseOptions,fail))
const leaf = Context.make(HttpApi.QueryParseOptions,fail).pipe(Context.add(HttpApi.ErrorParseOptions,ignore))
const effective = HttpApi.getSlotParseOptions(Context.merge(Context.merge(base,group),leaf))
assert.deepEqual(effective,{params:mixed,query:fail,headers:fail,payload:mixed,success:mixed,error:ignore})
const decode = (schema,input,options) => Schema.decodeUnknownResult(schema)(input,options)
const add = Schema.Struct({x:Schema.Number})
const rows = Schema.Struct({fields: Schema.Array(add)})
const doc = {fields:[{x:2,y:3},{x:4}],new:true}
assert(Result.isFailure(decode(rows,doc,fail)))
assert.deepEqual(decode(rows,doc,ignore).success,{fields:[{x:2},{x:4}]})
const input = {fields:[{},{}]}
for (const opts of [mixed,ignore]) {
  const err = decode(rows,input,opts)
  assert(Result.isFailure(err))
  const paths = String(err.failure)
  assert(paths.includes('[0]'))
  assert.equal(paths.includes('[1]'),opts.errors === 'all')
}
const params = Schema.Struct({account:Schema.NumberFromString.check(Schema.isInt()),item:Schema.NumberFromString.check(Schema.isInt())})
assert(Result.isFailure(decode(params,{account:'x',item:'y'},effective.params)))
for (const name of ['headers','query','payload','success','error']) {
  const actual = decode(add,{x:8,extra:2},effective[name])
  assert.equal(Result.isSuccess(actual),!['headers','query'].includes(name))
}
const stdout = execFileSync(process.env.DERP || 'bin/derp', [
  ...(process.argv.includes('--miri') ? ['miri','--test','libs/http_api'] : ['test','libs/http_api','--sanitize']),
  '--filter', 'http_slot'
], { cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8' })
assert.match(stdout,/^PASS http_slot_parsing$/m)
assert.match(stdout,/^PASS http_slot_responses$/m)
console.log('PASS API and group inheritance, six parsing slots, nested errors and four HTTP replies')
