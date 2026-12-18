import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Schema, Layer, ErrorReporter, Exit, Stream } = await import(req.resolve('effect'))
const { HttpServer, HttpRouter, HttpServerRespondable, HttpServerResponse } = await import(req.resolve('effect/http'))
const {
  HttpApi, HttpApiGroup, HttpApiEndpoint, HttpApiSchema, HttpApiBuilder, HttpApiMiddleware, HttpApiError, OpenApi
} = await import(req.resolve('effect/http-api'))

const create = HttpApiEndpoint.post('create', '/item', {
  payload: Schema.Struct({ x: Schema.Int }),
  success: Schema.Struct({ n: Schema.Int }),
  error: Schema.Struct({ id: Schema.Int }).pipe(HttpApiSchema.status(409))
})
const api = HttpApi.make('Shop').add(HttpApiGroup.make('shop').add(create))
  .middleware(HttpApiMiddleware.ProblemDetails)
const shop = HttpApiBuilder.group(api, 'shop', handlers =>
  handlers.handle('create', ({ payload }) => payload.x === 0
    ? Effect.fail({ id: 8 })
    : Effect.succeed({ n: 'invalid' })))
const expected = []
for (const includeDetails of [false, true]) {
  const reported = []
  const problems = HttpApiMiddleware.layerProblemDetails({ includeDetails })
  const reporter = ErrorReporter.layer([ErrorReporter.make(({ error }) => reported.push(error.kind ?? error.id))])
  const server = HttpRouter.toWebHandler(HttpApiBuilder.layer(api).pipe(
    Layer.provide([shop.pipe(Layer.provide(problems)), HttpServer.layerServices, problems]), Layer.provideMerge(reporter)
  ), { disableLogger: true })
  try {
    for (const payload of [{ x: false }, { other: 2 }, { x: 0 }, { x: 1 }]) {
      const { x } = payload
      const reply = await server.handler(new Request('http://localhost/item', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
      }))
      const body = await reply.json()
      if (x === 0) {
        assert.deepEqual(body, { id: 8 })
        expected.push(reply.status + ' conflict')
      } else {
        assert.equal(body.status, reply.status)
        if (x !== 1) assert.equal(body.detail, 'Request validation failed')
        else assert.equal(body.detail, undefined)
        if (x !== 1 && includeDetails) assert.deepEqual(body.errors.map(e => e.path), [['payload', 'x']])
        else assert.equal(body.errors, undefined)
        expected.push(reply.status + ' ' + (body.errors ? body.errors[0].path.join('.') + ' ' + body.errors[0].message : 'hidden'))
      }
    }
    assert.deepEqual(reported, [8, 'Body'])
  } finally { await server.dispose() }
}
class Credit extends HttpApiError.Problem()('Overdrawn', {
  type: 'urn:credit', title: 'No credit', status: 409
}, {
  detail: Schema.String, instance: Schema.Boolean,
  'account.name': Schema.String.annotate({ description: 'Billing account' }), retry: Schema.optionalKey(Schema.Boolean)
}, {
  description: 'Insufficient balance', identifier: 'CreditFailure',
  httpApiStatus: 422, '~httpApiEncoding': { _tag: 'Json', contentType: 'application/vnd.credit+json' }
}) {}
class Paused extends HttpApiError.Problem()('Paused', {
  type: 'urn:paused', title: 'Paused', status: 422
}, {}, { '~httpApiEncoding': { _tag: 'Json', contentType: 'application/vnd.credit+json' } }) {}
const creditData = { type: 'urn:credit', status: 503, title: {}, detail: 'low', instance: true, 'account.name': 'A', extra: 2 }
const credit = Schema.decodeUnknownSync(Credit)(creditData)
assert.throws(() => Schema.decodeUnknownSync(Credit)(creditData, { onExcessProperty:'error' }))
const problems = [
  [Credit, creditData],
  [Credit, { type: 'urn:credit', detail: '', instance: false, 'account.name':'A', retry: true }],
  [Credit, { type: 'urn:credit', instance: false, 'account.name':'A' }],
  [Credit, { type: 'urn:credit', detail: '', instance: 1, 'account.name':'A' }],
  [Credit, { type: 'urn:credit', detail: '', instance: true, 'account.name':2 }],
  [Paused, { type: 'urn:paused', detail: 33, instance: [] }],
  [Paused, { type: 'urn:other' }],
  [Paused, {}],
  [HttpApiError.BadRequestProblem, { type:'about:blank', errors:[{path:['payload','rows',1],message:'Missing key'}] }],
  [HttpApiError.BadRequestProblem, { type:'about:blank', errors:null }],
  [HttpApiError.BadRequestProblem, { type:'about:blank', errors:[{path:[false],message:'x'}] }],
  [HttpApiError.InternalServerErrorProblem, { type:'about:blank', errors:[], status:400 }]
].map(([schema, body]) => {
  const decoded = Schema.decodeUnknownOption(schema)(body)
  if (decoded._tag === 'None') return null
  const e = decoded.value
  return { tag:e._tag, message:e.message, ignored:e[ErrorReporter.ignore], body:Schema.encodeSync(schema)(e) }
})
const { HttpApiSchemaError: Failure, HttpApiPayloadTooLarge: TooLarge,
  HttpApiSchemaErrorTypeId: schemaId, HttpApiPayloadTooLargeTypeId: limitId } = HttpApiError
