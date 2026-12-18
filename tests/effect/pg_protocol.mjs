import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) ??
  'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('@effect/sql-pg/package.json').version, '4.2.1')
const P = await import(req.resolve('@effect/sql-pg/PgProtocol'))
const Result = await import(req.resolve('effect/Result'))
const hex = data => Buffer.from(data).toString('hex')
const bytes = (...xs) => Uint8Array.from(xs)
const expected = [String(P.defaultMaxMessageSize), hex(P.encodeSslRequest())]
for (const b of [83,78,63]) {
  const result = P.decodeSslResponse(b)
  expected.push(Result.isFailure(result) ? result.failure.message : String(result.success.charCodeAt(0)))
}
expected.push(hex(P.encodeStartupMessage({user:'π'})),
  hex(P.encodeStartupMessage({user:'u', database:'db', application_name:'app', skip:undefined,
    client_encoding:'UTF8', options:'-c timezone=UTC'})),
  hex(P.encodeCancelRequest({pid:7,secret:-1})))
const frontend = [
  {_tag:'Parse', name:'s', query:'select λ', parameterTypes:[23,4294967295]},
  {_tag:'Bind', portal:'', statement:'s', parameters:[bytes(0,255),null,bytes()]},
  {_tag:'Execute', portal:'p', maxRows:1234},
  {_tag:'Describe', target:'statement', name:'s'},
  {_tag:'Close', target:'portal', name:'p'},
  {_tag:'Sync'}, {_tag:'Flush'}, {_tag:'Terminate'},
  {_tag:'PasswordMessage', password:''},
  {_tag:'SASLInitialResponse', mechanism:'fixture', initialResponse:null},
  {_tag:'SASLInitialResponse', mechanism:'fixture', initialResponse:bytes(97,0,98)},
  {_tag:'SASLResponse', data:bytes(255,0)}
]
for (const message of frontend) {
  const result = P.encode(message)
  const direct = P['encode' + message._tag](message)
  const frame = direct instanceof Uint8Array ? direct : Result.getOrThrow(direct)
  assert.deepEqual(frame, Result.getOrThrow(result))
  expected.push(hex(frame))
}
const bind = P.makeBindEncoder((s,n) => {
  if (n < 0) return Result.fail(n)
  if (n === 0) s.sqlNull()
  else if (n === 1) s.utf8('λ')
  else {
    const outer = s.beginLength()
    s.uint8(255)
    s.int16(-9)
    const inner = s.beginLength()
    s.int32(345678)
    s.float32(-0.25)
    s.float64(3.125)
    s.bigInt64(-12345678901234n)
    s.raw(bytes(97,0,98))
    s.endLength(inner)
    s.endLength(outer)
  }
  return Result.succeed(undefined)
}, n => n === 1)
for (const parameters of [[1,2,0],[1],[0,-3],[]]) {
  const result = bind({portal:'p',statement:'s',parameters,textResults:parameters.length === 3})
  expected.push(Result.isFailure(result) ? String(result.failure) : hex(result.success))
}
const Types = await import(req.resolve('@effect/sql-pg/PgTypes'))
const pg = P.makeBindEncoder(Types.writeParameter, Types.isTextFormat)
expected.push(hex(Result.getOrThrow(pg({portal:'',statement:'pg',
  parameters:[Types.int4(-4),Types.bytea(bytes(0,255)),Types.text('λ'),Types.int4(null)]}))))
const oversized = P.encodeParse({name:'',query:'',parameterTypes:new Array(65536)})
assert(oversized.failure instanceof P.EncodeError)
expected.push(oversized.failure.message)
const tooMany = bind({portal:'p',statement:'s',parameters:new Array(65536)})
assert(tooMany.failure instanceof P.EncodeError)
expected.push(tooMany.failure.message)

const run = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','libs/postgres','--filter','pg_protocol'], {
  cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'
})
if (run.error) throw run.error
assert.equal(run.status,0,run.stdout + run.stderr)
assert.match(run.stdout,/^PASS pg_protocol$/m)
const output = run.stdout.trimEnd().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
assert.deepEqual(output.splice(0,expected.length),expected)

// Use the exact fixtures printed by the DerpL test, including frame lengths.
// Keep results until all chunks have been processed to check their lifetime.
const wire = () => Uint8Array.from(Buffer.from(output.shift(),'hex'))
const stream = wire()
const parser = P.makeParser()
const messages = []
for (let i=0;i<stream.length;i+=7) messages.push(...parser.push(stream.subarray(i,i+7)))
assert.equal(new Set(messages.map(m => m._tag)).size,30)
const diagnostics = ['severity','severityUnlocalized','code','message','detail','hint','position',
  'internalPosition','internalQuery','where','schema','table','column','dataType','constraint','file','line','routine','?']
const flatten = value => value instanceof Uint8Array ? [hex(value)] :
  value !== null && typeof value === 'object' ? Object.values(value).flatMap(flatten) : [String(value)]
const decoded = messages.flatMap(m => ['ErrorResponse','NoticeResponse'].includes(m._tag)
  ? [m._tag,...diagnostics.map(k => m.fields[k] ?? 'absent')] : flatten(m))
assert.deepEqual(output.splice(0,decoded.length),decoded)

function failure(action) {
  try { action() } catch (e) {
    assert(e instanceof P.ParseError)
    return e.message
  }
  assert.fail('expected parser failure')
}
for (let i=0;i<20;i++) {
  const data = wire()
  const p = P.makeParser({maxMessageSize:64})
  assert.equal(output.shift(),failure(() => p.push(data)))
  assert.equal(output.shift(),failure(() => p.push(bytes())))
}
const feedback = wire()
const events = []
const each = P.makeParser({readField:() => { throw -1 }})
each.onFieldError = e => events.push(String(e))
events.push(failure(() => each.pushEach(feedback, m => {
  if (m._tag === 'RowDescription') {
    events.push('changed')
    each.readField = (b,offset,size,column) => {
      if (size === -1) return 'NULL'
      const text = new TextDecoder().decode(b.subarray(offset,offset+size))
      if (text === '!') throw column
      return text
    }
  } else if (m._tag === 'DataRow') events.push(...m.values)
  else if (m._tag === 'ParseComplete') events.push('delivered')
})))
const strict = P.makeParser({readField:() => { throw -1 }})
try { strict.push(feedback) } catch (error) { events.push(String(error)) }
events.push(failure(() => strict.push(bytes())))
assert.deepEqual(output,events)
console.log('PASS pg_protocol (' + expected.length + ' frontend checks, ' + messages.length +
  ' backend messages, 20 malformed frames and callback feedback)')
