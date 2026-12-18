import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) ??
  'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect, Schema } = await import(req.resolve('effect'))
const { SqlError, Statement } = await import(req.resolve('effect/sql'))

const expected = []
const sql = Statement.make(Effect.die('unexpected dispatch'), Statement.makeCompiler({
  dialect: 'sqlite', placeholder: n => '$' + n, onIdentifier: Statement.defaultEscape('"')
}), [])
const keys = ['~effect/sql/SqlError', '~effect/sql/SqlError/Reason', Statement.FragmentTypeId, Statement.SegmentTypeId]
const guards = [SqlError.isSqlError, SqlError.isSqlErrorReason, Statement.isFragment, obj => Statement.SegmentTypeId in obj]
for (const [i, key] of keys.entries()) {
  const prop = typeof key === 'symbol' ? Symbol.keyFor(key) : key
  assert(guards[i](Object.create({ [key]: null })))
  assert.equal(guards[i]({ [prop]: false }),typeof key === 'string')
  expected.push(prop)
}
const segments = [Statement.literal('q'), Statement.identifier('x'), Statement.parameter(null),
  Statement.arrayHelper([]), Statement.custom('value')(null,null,null), Statement.recordInsertHelper([{n:1}]),
  Statement.recordUpdateHelperSingle({n:1},[]), Statement.recordUpdateHelper([{n:1}],'r')]
assert(Statement.isFragment(Statement.fragment(segments)))
for (const segment of segments) {
  assert.equal(segment[Statement.SegmentTypeId], Statement.SegmentTypeId)
  assert(!Statement.isFragment(segment))
  expected.push(segment._tag)
}
for (const item of ['x',1,true,1n,undefined,null,new Date(0),new Uint8Array(),new Int8Array([-1]),{n:1},new Uint8Array([97])]) {
  expected.push(Statement.primitiveKind(item))
}
for (const delimiter of ['"','`',"'",'!!','','.','$','^','[!b]','(a)|b','\\.','a*','\\$&','(b)|$1']) {
  for (const name of ['a."b','..',"`'!!",'']) expected.push(Statement.defaultEscape(delimiter)(name))
}
// JS applies both replacements globally in UTF-16 code units. Transport
// converts a lone surrogate in a replacement to the UTF-8 replacement scalar.
const patterns = []
for (const delimiter of [
  '(?=a)', '(?!b)', '(?<=a)', '(?<!ab)', '(?<=[ab]+)b', '(?<=([ab]+)([bc]+))$',
  '(a)\\1', '(?<key>[a-c])\\k<key>', '(?<n>a)|$<n>', '(?=(a+))a*b\\1',
  '(a)?b\\1', '\\1(a)', 'a{1,3}?', '(a{2,})?', '(a|(b))+$', '(?:a?)*',
  'a{0}', '[\\w.-]{2,3}', '[^b]{1,2}', '\\b', '\\B', '[\\s\\d]', '\\x61', '\\u0062',
  '(?:a|(bc))*?c', '\\d{2}', 'é+', '.', '(.)\\1', '[]', '[^]', '[$]', '[$&]','[$$]',
  '(a)|$01', '[$\x27]', '[$\x60]', '\\cA', '\\141', '🌍+', 'a|b{3,5}', '(a*)*b',
  '(?=(.))\\1', '(?<!^)(?=.)', '(?!x)x', '(a)\\1{1,2}', 'x{,2}', '\\s+'
]) {
  const format = Statement.defaultEscape(delimiter)
  for (const name of ['', 'a.abba', 'aaaa.baa', 'bcabc', 'aa22..', 'a$&b', 'é.🌍🌍', 'x ^ ab']) {
    patterns.push({delimiter,name})
    expected.push(format(name).toWellFormed())
  }
}
for (const [delimiter,name] of [
  ['(?i:é[A-Z]+)', 'ÉzZ.éYY'], ['(?i:[à-ô])','ÉàÄ'], ['(?i:([a-c])\\1)','aABb'],
  ['(?i:ab(?-i:cd))','ABcD.ABcd'], ['(?m:^a$)','b\u2028a\u2028b'],
  ['(?s:.)','\u2028🌍'], ['(?im-s:^[a-z])','Z.b'], ['(?i:k)','KkK'],
  ['(?<\\u006e>a)\\k<n>', 'aa'], ['(?<n>a)|(?<n>b)\\k<n>', 'bbaab'],
  ['(?:(?<n>a)|(?<n>b))\\k<n>', 'aabb'], ['(?<℘>a)|$<℘>', 'ab'],
  ['(?<\\u{10400}>a)\\k<𐐀>', 'aa'], ['(?<𐐀>b)\\k<\\u{10400}>','bb'],
  ['(?<key>a)|(?<key>b)|$<key>','ab'], ['(?<key>a)|(?<key>b)|$<other>','a.b']
]) {
  patterns.push({delimiter,name})
  expected.push(Statement.defaultEscape(delimiter)(name).toWellFormed())
}

