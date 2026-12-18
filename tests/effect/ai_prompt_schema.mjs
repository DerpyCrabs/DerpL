import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'

const args = process.argv.slice(2)
const dir = args.find(s => s !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Schema, Effect, Stream } = await import(req.resolve('effect'))
const { Chat, LanguageModel, Prompt: P, Response: R, Tool, Toolkit } = await import(req.resolve('effect/ai'))
const opts = { service: { trace: ['a', null], retry: true }, optional: null }
const plain = { type: 'text', text: 'hello', extra: 3 }
const config = { ...plain, options: opts }
const media = { type: 'file', mediaType: 'image/png', data: 'YWJj' }
const binary = { ...media, data: { _tag: 'Uint8Array', base64: 'AEJ=\n', unused: 99 }, fileName: '' }
const url = { ...media, data: { _tag: 'URL', href: 'HTTPS://Example.Org:443/a/../x y' }, fileName: 'img.png' }
const thought = { type: 'reasoning', text: 'think' }
const call = { type: 'tool-call', name: 'read', id: 'a', params: { x: 1 } }
const result = { type: 'tool-result', id: 'a', name: 'read', result: ['x', null], isFailure: false }
const request = { type: 'tool-approval-request', approvalId: 'aa', toolCallId: 'a' }
const decision = { type: 'tool-approval-response', approvalId: 'aa', approved: false }
const nested = { ...result, modelOutput: [plain, config, media, binary, url] }
const urls = [
  'file:///./C|/x/..', 'file:///a/../d|/../x', 'file:/../../C|/foo', 'file:////A|/', 'file://C|?q',
  'http://user@a@host/', 'http://name:@host/', 'http://:@host/', 'https://host@/',
  'http://[::ffff:192.0.2.128]:000080/a', 'https://[::ffff:192.0.00.1]/', 'foo:/.//foo',
  'https://x/.%2E//a', 'http://host:0000000000000000000000000000081/', 'https://x/a%2Fb?p=<>#x y',
  'https://bücher.example/a', 'https://bu\u0308cher.example/a', 'https://%62%C3%BCcher.example/a',
  'https://例え。テスト/a', 'https://☃.net', 'http://%F0%9F%8C%8D.test/', 'http://𠮷/abc',
  'https://İ.ẞ.K.ß/', 'https://각.각/', 'https://mañana.παράδειγμα/', 'https://ab\u00adcd/',
  'https://x.א/', 'https://א1/', 'https://س_ب/', 'https://क्\u200dष/', 'https://م\u200cث/',
  'https://אa/', 'https://aא/', 'https://א-/', 'https://ا١2/', 'https://x.١/',
  'https://a\u200cb/', 'https://\u0301a/', 'https://\u0378/', 'https://\ufffd/',
  'https://xn--é/', 'https://xn--a.é/', 'https://xn--bcher-kva.é/', 'https://xn--a/',
  'https://%2f/', 'https://%40/', 'https://%3A/', 'https://%FF/', 'https://a%2/', 'https://%23/',
  'https://a%2eb/', 'https://x%00/', 'https://%C0%AE/', 'https://\u00ad/',
  'http://123.7.0x1/', 'http://0256.1/', 'http://0x/', 'http://09/', 'http://0xFFFFFFFF/',
  'http://1.2.3.4./', 'http://1.2.3.4.../', 'http://1.2.3.4.5/', 'http://1.16777216/',
  'http://4294967296/', 'http://a.1/', 'http://1.0xfg/', 'https://１．０１７７/',
  'h\tt\nPs://exa\rmple.org/p\nq', 'file://%6cocalhost/a', 'file://C:/foo', 'file:c|/../x',
  'file:C:\\path\\file', 'file://127.1/a', 'thing://ho\\st/a', 'custom:/a/..//foo', 'data:foo  ?t',
  'HTTPS://Sample.Test:443', 'http://EXAMPLE.test:80/./x/a/../b c?q=x y#z',
  'https://[2001:0DB8:0:0:0:0:1:2]:444/a/%2e%2e/', 'https://[::1]:443/a',
  'https://[invalid]/', 'https://[1.2.3.4]/', 'http://host:65536/', 'https://bad host/',
  'mailto:Foo Bar?q=a b#<>','foo://Example.Com','file:///tmp/a b','file://localhost/a b',
  'https://Foo:Bar@Example.COM:0/../a%20b[^]{}|`?x=\'y\'#az`', 'https:example.com',
  'https:/example.com/a','data:text/plain,a b','https://Example.com/foo/../..',
  '  https://Example.org:443/a b  ', 'wss://Example.com:443/a', 'ftp://Example.COM:21/a',
  'http://EXAMPLE.com/a\\b/./x', 'https://x/?a=b c#d e', 'relative', 'https://', 'http:'
]
const acceptedParts = [
  plain, config, thought, media, binary, url,
  { ...media, data: 'literal', mediaType: '', fileName: '' },
  call, { ...call, params: null, providerExecuted: true }, result, nested,
  { ...result, providerExecuted: true, isFailure: true, result: { code: 4 }, modelOutput: [] },
  request, decision, { ...decision, approved: true, reason: '' }
]
const parts = [...acceptedParts, ...urls.map(href => ({ ...media, data: { _tag: 'URL', href } })), ...acceptedParts.map(p => ({ ...p, options: opts, undeclared: 42 })),
  { ...plain, '~effect/ai/Prompt/Part': true }, { ...plain, '~effect/ai/Prompt/Part': '~effect/ai/Prompt/Part' },
  {}, { type: 'text' }, { ...plain, options: [] }, { ...plain, text: false },
  { ...media, data: { _tag: 'Unknown' } }, { ...media, data: { _tag: 'URL', href: 'bad' } },
  { ...binary, data: { _tag: 'Uint8Array', base64: '?' } }, { ...media, fileName: null },
  { ...request, toolCallId: 1 }, { ...decision, reason: null }, { ...decision, approved: 0 },
  { ...call, providerExecuted: null }, { ...result, modelOutput: [thought] },
  { ...result, modelOutput: [result] }, { ...result, modelOutput: null }, { ...result, isFailure: 1 }]
