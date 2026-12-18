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
const { HttpApiSchema:H, HttpApiError, HttpApiEndpoint:D, HttpApiGroup:G, HttpApiClient:C } = await import(req.resolve('effect/http-api'))
const { MultipartParser, Multipart, HttpRouter, HttpServerRespondable } = await import(req.resolve('effect/http'))
const { Effect:E } = await import(req.resolve('effect'))
const checked = Schema.Struct({n:Schema.Number}).check(Schema.makeFilter(x => x.n > 0))
class SlotProblem extends HttpApiError.Problem()('Slot',{type:'urn:slot',title:'Slot',status:409},{count:checked}) {}
const event = H.StreamSse({data:checked}).events
for (const options of [{}, {disableChecks:true}]) {
  const zero = {n:0}
  assert.equal(Result.isSuccess(decode(SlotProblem,{type:'urn:slot',count:zero},options)),!!options.disableChecks)
  assert.equal(Result.isSuccess(decode(event,{event:'tick',data:JSON.stringify(zero)},options)),!!options.disableChecks)
  for (const convert of [Schema.decodeUnknownResult,Schema.encodeResult]) {
    assert.equal(Result.isSuccess(convert(checked)(zero,options)), !!options.disableChecks)
  }
  assert(Result.isFailure(decode(checked,{n:'bad'},options)))
}
assert.match(String(decode(checked,{n:0},{reportInput:true}).failure),/0/)
const pick = D.get('pick','/:id?',{params:{id:Schema.optionalKey(Schema.NumberFromString)}}).prefix('/item/')
const api = HttpApi.make('app').add(G.make('g').add(pick).prefix('/v1/')).prefix('/api/')
const get = C.urlBuilder(api).g.pick
assert.equal(HttpRouter.prefixPath('/','/'),'')
const expected = [get({params:{}}),get({params:{id:8}})]
const parse = (extra,options = {}) => {
  const bytes = new TextEncoder().encode('--b\r\nContent-Disposition: form-data; name="doc"' + extra + '\r\n\r\nabc\r\n--b--\r\n')
  let result
  const p = MultipartParser.make({headers:{'content-type':'multipart/form-data; boundary=b'},...options,
    onField(){},onFile(info){ result ??= info.filename; return () => {} },onDone(){},
    onError(e){result ??= ({MaxParts:'TooManyParts',MaxFieldSize:'FieldTooLarge',MaxPartSize:'FileTooLarge',MaxTotalSize:'BodyTooLarge'})[e.limit] ?? 'Parse'}})
  for (const b of bytes) p.write(Uint8Array.of(b))
  p.end()
  assert(result)
  return result
}
for (const name of ["utf-8'en'caf%C3%A9+one","ISO-8859-1''caf%E9","UTF-8''bad%FF","utf-8''bad%xy"]) {
  expected.push(parse('; filename="old"; filename*='+name))
}
for (const limits of [{maxParts:0},{maxFieldSize:2},{maxPartSize:2},{maxTotalSize:2}]) {
  const reason = parse('',limits)
  const error = Multipart.MultipartError.fromReason(reason)
  assert.equal(E.runSync(error[HttpServerRespondable.symbol]()).status,413)
  expected.push(reason)
}
const stdout = execFileSync(process.env.DERP || 'bin/derp', [
  ...(process.argv.includes('--miri') ? ['miri','--test',
    ...['http_api','http_server','http_client','tls','compress','websocket'].flatMap(lib => ['-I','libs/' + lib]),
    'libs/http_api/tests/registry.derp'] : ['test','libs/http_api','--sanitize']),
  '--filter', 'http_slot'
], { cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8',maxBuffer:32*1024*1024 })
assert.match(stdout,/^PASS http_slot_parsing$/m)
assert.match(stdout,/^PASS http_slot_responses$/m)
console.log('PASS API and group inheritance, six parsing slots, nested errors and four HTTP replies')

for (const name of ['bound_checks','prefix_form','parts','special']) assert(stdout.includes('PASS http_slot_' + name))
const lines = stdout.trim().split(/\r?\n/)
for (const line of expected) assert.equal(lines.filter(x => x === line).length,expected.filter(x => x === line).length, JSON.stringify({line,stdout}))
console.log('PASS optional routes, checked encoders and decoders, multipart client, filenames and limits')

// The two ParseOptions rows share the same product and transport comparison.
await import("./parse_products.mjs")
