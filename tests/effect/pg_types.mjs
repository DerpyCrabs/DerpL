import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) ??
  'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('@effect/sql-pg/package.json').version, '4.2.1')
const T = await import(req.resolve('@effect/sql-pg/PgTypes'))
const P = await import(req.resolve('@effect/sql-pg/PgProtocol'))
const R = await import(req.resolve('effect/Result'))
const hex = data => Buffer.from(data).toString('hex')
const bytes = hex => Uint8Array.from(Buffer.from(hex, 'hex'))
const get = R.getOrThrow
const expected = [T.ParameterTypeId]
assert.ok(T.isParameter(T.int4(1)) && !T.isParameter({ [T.ParameterTypeId]: '' }))

function render(v) {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? 'invalid' : String(v.getTime())
  if (v instanceof Uint8Array) return hex(v)
  if (Array.isArray(v)) return '{' + v.map(render).join(',') + '}'
  if (v?.microseconds !== undefined) return [v.months, v.days, v.microseconds].join(',')
  if (v?.empty !== undefined) return v.empty ? 'empty' :
    (v.lowerInclusive ? '[' : '(') + render(v.lower) + ',' + render(v.upper) + (v.upperInclusive ? ']' : ')')
  return String(v)
}
const result = r => R.isFailure(r) ? r.failure.message : render(r.success)
let samples = 0
function sample(p, registry) {
  const encoded = T.encodeParameter(p, registry)
  if (R.isFailure(encoded)) return expected.push(encoded.failure.message)
  if (encoded.success === null) return expected.push('NULL')
  ++samples
  const wire = encoded.success
  assert.deepEqual(wire, get(T.encode(p.value, p.oid, registry)))
  expected.push([p.oid,T.arrayOidFor(p.oid, registry) ?? 0,hex(wire)].join('/'))
  const v = get(T.decode(wire,p.oid,1,registry))
  expected.push(p.oid === T.OID.json || p.oid === T.OID.jsonb ? JSON.stringify(v) : render(v))
}

for (const p of [
  T.bool(true), T.int2(-32768), T.int4(2147483647), T.int8(-9223372036854775808n),
  T.oid(4294967295), { ...T.oid(4294967294), oid:T.OID.regclass }, T.float4(-3.125), T.float8(5.625),
  T.text('λ\0x'), T.varchar('hello'), T.bpchar('A  '), T.name('key'), T.bytea(bytes('00ff')),
  T.json({k:2}), T.jsonb([null,true]), T.uuid('ABCDEF12-3456-789A-BCDE-F0123456789A'),
  T.inet('192.0.2.1/26'), T.inet('::ffff:192.0.2.1'), T.cidr('2001:db8::/32'), T.cidr('192.0.2.0/24'),
  ...['-0001234567890123456789.1200','1.25e-8','.05e+3','-0.00','NaN','Infinity','-Infinity'].map(T.numeric),
  ...['2000-01-01','-0004-02-29','2024-02-29','infinity','-infinity'].map(T.date),
  T.time(86400000000n), T.timetz('9:05:07.012300-033015'), T.timetz('24:00Z'),
  T.timestamp(946684799999.5), T.timestamptz(-8640000000000000), T.timestamp(Infinity),
  T.interval({months:-2,days:13,microseconds:-9007199254740993n}), {...T.text(null),oid:99999}
]) sample(p)
const range = (lower,upper,lowerInclusive=false,upperInclusive=false) =>
  ({lower,upper,lowerInclusive,upperInclusive,empty:false})
const empty = {...range(null,null),empty:true}
const a = range(-5,13,true), b = range(null,9007199254740993n,false,true), c = range('12.34',null)
const d = range(null,'2020-12-01'), t = range(0,1)
for (const p of [
  T.int4range(a), T.int8range(b), T.numrange(c), T.daterange(d), T.tsrange(t), T.tstzrange(t),
  T.int4multirange([a,empty]), T.int8multirange([b]), T.nummultirange([c]), T.datemultirange([d]),
  T.tsmultirange([t]), T.tstzmultirange([t]), get(T.array([],23)), get(T.array([5,null,-7],23)),
  get(T.array([[empty,a]],4451))
]) sample(p)
for (const data of ['0000000300000017000000040000000700000019ffffffff00002710000000026f6b',
  '00000001000008c90000000400000000']) expected.push(result(T.decode(bytes(data),T.OID.record,1)))

const codec = {
  encode: v => typeof v === 'string' ? R.succeed(new TextEncoder().encode(v)) : R.fail(new T.CodecError({message:'custom encode'})),
  decode: b => b[0] === 33 ? R.fail(new T.CodecError({message:'custom decode'})) : R.succeed('decoded'),
  read: (b,i,n) => R.succeed(new TextDecoder().decode(b.subarray(i,i+n))),
  write: sink => { sink.raw(new TextEncoder().encode('written')); return R.void }
}
const registry = T.makeRegistry()
registry.register(85000,codec,{arrayOid:85001})
const p = {...T.text('input'),oid:85000}
sample(p,registry)
sample({...p,value:0},registry)
expected.push(result(T.decode(bytes('21'),85000,1,registry)))
sample(get(T.array([p.value],85000,registry)),registry)
get(T.writeParameter({raw:b => expected.push(new TextDecoder().decode(b))},p,registry))
T.register(23,codec)
try {
  const reader = get(T.makeFieldReader([{dataTypeOid:23,format:1}]))
  sample({...T.text('override'),oid:23})
  T.unregister(23)
  expected.push(reader(new TextEncoder().encode('!saved!'),1,5,0))
} finally { T.unregister(23) }
sample(T.int4(7))
const unknown = new TextEncoder().encode('unknown')
expected.push(result(T.decode(unknown,85000,1,T.makeRegistry())))
T.register(85000,codec)
T.unregister(85000)
expected.push(result(T.decode(unknown,85000,1)))
const bind = P.makeBindEncoder(T.writeParameter,T.isTextFormat)
expected.push(hex(get(bind({portal:'',statement:'s',parameters:[T.int4(7),{...T.text('12'),oid:0},T.text(null)]}))))
const parser = P.makeParser({readField:get(T.makeFieldReader([25,23].map(dataTypeOid => ({dataTypeOid,format:1}))))})
expected.push(...parser.push(bytes('44000000100002000000026f6bffffffff'))[0].values.map(render))