const body = [plain, thought, media, call, result, request, decision]
const messages = ['system','user','assistant','tool','unknown'].flatMap(role =>
  ['', 'hello', [], [plain], [config], [url], [binary], [plain, config], ...body.map(p => [p]), null, 2]
    .map(content => ({ role, content, unknown: true })))
messages.push(...[{ role: 'assistant', content: [call, request] }, { role: 'tool', content: [decision, nested] },
  { role: 'user', content: [plain] }, { role: 'system', content: 'a' }].map(m => ({ ...m, options: opts })),
  { role: 'user', content: 'hello', options: false },
  { role: 'assistant', content: '', '~effect/ai/Prompt/Message': 1 },
  { role: 'user', content: 'brand', '~effect/ai/Prompt/Message': '~effect/ai/Prompt/Message' })
const batches = [[],...parts.map(part => [{role:'system',content:'prefix'},{role:'assistant',content:[part]}]),
  ...parts.map(part => [{role:'assistant',content:[plain,part]}])]
const output = [[], [plain], [binary, plain, url, media], [thought], [result], [plain, plain]]
const decode = schema => Schema.decodeUnknownOption(schema)
const encode = schema => Schema.encodeSync(schema)
const expected = []
const accepted = []
for (const part of parts) {
  for (const schema of [P.Part, P.UserMessagePart, P.AssistantMessagePart, P.ToolMessagePart]) {
    const value = decode(schema)(part)
    expected.push(value._tag === 'Some' ? encode(schema)(value.value) : null)
  }
}
for (const message of messages) {
  const value = decode(P.Message)(message)
  if (value._tag === 'None') { expected.push(null); continue }
  const msg = value.value
  expected.push([encode(P.Message)(msg), ...(msg.role === 'system' ? [msg.content] : msg.content.map(p => encode(P.Part)(p)))])
  accepted.push(message)
}
for (const parts of output) {
  const result = decode(Schema.Array(P.ToolModelOutputPart))(parts)
  expected.push(result._tag === 'Some' ? P.toolModelOutputToText(result.value) : null)
}
for (const content of batches) {
  const value = decode(P.Prompt)({content})
  expected.push(value._tag === 'Some' ? encode(P.Prompt)(value.value) : null)
}
const source = P.make(accepted)
const joined = P.concat(P.setSystem(P.appendSystem(P.prependSystem(source, 'first '), ' last'), 'replace'), source)
expected.push(encode(P.Prompt)(P.make(source)), encode(P.Prompt)(joined))
const user = {role:'user', content:'question'}
const assistant = {role:'assistant', content:[{type:'text', text:'yes'}]}
const history = P.make([user,assistant,user].values())
const copy = P.make(history)
expected.push(copy.content[0] === history.content[0],encode(P.Prompt)(copy))
for (const fail of [false,true]) {
  const interruption = new Error('source')
  let reads = 0
  function* stream() {
    for (const msg of [user,{},assistant,{role:'tool',content:'bad'},user]) {
      reads++
      yield msg
    }
    if (fail) throw interruption
  }
  assert.throws(() => P.make(stream()), error => {
    expected.push(error === interruption,reads)
    return true
  })
}
expected.push(Object.keys(copy.content[0]).find(k => k.startsWith('~effect/')),
  Object.keys(copy.content[0].content[0]).find(k => k.startsWith('~effect/')))