for (const delimiter of ['[a','[b-a]','(?x)','a{3,2}','(?<n>a)\\k<x>',')','\\','*','(?<=b)+','(?ii:a)','(?i-i:a)','(?<x>a)(?<x>b)','(?<1>a)','(?<🌍>a)','(?<a-|>b)']) {
  assert.throws(()=>Statement.defaultEscape(delimiter),SyntaxError)
  patterns.push({delimiter,name:'invalid'})
  expected.push('invalid pattern')
}



const record = ([text,params]) => expected.push([text,...params].join('|'))
const child = sql`${sql.unsafe('$2 - ',[6])}${9}`
const parent = sql`${1} + ${child} + ${child}`
record(child.compile())
record(parent.compile())
record(parent.compile(true))
record(sql`SELECT ${Statement.fragment(parent.segments.slice(5,7))} AS n`.compile())
record(sql`${sql.unsafe('INSERT INTO t ',[3])}${sql.insert({n:9}).returning(child)}`.compile())

const codec = Schema.toCodecJson(SqlError.SqlError)
const decode = Schema.decodeUnknownSync(codec)
const encode = Schema.encodeSync(codec)
const encodeReason = Schema.encodeSync(Schema.toCodecJson(SqlError.SqlErrorReason))
const cases = []
for (const tag of ['AuthenticationError','AuthorizationError','ConnectionError','ConstraintError',
  'DeadlockError','LockTimeoutError','SerializationError','SqlSyntaxError','StatementTimeoutError',
  'UniqueViolation','UnknownError']) {
  const causes = [
    { name:'DbError', message:'outer', stack:'server', code:77, cause:{message:'inner',stack:'driver',extra:1,cause:null} },
    { message:'', name:false, cause:{x:{message:'unchanged'}} },
    [{message:'array', extra:true}], null, {message:1,stack:'data',cause:false}
  ]
  for (const [i,cause] of causes.entries()) {
    const reason = { _tag:tag, cause, ignored:1, ...(tag === 'UniqueViolation' ? {constraint:'x'} : {}),
      ...[{operation:'exec'}, {message:null, operation:null}, {}, {message:'override'}, {message:''}][i] }
    const input = { _tag:'SqlError', reason }
    const err = decode(input)
    assert.equal(err.cause,err.reason)
    assert.equal(err[keys[0]],keys[0])
    assert.equal(err.reason[keys[1]],keys[1])
    cases.push({ source:JSON.stringify(input), reason:JSON.stringify(reason), retry:err.isRetryable,
      description:err.message,...(i === 0 ? {stack:err.reason.cause.stack, nested:err.reason.cause.cause.stack} : {}) })
    expected.push(JSON.stringify(encode(err)),JSON.stringify(encodeReason(err.reason)))
  }
}
assert.throws(() => decode({_tag:'SqlError',reason:{_tag:'UnknownError',cause:null,operation:false}}))

const run = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','libs/sql','--filter','sql_values'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8',
  env:{...process.env,DERP_SQL_VALUES:JSON.stringify(cases), DERP_SQL_PATTERNS:JSON.stringify(patterns)}
})
if (run.error) throw run.error
assert.equal(run.status,0,run.stdout + run.stderr)
assert.match(run.stdout,/^PASS sql_values$/m)
const output = run.stdout.trimEnd().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
assert.deepEqual(output,expected)
console.log('PASS sql_values (' + expected.length + ' matching SQL values, tags, bindings and error encodings)')