for (const item of [T.int2(32768),T.date('2023-02-29'),T.time(-1n),T.timetz('09:10+16'),T.uuid('bad'),
  T.cidr('10.0.0.1/8'),T.numeric('1e-16384'),{...T.text(''),oid:2249},{...T.text('12'),oid:0}]) sample(item)
expected.push(result(T.array([],99999)),result(T.decode(bytes('78'),23,0)))
for (const [data,oid] of [['78',23],['027b7d',3802],['ff',25],['ff',85000],['0178',3904],
  ['00000002',4451],['00000001',2249],['000000020000000000000017',1007],['0000000100000000000000170000000000000000',1007]]) {
  expected.push(result(T.decode(bytes(data),oid,1)))
}
expected.push(result(T.makeFieldReader([{dataTypeOid:23,format:0}])))
const field = get(T.makeFieldReader([{dataTypeOid:99999,format:1,name:'column"',tableOid:7,columnAttributeNumber:3}]))
assert.throws(() => field(bytes('610062'),1,1,0), e => {
  expected.push(e.message)
  return e instanceof T.CodecError
})

// Map keys are signed in the reference registry, independently of wire OIDs.
const folded = {
  encode: value => R.succeed(new TextEncoder().encode(value.toUpperCase())),
  decode: data => R.succeed(new TextDecoder().decode(data).toLowerCase())
}
for (const oid of [-1,4096,99999,0xffffffff]) {
  T.register(oid,folded)
  try {
    assert.equal(hex(get(T.encode('ab',oid))),'4142')
    assert.equal(get(T.decode(bytes('4142'),oid,1)),'ab')
    if (oid === -1) assert.ok(R.isFailure(T.encode('ab',0xffffffff)))
    if (oid === 0xffffffff) assert.ok(R.isFailure(T.encode('ab',-1)))
  } finally { T.unregister(oid) }
  assert.ok(R.isFailure(T.encode('ab',oid)))
}

function codecFailure(value, oid) {
  const result = T.encode(value,oid)
  assert.ok(R.isFailure(result) && result.failure instanceof T.CodecError)
  expected.push(result.failure.message)
}
for (const value of [
  {months:-2147483649,days:0,microseconds:0n}, {months:0,days:2147483648,microseconds:0n},
  {months:0,days:0,microseconds:9223372036854775808n}, {months:0,days:0,microseconds:1}
]) codecFailure(value,T.OID.interval)
for (const value of [{lower:1,upper:5},{lower:1,upper:5,lowerInclusive:true,empty:false}]) {
  codecFailure(value,T.OID.int4range)
}
sample(T.interval({months:0,days:0,microseconds:9223372036854775807n}))
sample(T.int4multirange([range(1,5,true)]))
sample(T.int8(-9223372036854775808n))
sample(T.int8(9223372036854775807n))
for (const ms of [-8640000000000000,-1,8640000000000000]) sample(T.timestamp(new Date(ms)))
const directBind = P.makeBindEncoder(T.writeParameter)
for (const parameter of [
  T.int4multirange(new Array(1)),
  T.bool(1), T.int4('1'), T.int8(1), T.float8('1'), T.numeric(1), T.text(1), T.bytea([1]),
  T.uuid(1), T.inet(1), T.date(1), T.time(1), T.timetz(1), T.timestamp(1n),
  {...T.text('not-an-array'),oid:T.OID.int4Array}, T.bytea('bytes'),
  T.int8(-9223372036854775809n), T.int8(9223372036854775808n),
  T.timestamptz(NaN), T.timestamptz(new Date(NaN)), T.timestamp(new Date(NaN)),
  T.timestamp(new Date(8640000000000001)), T.timestamptz(new Date(-8640000000000001)),
  T.json(undefined), T.jsonb(undefined)
]) {
  codecFailure(parameter.value,parameter.oid)
  assert.throws(() => directBind({portal:'', statement:'', parameters:[parameter]}), error => {
    expected.push(error.message)
    return error instanceof T.CodecError
  })
}

const run = spawnSync(process.env.DERP || 'bin/derp', ['miri','--test','libs/postgres/types_tests.derp',
  '-I','libs/postgres','-lpq','--filter','pg_types'], {
  cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'
})
if (run.error) throw run.error
assert.equal(run.status,0,run.stdout + run.stderr)
assert.match(run.stdout,/^PASS pg_types$/m)
const output = run.stdout.trimEnd().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
assert.deepEqual(output,expected)
console.log('PASS pg_types (' + samples + ' binary round trips, ' + expected.length + ' observations)')
