import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { isDeepStrictEqual } from 'node:util'
import { resolve } from 'node:path'

const dir = process.argv.slice(2).find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Effect, Schema: S, SchemaTransformation } = await import(req.resolve('effect'))
const { AiError, Prompt, Response, Skill } = await import(req.resolve('effect/ai'))
const { toCodecOpenAI } = await import(req.resolve('effect/ai/OpenAiStructuredOutput'))
const { toCodecAnthropic } = await import(req.resolve('effect/ai/AnthropicStructuredOutput'))

const expected = []
const account = S.String.check(
  S.makeFilter(s => /^[A-Z]+$/.test(s), { toJsonSchema: () => ({ pattern: '^[A-Z]+$' }) }),
  S.makeFilter(s => s.startsWith('A'), { toJsonSchema: () => ({ format: 'account' }) }),
  S.makeFilter(s => s.length % 2 === 0)
)
const source = S.Tuple([account, S.Boolean]).pipe(S.decodeTo(S.String, SchemaTransformation.transform({
  decode: ([id, active]) => (active ? '+' : '-') + id,
  encode: text => [text.slice(1), text.startsWith('+')]
})))
const exclusive = S.Struct({ value: S.Union([S.String, S.Literal('both'), S.Boolean], { mode: 'oneOf' }) })
function document(schema) {
  const d = S.toJsonSchemaDocument(S.toCodecJson(schema), {generateDescriptions:true,onExcessProperty:'error'})
  if (Object.keys(d.definitions).length) d.schema.$defs = d.definitions
  return JSON.stringify(d.schema)
}
const decode = [{0:'AB',1:true,extra:2},{0:'ABCD',1:false},{0:'Aa',1:true},{0:'BA',1:true},
  {0:'ABC',1:true},{0:'AB',1:'true'},{0:'AB'}]
const encode = ['+AB','-ABCD','+Aa','-BA','+ABC']
const choices = ['both','other',true,1].map(value => ({value}))
function checked(f, input) {
  try { return f(input) }
  catch (error) { if (S.isSchemaError(error)) return null; throw error }
}
for (const transform of [toCodecOpenAI,toCodecAnthropic]) {
  const {codec,jsonSchema} = transform(source)
  expected.push(jsonSchema)
  for (const raw of decode) expected.push(checked(S.decodeUnknownSync(codec),raw))
  for (const value of encode) expected.push(checked(S.encodeSync(codec),value))
  const union = transform(exclusive)
  expected.push(union.jsonSchema)
  for (const value of choices) {
    expected.push(checked(S.decodeUnknownSync(union.codec),value),checked(S.encodeSync(union.codec),value))
  }
}

// The same offsets have different range and width rules in ISO and mail dates.
const offsets = ['+0','-9','+00','-23','+24','-99','+123','-960','+2359','+2400','+2360','-9999',
  '+5:6','-00:01','+23:59','-24:00','+03:60','+99:59','+99:99','+:30','-:','+5:','+05: 30',
  '+005:45','+01000','+100:30','+596523:14','-596523:15','+596524:','+1193047:','-999999999:']