const guards = ['_tag',schemaId,limitId].flatMap(key => [Failure.is({[key]:null}), TooLarge.is({[key]:null})])
const cause = Effect.runSync(Effect.flip(Schema.decodeUnknownEffect(Schema.Int)(false)))
const wrapped = ['Params','Headers','Query','Payload','Body','ResponseHeaders'].map(kind => {
  const exit = Failure.wrap(kind,Effect.fail(cause))
  assert(Exit.isExit(exit))
  const error = Effect.runSync(Effect.flip(exit))
  assert.equal(error.cause,cause)
  return error
})
assert.equal(Effect.runSync(Failure.wrap('Payload', Effect.succeed(7))),7)
const pending = Failure.wrap('Body',Effect.suspend(() => Effect.fail(cause)))
assert(!Exit.isExit(pending))
assert.equal(Effect.runSync(Effect.flip(pending)).kind,'Body')
const direct = [...wrapped,new TooLarge({limit:'maxBytes',size:32}),new TooLarge({limit:'maxElementBytes',size:8})]
const errors = direct.map(e => ({
  id: e[Failure.is(e) ? schemaId : limitId], name:e.name, message:e.message, ignored:e[ErrorReporter.ignore],
  schema:Failure.is(e), limit:TooLarge.is(e), kind:e.kind ?? e.limit, ...(TooLarge.is(e) && {size:e.size})
}))
const reply = async response => {
  const data = await response.text()
  return { status:response.status, media:response.headers.get('content-type') ?? '', body:data === '' ? null : JSON.parse(data) }
}
const wire = []
for (const value of [...direct,credit]) {
  const response = Effect.runSync(value[HttpServerRespondable.symbol]())
  wire.push(await reply(HttpServerResponse.toWeb(response)))
}
const contracts = HttpApi.make('Test').add(HttpApiGroup.make('shop').add(
  HttpApiEndpoint.get('credit','/credit',{ error:[Credit,Paused] }),
  HttpApiEndpoint.post('input','/input/:id',{
    params:{id:Schema.Int},headers:{'x-on':Schema.Boolean},query:{rev:Schema.Int},
    payload:Schema.Struct({'items.v1':Schema.Array(Schema.Int)}),error:HttpApiError.NotFoundNoContent
  }),
  HttpApiEndpoint.post('lines','/lines',{
    payload:HttpApiSchema.StreamNdjson({schema:Schema.Int,maxBytes:8,maxElementBytes:4}),error:HttpApiError.NotFoundNoContent
  })
)).middleware(HttpApiMiddleware.ProblemDetails)
const handlers = HttpApiBuilder.group(contracts,'shop',group => group
  .handle('credit',() => Effect.fail(credit))
  .handle('input',() => Effect.void)
  .handle('lines',({payload}) => Stream.runDrain(payload)))
const layer = HttpApiMiddleware.layerProblemDetails({includeDetails:true})
const app = HttpRouter.toWebHandler(HttpApiBuilder.layer(contracts).pipe(
  Layer.provide([handlers.pipe(Layer.provide(layer)),layer,HttpServer.layerServices])
),{disableLogger:true})
try {
  const send = async (path,options) => wire.push(await reply(await app.handler(new Request('http://localhost'+path,options))))
  await send('/credit')
  const input = (path,body='{"items.v1":[1,2]}',header='true') => send(path,{
    method:'POST',headers:{'content-type':'application/json','x-on':header},body
  })
  await input('/input/bad?rev=1')
  await input('/input/1?rev=1',undefined,'wrong')
  await input('/input/1?rev=bad')
  for (const data of ['{','{}','{"items.v1":[1,false]}','{"items.v1":[1,1.5]}']) await input('/input/1?rev=1',data)
  for (const body of ['1234\n','12345\n','1\n2\n3\n4\n5\n','x\n','x','true\n']) await send('/lines',{
    method:'POST',headers:{'content-type':'application/x-ndjson','content-length':String(body.length)},body
  })
} finally { await app.dispose() }

const log = execFileSync(process.env.DERP || 'bin/derp', ['miri','--test','libs/http_api','--filter','http_problem_'],
  { encoding:'utf8' }).split('\n')
assert.ok(log.includes('PASS http_problem_layer'))
assert.ok(log.includes('PASS http_problem_errors'))
assert.deepEqual(log.filter(line => /^\d{3} /.test(line)), expected)
const json = log.filter(line => line.startsWith('{')).map(line => JSON.parse(line))
assert.deepEqual(json.find(item => item.guards), {errors,guards,problems})
assert.deepEqual(json.filter(item => item.status),wire)
const document = json.find(item => item.openapi)
const reference = OpenApi.fromApi(contracts)
assert.deepEqual(document.paths['/credit'].get.responses,reference.paths['/credit'].get.responses)
for (const key of ['CreditFailureEncoded','PausedEncoded','BadRequestProblemEncoded','InternalServerErrorProblemEncoded']) {
  assert.ok(reference.components.schemas[key])
  assert.deepEqual(document.components.schemas[key],reference.components.schemas[key])
}
console.log('PASS HTTP error identity, wrapping, problem codecs, annotation overrides, validation and OpenAPI',wire.length,'responses')