// Construct the portable values directly. These payloads intentionally include
// things a live chat cannot execute (array parameters and a provider failure).
const values = [true, null, 3]
const override = [plain, config, binary, url]
const modelOutput = Schema.decodeUnknownSync(Schema.Array(P.ToolModelOutputPart))(override)
const txt = P.textPart({ text: 'hello' })
const typed = P.fromMessages([
  P.systemMessage({ content: 'hello', options: opts }),
  P.userMessage({ content: [txt], options: opts }),
  P.userMessage({ content: [
    txt, P.filePart({ mediaType: 'custom', fileName: '', data: new Uint8Array([0,128,255,1]), options: opts }),
    P.filePart({ mediaType: 'x', data: new URL('HTTPS://ExAmple.COM:443/a/../x y') })
  ] }),
  P.assistantMessage({ content: [
    P.reasoningPart({ text: '', options: opts }),
    P.toolCallPart({ id: '', name: 'custom', params: values, providerExecuted: true }),
    P.toolResultPart({ id: '', name: 'custom', result: values, isFailure: true, modelOutput, providerExecuted: true, options: opts }),
    P.toolApprovalRequestPart({ approvalId: 'a', toolCallId: '', options: opts })
  ], options: opts }),
  P.toolMessage({ content: [
    P.toolApprovalResponsePart({ approvalId: 'a', approved: false, reason: '', options: opts }),
    P.toolApprovalResponsePart({ approvalId: 'b', approved: true }),
    P.makePart('tool-result', { id: 'local', name: 'custom', result: values, isFailure: false, providerExecuted: false })
  ], options: opts }),
  P.makeMessage('tool', { content: [] })
])
const emitPrompt = prompt => expected.push(encode(P.Prompt)(prompt))
emitPrompt(typed)
emitPrompt(P.concat(typed, 'tail'))
emitPrompt(P.concat(typed, typed))
const base = P.make('question')
const late = P.concat(base, P.appendSystem(base, 'last'))
for (const input of [base, late, P.concat(late, [{role:'system',content:'other'}])]) {
  emitPrompt(P.prependSystem(input, 'first'))
  emitPrompt(P.appendSystem(input, 'end'))
  emitPrompt(P.setSystem(input, 'only'))
}
const markers = [null, 1, [], {}, ...['', '/Message', '/Part'].flatMap(suffix =>
  [false, null, 0, 'bad', '~effect/ai/Prompt' + suffix].map(value => ({ ['~effect/ai/Prompt' + suffix]: value })))]