const separators = Array.from({length: 128}, (_,i) => String.fromCharCode(i)).filter(c => /[^a-z0-9\0]/i.test(c))
const dates = [
  '01 Jan 2000 GMT+0530', '2000-01-01 GMT-7', 'Nov 1994 GMT', 'Nov 6 PST', '6 Nov GMT',
  'Jan 1 1997 9:55:06 -0600', '1997 Jan 1', 'Mon Dec 25 13:15:02 GMT 1995',
  '10:30:45 Jan 1 2002', 'Jan 1 4:30 PM 1999', 'Nov 6 08:49:37 1994 GMT',
  '10:30 2024/01/02', '01 Jan 2000 12:00:00 GMT+05:30 (local)',
  'Thu, 01 Jan 1970 00:00:00 +0000','04 Dec 1995 00:12:00 -0700','Jan 1, 2020 10:11:12 EST',
  'December 17, 1995 03:24:00', '2020/2/29','2020-2-29','1/15/2024 10:00 PM',
  '2/29/2024 12:00 AM','09/04/89','31 Dec 1999 23:59:59 PST','1/15/2024 16:00 PM',
  'Fri, 01 Mar 2024 11:22:33 BAD','31/31/2024','2020','2024-02','2023-02-29',
  '2020-02-31T12:34:12Z','2000-01-01T10:00','2000-01-01t12:34z','2020-01-01T24:00:00Z',
  '2000-01-01T12:34:00+0530','2021-01-01 10:11:12','+010000-01-01','-000001-01-01',
  '2020-01-01T10:00:00.5','0000-01-01T00:00:00+01:00','2021-01-01T00:01:00.1234+01:00',
  '2024-02-29T23:59:59.1-01:30','2022-01-01T00:00-03:30','+275760-09-13T00:00:00.000Z',
  '+275760-09-13T00:00:00.001Z','-271821-04-20T00:00:00.000Z','2000-01-01T24:01',
  '2022-01-01T00:00+25:00','2000-13-01','2000-01-32','bad',null,
  'Nov 1994','Nov 6','2020.03.05','02.03.2004','Tue Nov 15 08:12:31 1994',
  'Thu Jan 1 1970 00:00:00 GMT+5','01 Jan 2001 12:00:00 +530','Jan 02 2020 5:6:7 GMT',
  '2020-02-29 12:00:00 GMT-7','(skip) 01 Jan 2000','01 (day (optional)) Jan 2001 GMT',
  '2001-01-01T04:5:06Z','2001-01-01T04:05:6Z','2001-01-01T04:05:06+5',
  '0','1','12','13','31','32','49','50','99','123','12/25','2024/2','2024-2','2024-13',
  'Sunday, 06-Nov-94 08:49:37 GMT','Mon Jan 01 2024 00:00:00 GMT+0530 (India Standard Time)',
  'Fri, 21 Nov 1997 9:55:06 -0600 (CST)','Jan 1, 2020 1:15 PM','Jan 1, 2020 GMT',
  '2000-01-01T1:00Z','2000-01-01 00:00:00 GMT'+' '.repeat(300)+'(comment)',
  '2024-02-29T23:59:59.999Z','2024-01-01 00:00:00 GMT-03:30', 'April 2021', 'Jan 1 2024 25:00',
  ...offsets.flatMap(offset => ['2001-02-03T04:05','2001/2/3 04:05 ','3 Feb 2001 GMT'].map(date => date+offset)),
  ...separators.map(sep => ['2001','2','3'].join(sep)),
  ...['\u00a0','\u0085','\u1680','\u2003','\u2028','\u2029','\u202f','\u205f','\u3000','\ufeff']
    .map(sep => ['3','Feb','2001','04:05','PST'].join(sep)),
  ...['UTC','UT','Z','GMT','PST','PDT','MST','MDT','CST','CDT','EST','EDT','CET','UTCx','GMT+02 PST',
      'PST+0400','PST GMT+03:30','GMT+01:30-07','AM','PM','PM-0500','(GMT-9)','(PST (EDT)) GMT']
    .map(zone => 'Dec 31 1999 11:30 '+zone),
  ...['4:','4::','4::5','4:.5','4:5:','4:5:6:7','4:5:6:999','4:5:6:1000','4:005:006','4: 5: 6',
      '4:05.05','4:05.5','4:5:6.','4:5:6.001234567890','4:5:6.4EST','4:05(comment)','4:05/','4:05,',
      '4:05Z','4:05GMT','4:05 PM','0:00 PM','12:00 AM','13:00 AM','24:00:00.0001','25:','04:60','04:59:60']
    .map(time => '2001/02/03 '+time),
  // These hit the host zone only if the UTC suffix is absent or unreadable.
  '2011/03/27 02:30 (','2010/10/31 02:30 (','2014/10/26 01:30 (','2011/03/27 02:30 (GMT)',
  '2024/03/10 02:30 (','2024/11/03 01:30 (','2020/2/3 11:00 (GMT-4','2020/2/3 11:00\0',
  '2020-01-01T10:00\0','2.-3.-2000','-000000-01-01','2016/2/3 05:00 Jan_utc','2020 01 01 Jan]',
  '0000','0000Z','0001-01-01Z','0012-02-03','0012-02-03 Z','0099-02-03Z','0000-1-1','0000-00-01',
  '0001-13-01','-000000','-000000-01-01Z','-000001-01-01Z','+000001-02-03Z','-000001-1-2 GMT',
  'Jan 1 2 3','Jan 1 Feb 2000','6 NovemXYZ 94','Mon12 Jan 2000','Mon,12 Jan 2000',
  'GMT12 Jan 2000','Jan12 2000','2020--01-02','2020-01--02','2020-01-02-','2020/1/2-',
  '1..2...2003','1/2-2003','1(ignored)2,2003','1(ignored)2,2003 GMT (unfinished',
  '2001-02-03\0extra','2001/02/03 PST\0 UTC','2001-02-03T04:05Z\0extra',
  '0000000000000000000000002001/2/3','2001-02-03T04:05:06.001234567890',
  '2001-02-03T24:00:00.0001Z','2001-02-03T24:00:00.0000000000Z','2001-02-03T04:05Z ',
  '2001-02-03T04:05+00:00Z','2001-02-03T04:05-03:30','2001-02-03T04:05 (GMT)',
  '+275760-09-13T23:59:00+23:59','+275760-09-13T23:59:00.001+23:59',
  '-271821-04-19T23:59:00-00:01','-271821-04-19T23:58:59.999-00:01',
  '275760/9/14 GMT+24','275760/9/14 GMT+2359','-271821-04-19 GMT-24','-271821-04-19 GMT-2359'
].map(timestamp => ({type:'response-metadata',timestamp}))
const parts = Response.AllParts()
for (const part of dates) {
  const value = checked(S.decodeUnknownSync(parts),part)
  expected.push(value && S.encodeSync(parts)(value))
}