for (const obj of markers) expected.push(P.isPrompt(obj), P.isMessage(obj), P.isPart(obj))
const makeResult = (id, name, changes = {}) => R.toolResultPart({
  id, name, result: values, encodedResult: values, preliminary: false, isFailure: false, providerExecuted: false, ...changes
})
const batch = [
  R.makePart('text-start',{ id:'x', metadata:opts }),
  R.makePart('reasoning-start',{ id:'x' }),
  R.makePart('text-delta',{ id:'x', delta:'answer' }),
  makeResult('p','prior',{ modelOutput, encodedResult:opts }),
  makeResult('c','custom',{ isFailure:true, metadata:opts, encodedResult:override }),
  R.toolCallPart({ id:'c', name:'custom', params:values, providerExecuted:false }),
  R.toolApprovalRequestPart({ approvalId:'a', toolCallId:'c', metadata:opts }),
  makeResult('h','host',{ providerExecuted:true, encodedResult:opts }),
  makeResult('d','skip',{ preliminary:true }),
  R.makePart('error',{ error:values })
]
const original = batch.map(part => part.type === 'tool-result' ? { ...part, encodedResult:part.result } : part)
for (const results of [original,batch]) {
  expected.push(encode(Schema.Array(R.StreamPart()))(results))
  emitPrompt(P.fromResponseParts(results))
}
const stamps = [
  'Sun, 06 Nov 1994 08:49:37 GMT', 'Thu, 01 Jan 1970 00:00:00 +0000', '04 Dec 1995 00:12:00 -0700',
  'Jan 1, 2020 10:11:12 EST', 'December 17, 1995 03:24:00', '2020/2/29', '2020-2-29',
  '1/15/2024 10:00 PM', '2/29/2024 12:00 AM', '09/04/89', '31 Dec 1999 23:59:59 PST',
  '1/15/2024 16:00 PM', 'Fri, 01 Mar 2024 11:22:33 BAD', '31/31/2024','2020', '2024-02', '2023-02-29', '2020-02-31T12:34:12Z', '2000-01-01T10:00',
  '2000-01-01t12:34z', '2020-01-01T24:00:00Z', '2000-01-01T12:34:00+0530', '2021-01-01 10:11:12',
  '+010000-01-01', '-000001-01-01', '2020-01-01T10:00:00.5', '0000-01-01T00:00:00+01:00',
  '2021-01-01T00:01:00.1234+01:00', '2024-02-29T23:59:59.1-01:30', '2022-01-01T00:00-03:30',
  '+275760-09-13T00:00:00.000Z', '+275760-09-13T00:00:00.001Z', '-271821-04-20T00:00:00.000Z',
  '2000-01-01T24:01', '2022-01-01T00:00+25:00', '2000-13-01', '2000-01-32', 'bad', null]
const wire = [...stamps.map(timestamp => ({ type:'response-metadata', timestamp, modelId:'m' })),
  ...urls.map(url => ({ type:'source', sourceType:'url', id:'s', title:'spec', url }))]