const reason = S.toCodecJson(AiError.AiErrorReason)
const resets = ['2001!02@03', 'Jan 1 2001 12:00 -9960', '2001-02-03T04:05+24:00', '2001--02--03']
  .map(resetAt => ({_tag:'QuotaExhaustedError',resetAt}))
for (const reset of resets) {
  const value = checked(S.decodeUnknownSync(reason),reset)
  expected.push(value && S.encodeSync(reason)(value))
}
const headers = [
  'description: Read\nvalues: [one: 1, "two":2, three: [a,b], 4: no, empty:]',
  'description: Read\nopts: {verbose, color: true, "size", missing:, other: [read: yes]}',
  'description: Read\nopts: {a:1}', 'description: Read\nopts: {!!str x: 2}',
  'description: Read\nopts: {a, a: true}', 'description: Read\nvalues: [url, https://example.com/a:b]',
  'description: Read\nvalues: [first\n  second, next\n\n  paragraph, {nested: long\n  line}]',
  'description: Read\nvalues: [a: &v {a: 1}, <<: *v, "b": *v]',
  'description: Read\nvalues: [!!str a: 2]', 'description: Read\nvalues: [a\n  b: 2]',
  'description: Read\nopts: {TRUE: yes, 0x11: hex, null: empty, "null": string, 01: first}',
  'description: Read\nopts: {TRUE: yes, true: no}',
  'description:\n  |-\n    body', 'description: |2-\n    indented\n  end', 'description: >-2\n  first\n  next\n    code\n  last',
  'description: |+2\n  keep\n\nlicense: MIT','description: |0\n  no','description: |22\n  no',
  'description: |2\n no', 'description: |\n    \n  bad', 'description:\n  plain\n  continued',
  'description:\n  "quoted"', 'description: Read\nitems:\n  [a,b]', 'description: Read\n... # end',
  'description: Read\n...\nname: duplicate', 'description: Read\n? explicit: bad',
  'description: &title !!str 0x10\nlicense: *title\nmetadata: {version: !!str 001}',
  'description: Read\nbase: &b {a: 1, b: 2}\ncopy: {<<: *b, b: 3}',
  'description: &description |-\n  This is\n  a test.\nlicense: *description',
  'description: Read\nvalues: &v !!seq [!!int "42", !!bool TRUE, !!float .5, !!null ~, !!float -.Inf]\ncopy: *v'
].map(header => 'name: read\n'+header)
headers.push('%YAML 1.2\n--- # begin\nname: read\ndescription: Read\n...',
  '%YAML 1.2\n--- {name: read, description: Read}', '%YAML 1.1\n--- # bad\nname: read\ndescription: Read',
  '%YAML 1.2\nname: read\ndescription: Read','%TAG x\n--- # invalid\nname: read\ndescription: Read')