const kit = Toolkit.make(
  Tool.make('lookup',{ parameters: Schema.Struct({ id: Schema.Int }), success: Schema.String, failure: Schema.Boolean }),
  Tool.make('flag',{ parameters: Schema.Boolean, success: Schema.Int, failure: Schema.String })
)
const tools = ['lookup','flag','missing'].flatMap(name => [
  ...[{id:3, extra:7}, false, {id:'3'}].map(params => ({...call, name, params})),
  ...[false,true].flatMap(isFailure => [false,'ok',7].map(value => ({...result, name, result:value, isFailure})))
])
for (const [rows,schemas] of [[wire,[R.AllParts(),R.Part(),R.StreamPart()]],[tools,[R.AllParts(kit),R.Part(kit),R.StreamPart(kit)]]]) {
  for (const row of rows) for (const schema of schemas) {
    const part = decode(schema)(row)
    expected.push(part._tag === 'Some' ? encode(schema)(part.value) : null)
  }
}
const citations = urls.map(url => ({ type:'url_citation',url,title:'spec',start_index:0,end_index:1 }))
for (const {url} of citations) {
  const part = decode(R.UrlSourcePart)({ type:'source', sourceType:'url', id:'1', title:'spec',url })
  expected.push(part._tag === 'Some' ? part.value.url.href : null)
}
const attachment = P.make([{role:'user', content:[{...media, data:new URL('HTTPS://BÜCHER.Example:443/a/../b c')}]}])
const chat = await Effect.runPromise(Chat.fromPrompt(attachment))
const reopened = await Effect.runPromise(Chat.fromExport(await Effect.runPromise(chat.export)))
expected.push(await Effect.runPromise(reopened.export))
const { Persistence } = await import(req.resolve('effect/persistence'))
const mcp = { name:'read',arguments:{key:7},server_label:'docs' }
const proposal = { type:'mcp_approval_request',id:'proposal',approval_request_id:'ask',...mcp }
const cases = []
for (const [prefix,name,id,params,value,callMeta,resultMeta] of [
  ['openai','OpenAiMcp','done',mcp.arguments,{type:'mcp_call',...mcp,output:'ok'}, {},{openai:{itemId:'done'}}],
  ['claude','AnthropicWebSearch','srvtoolu_search',{query:'topic'},[],{},{}],
  ['google','GoogleCodeExecution','#code-1',{language:'PYTHON',code:'print(2)'},{outcome:'OUTCOME_OK',output:'2'},{google:{thoughtSignature:'sig'}},{}]
]) {
  const part = R.toolCallPart({id,name,params,providerExecuted:true,metadata:callMeta})
  cases.push([prefix+'-call',[part]])
  cases.push([prefix+'-result',[part,makeResult(id,name,{providerExecuted:true,result:value,encodedResult:value,metadata:resultMeta})]])
}
cases.push(['proposal',[
  R.toolCallPart({ id:'proposal',name:'OpenAiMcp',params:mcp.arguments,providerExecuted:true }),
  R.toolApprovalRequestPart({ approvalId:'ask',toolCallId:'proposal' })
]])
function unlabel(history) {
  const ids = history.content.map(m => m.options[Chat.Persistence.key]?.messageId)
  assert.ok(ids[0] && ids.length === 2 && ids[0] === ids[1])
  for (const message of history.content) delete message.options[Chat.Persistence.key]
  return history
}
const {missing,histories} = await Effect.runPromise(Effect.gen(function*() {
  const sessions = yield* Chat.makePersisted({storeId:'hosted'})
  yield* sessions.getOrCreate('expired',{timeToLive:0})
  const missing = []
  for (const key of ['missing/key','expired']) {
    const error = yield* Effect.flip(sessions.get(key))
    assert.ok(error instanceof Chat.ChatNotFoundError)
    missing.push(error.chatId)
  }
  const histories = []
  for (const [key,parts] of cases) {
    const session = yield* sessions.getOrCreate(key)
    const source = session.streamText({prompt:key})
    const seen = yield* Stream.runCollect(source.pipe(Stream.take(parts.length))).pipe(
      Effect.provideService(LanguageModel.LanguageModel,{
        streamText: () => Stream.fromIterable(parts).pipe(Stream.rechunk(1), Stream.concat(Stream.never))
      }))
    assert.equal(Array.from(seen).length,parts.length)
    const restored = yield* sessions.get(key)
    const actual = yield* restored.export
    const copy = yield* Chat.fromJson(yield* restored.exportJson)
    assert.deepEqual(yield* copy.export,actual)
    histories.push(unlabel(actual))
  }
  return {missing,histories}
}).pipe(Effect.provide(Persistence.layerBackingMemory),Effect.timeout(5000)))
const miri = args.includes('--miri')
const child = spawnSync(process.env.DERP || 'bin/derp', miri
  ? ['miri','--test','libs/ai/derp.toml','--filter','effect_ai_prompt_schema']
  : ['test','libs/ai','--filter','effect_ai_prompt_schema','--sanitize','--target-dir','target/ai-prompt-schema'],
  { encoding:'utf8', env: { ...process.env, DERP_AI_SCHEMA_PROMPT: JSON.stringify({ parts,messages,accepted,output,batches,opts,values,media:override,markers,wire,tools,citations }) } })
if (child.status !== 0) throw new Error((child.stdout || '').split('\n').filter(line => !line.startsWith('[')).join('\n') + (child.stderr || child.error))
const trace = JSON.parse(child.stdout.split(/\r?\n/).find(s => s.startsWith('[')))
const reference = JSON.parse(JSON.stringify(expected))
assert.equal(trace.length, reference.length)
for (const [i, value] of reference.entries()) assert.deepEqual(trace[i], value, 'prompt schema case ' + i + ': ' + JSON.stringify(value))
console.log('PASS', trace.length, 'prompt schema comparisons including', accepted.length, 'messages')
const outputRows = prefix => child.stdout.split(/\r?\n/).filter(s => s.startsWith(prefix)).map(s => s.slice(prefix.length))
assert.deepEqual(outputRows('missing-id '),[...missing,...missing])
const saved = outputRows('hosted-cut ')
assert.equal(saved.length,2*cases.length)
for (const [i,row] of saved.entries()) {
  const history = JSON.parse(row)
  const copy = await Effect.runPromise(Chat.fromExport(history))
  assert.deepEqual(await Effect.runPromise(copy.export),history)
  const index = i % cases.length
  if (cases[index][0] === 'proposal') {
    const [call,request] = history.content[1].content
    assert.match(call.id,/^mcp_\d+_proposal$/)
    assert.equal(request.toolCallId,call.id)
    assert.deepEqual(JSON.parse(request.options.openai.mcpRequest),proposal)
    call.id = request.toolCallId = 'proposal'
    request.options = {}
  }
  assert.deepEqual(unlabel(history),histories[index],cases[index][0])
}
console.log('PASS',saved.length,'interrupted hosted restores and',missing.length*2,'lookup errors')