const skills = headers.map(header => '---\n'+header+'\n---\n\nRun')
for (const markdown of skills) {
  const result = await Effect.runPromise(Effect.result(Skill.fromFiles({'SKILL.md':markdown})))
  expected.push(result._tag === 'Failure' ? null : Skill.toFiles(result.success)['SKILL.md'])
}

const history = Prompt.make('keep')
expected.push(Prompt.make(history) === history, Prompt.make('keep') === history,
  Prompt.concat(history, 'more') === history, Prompt.make(Prompt.empty) === Prompt.empty)
const messages = [{role:'system',content:[]},{role:'unknown'},{role:'assistant'},
  {role:'assistant',options:[],content:[{type:'text',text:4},{type:'reasoning',text:null},{}]},
  {role:'user',content:[{type:'file',data:{_tag:'URL',href:'bad'},mediaType:0,fileName:false}]},
  {role:'tool',content:[{type:'tool-result',id:'a',name:2,isFailure:1,result:{},modelOutput:[{type:'text',text:false}]}]},
  {role:'assistant',content:[{type:'tool-result',modelOutput:'bad',providerExecuted:5}]},
  {role:'tool',content:[{type:'tool-approval-response',reason:false,approved:true}]}]
assert.throws(() => Prompt.make(new Set(messages)), error => {
  const leaves = [], groups = []
  function visit(issue,path) {
    if (issue._tag === 'Pointer') return visit(issue.issue,[...path,...issue.path])
    if (issue.issue) return visit(issue.issue,path)
    if (issue.issues?.length) {
      const firstGroup = groups.length, firstLeaf = leaves.length
      for (const child of issue.issues) visit(child,path)
      groups.push([issue._tag,firstGroup,firstLeaf,leaves.length])
    } else leaves.push(['$'+path.map(k => typeof k === 'number' ? '['+k+']' : '.'+k).join(''),issue._tag])
  }
  visit(error.issue,[])
  expected.push(leaves,groups)
  return true
})
const fixture = {source:document(source),exclusive:document(exclusive),decode:decode.map(v=>JSON.stringify(v)),encode,
  choices:choices.map(v=>JSON.stringify(v)),dates,resets:resets.map(v=>JSON.stringify(v)),skills,messages:messages.map(v=>JSON.stringify(v))}
const run = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','libs/ai/tests/output_contracts.derp',
    ...['ai','http_client','websocket','tls','compress','persistence'].flatMap(lib=>['-I','libs/'+lib]),
    '--filter','effect_ai_output_contracts'],
  {encoding:'utf8',env:{...process.env,DERP_AI_OUTPUT_CONTRACTS:JSON.stringify(fixture),DERP_TARGET_DIR:'target/ai-output-contracts-miri'}})
assert.equal(run.status,0,run.stdout+run.stderr)
assert.match(run.stdout,/^PASS effect_ai_output_contracts$/m)
const actual = JSON.parse(run.stdout.split(/\r?\n/).find(line => line.startsWith('[')))
assert.equal(actual.length,expected.length)
for (const [i,value] of actual.entries()) {
  if (!isDeepStrictEqual(value,expected[i])) console.error(JSON.stringify({
    i,input:i<44?'codec':dates[i-44]??resets[i-44-dates.length]??skills[i-44-dates.length-resets.length]??'prompt',value,expected:expected[i]
  }))
}
assert.deepEqual(actual,expected)
console.log('PASS',expected.length,'comparisons including',dates.length,'response timestamps and',resets.length,'quota reset dates')
